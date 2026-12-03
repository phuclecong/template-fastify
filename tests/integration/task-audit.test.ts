import { describe, expect, it } from 'vitest';

import type { AppInstance } from '../../src/app.js';
import type { DbClient } from '../../src/db/client.js';
import { useTestApp } from '../support/app.js';
import { auth, createAdmin, PASSWORD } from '../support/auth.js';
import { api } from '../support/request.js';

const TASKS_URL = '/api/v1/tasks';

interface RegisteredUser {
  token: string;
  userId: string;
}

interface TaskBody {
  id: string;
  title: string;
  description: string | null;
  status: string;
  priority: string | null;
  assigneeId: string | null;
  dueDate: string | null;
  createdAt: string;
  updatedAt: string;
  createdBy: string | null;
  updatedBy: string | null;
}

async function registerUser(app: AppInstance, email: string): Promise<RegisteredUser> {
  const response = await api(app).post('/api/v1/auth/register', {
    payload: { name: 'Member', email, password: PASSWORD },
  });
  expect(response.statusCode).toBe(201);
  const body = response.json();
  return { token: body.accessToken, userId: body.user.id };
}

async function adminSession(
  app: AppInstance,
  db: DbClient,
): Promise<{ token: string; userId: string }> {
  const userId = await createAdmin(db);
  const response = await api(app).post('/api/v1/auth/login', {
    payload: { email: 'admin@example.com', password: PASSWORD },
  });
  expect(response.statusCode).toBe(200);
  return { token: response.json().accessToken, userId };
}

async function createOwnedTask(app: AppInstance, user: RegisteredUser): Promise<TaskBody> {
  const response = await api(app).post(TASKS_URL, {
    headers: auth(user.token),
    payload: { title: 'A task', assigneeId: user.userId },
  });
  expect(response.statusCode).toBe(201);
  return response.json() as TaskBody;
}

function patchTask(
  app: AppInstance,
  token: string,
  taskId: string,
  payload: Record<string, unknown>,
) {
  return api(app).patch(`${TASKS_URL}/${taskId}`, { headers: auth(token), payload });
}

function instant(value: string): number {
  return new Date(value).getTime();
}

describe('task audit fields', () => {
  const getApp = useTestApp({ seedRoles: true });

  it('records the creator as the audit actor on create', async () => {
    const app = getApp().app;
    const member = await registerUser(app, 'ada@example.com');

    const task = await createOwnedTask(app, member);

    expect(task.createdBy).toBe(member.userId);
    expect(task.updatedBy).toBe(member.userId);
    expect(task.createdAt).toBe(task.updatedAt);
  });

  it('records the caller and advances updatedAt on PATCH', async () => {
    const app = getApp().app;
    const member = await registerUser(app, 'ada@example.com');
    const task = await createOwnedTask(app, member);

    const response = await patchTask(app, member.token, task.id, { title: 'Renamed' });

    expect(response.statusCode).toBe(200);
    const body = response.json() as TaskBody;
    expect(body.createdBy).toBe(member.userId);
    expect(body.updatedBy).toBe(member.userId);
    expect(instant(body.updatedAt)).toBeGreaterThan(instant(task.createdAt));
  });

  it('does not advance the audit pair for an empty PATCH', async () => {
    const app = getApp().app;
    const member = await registerUser(app, 'ada@example.com');
    const task = await createOwnedTask(app, member);

    const response = await patchTask(app, member.token, task.id, {});

    expect(response.statusCode).toBe(200);
    const body = response.json() as TaskBody;
    expect(body.updatedAt).toBe(task.updatedAt);
    expect(body.updatedBy).toBe(task.updatedBy);
  });

  it('advances the audit pair even when a recognized field keeps its value', async () => {
    const app = getApp().app;
    const member = await registerUser(app, 'ada@example.com');
    const task = await createOwnedTask(app, member);

    const response = await patchTask(app, member.token, task.id, { title: task.title });

    expect(response.statusCode).toBe(200);
    expect(instant(response.json().updatedAt)).toBeGreaterThan(instant(task.updatedAt));
  });

  it('records an Administrator as the last updater without changing the creator', async () => {
    const app = getApp().app;
    const member = await registerUser(app, 'ada@example.com');
    const task = await createOwnedTask(app, member);
    const admin = await adminSession(app, getApp().db);

    const response = await patchTask(app, admin.token, task.id, { priority: 'high' });

    expect(response.statusCode).toBe(200);
    const body = response.json() as TaskBody;
    expect(body.createdBy).toBe(member.userId);
    expect(body.updatedBy).toBe(admin.userId);
    expect(instant(body.updatedAt)).toBeGreaterThan(instant(task.createdAt));
  });

  it('ignores client-supplied audit fields on PATCH', async () => {
    const app = getApp().app;
    const member = await registerUser(app, 'ada@example.com');
    const impostor = await registerUser(app, 'impostor@example.com');
    const task = await createOwnedTask(app, member);

    const response = await patchTask(app, member.token, task.id, {
      title: 'Renamed',
      createdBy: impostor.userId,
      updatedBy: impostor.userId,
      createdAt: '2000-01-01T00:00:00Z',
      updatedAt: '2000-01-01T00:00:00Z',
    });

    expect(response.statusCode).toBe(200);
    const body = response.json() as TaskBody;
    expect(body.createdBy).toBe(member.userId);
    expect(body.updatedBy).toBe(member.userId);
    expect(body.createdAt).toBe(task.createdAt);
    expect(body.updatedAt).not.toBe('2000-01-01T00:00:00Z');
  });

  it('records the deleter and advances the audit pair on soft delete', async () => {
    const app = getApp().app;
    const member = await registerUser(app, 'ada@example.com');
    const task = await createOwnedTask(app, member);

    const response = await api(app).delete(`${TASKS_URL}/${task.id}`, {
      headers: auth(member.token),
    });
    expect(response.statusCode).toBe(204);

    const stored = await getApp().db.pool.query<{
      created_by: string | null;
      updated_by: string | null;
      deleted_by: string | null;
      updated_at: Date;
    }>('SELECT created_by, updated_by, deleted_by, updated_at FROM tasks WHERE id = $1', [task.id]);

    const row = stored.rows[0];
    expect(row).toBeDefined();
    expect(row?.created_by).toBe(member.userId);
    expect(row?.updated_by).toBe(member.userId);
    expect(row?.deleted_by).toBe(member.userId);
    expect(row?.updated_at.getTime()).toBeGreaterThan(instant(task.createdAt));
  });
});
