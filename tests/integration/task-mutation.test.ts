import { randomUUID } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import type { AppInstance } from '../../src/app.js';
import type { DbClient } from '../../src/db/client.js';
import { tasks } from '../../src/db/schema/index.js';
import { useTestApp } from '../support/app.js';
import { auth, createAdmin, createDeletedUser, PASSWORD } from '../support/auth.js';
import { assertContractResponse } from '../support/contract.js';
import { api } from '../support/request.js';

const TASKS_URL = '/api/v1/tasks';
const UNKNOWN_ID = '00000000-0000-0000-0000-000000000000';
const FORBIDDEN_DETAIL = 'You do not have permission to perform this action.';
const NOT_FOUND_DETAIL = 'No task exists with this id.';
const INVALID_TRANSITION_DETAIL = 'Invalid status transition.';
const ASSIGNEE_NOT_FOUND_DETAIL = 'No user exists with the given assigneeId.';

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

/** Insert an Administrator directly, log in, and return both id and token. */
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

function createTask(app: AppInstance, token: string, payload: Record<string, unknown>) {
  return api(app).post(TASKS_URL, { headers: auth(token), payload });
}

async function createOwnedTask(
  app: AppInstance,
  user: RegisteredUser,
  payload: Record<string, unknown> = {},
): Promise<TaskBody> {
  const response = await createTask(app, user.token, {
    title: 'A task',
    assigneeId: user.userId,
    ...payload,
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

function deleteTask(app: AppInstance, token: string, taskId: string) {
  return api(app).delete(`${TASKS_URL}/${taskId}`, { headers: auth(token) });
}

/** Insert a soft-deleted Task directly (there is no un-delete path). */
async function seedDeletedTask(
  db: DbClient,
  options: { title: string; assigneeId?: string | null; status?: string },
): Promise<string> {
  const id = randomUUID();
  const now = new Date();
  await db.orm.insert(tasks).values({
    id,
    title: options.title,
    status: options.status ?? 'todo',
    assigneeId: options.assigneeId ?? null,
    previousStatus: null,
    createdAt: now,
    updatedAt: now,
    deletedAt: now,
  });
  return id;
}

describe('PATCH /api/v1/tasks/{id}: ownership and fields', () => {
  const getApp = useTestApp({ seedRoles: true });

  it('lets the assignee update their own task and conforms to the contract', async () => {
    const app = getApp().app;
    const member = await registerUser(app);
    const task = await createOwnedTask(app, member);

    const response = await patchTask(app, member.token, task.id, { title: 'Renamed' });

    expect(response.statusCode).toBe(200);
    const body = response.json() as TaskBody;
    expect(body.title).toBe('Renamed');
    expect(body.id).toBe(task.id);
    await assertContractResponse('updateTask', 200, body);
  });

  it('forbids another Member from updating the task', async () => {
    const app = getApp().app;
    const assignee = await registerUser(app, { email: 'assignee@example.com' });
    const other = await registerUser(app, { email: 'other@example.com' });
    const task = await createOwnedTask(app, assignee);

    const response = await patchTask(app, other.token, task.id, { title: 'Mine' });

    expect(response.statusCode).toBe(403);
    const body = response.json();
    expect(body.code).toBe('forbidden');
    expect(body.detail).toBe(FORBIDDEN_DETAIL);
    await assertContractResponse('updateTask', 403, body);
  });

  it('lets an Administrator update any task', async () => {
    const app = getApp().app;
    const member = await registerUser(app);
    const task = await createOwnedTask(app, member);
    const admin = await adminSession(app, getApp().db);

    const response = await patchTask(app, admin.token, task.id, { title: 'Admin edit' });

    expect(response.statusCode).toBe(200);
    expect(response.json().title).toBe('Admin edit');
  });

  it('leaves omitted fields unchanged', async () => {
    const app = getApp().app;
    const member = await registerUser(app);
    const task = await createOwnedTask(app, member, {
      description: 'Keep me',
      priority: 'high',
      dueDate: '2026-12-31T10:30:00+00:00',
    });

    const response = await patchTask(app, member.token, task.id, { title: 'New title' });

    expect(response.statusCode).toBe(200);
    const body = response.json() as TaskBody;
    expect(body.title).toBe('New title');
    expect(body.description).toBe('Keep me');
    expect(body.priority).toBe('high');
    expect(body.assigneeId).toBe(member.userId);
    expect(body.dueDate).toBe('2026-12-31T10:30:00Z');
  });

  it('clears description, priority, Assignee, and due date on explicit null', async () => {
    const app = getApp().app;
    const member = await registerUser(app);
    const task = await createOwnedTask(app, member, {
      description: 'Clear me',
      priority: 'medium',
      dueDate: '2026-12-31T10:30:00+00:00',
    });

    const response = await patchTask(app, member.token, task.id, {
      description: null,
      priority: null,
      assigneeId: null,
      dueDate: null,
    });

    expect(response.statusCode).toBe(200);
    const body = response.json() as TaskBody;
    expect(body.description).toBeNull();
    expect(body.priority).toBeNull();
    expect(body.assigneeId).toBeNull();
    expect(body.dueDate).toBeNull();
  });

  it('normalizes a non-UTC due-date offset to the same UTC instant', async () => {
    const app = getApp().app;
    const member = await registerUser(app);
    const task = await createOwnedTask(app, member);

    const response = await patchTask(app, member.token, task.id, {
      dueDate: '2026-12-31T18:30:00+05:30',
    });

    expect(response.statusCode).toBe(200);
    expect(response.json().dueDate).toBe('2026-12-31T13:00:00Z');
  });
});

describe('PATCH /api/v1/tasks/{id}: status machine', () => {
  const getApp = useTestApp({ seedRoles: true });

  async function advance(token: string, taskId: string, status: string): Promise<TaskBody> {
    const response = await patchTask(getApp().app, token, taskId, { status });
    expect(response.statusCode).toBe(200);
    return response.json() as TaskBody;
  }

  it('advances todo -> in-progress -> done', async () => {
    const app = getApp().app;
    const member = await registerUser(app);
    const task = await createOwnedTask(app, member);

    const inProgress = await advance(member.token, task.id, 'in-progress');
    expect(inProgress.status).toBe('in-progress');

    const done = await advance(member.token, task.id, 'done');
    expect(done.status).toBe('done');
  });

  it.each([
    ['todo', 'done'],
    ['in-progress', 'todo'],
    ['blocked', 'done'],
  ])('rejects %s -> %s with 400 validation_error', async (from, to) => {
    const app = getApp().app;
    const member = await registerUser(app);
    const task = await createOwnedTask(app, member, { status: from });

    const response = await patchTask(app, member.token, task.id, { status: to });

    expect(response.statusCode).toBe(400);
    const body = response.json();
    expect(body.code).toBe('validation_error');
    expect(body.detail).toBe(INVALID_TRANSITION_DETAIL);
  });

  it('enters blocked from todo and unblocks back to todo', async () => {
    const app = getApp().app;
    const member = await registerUser(app);
    const task = await createOwnedTask(app, member);

    const blocked = await advance(member.token, task.id, 'blocked');
    expect(blocked.status).toBe('blocked');

    const unblocked = await advance(member.token, task.id, 'todo');
    expect(unblocked.status).toBe('todo');
  });

  it('unblocks to the prior state, ignoring the requested state', async () => {
    const app = getApp().app;
    const member = await registerUser(app);
    const task = await createOwnedTask(app, member);
    await advance(member.token, task.id, 'in-progress');
    await advance(member.token, task.id, 'blocked');

    // The client asks for todo, but the stored prior state was in-progress.
    const unblocked = await advance(member.token, task.id, 'todo');

    expect(unblocked.status).toBe('in-progress');
  });

  it('unblocks a task born blocked to todo', async () => {
    const app = getApp().app;
    const member = await registerUser(app);
    const task = await createOwnedTask(app, member, { status: 'blocked' });

    const unblocked = await advance(member.token, task.id, 'todo');

    expect(unblocked.status).toBe('todo');
  });

  it('treats done as terminal', async () => {
    const app = getApp().app;
    const member = await registerUser(app);
    const task = await createOwnedTask(app, member);
    await advance(member.token, task.id, 'in-progress');
    await advance(member.token, task.id, 'done');

    for (const target of ['blocked', 'in-progress', 'todo']) {
      const response = await patchTask(app, member.token, task.id, { status: target });
      expect(response.statusCode).toBe(400);
      expect(response.json().code).toBe('validation_error');
    }
  });

  it('treats the same status as a no-op success', async () => {
    const app = getApp().app;
    const member = await registerUser(app);
    const task = await createOwnedTask(app, member);

    const response = await patchTask(app, member.token, task.id, { status: 'todo' });

    expect(response.statusCode).toBe(200);
    expect(response.json().status).toBe('todo');
  });
});

describe('PATCH /api/v1/tasks/{id}: validation and ownership edges', () => {
  const getApp = useTestApp({ seedRoles: true });

  it.each(['2026-12-31', '2026-12-31T10:30:00'])(
    'rejects a non-instant due date %s with 422',
    async (dueDate) => {
      const app = getApp().app;
      const member = await registerUser(app);
      const task = await createOwnedTask(app, member);

      const response = await patchTask(app, member.token, task.id, { dueDate });

      expect(response.statusCode).toBe(422);
      expect(response.json().code).toBe('validation_error');
    },
  );

  it.each([
    ['title', null],
    ['status', null],
    ['priority', 'urgent'],
    ['status', 'TODO'],
  ])('rejects an invalid or null %s with 422', async (field, value) => {
    const app = getApp().app;
    const member = await registerUser(app);
    const task = await createOwnedTask(app, member);

    const response = await patchTask(app, member.token, task.id, { [field]: value });

    expect(response.statusCode).toBe(422);
    expect(response.json().code).toBe('validation_error');
  });

  it('rejects an unknown assignee with 400 validation_error', async () => {
    const app = getApp().app;
    const member = await registerUser(app);
    const task = await createOwnedTask(app, member);

    const response = await patchTask(app, member.token, task.id, { assigneeId: UNKNOWN_ID });

    expect(response.statusCode).toBe(400);
    const body = response.json();
    expect(body.code).toBe('validation_error');
    expect(body.detail).toBe(ASSIGNEE_NOT_FOUND_DETAIL);
  });

  it('rejects a Deleted assignee with 400 validation_error', async () => {
    const app = getApp().app;
    const member = await registerUser(app);
    const task = await createOwnedTask(app, member);
    const deletedId = await createDeletedUser(getApp().db);

    const response = await patchTask(app, member.token, task.id, { assigneeId: deletedId });

    expect(response.statusCode).toBe(400);
    expect(response.json().code).toBe('validation_error');
  });

  it('returns 404 not_found for an unknown task', async () => {
    const app = getApp().app;
    const member = await registerUser(app);

    const response = await patchTask(app, member.token, UNKNOWN_ID, { title: 'Nothing' });

    expect(response.statusCode).toBe(404);
    const body = response.json();
    expect(body.code).toBe('not_found');
    expect(body.detail).toBe(NOT_FOUND_DETAIL);
    await assertContractResponse('updateTask', 404, body);
  });

  it('returns 401 unauthorized without a token', async () => {
    const response = await api(getApp().app).patch(`${TASKS_URL}/some-id`, {
      payload: { title: 'No auth' },
    });

    expect(response.statusCode).toBe(401);
    expect(response.json().code).toBe('unauthorized');
  });

  it('does not let a Member acquire another task by assigning themselves', async () => {
    const app = getApp().app;
    const assignee = await registerUser(app, { email: 'assignee@example.com' });
    const other = await registerUser(app, { email: 'other@example.com' });
    const task = await createOwnedTask(app, assignee);

    const response = await patchTask(app, other.token, task.id, {
      assigneeId: other.userId,
    });

    expect(response.statusCode).toBe(403);
    expect(response.json().code).toBe('forbidden');
  });

  it('checks ownership before the assignee existence rule', async () => {
    const app = getApp().app;
    const assignee = await registerUser(app, { email: 'assignee@example.com' });
    const other = await registerUser(app, { email: 'other@example.com' });
    const task = await createOwnedTask(app, assignee);

    const response = await patchTask(app, other.token, task.id, {
      assigneeId: UNKNOWN_ID,
    });

    expect(response.statusCode).toBe(403);
    expect(response.json().code).toBe('forbidden');
  });

  it('parses the body before checking ownership', async () => {
    const app = getApp().app;
    const assignee = await registerUser(app, { email: 'assignee@example.com' });
    const other = await registerUser(app, { email: 'other@example.com' });
    const task = await createOwnedTask(app, assignee);

    const response = await patchTask(app, other.token, task.id, {
      dueDate: '2026-12-31',
    });

    expect(response.statusCode).toBe(422);
    expect(response.json().code).toBe('validation_error');
  });

  it('lets an owner reassign their task, after which they can no longer mutate it', async () => {
    const app = getApp().app;
    const owner = await registerUser(app, { email: 'owner@example.com' });
    const newAssignee = await registerUser(app, { email: 'new@example.com' });
    const task = await createOwnedTask(app, owner);

    const reassigned = await patchTask(app, owner.token, task.id, {
      assigneeId: newAssignee.userId,
    });
    expect(reassigned.statusCode).toBe(200);
    expect(reassigned.json().assigneeId).toBe(newAssignee.userId);

    const afterwards = await patchTask(app, owner.token, task.id, { title: 'Too late' });
    expect(afterwards.statusCode).toBe(403);

    const byNewAssignee = await patchTask(app, newAssignee.token, task.id, {
      title: 'Now mine',
    });
    expect(byNewAssignee.statusCode).toBe(200);
  });

  it('allows only an Administrator to mutate an unassigned task', async () => {
    const app = getApp().app;
    const creator = await registerUser(app);
    const created = await createTask(app, creator.token, { title: 'Unowned' });
    expect(created.statusCode).toBe(201);
    const task = created.json() as TaskBody;
    expect(task.assigneeId).toBeNull();

    const asMember = await patchTask(app, creator.token, task.id, { title: 'Mine?' });
    expect(asMember.statusCode).toBe(403);

    const admin = await adminSession(app, getApp().db);
    const asAdmin = await patchTask(app, admin.token, task.id, { title: 'Admin edit' });
    expect(asAdmin.statusCode).toBe(200);
  });
});

describe('DELETE /api/v1/tasks/{id}', () => {
  const getApp = useTestApp({ seedRoles: true });

  it('soft-deletes the task so reads, updates, and repeats report 404', async () => {
    const app = getApp().app;
    const member = await registerUser(app);
    const task = await createOwnedTask(app, member);

    const response = await deleteTask(app, member.token, task.id);

    expect(response.statusCode).toBe(204);
    expect(response.body).toBe('');

    const fetched = await api(app).get(`${TASKS_URL}/${task.id}`, {
      headers: auth(member.token),
    });
    const patched = await patchTask(app, member.token, task.id, { title: 'Nope' });
    const repeat = await deleteTask(app, member.token, task.id);
    const listed = await api(app).get(TASKS_URL, { headers: auth(member.token) });

    for (const after of [fetched, patched, repeat]) {
      expect(after.statusCode).toBe(404);
      expect(after.json().code).toBe('not_found');
    }
    // A Deleted Task disappears from reads and lists, including the total.
    expect(listed.statusCode).toBe(200);
    expect(listed.headers['x-total-count']).toBe('0');
    expect(listed.json()).toEqual([]);
  });

  it('forbids another Member from deleting the task', async () => {
    const app = getApp().app;
    const assignee = await registerUser(app, { email: 'assignee@example.com' });
    const other = await registerUser(app, { email: 'other@example.com' });
    const task = await createOwnedTask(app, assignee);

    const response = await deleteTask(app, other.token, task.id);

    expect(response.statusCode).toBe(403);
    const body = response.json();
    expect(body.code).toBe('forbidden');
    await assertContractResponse('deleteTask', 403, body);

    // The forbidden delete must not have changed anything.
    const stillThere = await api(app).get(`${TASKS_URL}/${task.id}`, {
      headers: auth(assignee.token),
    });
    expect(stillThere.statusCode).toBe(200);
  });

  it('lets an Administrator delete any task', async () => {
    const app = getApp().app;
    const member = await registerUser(app);
    const task = await createOwnedTask(app, member);
    const admin = await adminSession(app, getApp().db);

    const response = await deleteTask(app, admin.token, task.id);

    expect(response.statusCode).toBe(204);
  });

  it('returns 404 for an unknown task', async () => {
    const app = getApp().app;
    const member = await registerUser(app);

    const response = await deleteTask(app, member.token, UNKNOWN_ID);

    expect(response.statusCode).toBe(404);
    const body = response.json();
    expect(body.code).toBe('not_found');
    await assertContractResponse('deleteTask', 404, body);
  });

  it('returns 401 unauthorized without a token', async () => {
    const response = await api(getApp().app).delete(`${TASKS_URL}/some-id`);

    expect(response.statusCode).toBe(401);
    expect(response.json().code).toBe('unauthorized');
  });

  it('treats an already Deleted task as absent for get, patch, and delete', async () => {
    const app = getApp().app;
    const member = await registerUser(app);
    const deletedId = await seedDeletedTask(getApp().db, {
      title: 'Gone',
      assigneeId: member.userId,
    });

    const fetched = await api(app).get(`${TASKS_URL}/${deletedId}`, {
      headers: auth(member.token),
    });
    const patched = await patchTask(app, member.token, deletedId, { title: 'Nope' });
    const deletedAgain = await deleteTask(app, member.token, deletedId);

    for (const response of [fetched, patched, deletedAgain]) {
      expect(response.statusCode).toBe(404);
      expect(response.json().code).toBe('not_found');
    }
  });
});
