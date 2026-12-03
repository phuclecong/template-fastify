import { randomUUID } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import type { AppInstance } from '../../src/app.js';
import type { DbClient } from '../../src/db/client.js';
import { MEMBER_ROLE_ID, tasks, userRoles, users } from '../../src/db/schema/index.js';
import { auth, PASSWORD } from '../support/auth.js';
import { useTestApp } from '../support/app.js';
import { assertContractResponse } from '../support/contract.js';
import { api } from '../support/request.js';

const SUMMARY_URL = '/api/v1/dashboard/summary';

interface RegisteredUser {
  token: string;
  userId: string;
}

interface DashboardTotals {
  total: number;
  open: number;
  overdue: number;
  completionRate: number;
}

interface DashboardSummaryBody {
  totals: DashboardTotals;
  byStatus: Array<{ status: string; count: number }>;
  byPriority: Array<{ priority: string; count: number }>;
  byAssignee: Array<{ assigneeId: string | null; name: string; count: number }>;
  generatedAt: string;
}

/** Register a Member over HTTP and return its access token and id. */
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

interface SeedUserOptions {
  name: string;
  email: string;
  id?: string;
  deletedAt?: Date | null;
}

/** Insert a live Member with a chosen id so an assignee can be seeded directly. */
async function seedUser(db: DbClient, options: SeedUserOptions): Promise<string> {
  const id = options.id ?? `user-${options.email.split('@')[0] ?? randomUUID()}`;
  const now = new Date();
  await db.orm.transaction(async (tx) => {
    await tx.insert(users).values({
      id,
      name: options.name,
      email: options.email,
      hashedPassword: null,
      passwordVersion: 0,
      createdAt: now,
      updatedAt: now,
      deletedAt: options.deletedAt ?? null,
    });
    await tx.insert(userRoles).values({ userId: id, roleId: MEMBER_ROLE_ID });
  });
  return id;
}

type SeedStatus = 'todo' | 'in-progress' | 'done' | 'blocked';
type SeedPriority = 'low' | 'medium' | 'high';

interface SeedTaskOptions {
  title: string;
  status?: SeedStatus;
  priority?: SeedPriority | null;
  assigneeId?: string | null;
  dueDate?: Date | null;
  deletedAt?: Date | null;
}

