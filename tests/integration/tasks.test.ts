import { describe, expect, it } from 'vitest';

import type { AppInstance } from '../../src/app.js';
import { auth, createDeletedUser, PASSWORD } from '../support/auth.js';
import { useTestApp } from '../support/app.js';
import { assertContractResponse } from '../support/contract.js';
import { api } from '../support/request.js';

const TASKS_URL = '/api/v1/tasks';

const TASK_KEYS = [
  'id',
  'title',
  'description',
  'status',
  'priority',
  'assigneeId',
  'dueDate',
  'createdAt',
  'updatedAt',
  'createdBy',
  'updatedBy',
].sort();

interface RegisteredUser {
  token: string;
  userId: string;
}

async function registerUser(
  app: AppInstance,
  overrides: Partial<{ email: string; name: string }> = {},
): Promise<RegisteredUser> {
  const response = await api(app).post('/api/v1/auth/register', {
    payload: {
      name: overrides.name ?? 'Ada Lovelace',
      email: overrides.email ?? 'ada@example.com',
      password: PASSWORD,
    },
  });
  expect(response.statusCode).toBe(201);
  const body = response.json();
  return { token: body.accessToken, userId: body.user.id };
}

function createTask(app: AppInstance, token: string, payload: Record<string, unknown>) {
  return api(app).post(TASKS_URL, {
    headers: auth(token),
    payload,
  });
}

async function createDefaultTask(
  app: AppInstance,
  token: string,
  title = 'Write tests',
): Promise<Record<string, unknown>> {
  const response = await createTask(app, token, { title });
  expect(response.statusCode).toBe(201);
  return response.json();
}

describe('POST /api/v1/tasks', () => {
  const getApp = useTestApp({ seedRoles: true });

  it('creates a todo task with server-managed audit fields by default', async () => {
    const { token, userId } = await registerUser(getApp().app);

    const response = await createTask(getApp().app, token, { title: 'Write tests' });

    expect(response.statusCode).toBe(201);
    const task = response.json();
    expect(Object.keys(task).sort()).toEqual(TASK_KEYS);
    await assertContractResponse('createTask', 201, task);

    expect(task.title).toBe('Write tests');
    expect(task.status).toBe('todo');
    expect(task.description).toBeNull();
    expect(task.priority).toBeNull();
    expect(task.assigneeId).toBeNull();
    expect(task.dueDate).toBeNull();
    expect(task.id).toBeTruthy();
    // The caller is the Audit actor; creation and update share one instant.
    expect(task.createdBy).toBe(userId);
    expect(task.updatedBy).toBe(userId);
    expect(task.createdAt).toBeTruthy();
    expect(task.createdAt).toBe(task.updatedAt);
  });

  it('accepts optional fields and normalizes an explicit offset to UTC', async () => {
    const app = getApp().app;
    const { token } = await registerUser(app, { email: 'creator@example.com' });
    const { userId: assigneeId } = await registerUser(app, {
      email: 'assignee@example.com',
      name: 'Assignee',
    });

    const response = await createTask(app, token, {
      title: 'Ship it',
      description: 'Deploy the release',
      status: 'in-progress',
      priority: 'high',
      assigneeId,
      dueDate: '2026-12-31T10:30:00+00:00',
    });

    expect(response.statusCode).toBe(201);
    const task = response.json();
    expect(task.description).toBe('Deploy the release');
    expect(task.status).toBe('in-progress');
    expect(task.priority).toBe('high');
    expect(task.assigneeId).toBe(assigneeId);
    expect(task.dueDate).toBe('2026-12-31T10:30:00Z');
  });

  it('normalizes a non-UTC due-date offset to the same UTC instant', async () => {
    const { token } = await registerUser(getApp().app);

    const response = await createTask(getApp().app, token, {
      title: 'Overnight',
      dueDate: '2026-12-31T18:30:00+05:30',
    });

    expect(response.statusCode).toBe(201);
    expect(response.json().dueDate).toBe('2026-12-31T13:00:00Z');
  });

  it.each(['2026-12-31', '2026-12-31T10:30:00'])(
    'rejects a non-instant due date %s with 422 validation_error',
    async (dueDate) => {
      const { token } = await registerUser(getApp().app);

      const response = await createTask(getApp().app, token, { title: 'Ambiguous', dueDate });

      expect(response.statusCode).toBe(422);
      expect(response.json().code).toBe('validation_error');
    },
  );

  it.each([
    ['todo', null],
    ['in-progress', null],
    ['blocked', 'todo'],
  ])('allows creation with status %s', async (status, previousStatus) => {
    const { token } = await registerUser(getApp().app);

    const response = await createTask(getApp().app, token, { title: 'A task', status });

    expect(response.statusCode).toBe(201);
    const task = response.json();
    expect(task.status).toBe(status);

    // `previousStatus` is internal and not exposed, but an unblock later
    // depends on a task born blocked remembering that it came from `todo`.
    const stored = await getApp().db.pool.query<{ previous_status: string | null }>(
      'SELECT previous_status FROM tasks WHERE id = $1',
      [task.id],
    );
    expect(stored.rows[0]?.previous_status).toBe(previousStatus);
  });

  it('rejects status done at creation with 400 validation_error', async () => {
    const { token } = await registerUser(getApp().app);

    const response = await createTask(getApp().app, token, {
      title: 'Already finished',
      status: 'done',
    });

    expect(response.statusCode).toBe(400);
    const body = response.json();
    expect(body.code).toBe('validation_error');
    expect(body.detail).toBe('A task cannot be created with status done.');
  });

  it('rejects an unknown assignee with 400 validation_error', async () => {
    const { token } = await registerUser(getApp().app);

    const response = await createTask(getApp().app, token, {
      title: 'No such assignee',
      assigneeId: '00000000-0000-0000-0000-000000000000',
    });

    expect(response.statusCode).toBe(400);
    const body = response.json();
    expect(body.code).toBe('validation_error');
    expect(body.detail).toBe('No user exists with the given assigneeId.');
  });

  it('rejects a Deleted assignee with 400 validation_error', async () => {
    const { token } = await registerUser(getApp().app);
    const deletedId = await createDeletedUser(getApp().db);

    const response = await createTask(getApp().app, token, {
      title: 'No such assignee',
      assigneeId: deletedId,
    });

    expect(response.statusCode).toBe(400);
    expect(response.json().code).toBe('validation_error');
  });

  it.each([{}, { title: '' }])('requires a non-empty title', async (payload) => {
    const { token } = await registerUser(getApp().app);

    const response = await createTask(getApp().app, token, payload);

    expect(response.statusCode).toBe(422);
    expect(response.json().code).toBe('validation_error');
  });

  it.each([
    ['priority', 'urgent'],
    ['status', 'TODO'],
  ])('rejects an invalid %s value with 422 validation_error', async (field, value) => {
    const { token } = await registerUser(getApp().app);

    const response = await createTask(getApp().app, token, { title: 'A task', [field]: value });

    expect(response.statusCode).toBe(422);
    expect(response.json().code).toBe('validation_error');
  });

  it('ignores client-supplied audit fields', async () => {
    const { token, userId } = await registerUser(getApp().app);

    const response = await createTask(getApp().app, token, {
      title: 'Forged audit',
      createdBy: 'forged-user',
      updatedBy: 'forged-user',
      createdAt: '2000-01-01T00:00:00Z',
      updatedAt: '2000-01-01T00:00:00Z',
    });

    expect(response.statusCode).toBe(201);
    const task = response.json();
    expect(task.createdBy).toBe(userId);
    expect(task.updatedBy).toBe(userId);
    expect(task.createdAt).not.toBe('2000-01-01T00:00:00Z');
  });

  it('returns 401 unauthorized without a token', async () => {
    const response = await api(getApp().app).post(TASKS_URL, {
      payload: { title: 'A task' },
    });

    expect(response.statusCode).toBe(401);
    expect(response.json().code).toBe('unauthorized');
  });
});

