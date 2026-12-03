import { randomUUID } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import type { AppInstance } from '../../src/app.js';
import type { DbClient } from '../../src/db/client.js';
import { tasks } from '../../src/db/schema/index.js';
import { liveEventBus, TASKS_CHANNEL, type LiveEvent } from '../../src/modules/events/bus.js';
import {
  adminToken,
  auth,
  createAdmin,
  createDeletedUser,
  memberToken,
  PASSWORD,
} from '../support/auth.js';
import { assertContractResponse } from '../support/contract.js';
import { api } from '../support/request.js';
import { useTestApp } from '../support/app.js';

const IMPORT_URL = '/api/v1/tasks/import';
const MAX_BODY_BYTES = 5 * 1024 * 1024;

interface TaskBody {
  id: string;
  title: string;
  status: string;
  description: string | null;
  priority: string | null;
  assigneeId: string | null;
  dueDate: string | null;
  createdAt: string;
  updatedAt: string;
  createdBy: string | null;
  updatedBy: string | null;
}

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

/** Seed an Administrator directly, log in, and return its token and id. */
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

async function importRows(
  app: AppInstance,
  token: string,
  dryRun: boolean,
  rows: Array<Record<string, unknown>>,
) {
  return api(app).post(IMPORT_URL, {
    headers: auth(token),
    payload: { dryRun, rows },
  });
}

async function createTask(
  app: AppInstance,
  token: string,
  payload: Record<string, unknown> = {},
): Promise<TaskBody> {
  const response = await api(app).post('/api/v1/tasks', {
    headers: auth(token),
    payload: { title: 'A task', ...payload },
  });
  expect(response.statusCode).toBe(201);
  return response.json() as TaskBody;
}

async function patchTask(
  app: AppInstance,
  token: string,
  id: string,
  payload: Record<string, unknown>,
): Promise<TaskBody> {
  const response = await api(app).patch(`/api/v1/tasks/${id}`, {
    headers: auth(token),
    payload,
  });
  expect(response.statusCode).toBe(200);
  return response.json() as TaskBody;
}

async function getTask(app: AppInstance, token: string, id: string): Promise<TaskBody> {
  const response = await api(app).get(`/api/v1/tasks/${id}`, { headers: auth(token) });
  expect(response.statusCode).toBe(200);
  return response.json() as TaskBody;
}

interface SeedTaskOptions {
  id?: string;
  title?: string;
  description?: string | null;
  status?: 'todo' | 'in-progress' | 'done' | 'blocked';
  previousStatus?: string | null;
  priority?: 'low' | 'medium' | 'high' | null;
  assigneeId?: string | null;
  dueDate?: Date | null;
  deletedAt?: Date | null;
}

/** Insert a Task directly; `done`/`blocked` and Deleted rows have no HTTP birth path. */
async function seedTask(db: DbClient, options: SeedTaskOptions = {}): Promise<string> {
  const id = options.id ?? randomUUID();
  const now = new Date();
  await db.orm.insert(tasks).values({
    id,
    title: options.title ?? 'Seeded',
    description: options.description ?? null,
    status: options.status ?? 'todo',
    previousStatus: options.previousStatus ?? null,
    priority: options.priority ?? null,
    assigneeId: options.assigneeId ?? null,
    dueDate: options.dueDate ?? null,
    createdAt: now,
    updatedAt: now,
    deletedAt: options.deletedAt ?? null,
  });
  return id;
}

function subscribe(): { queue: ReturnType<typeof liveEventBus.subscribe>; close: () => void } {
  const queue = liveEventBus.subscribe(TASKS_CHANNEL);
  return { queue, close: () => liveEventBus.unsubscribe(TASKS_CHANNEL, queue) };
}

function eventIds(event: LiveEvent | undefined): string[] {
  return event === undefined ? [] : [...event.ids];
}