/** Insert a Task directly; `done` and Deleted rows have no HTTP birth path. */
async function seedTask(db: DbClient, options: SeedTaskOptions): Promise<string> {
  const id = randomUUID();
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

async function summary(app: AppInstance, token: string): Promise<DashboardSummaryBody> {
  const response = await api(app).get(SUMMARY_URL, { headers: auth(token) });
  expect(response.statusCode).toBe(200);
  return response.json() as DashboardSummaryBody;
}

describe('GET /api/v1/dashboard/summary', () => {
  const getApp = useTestApp({ seedRoles: true });

  it('requires authentication', async () => {
    const response = await api(getApp().app).get(SUMMARY_URL);

    expect(response.statusCode).toBe(401);
    expect(response.json().code).toBe('unauthorized');
  });

  it('counts totals, open, and overdue from unfinished tasks only', async () => {
    const { app, db } = getApp();
    const { token } = await registerUser(app);
    const now = new Date();
    await seedTask(db, {
      title: 'overdue open',
      status: 'todo',
      dueDate: new Date(now.getTime() - 60_000),
    });
    await seedTask(db, {
      title: 'overdue but done',
      status: 'done',
      dueDate: new Date(now.getTime() - 60_000),
    });
    await seedTask(db, {
      title: 'not yet due',
      status: 'in-progress',
      dueDate: new Date(now.getTime() + 60_000),
    });
    await seedTask(db, { title: 'no due date', status: 'blocked' });
    await seedTask(db, {
      title: 'done on time',
      status: 'done',
      dueDate: new Date(now.getTime() + 86_400_000),
    });

    const body = await summary(app, token);

    expect(body.totals).toEqual({
      total: 5,
      open: 3,
      overdue: 1,
      completionRate: 0.4,
    });
  });

  it('lists every status zero-filled in contract order', async () => {
    const { app, db } = getApp();
    const { token } = await registerUser(app);
    for (const [status, count] of [
      ['todo', 2],
      ['in-progress', 1],
      ['done', 3],
      ['blocked', 1],
    ] as const) {
      for (let index = 0; index < count; index += 1) {
        await seedTask(db, { title: `${status}-${String(index)}`, status });
      }
    }

    const body = await summary(app, token);

    expect(body.byStatus).toEqual([
      { status: 'todo', count: 2 },
      { status: 'in-progress', count: 1 },
      { status: 'done', count: 3 },
      { status: 'blocked', count: 1 },
    ]);
  });

  it('zero-fills priorities and groups null priority as unassigned', async () => {
    const { app, db } = getApp();
    const { token } = await registerUser(app);
    for (const [priority, count] of [
      ['low', 2],
      ['medium', 0],
      ['high', 3],
    ] as const) {
      for (let index = 0; index < count; index += 1) {
        await seedTask(db, { title: `${priority}-${String(index)}`, priority });
      }
    }
    for (let index = 0; index < 2; index += 1) {
      await seedTask(db, { title: `none-${String(index)}`, priority: null });
    }

    const body = await summary(app, token);

    expect(body.byPriority).toEqual([
      { priority: 'low', count: 2 },
      { priority: 'medium', count: 0 },
      { priority: 'high', count: 3 },
      { priority: 'unassigned', count: 2 },
    ]);
  });

  it('lists the five busiest assignees and appends Unassigned last', async () => {
    const { app, db } = getApp();
    const { token } = await registerUser(app);
    for (const [name, count] of [
      ['Ava', 4],
      ['Ben', 3],
      ['Cara', 2],
      ['Dan', 2],
      ['Eve', 1],
      ['Fay', 1],
    ] as const) {
      const assigneeId = await seedUser(db, {
        name,
        email: `${name.toLowerCase()}@example.com`,
      });
      for (let index = 0; index < count; index += 1) {
        await seedTask(db, { title: `${name}-${String(index)}`, assigneeId });
      }
    }
    for (let index = 0; index < 10; index += 1) {
      await seedTask(db, { title: `unassigned-${String(index)}` });
    }

    const body = await summary(app, token);

    // Five busiest only: Eve edges out Fay on the name tie-break. Unassigned is
    // appended last even though its count is the largest.
    expect(body.byAssignee).toEqual([
      { assigneeId: 'user-ava', name: 'Ava', count: 4 },
      { assigneeId: 'user-ben', name: 'Ben', count: 3 },
      { assigneeId: 'user-cara', name: 'Cara', count: 2 },
      { assigneeId: 'user-dan', name: 'Dan', count: 2 },
      { assigneeId: 'user-eve', name: 'Eve', count: 1 },
      { assigneeId: null, name: '', count: 10 },
    ]);
    expect(body.totals.total).toBe(23);
  });

  it('breaks assignee ties by name then id', async () => {
    const { app, db } = getApp();
    const { token } = await registerUser(app);
    const samB = await seedUser(db, {
      name: 'Sam',
      email: 'sam.b@example.com',
      id: 'user-sam-b',
    });
    const samA = await seedUser(db, {
      name: 'Sam',
      email: 'sam.a@example.com',
      id: 'user-sam-a',
    });
    const zed = await seedUser(db, { name: 'Zed', email: 'zed@example.com' });
    for (const assigneeId of [samB, samA, zed]) {
      for (let index = 0; index < 2; index += 1) {
        await seedTask(db, { title: `${assigneeId}-${String(index)}`, assigneeId });
      }
    }

    const body = await summary(app, token);

    expect(body.byAssignee.map((entry) => entry.assigneeId)).toEqual([
      'user-sam-a',
      'user-sam-b',
      zed,
    ]);
  });

  it('omits the Unassigned bucket when no task is unassigned', async () => {
    const { app, db } = getApp();
    const { token } = await registerUser(app);
    const assigneeId = await seedUser(db, { name: 'Ava', email: 'ava@example.com' });
    await seedTask(db, { title: 'assigned', assigneeId });

    const body = await summary(app, token);

    expect(body.byAssignee).toEqual([{ assigneeId, name: 'Ava', count: 1 }]);
  });

  it('excludes Deleted tasks from every aggregate', async () => {
    const { app, db } = getApp();
    const { token } = await registerUser(app);
    const now = new Date();
    const ava = await seedUser(db, { name: 'Ava', email: 'ava@example.com' });
    await seedTask(db, {
      title: 'live overdue',
      status: 'todo',
      priority: 'high',
      assigneeId: ava,
      dueDate: new Date(now.getTime() - 60_000),
    });
    await seedTask(db, {
      title: 'live done',
      status: 'done',
      priority: 'low',
      assigneeId: ava,
    });
    await seedTask(db, {
      title: 'deleted overdue unassigned',
      status: 'todo',
      priority: null,
      dueDate: new Date(now.getTime() - 60_000),
      deletedAt: now,
    });
    await seedTask(db, {
      title: 'deleted done assigned',
      status: 'done',
      priority: 'high',
      assigneeId: ava,
      deletedAt: now,
    });

    const body = await summary(app, token);

    expect(body.totals).toEqual({ total: 2, open: 1, overdue: 1, completionRate: 0.5 });
    expect(body.byStatus).toEqual([
      { status: 'todo', count: 1 },
      { status: 'in-progress', count: 0 },
      { status: 'done', count: 1 },
      { status: 'blocked', count: 0 },
    ]);
    expect(body.byPriority).toEqual([
      { priority: 'low', count: 1 },
      { priority: 'medium', count: 0 },
      { priority: 'high', count: 1 },
      { priority: 'unassigned', count: 0 },
    ]);
    expect(body.byAssignee).toEqual([{ assigneeId: ava, name: 'Ava', count: 2 }]);
  });

  it('ignores Deleted users in the assignee join', async () => {
    const { app, db } = getApp();
    const { token } = await registerUser(app);
    const gone = await seedUser(db, {
      name: 'Gone',
      email: 'gone@example.com',
      deletedAt: new Date(),
    });
    await seedTask(db, { title: 'orphan', assigneeId: gone });

    const body = await summary(app, token);

    expect(body.totals.total).toBe(1);
    expect(body.byAssignee).toEqual([]);
  });

  it('returns a zero-filled summary for an empty board with a UTC generatedAt near now', async () => {
    const app = getApp().app;
    const { token } = await registerUser(app);

    const body = await summary(app, token);

    expect(body.totals).toEqual({ total: 0, open: 0, overdue: 0, completionRate: 0 });
    expect(body.byStatus).toEqual(
      ['todo', 'in-progress', 'done', 'blocked'].map((status) => ({ status, count: 0 })),
    );
    expect(body.byPriority).toEqual(
      ['low', 'medium', 'high', 'unassigned'].map((priority) => ({ priority, count: 0 })),
    );
    expect(body.byAssignee).toEqual([]);

    expect(body.generatedAt.endsWith('Z')).toBe(true);
    const generatedAt = new Date(body.generatedAt);
    expect(Number.isNaN(generatedAt.getTime())).toBe(false);
    expect(Math.abs(Date.now() - generatedAt.getTime())).toBeLessThan(60_000);
  });

  it('conforms to the contract DashboardSummary response', async () => {
    const { app, db } = getApp();
    const { token } = await registerUser(app);
    const assigneeId = await seedUser(db, { name: 'Ava', email: 'ava@example.com' });
    await seedTask(db, { title: 'one', status: 'todo', priority: 'high', assigneeId });
    await seedTask(db, { title: 'two', status: 'done', priority: null });

    const body = await summary(app, token);

    await expect(assertContractResponse('getDashboardSummary', 200, body)).resolves.toBeUndefined();
  });
});
