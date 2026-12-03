import { randomUUID } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import type { AppInstance } from '../../src/app.js';
import type { DbClient } from '../../src/db/client.js';
import { tasks } from '../../src/db/schema/index.js';
import { assertContractResponse } from '../support/contract.js';
import { auth, createDeletedUser, PASSWORD } from '../support/auth.js';
import { api } from '../support/request.js';
import { useTestApp } from '../support/app.js';

const TASKS_URL = '/api/v1/tasks';

interface RegisteredUser {
  token: string;
  userId: string;
}

/** Register a Member through HTTP and return its token and id. */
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
  return api(app).post(TASKS_URL, { headers: auth(token), payload });
}

interface SeedTaskOptions {
  title: string;
  id?: string;
  status?: 'todo' | 'in-progress' | 'done' | 'blocked';
  priority?: 'low' | 'medium' | 'high' | null;
  assigneeId?: string | null;
  dueDate?: Date | null;
  deletedAt?: Date | null;
}

/**
 * Insert a Task directly. `done` and Deleted Tasks have no HTTP birth path, so
 * seeding is the only way to exercise them.
 */
async function seedTask(db: DbClient, options: SeedTaskOptions): Promise<string> {
  const id = options.id ?? randomUUID();
  const now = new Date();
  await db.orm.insert(tasks).values({
    id,
    title: options.title,
    status: options.status ?? 'todo',
    priority: options.priority ?? null,
    assigneeId: options.assigneeId ?? null,
    dueDate: options.dueDate ?? null,
    previousStatus: null,
    createdAt: now,
    updatedAt: now,
    deletedAt: options.deletedAt ?? null,
  });
  return id;
}

/** Soft-delete a User directly (the HTTP delete path ships in a later ticket). */
async function softDeleteUser(db: DbClient, userId: string): Promise<void> {
  await db.pool.query('UPDATE users SET deleted_at = now() WHERE id = $1', [userId]);
}

function titles(response: { json(): Array<{ title: string }> }): string[] {
  return response.json().map((task) => task.title);
}