describe('GET /api/v1/tasks/{id}', () => {
  const getApp = useTestApp({ seedRoles: true });

  it('returns the task and conforms to the contract', async () => {
    const { token } = await registerUser(getApp().app);
    const created = await createDefaultTask(getApp().app, token, 'Fetch me');

    const response = await api(getApp().app).get(`${TASKS_URL}/${String(created.id)}`, {
      headers: auth(token),
    });

    expect(response.statusCode).toBe(200);
    const task = response.json();
    expect(task).toEqual(created);
    await assertContractResponse('getTask', 200, task);
  });

  it('lets any authenticated user read a live task', async () => {
    const app = getApp().app;
    const { token: ownerToken } = await registerUser(app, { email: 'owner@example.com' });
    const { token: otherToken } = await registerUser(app, { email: 'other@example.com' });
    const created = await createDefaultTask(app, ownerToken, 'Shared work');

    const response = await api(app).get(`${TASKS_URL}/${String(created.id)}`, {
      headers: auth(otherToken),
    });

    expect(response.statusCode).toBe(200);
    expect(response.json().id).toBe(created.id);
  });

  it('returns 404 not_found for an unknown id', async () => {
    const { token } = await registerUser(getApp().app);

    const response = await api(getApp().app).get(
      `${TASKS_URL}/00000000-0000-0000-0000-000000000000`,
      { headers: auth(token) },
    );

    expect(response.statusCode).toBe(404);
    const body = response.json();
    expect(body.code).toBe('not_found');
    expect(body.detail).toBe('No task exists with this id.');
  });

  it('returns 404 not_found for a Deleted task', async () => {
    const { token } = await registerUser(getApp().app);
    const created = await createDefaultTask(getApp().app, token, 'Soon deleted');

    await getApp().db.pool.query('UPDATE tasks SET deleted_at = now() WHERE id = $1', [created.id]);

    const response = await api(getApp().app).get(`${TASKS_URL}/${String(created.id)}`, {
      headers: auth(token),
    });

    expect(response.statusCode).toBe(404);
    expect(response.json().code).toBe('not_found');
  });

  it('returns 401 unauthorized without a token', async () => {
    const response = await api(getApp().app).get(`${TASKS_URL}/some-id`);

    expect(response.statusCode).toBe(401);
    expect(response.json().code).toBe('unauthorized');
  });
});