describe('POST /api/v1/tasks/import', () => {
  const getApp = useTestApp({ seedRoles: true });

  it('requires authentication with 401 unauthorized', async () => {
    const response = await api(getApp().app).post(IMPORT_URL, {
      payload: { dryRun: true, rows: [] },
    });

    expect(response.statusCode).toBe(401);
    expect(response.json().code).toBe('unauthorized');
  });

  it('forbids a member with 403 forbidden', async () => {
    const { app } = getApp();
    const token = await memberToken(app);

    const response = await importRows(app, token, true, []);

    expect(response.statusCode).toBe(403);
    expect(response.json().code).toBe('forbidden');
  });

  it('treats empty rows as a preview and apply no-op', async () => {
    const { app, db } = getApp();
    const token = await adminToken(app, db);

    const preview = await importRows(app, token, true, []);
    const applied = await importRows(app, token, false, []);

    expect(preview.statusCode).toBe(200);
    expect(preview.json()).toEqual({
      plan: [],
      summary: { create: 0, update: 0, invalid: 0 },
    });
    expect(applied.statusCode).toBe(200);
    expect(applied.json()).toEqual({
      results: [],
      summary: { created: 0, updated: 0, failed: 0 },
    });
  });

  it('classifies a dry run without writing or publishing anything', async () => {
    const { app, db } = getApp();
    const token = await adminToken(app, db);
    const existing = await createTask(app, token, { title: 'Existing' });
    const rows = [
      { line: 1, title: 'New task' },
      { line: 2, id: existing.id, title: 'Renamed' },
      { line: 3, id: 'missing-id', title: 'Nope' },
      { line: 4, title: '   ' },
    ];

    const subscription = subscribe();
    try {
      const response = await importRows(app, token, true, rows);
      expect(subscription.queue.tryNext()).toBeUndefined();

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({
        plan: [
          { line: 1, action: 'create' },
          { line: 2, action: 'update', id: existing.id },
          { line: 3, action: 'invalid', reason: 'not_found' },
          { line: 4, action: 'invalid', reason: 'invalid_title' },
        ],
        summary: { create: 1, update: 1, invalid: 2 },
      });
      await assertContractResponse('importTasks', 200, response.json());
      expect((await getTask(app, token, existing.id)).title).toBe('Existing');

      const listing = await api(app).get('/api/v1/tasks', { headers: auth(token) });
      expect(listing.headers['x-total-count']).toBe('1');
    } finally {
      subscription.close();
    }
  });

  it('makes preview and apply agree row for row', async () => {
    const { app, db } = getApp();
    const admin = await adminSession(app, db);
    const existing = await createTask(app, admin.token, { title: 'Existing' });
    const rows = [
      { line: 1, title: 'Created' },
      { line: 2, id: existing.id, title: 'Updated' },
      { line: 3, id: 'missing-id', title: 'Bad id' },
      { line: 4, title: '', status: 'bogus' },
    ];

    const preview = (await importRows(app, admin.token, true, rows)).json();
    const applied = (await importRows(app, admin.token, false, rows)).json();

    const actionToStatus: Record<string, string> = {
      create: 'created',
      update: 'updated',
      invalid: 'failed',
    };
    expect(
      applied.results.map((entry: { line: number; status: string }) => [entry.line, entry.status]),
    ).toEqual(
      preview.plan.map((entry: { line: number; action: string }) => [
        entry.line,
        actionToStatus[entry.action],
      ]),
    );
    for (const [index, planned] of preview.plan.entries()) {
      if (planned.action === 'invalid') {
        expect(applied.results[index].reason).toBe(planned.reason);
      }
    }
    expect(preview.summary).toEqual({
      create: applied.summary.created,
      update: applied.summary.updated,
      invalid: applied.summary.failed,
    });
  });

  it('applies creates, updates, and failures with audit and live events', async () => {
    const { app, db } = getApp();
    const member = await registerUser(app);
    const existing = await createTask(app, member.token, { title: 'Before' });
    const admin = await adminSession(app, db);
    const rows = [
      {
        line: 1,
        title: 'Brand new',
        createdBy: 'impostor',
        createdAt: '2000-01-01T00:00:00Z',
      },
      { line: 2, id: existing.id, title: 'After', priority: 'high' },
      { line: 3, id: 'missing-id', title: 'Nope' },
    ];

    const subscription = subscribe();
    let createdEvent: LiveEvent | undefined;
    let updatedEvent: LiveEvent | undefined;
    try {
      const response = await importRows(app, admin.token, false, rows);
      expect(response.statusCode).toBe(200);
      const body = response.json();
      createdEvent = subscription.queue.tryNext();
      updatedEvent = subscription.queue.tryNext();
      expect(subscription.queue.tryNext()).toBeUndefined();

      expect(body.summary).toEqual({ created: 1, updated: 1, failed: 1 });
      expect(body.results).toHaveLength(3);
      expect(body.results[0].line).toBe(1);
      expect(body.results[0].status).toBe('created');
      const newId = body.results[0].id as string;
      expect(typeof newId).toBe('string');
      expect(newId.length).toBeGreaterThan(0);
      expect(body.results[1]).toEqual({ line: 2, status: 'updated', id: existing.id });
      expect(body.results[2]).toEqual({ line: 3, status: 'failed', reason: 'not_found' });
      await assertContractResponse('importTasks', 200, body);
    } finally {
      subscription.close();
    }

    // Derive the created/updated ids from the events published after commit.
    const createdIds = eventIds(createdEvent);
    const updatedIds = eventIds(updatedEvent);
    expect(createdEvent?.type).toBe('created');
    expect(createdIds).toHaveLength(1);
    expect(updatedEvent?.type).toBe('updated');
    expect(updatedIds).toEqual([existing.id]);

    const createdTask = await getTask(app, admin.token, createdIds[0] ?? '');
    expect(createdTask.title).toBe('Brand new');
    expect(createdTask.status).toBe('todo');
    expect(createdTask.createdBy).toBe(admin.userId);
    expect(createdTask.updatedBy).toBe(admin.userId);
    expect(new Date(createdTask.createdAt).getTime()).not.toBe(
      new Date('2000-01-01T00:00:00Z').getTime(),
    );

    const updatedTask = await getTask(app, admin.token, existing.id);
    expect(updatedTask.title).toBe('After');
    expect(updatedTask.priority).toBe('high');
    expect(updatedTask.createdBy).toBe(member.userId);
    expect(updatedTask.updatedBy).toBe(admin.userId);
    expect(new Date(updatedTask.updatedAt).getTime()).toBeGreaterThan(
      new Date(existing.updatedAt).getTime(),
    );
  });

  it('invalidates every occurrence of a duplicate id', async () => {
    const { app, db } = getApp();
    const admin = await adminSession(app, db);
    const existing = await createTask(app, admin.token, { title: 'Dup' });
    const rows = [
      { line: 1, id: existing.id, title: 'First' },
      { line: 2, id: `  ${existing.id}  `, title: 'Second' },
      { line: 3, title: 'Create me' },
    ];

    const response = await importRows(app, admin.token, false, rows);

    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.results[0]).toEqual({ line: 1, status: 'failed', reason: 'duplicate_id' });
    expect(body.results[1]).toEqual({ line: 2, status: 'failed', reason: 'duplicate_id' });
    expect(body.results[2].status).toBe('created');
    expect(body.summary).toEqual({ created: 1, updated: 0, failed: 2 });
    expect((await getTask(app, admin.token, existing.id)).title).toBe('Dup');
  });

  it('reports unknown and Deleted ids as not_found', async () => {
    const { app, db } = getApp();
    const admin = await adminSession(app, db);
    const deletedId = await seedTask(db, { title: 'Gone', deletedAt: new Date() });
    const rows = [
      { line: 1, id: '00000000-0000-0000-0000-000000000000', title: 'Unknown' },
      { line: 2, id: deletedId, title: 'Deleted' },
    ];

    const response = await importRows(app, admin.token, true, rows);

    expect(response.statusCode).toBe(200);
    expect(response.json().plan.map((entry: { reason: string }) => entry.reason)).toEqual([
      'not_found',
      'not_found',
    ]);
  });

  it('reports invalid_title for empty, whitespace, over-long, and missing titles', async () => {
    const { app, db } = getApp();
    const admin = await adminSession(app, db);
    const rows = [
      { line: 1, title: '' },
      { line: 2, title: '   ' },
      { line: 3, title: 'x'.repeat(256) },
      { line: 4 },
    ];

    const response = await importRows(app, admin.token, true, rows);

    expect(response.statusCode).toBe(200);
    expect(response.json().plan.map((entry: { reason: string }) => entry.reason)).toEqual([
      'invalid_title',
      'invalid_title',
      'invalid_title',
      'invalid_title',
    ]);
    expect(response.json().summary).toEqual({ create: 0, update: 0, invalid: 4 });
  });

  it('reports invalid_status for non-exact and empty update statuses', async () => {
    const { app, db } = getApp();
    const admin = await adminSession(app, db);
    const first = await createTask(app, admin.token, { title: 'First' });
    const second = await createTask(app, admin.token, { title: 'Second' });
    const rows = [
      { line: 1, title: 'Upper', status: 'TODO' },
      { line: 2, title: 'Unknown', status: 'nope' },
      { line: 3, id: first.id, status: '' },
      { line: 4, id: second.id, status: '   ' },
    ];

    const response = await importRows(app, admin.token, true, rows);

    expect(response.statusCode).toBe(200);
    expect(response.json().plan.map((entry: { reason: string }) => entry.reason)).toEqual([
      'invalid_status',
      'invalid_status',
      'invalid_status',
      'invalid_status',
    ]);
  });

  it('reports invalid_priority for non-exact values', async () => {
    const { app, db } = getApp();
    const admin = await adminSession(app, db);
    const rows = [
      { line: 1, title: 'Upper', priority: 'HIGH' },
      { line: 2, title: 'Unknown', priority: 'urgent' },
    ];

    const response = await importRows(app, admin.token, true, rows);

    expect(response.statusCode).toBe(200);
    expect(response.json().plan.map((entry: { reason: string }) => entry.reason)).toEqual([
      'invalid_priority',
      'invalid_priority',
    ]);
  });

  it('reports unknown_assignee for unknown and Deleted users', async () => {
    const { app, db } = getApp();
    const admin = await adminSession(app, db);
    await createDeletedUser(db, { email: 'deleted@example.com' });
    const rows = [
      { line: 1, title: 'Unknown', assignee: 'nobody@example.com' },
      { line: 2, title: 'Deleted', assignee: 'deleted@example.com' },
    ];

    const response = await importRows(app, admin.token, true, rows);

    expect(response.statusCode).toBe(200);
    expect(response.json().plan.map((entry: { reason: string }) => entry.reason)).toEqual([
      'unknown_assignee',
      'unknown_assignee',
    ]);
  });

  it.each(['2026-12-31', '2026-12-31T10:30:00', 'not-a-date'])(
    'reports invalid_due_date for %s',
    async (dueDate) => {
      const { app, db } = getApp();
      const admin = await adminSession(app, db);

      const response = await importRows(app, admin.token, true, [
        { line: 1, title: 'Task', dueDate },
      ]);

      expect(response.statusCode).toBe(200);
      expect(response.json().plan[0].reason).toBe('invalid_due_date');
    },
  );

  it('matches assignees by email case-insensitively and normalizes due dates to UTC', async () => {
    const { app, db } = getApp();
    const member = await registerUser(app);
    const admin = await adminSession(app, db);
    const rows = [
      {
        line: 1,
        title: 'Assigned',
        assignee: ' ADA@Example.COM ',
        dueDate: '2026-12-31T18:30:00+05:30',
      },
    ];

    const response = await importRows(app, admin.token, false, rows);

    expect(response.statusCode).toBe(200);
    const task = await getTask(app, admin.token, response.json().results[0].id);
    expect(task.assigneeId).toBe(member.userId);
    expect(task.dueDate).toBe('2026-12-31T13:00:00Z');
  });

  it('uses defaults for absent optional columns on create', async () => {
    const { app, db } = getApp();
    const admin = await adminSession(app, db);

    const response = await importRows(app, admin.token, false, [{ line: 1, title: 'Only title' }]);

    const task = await getTask(app, admin.token, response.json().results[0].id);
    expect(task).toMatchObject({
      title: 'Only title',
      status: 'todo',
      description: null,
      priority: null,
      assigneeId: null,
      dueDate: null,
    });
  });

  it('leaves absent columns unchanged on update', async () => {
    const { app, db } = getApp();
    const member = await registerUser(app);
    const admin = await adminSession(app, db);
    const existing = await createTask(app, member.token, {
      title: 'Original',
      description: 'Keep me',
      priority: 'high',
      assigneeId: member.userId,
      dueDate: '2026-01-01T00:00:00Z',
    });
    const other = await createTask(app, member.token, { title: 'Other' });
    const rows = [
      { line: 1, id: existing.id, title: 'Renamed' },
      { line: 2, id: other.id, priority: 'low' },
    ];

    const response = await importRows(app, admin.token, false, rows);

    expect(response.statusCode).toBe(200);
    expect(await getTask(app, admin.token, existing.id)).toMatchObject({
      title: 'Renamed',
      description: 'Keep me',
      priority: 'high',
      assigneeId: member.userId,
      dueDate: '2026-01-01T00:00:00Z',
      status: 'todo',
    });
    expect(await getTask(app, admin.token, other.id)).toMatchObject({
      title: 'Other',
      priority: 'low',
    });
  });

  it('clears optional fields present as empty cells', async () => {
    const { app, db } = getApp();
    const member = await registerUser(app);
    const admin = await adminSession(app, db);
    const existing = await createTask(app, member.token, {
      title: 'Task',
      description: 'Text',
      priority: 'high',
      assigneeId: member.userId,
      dueDate: '2026-01-01T00:00:00Z',
    });

    const response = await importRows(app, admin.token, false, [
      {
        line: 1,
        id: existing.id,
        description: '',
        priority: '',
        assignee: '',
        dueDate: '',
      },
    ]);

    expect(response.statusCode).toBe(200);
    expect(await getTask(app, admin.token, existing.id)).toMatchObject({
      title: 'Task',
      description: null,
      priority: null,
      assigneeId: null,
      dueDate: null,
      status: 'todo',
    });
  });

  it('stores descriptions verbatim and clears whitespace-only values', async () => {
    const { app, db } = getApp();
    const admin = await adminSession(app, db);
    const description = '  line one,\nline two "quoted"  ';

    const created = await importRows(app, admin.token, false, [
      { line: 1, title: 'Task', description },
    ]);
    const taskId = created.json().results[0].id as string;
    expect((await getTask(app, admin.token, taskId)).description).toBe(description);

    const cleared = await importRows(app, admin.token, false, [
      { line: 1, id: taskId, description: '   ' },
    ]);
    expect(cleared.statusCode).toBe(200);
    expect((await getTask(app, admin.token, taskId)).description).toBeNull();
  });

  it('defaults an empty status to todo on create', async () => {
    const { app, db } = getApp();
    const admin = await adminSession(app, db);

    const response = await importRows(app, admin.token, false, [
      { line: 1, title: 'Empty', status: '' },
      { line: 2, title: 'Whitespace', status: '   ' },
    ]);

    expect(response.statusCode).toBe(200);
    expect(response.json().summary).toEqual({ created: 2, updated: 0, failed: 0 });
    for (const result of response.json().results) {
      expect((await getTask(app, admin.token, result.id)).status).toBe('todo');
    }
  });

  it('writes status directly, bypassing the status machine', async () => {
    const { app, db } = getApp();
    const admin = await adminSession(app, db);
    const todo = await createTask(app, admin.token, { title: 'Todo' });
    const doneId = await seedTask(db, { title: 'Done', status: 'done' });
    const rows = [
      { line: 1, id: todo.id, status: 'done' },
      { line: 2, id: doneId, status: 'todo' },
    ];

    const response = await importRows(app, admin.token, false, rows);

    expect(response.statusCode).toBe(200);
    expect(response.json().summary).toEqual({ created: 0, updated: 2, failed: 0 });
    expect((await getTask(app, admin.token, todo.id)).status).toBe('done');
    expect((await getTask(app, admin.token, doneId)).status).toBe('todo');
  });

  it('creates a blocked task with todo as its prior state', async () => {
    const { app, db } = getApp();
    const admin = await adminSession(app, db);

    const response = await importRows(app, admin.token, false, [
      { line: 1, title: 'Blocked at birth', status: 'blocked' },
    ]);
    const taskId = response.json().results[0].id as string;

    expect((await getTask(app, admin.token, taskId)).status).toBe('blocked');
    expect((await patchTask(app, admin.token, taskId, { status: 'todo' })).status).toBe('todo');
  });

  it('records in-progress as the prior state when blocked from in-progress', async () => {
    const { app, db } = getApp();
    const admin = await adminSession(app, db);
    const task = await createTask(app, admin.token, { title: 'Task' });
    await patchTask(app, admin.token, task.id, { status: 'in-progress' });

    await importRows(app, admin.token, false, [{ line: 1, id: task.id, status: 'blocked' }]);

    expect((await getTask(app, admin.token, task.id)).status).toBe('blocked');
    expect((await patchTask(app, admin.token, task.id, { status: 'todo' })).status).toBe(
      'in-progress',
    );
  });

  it('records todo as the prior state when blocked from done', async () => {
    const { app, db } = getApp();
    const admin = await adminSession(app, db);
    const doneId = await seedTask(db, { title: 'Done', status: 'done' });

    await importRows(app, admin.token, false, [{ line: 1, id: doneId, status: 'blocked' }]);

    expect((await getTask(app, admin.token, doneId)).status).toBe('blocked');
    expect((await patchTask(app, admin.token, doneId, { status: 'todo' })).status).toBe('todo');
  });

  it('leaves the prior state untouched when an already-blocked task stays blocked', async () => {
    const { app, db } = getApp();
    const admin = await adminSession(app, db);
    const task = await createTask(app, admin.token, { title: 'Task' });
    await patchTask(app, admin.token, task.id, { status: 'in-progress' });
    await patchTask(app, admin.token, task.id, { status: 'blocked' });

    await importRows(app, admin.token, false, [{ line: 1, id: task.id, status: 'blocked' }]);

    expect((await getTask(app, admin.token, task.id)).status).toBe('blocked');
    expect((await patchTask(app, admin.token, task.id, { status: 'todo' })).status).toBe(
      'in-progress',
    );
  });

  it('rejects a raw body over 5 MB with 400 validation_error', async () => {
    const { app, db } = getApp();
    const token = await adminToken(app, db);
    const oversized = JSON.stringify({
      dryRun: true,
      rows: [{ line: 1, description: 'x'.repeat(MAX_BODY_BYTES + 1) }],
    });

    const response = await api(app).post(IMPORT_URL, {
      payload: oversized,
      headers: { ...auth(token), 'content-type': 'application/json' },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json().code).toBe('validation_error');
    expect(response.json().detail).toBe('The request body must not exceed 5 MB.');
  });

  it('checks authentication before the 5 MB limit', async () => {
    const { app } = getApp();
    const oversized = JSON.stringify({
      dryRun: true,
      rows: [{ line: 1, description: 'x'.repeat(MAX_BODY_BYTES + 1) }],
    });

    const response = await api(app).post(IMPORT_URL, {
      payload: oversized,
      headers: { 'content-type': 'application/json' },
    });

    expect(response.statusCode).toBe(401);
    expect(response.json().code).toBe('unauthorized');
  });

  it('checks the Administrator role before the 5 MB limit', async () => {
    const { app } = getApp();
    const token = await memberToken(app);
    const oversized = JSON.stringify({
      dryRun: true,
      rows: [{ line: 1, description: 'x'.repeat(MAX_BODY_BYTES + 1) }],
    });

    const response = await api(app).post(IMPORT_URL, {
      payload: oversized,
      headers: { ...auth(token), 'content-type': 'application/json' },
    });

    expect(response.statusCode).toBe(403);
    expect(response.json().code).toBe('forbidden');
  });

  it('rejects more than 5,000 rows with 422 validation_error', async () => {
    const { app, db } = getApp();
    const admin = await adminSession(app, db);
    const rows = Array.from({ length: 5001 }, (_, index) => ({
      line: index + 1,
      title: 'Task',
    }));

    const response = await importRows(app, admin.token, true, rows);

    expect(response.statusCode).toBe(422);
    expect(response.json().code).toBe('validation_error');
  });

  it('rejects a body missing dryRun or rows with 422 validation_error', async () => {
    const { app, db } = getApp();
    const admin = await adminSession(app, db);

    const missingDryRun = await api(app).post(IMPORT_URL, {
      headers: auth(admin.token),
      payload: { rows: [] },
    });
    const missingRows = await api(app).post(IMPORT_URL, {
      headers: auth(admin.token),
      payload: { dryRun: true },
    });

    for (const response of [missingDryRun, missingRows]) {
      expect(response.statusCode).toBe(422);
      expect(response.json().code).toBe('validation_error');
    }
  });

  it('rejects a row without a positive integer line with 422 validation_error', async () => {
    const { app, db } = getApp();
    const admin = await adminSession(app, db);

    const response = await importRows(app, admin.token, true, [{ line: 0, title: 'Task' }]);

    expect(response.statusCode).toBe(422);
    expect(response.json().code).toBe('validation_error');
  });

  it('rejects malformed JSON with 422 validation_error', async () => {
    const { app, db } = getApp();
    const admin = await adminSession(app, db);

    const response = await api(app).post(IMPORT_URL, {
      headers: { ...auth(admin.token), 'content-type': 'application/json' },
      payload: '{not json',
    });

    expect(response.statusCode).toBe(422);
    expect(response.json().code).toBe('validation_error');
  });

  it('treats a whitespace-only id as a create', async () => {
    const { app, db } = getApp();
    const admin = await adminSession(app, db);

    const response = await importRows(app, admin.token, false, [
      { line: 1, id: '   ', title: 'Created from blank id' },
    ]);

    expect(response.statusCode).toBe(200);
    expect(response.json().results[0].status).toBe('created');
    expect(response.json().results[0].id).toBeTruthy();
  });

  it('accepts exactly 5,000 rows', async () => {
    const { app, db } = getApp();
    const admin = await adminSession(app, db);
    const rows = Array.from({ length: 5000 }, (_, index) => ({
      line: index + 1,
      title: 'Task',
    }));

    const response = await importRows(app, admin.token, true, rows);

    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.plan).toHaveLength(5000);
    expect(body.plan[0].line).toBe(1);
    expect(body.plan.at(-1).line).toBe(5000);
    expect(body.summary).toEqual({ create: 5000, update: 0, invalid: 0 });
  });
});
