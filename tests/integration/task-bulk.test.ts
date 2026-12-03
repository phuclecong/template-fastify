import { randomUUID } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import type { AppInstance } from '../../src/app.js';
import type { DbClient } from '../../src/db/client.js';
import { tasks } from '../../src/db/schema/index.js';
import { assertContractResponse } from '../support/contract.js';
import { useTestApp } from '../support/app.js';
import { auth, createAdmin, createDeletedUser, PASSWORD } from '../support/auth.js';
import { api } from '../support/request.js';

const TASKS_URL = '/api/v1/tasks';
const BULK_URL = `${TASKS_URL}/bulk`;
const UNKNOWN_ID = '00000000-0000-0000-0000-000000000000';

const FORBIDDEN_REASON = 'You do not have permission to perform this action.';
const NOT_FOUND_REASON = 'No task exists with this id.';
const INVALID_STATUS_REASON = 'Invalid status transition.';
const ASSIGNEE_NOT_FOUND_REASON = 'No user exists with the given assigneeId.';

interface RegisteredUser {
  token: string;
  userId: string;
}

interface TaskBody {
  id: string;
  title: string;
  status: string;
  priority: string | null;
  assigneeId: string | null;
  dueDate: string | null;
  createdAt: string;
  updatedAt: string;
  createdBy: string | null;
  updatedBy: string | null;
}

interface BulkResponse {
  updated: number;
  failed: Array<{ id: string; reason: string }>;
}