describe('GET /api/v1/tasks', () => {
  const getApp = useTestApp({ seedRoles: true });

  it('returns 401 unauthorized without a token', async () => {
    const response = await api(getApp().app).get(TASKS_URL);

    expect(response.statusCode).toBe(401);
    expect(response.json().code).toBe('unauthorized');
  });

  it('returns all tasks with the total count and conforms to the contract', async () => {
    const app = getApp().app;
    const { token } = await registerUser(app);
    for (const title of ['First', 'Second', 'Third']) {
      const created = await createTask(app, token, { title });
      expect(created.statusCode).toBe(201);
    }

    const response = await api(app).get(TASKS_URL, { headers: auth(token) });

    expect(response.statusCode).toBe(200);
    expect(response.headers['x-total-count']).toBe('3');
    expect(new Set(titles(response))).toEqual(new Set(['First', 'Second', 'Third']));
    await assertContractResponse('listTasks', 200, response.json());
  });

  it('excludes Deleted tasks from the list and the total count', async () => {
    const app = getApp().app;
    const { token } = await registerUser(app);
    await seedTask(getApp().db, { title: 'Live' });
    await seedTask(getApp().db, { title: 'Gone', deletedAt: new Date() });

    const response = await api(app).get(TASKS_URL, { headers: auth(token) });

    expect(response.statusCode).toBe(200);
    expect(response.headers['x-total-count']).toBe('1');
    expect(titles(response)).toEqual(['Live']);
  });

  it('rejects a Deleted assignee filter with 400 validation_error', async () => {
    const { token } = await registerUser(getApp().app);
    const deletedId = await createDeletedUser(getApp().db);

    const response = await api(getApp().app).get(`${TASKS_URL}?assigneeId=${deletedId}`, {
      headers: auth(token),
    });

    expect(response.statusCode).toBe(400);
    expect(response.json().code).toBe('validation_error');
  });

  it('filters q case-insensitively on the title only', async () => {
    const app = getApp().app;
    const { token } = await registerUser(app);
    for (const title of ['Write tests', 'Ship feature', 'Ship tests']) {
      await createTask(app, token, { title });
    }

    const response = await api(app).get(`${TASKS_URL}?q=ship`, { headers: auth(token) });

    expect(response.statusCode).toBe(200);
    expect(response.headers['x-total-count']).toBe('2');
    expect(new Set(titles(response))).toEqual(new Set(['Ship feature', 'Ship tests']));
  });

  it('escapes LIKE wildcards in q', async () => {
    const app = getApp().app;
    const { token } = await registerUser(app);
    for (const title of ['50% off', '50 back']) {
      await createTask(app, token, { title });
    }

    const response = await api(app).get(`${TASKS_URL}?q=50%25`, { headers: auth(token) });

    expect(response.statusCode).toBe(200);
    expect(titles(response)).toEqual(['50% off']);
  });

  it('filters by status', async () => {
    const app = getApp().app;
    const { token } = await registerUser(app);
    await createTask(app, token, { title: 'Todo task' });
    await createTask(app, token, { title: 'Doing task', status: 'in-progress' });

    const response = await api(app).get(`${TASKS_URL}?status=in-progress`, {
      headers: auth(token),
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers['x-total-count']).toBe('1');
    expect(titles(response)).toEqual(['Doing task']);
  });

  it('filters by multiple statuses with OR semantics', async () => {
    const app = getApp().app;
    const { token } = await registerUser(app);
    await createTask(app, token, { title: 'Todo task' });
    await createTask(app, token, { title: 'Doing task', status: 'in-progress' });
    await createTask(app, token, { title: 'Blocked task', status: 'blocked' });

    const response = await api(app).get(`${TASKS_URL}?status=todo&status=in-progress`, {
      headers: auth(token),
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers['x-total-count']).toBe('2');
    expect(new Set(titles(response))).toEqual(new Set(['Todo task', 'Doing task']));
  });

  it('filters by priority', async () => {
    const app = getApp().app;
    const { token } = await registerUser(app);
    await createTask(app, token, { title: 'Urgent', priority: 'high' });
    await createTask(app, token, { title: 'Relaxed', priority: 'low' });

    const response = await api(app).get(`${TASKS_URL}?priority=high`, { headers: auth(token) });

    expect(response.statusCode).toBe(200);
    expect(response.headers['x-total-count']).toBe('1');
    expect(titles(response)).toEqual(['Urgent']);
  });

  it('filters by multiple priorities with OR semantics', async () => {
    const app = getApp().app;
    const { token } = await registerUser(app);
    await createTask(app, token, { title: 'Urgent', priority: 'high' });
    await createTask(app, token, { title: 'Calm', priority: 'low' });
    await createTask(app, token, { title: 'Medium', priority: 'medium' });

    const response = await api(app).get(`${TASKS_URL}?priority=high&priority=medium`, {
      headers: auth(token),
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers['x-total-count']).toBe('2');
    expect(new Set(titles(response))).toEqual(new Set(['Urgent', 'Medium']));
  });

  it('filters by assignee and by the literal unassigned', async () => {
    const app = getApp().app;
    const { token, userId: creatorId } = await registerUser(app);
    const { userId: assigneeId } = await registerUser(app, {
      email: 'assignee@example.com',
      name: 'Assignee',
    });
    await createTask(app, token, { title: 'Assigned', assigneeId });
    await createTask(app, token, { title: 'Mine', assigneeId: creatorId });
    await createTask(app, token, { title: 'Free' });

    const assigned = await api(app).get(`${TASKS_URL}?assigneeId=${assigneeId}`, {
      headers: auth(token),
    });
    const unassigned = await api(app).get(`${TASKS_URL}?assigneeId=unassigned`, {
      headers: auth(token),
    });

    expect(assigned.statusCode).toBe(200);
    expect(titles(assigned)).toEqual(['Assigned']);
    expect(unassigned.statusCode).toBe(200);
    expect(titles(unassigned)).toEqual(['Free']);
  });

  it('combines multiple assignees with unassigned', async () => {
    const app = getApp().app;
    const { token, userId: creatorId } = await registerUser(app);
    const { userId: assigneeId } = await registerUser(app, {
      email: 'assignee@example.com',
      name: 'Assignee',
    });
    await createTask(app, token, { title: 'Assigned', assigneeId });
    await createTask(app, token, { title: 'Mine', assigneeId: creatorId });
    await createTask(app, token, { title: 'Free' });

    const response = await api(app).get(
      `${TASKS_URL}?assigneeId=${assigneeId}&assigneeId=unassigned`,
      { headers: auth(token) },
    );

    expect(response.statusCode).toBe(200);
    expect(response.headers['x-total-count']).toBe('2');
    expect(new Set(titles(response))).toEqual(new Set(['Assigned', 'Free']));
  });

  it('rejects an unknown assignee filter with 400 validation_error', async () => {
    const app = getApp().app;
    const { token } = await registerUser(app);
    await createTask(app, token, { title: 'A task' });

    const response = await api(app).get(
      `${TASKS_URL}?assigneeId=00000000-0000-0000-0000-000000000000`,
      { headers: auth(token) },
    );

    expect(response.statusCode).toBe(400);
    expect(response.json().code).toBe('validation_error');
    expect(response.json().detail).toBe('No user exists with the given assigneeId.');
  });

  it('combines filters with AND', async () => {
    const app = getApp().app;
    const { token } = await registerUser(app);
    await createTask(app, token, {
      title: 'Match A',
      status: 'in-progress',
      priority: 'high',
    });
    await createTask(app, token, {
      title: 'Match B',
      status: 'in-progress',
      priority: 'high',
    });
    await createTask(app, token, { title: 'Wrong status', priority: 'high' });
    await createTask(app, token, {
      title: 'Wrong priority',
      status: 'in-progress',
      priority: 'low',
    });

    const response = await api(app).get(`${TASKS_URL}?status=in-progress&priority=high`, {
      headers: auth(token),
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers['x-total-count']).toBe('2');
    expect(new Set(titles(response))).toEqual(new Set(['Match A', 'Match B']));
  });

  it('ignores empty filter repeats', async () => {
    const app = getApp().app;
    const { token } = await registerUser(app);
    await createTask(app, token, { title: 'Todo task' });
    await createTask(app, token, { title: 'Urgent', priority: 'high' });
    await createTask(app, token, { title: 'Free' });

    const response = await api(app).get(`${TASKS_URL}?status=&priority=&assigneeId=`, {
      headers: auth(token),
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers['x-total-count']).toBe('3');
  });

  it('filters by an inclusive due-date range', async () => {
    const app = getApp().app;
    const { token } = await registerUser(app);
    await createTask(app, token, { title: 'Early', dueDate: '2026-01-01T09:00:00+00:00' });
    await createTask(app, token, { title: 'Mid', dueDate: '2026-06-15T12:00:00+00:00' });
    await createTask(app, token, { title: 'Late', dueDate: '2026-12-31T23:59:59+00:00' });
    await createTask(app, token, { title: 'No date' });

    const response = await api(app).get(
      `${TASKS_URL}?dueDate_gte=2026-06-15T12:00:00%2B00:00&dueDate_lte=2026-12-31T23:59:59%2B00:00`,
      { headers: auth(token) },
    );

    expect(response.statusCode).toBe(200);
    expect(response.headers['x-total-count']).toBe('2');
    expect(new Set(titles(response))).toEqual(new Set(['Mid', 'Late']));
  });

  it.each(['dueDate_gte', 'dueDate_lte'])(
    'rejects a date-only %s bound with 422 validation_error',
    async (field) => {
      const app = getApp().app;
      const { token } = await registerUser(app);

      const response = await api(app).get(`${TASKS_URL}?${field}=2026-06-15`, {
        headers: auth(token),
      });

      expect(response.statusCode).toBe(422);
      expect(response.json().code).toBe('validation_error');
    },
  );

  it.each(['dueDate_gte', 'dueDate_lte'])(
    'rejects an offset-less %s bound with 422 validation_error',
    async (field) => {
      const app = getApp().app;
      const { token } = await registerUser(app);

      const response = await api(app).get(`${TASKS_URL}?${field}=2026-06-15T12:00:00`, {
        headers: auth(token),
      });

      expect(response.statusCode).toBe(422);
      expect(response.json().code).toBe('validation_error');
    },
  );

  it('paginates with _start and _end and counts before pagination', async () => {
    const app = getApp().app;
    const { token } = await registerUser(app);
    for (const title of ['A', 'B', 'C', 'D']) {
      await createTask(app, token, { title });
    }

    const response = await api(app).get(`${TASKS_URL}?_start=1&_end=3`, {
      headers: auth(token),
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers['x-total-count']).toBe('4');
    expect(titles(response)).toEqual(['B', 'C']);
  });

  it('sorts by title descending', async () => {
    const app = getApp().app;
    const { token } = await registerUser(app);
    for (const title of ['Beta', 'Alpha', 'Gamma']) {
      await createTask(app, token, { title });
    }

    const response = await api(app).get(`${TASKS_URL}?_sort=title&_order=desc`, {
      headers: auth(token),
    });

    expect(titles(response)).toEqual(['Gamma', 'Beta', 'Alpha']);
  });

  it('breaks sort ties by id ascending in both directions', async () => {
    const db = getApp().db;
    const { token } = await registerUser(getApp().app);
    await seedTask(db, { id: 'task_b', title: 'Same' });
    await seedTask(db, { id: 'task_a', title: 'Same' });

    const ascending = await api(getApp().app).get(`${TASKS_URL}?_sort=title`, {
      headers: auth(token),
    });
    const descending = await api(getApp().app).get(`${TASKS_URL}?_sort=title&_order=desc`, {
      headers: auth(token),
    });

    expect(ascending.json().map((task: { id: string }) => task.id)).toEqual(['task_a', 'task_b']);
    expect(descending.json().map((task: { id: string }) => task.id)).toEqual(['task_a', 'task_b']);
  });

  it('sorts by status in declared order', async () => {
    const db = getApp().db;
    const { token } = await registerUser(getApp().app);
    for (const [title, status] of [
      ['Blocked', 'blocked'],
      ['Done', 'done'],
      ['In progress', 'in-progress'],
      ['Todo', 'todo'],
    ] as const) {
      await seedTask(db, { title, status });
    }

    const response = await api(getApp().app).get(`${TASKS_URL}?_sort=status`, {
      headers: auth(token),
    });

    expect(response.json().map((task: { status: string }) => task.status)).toEqual([
      'todo',
      'in-progress',
      'done',
      'blocked',
    ]);
  });

  it('sorts by priority in declared order with null last', async () => {
    const db = getApp().db;
    const { token } = await registerUser(getApp().app);
    for (const [title, priority] of [
      ['High', 'high'],
      ['Low', 'low'],
      ['Medium', 'medium'],
      ['None', null],
    ] as const) {
      await seedTask(db, { title, priority });
    }

    const response = await api(getApp().app).get(`${TASKS_URL}?_sort=priority`, {
      headers: auth(token),
    });

    expect(titles(response)).toEqual(['Low', 'Medium', 'High', 'None']);
  });

  it('sorts by due date ascending', async () => {
    const db = getApp().db;
    const { token } = await registerUser(getApp().app);
    for (const [title, due] of [
      ['Third', new Date(Date.UTC(2026, 11, 31))],
      ['First', new Date(Date.UTC(2026, 0, 1))],
      ['Second', new Date(Date.UTC(2026, 5, 1))],
    ] as const) {
      await seedTask(db, { title, dueDate: due });
    }

    const response = await api(getApp().app).get(`${TASKS_URL}?_sort=dueDate`, {
      headers: auth(token),
    });

    expect(titles(response)).toEqual(['First', 'Second', 'Third']);
  });

  it('sorts due dates with nulls last in both directions', async () => {
    const db = getApp().db;
    const { token } = await registerUser(getApp().app);
    for (const [title, due] of [
      ['Undated', null],
      ['Later', new Date(Date.UTC(2026, 11, 31))],
      ['Earlier', new Date(Date.UTC(2026, 0, 1))],
    ] as const) {
      await seedTask(db, { title, dueDate: due });
    }

    const ascending = await api(getApp().app).get(`${TASKS_URL}?_sort=dueDate`, {
      headers: auth(token),
    });
    const descending = await api(getApp().app).get(`${TASKS_URL}?_sort=dueDate&_order=desc`, {
      headers: auth(token),
    });

    expect(titles(ascending)).toEqual(['Earlier', 'Later', 'Undated']);
    expect(titles(descending)).toEqual(['Later', 'Earlier', 'Undated']);
  });

  it('combines filters with pagination', async () => {
    const app = getApp().app;
    const { token } = await registerUser(app);
    for (const title of ['Ship A', 'Ship B', 'Ship C', 'Write tests']) {
      await createTask(app, token, { title });
    }

    const response = await api(app).get(`${TASKS_URL}?q=ship&_start=0&_end=2`, {
      headers: auth(token),
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers['x-total-count']).toBe('3');
    expect(new Set(titles(response))).toEqual(new Set(['Ship A', 'Ship B']));
  });

  it('rejects an unknown sort field with 400 validation_error', async () => {
    const { token } = await registerUser(getApp().app);

    const response = await api(getApp().app).get(`${TASKS_URL}?_sort=bogus`, {
      headers: auth(token),
    });

    expect(response.statusCode).toBe(400);
    expect(response.json().code).toBe('validation_error');
    expect(response.json().detail).toBe('Unknown sort field.');
  });

  it('rejects an invalid order with 422 validation_error', async () => {
    const { token } = await registerUser(getApp().app);

    const response = await api(getApp().app).get(`${TASKS_URL}?_order=sideways`, {
      headers: auth(token),
    });

    expect(response.statusCode).toBe(422);
    expect(response.json().code).toBe('validation_error');
  });

  it('rejects an invalid status with 422 validation_error', async () => {
    const { token } = await registerUser(getApp().app);

    const response = await api(getApp().app).get(`${TASKS_URL}?status=bogus`, {
      headers: auth(token),
    });

    expect(response.statusCode).toBe(422);
    expect(response.json().code).toBe('validation_error');
    expect(response.json().detail).toBe('Invalid status value: bogus.');
  });

  it('rejects an invalid priority with 422 validation_error', async () => {
    const { token } = await registerUser(getApp().app);

    const response = await api(getApp().app).get(`${TASKS_URL}?priority=urgent`, {
      headers: auth(token),
    });

    expect(response.statusCode).toBe(422);
    expect(response.json().code).toBe('validation_error');
    expect(response.json().detail).toBe('Invalid priority value: urgent.');
  });

  it('rejects an assignee that was soft-deleted after assignment', async () => {
    const app = getApp().app;
    const { token } = await registerUser(app);
    const { userId: assigneeId } = await registerUser(app, {
      email: 'assignee@example.com',
      name: 'Assignee',
    });
    await createTask(app, token, { title: 'Assigned', assigneeId });

    // The HTTP user-delete endpoint arrives in a later ticket; soft-delete the
    // row directly to reach the same observable state.
    await softDeleteUser(getApp().db, assigneeId);

    const response = await api(app).get(`${TASKS_URL}?assigneeId=${assigneeId}`, {
      headers: auth(token),
    });

    expect(response.statusCode).toBe(400);
    expect(response.json().code).toBe('validation_error');
  });
});
