import { randomUUID } from 'node:crypto';

import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';

import type { AppInstance } from '../../src/app.js';
import type { DbClient } from '../../src/db/client.js';
import { ADMIN_ROLE_ID, MEMBER_ROLE_ID, roles } from '../../src/db/schema/index.js';
import { auth, createAdmin, createUser, PASSWORD, tokenFor } from '../support/auth.js';
import { useTestApp } from '../support/app.js';
import { assertContractResponse } from '../support/contract.js';
import { api } from '../support/request.js';

const USERS_URL = '/api/v1/users';

const USER_KEYS = [
  'createdAt',
  'createdBy',
  'email',
  'hasPassword',
  'id',
  'name',
  'roles',
  'updatedAt',
  'updatedBy',
].sort();

interface RegisteredUser {
  id: string;
  accessToken: string;
}

async function register(
  app: AppInstance,
  options: { name: string; email: string },
): Promise<RegisteredUser> {
  const response = await api(app).post('/api/v1/auth/register', {
    payload: { ...options, password: PASSWORD },
  });
  expect(response.statusCode).toBe(201);
  const body = response.json();
  return { id: body.user.id, accessToken: body.accessToken };
}

function list(app: AppInstance, token: string, query = '') {
  return api(app).get(`${USERS_URL}${query}`, { headers: auth(token) });
}

async function seedRole(
  db: DbClient,
  options: { id?: string; title: string; status?: 'active' | 'inactive' },
): Promise<string> {
  const id = options.id ?? `rol_${randomUUID()}`;
  const now = new Date('2024-05-01T00:00:00.000Z');
  await db.orm.insert(roles).values({
    id,
    title: options.title,
    description: null,
    status: options.status ?? 'active',
    createdAt: now,
    updatedAt: now,
  });
  return id;
}