async function registerUser(app: AppInstance, email = 'ada@example.com'): Promise<RegisteredUser> {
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

async function createTask(
  app: AppInstance,
  token: string,
  payload: Record<string, unknown> = {},
): Promise<TaskBody> {
  const response = await api(app).post(TASKS_URL, {
    headers: auth(token),
    payload: { title: 'A task', ...payload },
  });
  expect(response.statusCode).toBe(201);
  return response.json() as TaskBody;
}

async function createOwnedTask(
  app: AppInstance,
  user: RegisteredUser,
  payload: Record<string, unknown> = {},
): Promise<TaskBody> {
  return createTask(app, user.token, { assigneeId: user.userId, ...payload });
}

function bulkUpdate(app: AppInstance, token: string, payload: Record<string, unknown>) {
  return api(app).patch(BULK_URL, { headers: auth(token), payload });
}

async function fetchTask(app: AppInstance, token: string, taskId: string): Promise<TaskBody> {
  const response = await api(app).get(`${TASKS_URL}/${taskId}`, { headers: auth(token) });
  expect(response.statusCode).toBe(200);
  return response.json() as TaskBody;
}

/** Seed a `done` Task directly; there is no HTTP birth path for `done`. */
async function seedDoneTask(db: DbClient, assigneeId: string, title = 'Finished'): Promise<string> {
  const id = randomUUID();
  const now = new Date();
  await db.orm.insert(tasks).values({
    id,
    title,
    status: 'done',
    assigneeId,
    createdAt: now,
    updatedAt: now,
  });
  return id;
}

/** Seed a soft-deleted Task directly (there is no un-delete path). */
async function seedDeletedTask(
  db: DbClient,
  assigneeId: string | null,
  title = 'Gone',
): Promise<string> {
  const id = randomUUID();
  const now = new Date();
  await db.orm.insert(tasks).values({
    id,
    title,
    status: 'todo',
    assigneeId,
    createdAt: now,
    updatedAt: now,
    deletedAt: now,
  });
  return id;
}

describe('PATCH /api/v1/tasks/bulk', () => {
  const getApp = useTestApp({ seedRoles: true });

  it('requires authentication', async () => {
    const response = await api(getApp().app).patch(BULK_URL, {
      payload: { ids: ['some-id'], status: 'in-progress' },
    });

    expect(response.statusCode).toBe(401);
    expect(response.json().code).toBe('unauthorized');
  });

  it('updates status, priority, and Assignee across ids and conforms to the contract', async () => {
    const app = getApp().app;
    const member = await registerUser(app);
    const other = await registerUser(app, 'bob@example.com');
    const first = await createOwnedTask(app, member);
    const second = await createOwnedTask(app, member);

    const response = await bulkUpdate(app, member.token, {
      ids: [first.id, second.id],
      status: 'in-progress',
      priority: 'high',
      assigneeId: other.userId,
    });

    expect(response.statusCode).toBe(200);
    const body = response.json() as BulkResponse;
    expect(body).toEqual({ updated: 2, failed: [] });
    await assertContractResponse('bulkUpdateTasks', 200, body);

    for (const taskId of [first.id, second.id]) {
      const after = await fetchTask(app, member.token, taskId);
      expect(after.status).toBe('in-progress');
      expect(after.priority).toBe('high');
      expect(after.assigneeId).toBe(other.userId);
    }
  });

  it('updates only the Member own Tasks and reports others as forbidden', async () => {
    const app = getApp().app;
    const assignee = await registerUser(app, 'assignee@example.com');
    const other = await registerUser(app, 'other@example.com');
    const own = await createOwnedTask(app, assignee);
    const theirs = await createOwnedTask(app, other);

    const response = await bulkUpdate(app, assignee.token, {
      ids: [own.id, theirs.id],
      status: 'in-progress',
    });

    expect(response.statusCode).toBe(200);
    const body = response.json() as BulkResponse;
    expect(body.updated).toBe(1);
    expect(body.failed).toEqual([{ id: theirs.id, reason: FORBIDDEN_REASON }]);

    expect((await fetchTask(app, assignee.token, own.id)).status).toBe('in-progress');
    expect((await fetchTask(app, other.token, theirs.id)).status).toBe('todo');
  });

  it('reports an unknown id as not_found', async () => {
    const app = getApp().app;
    const member = await registerUser(app);
    const task = await createOwnedTask(app, member);

    const response = await bulkUpdate(app, member.token, {
      ids: [task.id, UNKNOWN_ID],
      status: 'in-progress',
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      updated: 1,
      failed: [{ id: UNKNOWN_ID, reason: NOT_FOUND_REASON }],
    });
  });

  it('reports a Deleted Task as not_found', async () => {
    const app = getApp().app;
    const member = await registerUser(app);
    const live = await createOwnedTask(app, member);
    const deleted = await seedDeletedTask(getApp().db, member.userId);

    const response = await bulkUpdate(app, member.token, {
      ids: [live.id, deleted],
      status: 'in-progress',
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      updated: 1,
      failed: [{ id: deleted, reason: NOT_FOUND_REASON }],
    });
  });

  it('rejects a Deleted assignee with 400 validation_error', async () => {
    const app = getApp().app;
    const member = await registerUser(app);
    const task = await createOwnedTask(app, member);
    const deletedId = await createDeletedUser(getApp().db);

    const response = await bulkUpdate(app, member.token, {
      ids: [task.id],
      assigneeId: deletedId,
    });

    expect(response.statusCode).toBe(400);
    const body = response.json();
    expect(body.code).toBe('validation_error');
    expect(body.detail).toBe(ASSIGNEE_NOT_FOUND_REASON);
    await assertContractResponse('bulkUpdateTasks', 400, body);
  });

  it('reports an invalid status transition per id and leaves that Task unchanged', async () => {
    const app = getApp().app;
    const member = await registerUser(app);
    const todo = await createOwnedTask(app, member);
    const done = await seedDoneTask(getApp().db, member.userId);

    const response = await bulkUpdate(app, member.token, {
      ids: [todo.id, done],
      status: 'in-progress',
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      updated: 1,
      failed: [{ id: done, reason: INVALID_STATUS_REASON }],
    });
    expect((await fetchTask(app, member.token, todo.id)).status).toBe('in-progress');
    expect((await fetchTask(app, member.token, done)).status).toBe('done');
  });

  it('goes through the blocked/unblock status machine', async () => {
    const app = getApp().app;
    const member = await registerUser(app);
    const task = await createOwnedTask(app, member);
    // Move to in-progress so the stored prior state differs from the requested target.
    const advanced = await bulkUpdate(app, member.token, {
      ids: [task.id],
      status: 'in-progress',
    });
    expect(advanced.statusCode).toBe(200);

    const blocked = await bulkUpdate(app, member.token, { ids: [task.id], status: 'blocked' });
    expect(blocked.json()).toEqual({ updated: 1, failed: [] });
    expect((await fetchTask(app, member.token, task.id)).status).toBe('blocked');

    // Unblocking restores the stored prior state (in-progress), not the requested todo.
    const unblocked = await bulkUpdate(app, member.token, { ids: [task.id], status: 'todo' });
    expect(unblocked.json()).toEqual({ updated: 1, failed: [] });
    expect((await fetchTask(app, member.token, task.id)).status).toBe('in-progress');
  });

  it('rejects a request with no update field with 422', async () => {
    const app = getApp().app;
    const member = await registerUser(app);
    const task = await createOwnedTask(app, member);

    const response = await bulkUpdate(app, member.token, { ids: [task.id] });

    expect(response.statusCode).toBe(422);
    expect(response.json().code).toBe('validation_error');
  });

  it('rejects empty ids with 422', async () => {
    const member = await registerUser(getApp().app);

    const response = await bulkUpdate(getApp().app, member.token, {
      ids: [],
      status: 'in-progress',
    });

    expect(response.statusCode).toBe(422);
    expect(response.json().code).toBe('validation_error');
  });

  it('rejects an explicit null status with 422', async () => {
    const app = getApp().app;
    const member = await registerUser(app);
    const task = await createOwnedTask(app, member);

    const response = await bulkUpdate(app, member.token, {
      ids: [task.id],
      status: null,
    });

    expect(response.statusCode).toBe(422);
    expect(response.json().code).toBe('validation_error');
  });

  it('rejects an unknown assignee with 400 validation_error', async () => {
    const app = getApp().app;
    const member = await registerUser(app);
    const task = await createOwnedTask(app, member);

    const response = await bulkUpdate(app, member.token, {
      ids: [task.id],
      assigneeId: UNKNOWN_ID,
    });

    expect(response.statusCode).toBe(400);
    expect(response.json().code).toBe('validation_error');
    expect(response.json().detail).toBe(ASSIGNEE_NOT_FOUND_REASON);
  });

  it('reports forbidden, not 400, for an unknown assignee on others Tasks', async () => {
    const app = getApp().app;
    const other = await registerUser(app, 'other@example.com');
    const theirs = await createOwnedTask(app, other);
    const member = await registerUser(app, 'member@example.com');

    const response = await bulkUpdate(app, member.token, {
      ids: [theirs.id],
      assigneeId: UNKNOWN_ID,
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      updated: 0,
      failed: [{ id: theirs.id, reason: FORBIDDEN_REASON }],
    });
  });

  it('sets a due date normalized to UTC', async () => {
    const app = getApp().app;
    const member = await registerUser(app);
    const task = await createOwnedTask(app, member);

    const response = await bulkUpdate(app, member.token, {
      ids: [task.id],
      dueDate: '2026-12-31T18:30:00+05:30',
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ updated: 1, failed: [] });
    expect((await fetchTask(app, member.token, task.id)).dueDate).toBe('2026-12-31T13:00:00Z');
  });

  it.each(['2026-12-31', '2026-12-31T10:30:00'])(
    'rejects a non-instant due date %s with 422',
    async (dueDate) => {
      const app = getApp().app;
      const member = await registerUser(app);
      const task = await createOwnedTask(app, member);

      const response = await bulkUpdate(app, member.token, { ids: [task.id], dueDate });

      expect(response.statusCode).toBe(422);
      expect(response.json().code).toBe('validation_error');
    },
  );

  it('clears priority, Assignee, and due date on explicit null', async () => {
    const app = getApp().app;
    const member = await registerUser(app);
    const task = await createOwnedTask(app, member, {
      priority: 'high',
      dueDate: '2026-01-01T00:00:00+00:00',
    });

    const response = await bulkUpdate(app, member.token, {
      ids: [task.id],
      priority: null,
      assigneeId: null,
      dueDate: null,
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ updated: 1, failed: [] });
    const after = await fetchTask(app, member.token, task.id);
    expect(after.priority).toBeNull();
    expect(after.assigneeId).toBeNull();
    expect(after.dueDate).toBeNull();
  });

  it('lets an Administrator update any Task', async () => {
    const app = getApp().app;
    const firstMember = await registerUser(app, 'first@example.com');
    const secondMember = await registerUser(app, 'second@example.com');
    const first = await createOwnedTask(app, firstMember);
    const second = await createOwnedTask(app, secondMember);
    const admin = await adminSession(app, getApp().db);

    const response = await bulkUpdate(app, admin.token, {
      ids: [first.id, second.id],
      status: 'blocked',
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ updated: 2, failed: [] });
    for (const taskId of [first.id, second.id]) {
      expect((await fetchTask(app, admin.token, taskId)).status).toBe('blocked');
    }
  });

  it('reports a repeated failing id once', async () => {
    const app = getApp().app;
    const member = await registerUser(app);

    const response = await bulkUpdate(app, member.token, {
      ids: [UNKNOWN_ID, UNKNOWN_ID],
      status: 'in-progress',
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      updated: 0,
      failed: [{ id: UNKNOWN_ID, reason: NOT_FOUND_REASON }],
    });
  });

  it('applies and reports a repeated id once', async () => {
    const app = getApp().app;
    const member = await registerUser(app);
    const task = await createOwnedTask(app, member);

    const response = await bulkUpdate(app, member.token, {
      ids: [task.id, task.id],
      status: 'in-progress',
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ updated: 1, failed: [] });
  });
});