describe('GET /api/v1/users', () => {
  const getApp = useTestApp({ seedRoles: true });

  it('requires authentication', async () => {
    const response = await api(getApp().app).get(USERS_URL);

    expect(response.statusCode).toBe(401);
    expect(response.json().code).toBe('unauthorized');
  });

  it('lists live users with the total count and contract shape', async () => {
    const app = getApp().app;
    await createAdmin(getApp().db);
    await register(app, { name: 'Ada Lovelace', email: 'ada@example.com' });
    await register(app, { name: 'Grace Hopper', email: 'grace@example.com' });
    const token = await tokenFor(app, 'ada@example.com');

    const response = await list(app, token);

    expect(response.statusCode).toBe(200);
    expect(response.headers['x-total-count']).toBe('3');
    const users = response.json() as Array<Record<string, unknown>>;
    expect(new Set(users.map((user) => user.email))).toEqual(
      new Set(['admin@example.com', 'ada@example.com', 'grace@example.com']),
    );
    for (const user of users) {
      expect(Object.keys(user).sort()).toEqual(USER_KEYS);
      expect(user.hasPassword).toBe(true);
      expect(user.roles).toHaveLength(1);
      expect(Object.keys((user.roles as Array<object>)[0]!).sort()).toEqual([
        'id',
        'status',
        'title',
      ]);
    }
    await assertContractResponse('listUsers', 200, response.json());
  });

  it('paginates with start and end after the default name sort', async () => {
    const app = getApp().app;
    await createAdmin(getApp().db);
    await register(app, { name: 'Ada Lovelace', email: 'ada@example.com' });
    await register(app, { name: 'Grace Hopper', email: 'grace@example.com' });
    await register(app, { name: 'Linus Torvalds', email: 'linus@example.com' });
    const token = await tokenFor(app, 'ada@example.com');

    const response = await list(app, token, '?_start=1&_end=3');

    expect(response.statusCode).toBe(200);
    expect(response.headers['x-total-count']).toBe('4');
    // Default name order: Ada, Admin, Grace, Linus -> slice [1, 3).
    expect(response.json().map((user: { email: string }) => user.email)).toEqual([
      'admin@example.com',
      'grace@example.com',
    ]);
  });

  it('filters by q on name or email case-insensitively', async () => {
    const app = getApp().app;
    await createAdmin(getApp().db);
    await register(app, { name: 'Ada Lovelace', email: 'ada@example.com' });
    await register(app, { name: 'Grace Hopper', email: 'grace@example.com' });
    const token = await tokenFor(app, 'ada@example.com');

    const byName = await list(app, token, '?q=GRACE');
    const byEmail = await list(app, token, '?q=admin@');

    expect(byName.statusCode).toBe(200);
    expect(byName.headers['x-total-count']).toBe('1');
    expect(byName.json().map((user: { email: string }) => user.email)).toEqual([
      'grace@example.com',
    ]);
    expect(byEmail.statusCode).toBe(200);
    expect(byEmail.headers['x-total-count']).toBe('1');
    expect(byEmail.json().map((user: { email: string }) => user.email)).toEqual([
      'admin@example.com',
    ]);
  });

  it('escapes LIKE wildcards in q', async () => {
    const app = getApp().app;
    await createUser(getApp().db, { name: '100% done', email: 'percent@example.com' });
    await createUser(getApp().db, { name: '100x done', email: 'plain@example.com' });
    await createUser(getApp().db, { name: 'under_score', email: 'under@example.com' });
    await createUser(getApp().db, { name: 'underXscore', email: 'other@example.com' });
    const token = await tokenFor(app, 'percent@example.com');

    const percent = await list(app, token, '?q=100%25');
    const underscore = await list(app, token, '?q=under_');

    expect(percent.statusCode).toBe(200);
    expect(percent.json().map((user: { email: string }) => user.email)).toEqual([
      'percent@example.com',
    ]);
    expect(underscore.statusCode).toBe(200);
    expect(underscore.json().map((user: { email: string }) => user.email)).toEqual([
      'under@example.com',
    ]);
  });

  it('filters by exact role membership', async () => {
    const app = getApp().app;
    await createAdmin(getApp().db);
    await register(app, { name: 'Ada Lovelace', email: 'ada@example.com' });
    const token = await tokenFor(app, 'ada@example.com');

    const admins = await list(app, token, `?roleId=${ADMIN_ROLE_ID}`);
    const members = await list(app, token, `?roleId=${MEMBER_ROLE_ID}`);
    const partial = await list(app, token, '?roleId=rol_adm');

    expect(admins.statusCode).toBe(200);
    expect(admins.headers['x-total-count']).toBe('1');
    expect(admins.json().map((user: { email: string }) => user.email)).toEqual([
      'admin@example.com',
    ]);
    expect(members.headers['x-total-count']).toBe('1');
    expect(members.json().map((user: { email: string }) => user.email)).toEqual([
      'ada@example.com',
    ]);
    expect(partial.statusCode).toBe(200);
    expect(partial.json()).toEqual([]);
  });

  it('matches multi-role holders and combines q with roleId and pagination', async () => {
    const app = getApp().app;
    await createAdmin(getApp().db);
    await register(app, { name: 'Ada Lovelace', email: 'ada@example.com' });
    const token = await tokenFor(app, 'ada@example.com');
    const auditorId = await seedRole(getApp().db, { title: 'Auditor' });
    const multiId = await createUser(getApp().db, {
      name: 'Multi Holder',
      email: 'multi@example.com',
      roleIds: [MEMBER_ROLE_ID, auditorId],
    });

    const byRole = await list(app, token, `?roleId=${auditorId}`);
    const combined = await list(app, token, `?q=Multi&roleId=${auditorId}`);
    const excluded = await list(app, token, `?q=Ada&roleId=${auditorId}`);
    const paged = await list(app, token, `?roleId=${auditorId}&_start=0&_end=1`);

    expect(byRole.headers['x-total-count']).toBe('1');
    expect(byRole.json().map((user: { id: string }) => user.id)).toEqual([multiId]);
    expect(
      byRole.json()[0].roles.map((role: { id: string }) => role.id),
    ).toContain(auditorId);
    expect(combined.headers['x-total-count']).toBe('1');
    expect(combined.json().map((user: { id: string }) => user.id)).toEqual([multiId]);
    expect(excluded.headers['x-total-count']).toBe('0');
    expect(excluded.json()).toEqual([]);
    expect(paged.headers['x-total-count']).toBe('1');
    expect(paged.json()).toHaveLength(1);
  });

  it('returns a user role set sorted case-insensitively including inactive roles', async () => {
    const app = getApp().app;
    const zebra = await seedRole(getApp().db, { id: 'rol_zebra', title: 'zebra' });
    const alpha = await seedRole(getApp().db, { id: 'rol_alpha', title: 'Alpha' });
    const retired = await seedRole(getApp().db, {
      id: 'rol_retired',
      title: 'beta',
      status: 'inactive',
    });
    const apple = await seedRole(getApp().db, { id: 'rol_apple', title: 'apple' });
    await createUser(getApp().db, {
      name: 'Ada Lovelace',
      email: 'ada@example.com',
      roleIds: [zebra, alpha, retired, apple],
    });
    const token = await tokenFor(app, 'ada@example.com');

    const response = await list(app, token, '?q=ada@example.com');

    expect(response.statusCode).toBe(200);
    expect(response.json()[0].roles.map((role: { title: string }) => role.title)).toEqual([
      'Alpha',
      'apple',
      'beta',
      'zebra',
    ]);
    const statuses = Object.fromEntries(
      response.json()[0].roles.map((role: { id: string; status: string }) => [
        role.id,
        role.status,
      ]),
    );
    expect(statuses[retired]).toBe('inactive');
  });

  it('reflects a Role rename and status change on the next response', async () => {
    const app = getApp().app;
    const registered = await register(app, {
      name: 'Ada Lovelace',
      email: 'ada@example.com',
    });

    await getApp()
      .db.orm.update(roles)
      .set({ title: 'Associate', status: 'inactive' })
      .where(eq(roles.id, MEMBER_ROLE_ID));

    const response = await list(app, registered.accessToken, '?q=ada@example.com');

    expect(response.statusCode).toBe(200);
    expect(response.json()[0].roles).toEqual([
      { id: MEMBER_ROLE_ID, title: 'Associate', status: 'inactive' },
    ]);
  });

  it('sorts by name descending', async () => {
    const app = getApp().app;
    await createAdmin(getApp().db, { name: 'Admin', email: 'admin@example.com' });
    await register(app, { name: 'Ada Lovelace', email: 'ada@example.com' });
    await register(app, { name: 'Grace Hopper', email: 'grace@example.com' });
    const token = await tokenFor(app, 'ada@example.com');

    const response = await list(app, token, '?_sort=name&_order=desc');

    expect(response.statusCode).toBe(200);
    expect(response.json().map((user: { name: string }) => user.name)).toEqual([
      'Grace Hopper',
      'Admin',
      'Ada Lovelace',
    ]);
  });

  it('sorts by email ascending and descending', async () => {
    const app = getApp().app;
    await createAdmin(getApp().db, { name: 'Zed Admin', email: 'aaron@example.com' });
    await register(app, { name: 'Ada Lovelace', email: 'zulu@example.com' });
    await register(app, { name: 'Mona Lisa', email: 'mike@example.com' });
    const token = await tokenFor(app, 'zulu@example.com');

    const ascending = await list(app, token, '?_sort=email');
    const descending = await list(app, token, '?_sort=email&_order=desc');

    expect(ascending.json().map((user: { email: string }) => user.email)).toEqual([
      'aaron@example.com',
      'mike@example.com',
      'zulu@example.com',
    ]);
    expect(descending.json().map((user: { email: string }) => user.email)).toEqual([
      'zulu@example.com',
      'mike@example.com',
      'aaron@example.com',
    ]);
  });

  it('sorts by createdAt ascending and descending', async () => {
    const app = getApp().app;
    await createUser(getApp().db, {
      name: 'Oldest',
      email: 'oldest@example.com',
      createdAt: new Date('2024-01-01T00:00:00.000Z'),
    });
    await createUser(getApp().db, {
      name: 'Newest',
      email: 'newest@example.com',
      createdAt: new Date('2024-03-01T00:00:00.000Z'),
    });
    await createUser(getApp().db, {
      name: 'Middle',
      email: 'middle@example.com',
      createdAt: new Date('2024-02-01T00:00:00.000Z'),
    });
    const token = await tokenFor(app, 'middle@example.com');

    const ascending = await list(app, token, '?_sort=createdAt');
    const descending = await list(app, token, '?_sort=createdAt&_order=desc');

    expect(ascending.json().map((user: { email: string }) => user.email)).toEqual([
      'oldest@example.com',
      'middle@example.com',
      'newest@example.com',
    ]);
    expect(descending.json().map((user: { email: string }) => user.email)).toEqual([
      'newest@example.com',
      'middle@example.com',
      'oldest@example.com',
    ]);
  });

  it('breaks sort ties by user id ascending', async () => {
    const app = getApp().app;
    const shared = new Date('2024-01-01T00:00:00.000Z');
    await createUser(getApp().db, {
      id: 'user-zulu',
      name: 'Same',
      email: 'zulu@example.com',
      createdAt: shared,
    });
    await createUser(getApp().db, {
      id: 'user-alpha',
      name: 'Same',
      email: 'alpha@example.com',
      createdAt: shared,
    });
    const token = await tokenFor(app, 'zulu@example.com');

    const response = await list(app, token, '?_sort=createdAt');

    expect(response.json().map((user: { id: string }) => user.id)).toEqual([
      'user-alpha',
      'user-zulu',
    ]);
  });

  it('counts before pagination after all filters', async () => {
    const app = getApp().app;
    await createAdmin(getApp().db);
    await register(app, { name: 'Ada Lovelace', email: 'ada@example.com' });
    await register(app, { name: 'Grace Hopper', email: 'grace@example.com' });
    const token = await tokenFor(app, 'ada@example.com');

    const response = await list(app, token, '?q=example.com&_start=0&_end=2');

    expect(response.statusCode).toBe(200);
    expect(response.headers['x-total-count']).toBe('3');
    expect(response.json()).toHaveLength(2);
  });

  it('returns empty for an unknown roleId without validating it', async () => {
    const app = getApp().app;
    const token = await register(app, {
      name: 'Ada Lovelace',
      email: 'ada@example.com',
    }).then((user) => user.accessToken);

    const response = await list(app, token, '?roleId=rol_missing');

    expect(response.statusCode).toBe(200);
    expect(response.headers['x-total-count']).toBe('0');
    expect(response.json()).toEqual([]);
  });

  it('rejects roleId as a sort field with 400', async () => {
    const app = getApp().app;
    await createAdmin(getApp().db, { name: 'Zed Admin', email: 'zadmin@example.com' });
    await register(app, { name: 'A Member', email: 'amember@example.com' });
    const token = await tokenFor(app, 'amember@example.com');

    const response = await list(app, token, '?_sort=roleId');

    expect(response.statusCode).toBe(400);
    expect(response.json().code).toBe('validation_error');
    expect(response.json().detail).toBe('Unknown sort field.');
  });

  it('rejects an unknown sort field with 400', async () => {
    const app = getApp().app;
    const registered = await register(app, {
      name: 'Ada Lovelace',
      email: 'ada@example.com',
    });

    const response = await list(app, registered.accessToken, '?_sort=bogus');

    expect(response.statusCode).toBe(400);
    expect(response.json().code).toBe('validation_error');
  });

  it('rejects an invalid order with 422', async () => {
    const app = getApp().app;
    const registered = await register(app, {
      name: 'Ada Lovelace',
      email: 'ada@example.com',
    });

    const response = await list(app, registered.accessToken, '?_order=sideways');

    expect(response.statusCode).toBe(422);
    expect(response.json().code).toBe('validation_error');
  });

  it('rejects negative and empty pagination bounds with 422', async () => {
    const app = getApp().app;
    const registered = await register(app, {
      name: 'Ada Lovelace',
      email: 'ada@example.com',
    });

    const negative = await list(app, registered.accessToken, '?_start=-1');
    const empty = await list(app, registered.accessToken, '?_end=');

    expect(negative.statusCode).toBe(422);
    expect(negative.json().code).toBe('validation_error');
    expect(empty.statusCode).toBe(422);
    expect(empty.json().code).toBe('validation_error');
  });

  it('excludes Deleted users from lists, counts, and q searches', async () => {
    const app = getApp().app;
    await createAdmin(getApp().db);
    const member = await register(app, {
      name: 'Ada Lovelace',
      email: 'ada@example.com',
    });
    const admin = await adminTokenFor(app);
    // Delete through the contract path so the effects are exactly those under test.
    const deleted = await api(app).delete(`${USERS_URL}/${member.id}`, {
      headers: auth(admin),
    });
    expect(deleted.statusCode).toBe(204);

    const listing = await list(app, admin);
    const searched = await list(app, admin, '?q=ada@example.com');

    expect(listing.statusCode).toBe(200);
    expect(listing.headers['x-total-count']).toBe('1');
    expect(listing.json().map((user: { email: string }) => user.email)).toEqual([
      'admin@example.com',
    ]);
    expect(searched.statusCode).toBe(200);
    expect(searched.headers['x-total-count']).toBe('0');
    expect(searched.json()).toEqual([]);
  });
});

/** Log in the already-seeded admin@example.com account. */
async function adminTokenFor(app: AppInstance): Promise<string> {
  return tokenFor(app, 'admin@example.com');
}
