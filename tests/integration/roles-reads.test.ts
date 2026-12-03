import { randomUUID } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import type { DbClient } from '../../src/db/client.js';
import type { AppInstance } from '../../src/app.js';
import { roles } from '../../src/db/schema/index.js';
import { assertContractResponse } from '../support/contract.js';
import { auth, PASSWORD } from '../support/auth.js';
import { api } from '../support/request.js';
import { useTestApp } from '../support/app.js';

const ROLES_URL = '/api/v1/roles';

function instant(day: number, hour = 0): Date {
  return new Date(Date.UTC(2024, 4, day, hour));
}

/** Register a Member and return an access token. */
async function token(app: AppInstance, email = 'ada@example.com'): Promise<string> {
  const registered = await api(app).post('/api/v1/auth/register', {
    payload: { name: 'Ada Lovelace', email, password: PASSWORD },
  });
  expect(registered.statusCode).toBe(201);
  return registered.json().accessToken;
}

/**
 * Remove every Role (including the seeded System Roles) so a test controls the
 * catalogue exactly. The member's role links are removed first to satisfy the
 * `user_roles.role_id` foreign key.
 */
async function clearRoles(db: DbClient): Promise<void> {
  await db.pool.query('DELETE FROM user_roles');
  await db.pool.query('DELETE FROM roles');
}

interface SeedRoleOptions {
  title: string;
  description?: string | null;
  status?: 'active' | 'inactive';
  createdAt?: Date;
  updatedAt?: Date;
  id?: string;
}

async function seedRole(db: DbClient, options: SeedRoleOptions): Promise<string> {
  const id = options.id ?? `rol_${randomUUID()}`;
  await db.orm.insert(roles).values({
    id,
    title: options.title,
    description: options.description ?? null,
    status: options.status ?? 'active',
    createdAt: options.createdAt ?? instant(1),
    updatedAt: options.updatedAt ?? options.createdAt ?? instant(1),
  });
  return id;
}

describe('role catalogue reads', () => {
  const getApp = useTestApp({ seedRoles: true });

  it('requires authentication for list and get', async () => {
    const list = await api(getApp().app).get(ROLES_URL);
    const get = await api(getApp().app).get(`${ROLES_URL}/rol_member`);

    expect(list.statusCode).toBe(401);
    expect(list.json().code).toBe('unauthorized');
    expect(get.statusCode).toBe(401);
    expect(get.json().code).toBe('unauthorized');
  });

  it('returns all roles with the total count', async () => {
    const tokenValue = await token(getApp().app);
    await clearRoles(getApp().db);
    for (const title of ['Editor', 'Reviewer', 'Auditor']) {
      await seedRole(getApp().db, { title });
    }

    const response = await api(getApp().app).get(ROLES_URL, {
      headers: auth(tokenValue),
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers['x-total-count']).toBe('3');
    expect(new Set(response.json().map((role: { title: string }) => role.title))).toEqual(
      new Set(['Editor', 'Reviewer', 'Auditor']),
    );
    await assertContractResponse('listRoles', 200, response.json());
  });

  it('returns the contract Role shape', async () => {
    const tokenValue = await token(getApp().app);
    await clearRoles(getApp().db);
    const roleId = await seedRole(getApp().db, {
      title: 'Editor',
      description: 'Can edit posts',
      status: 'inactive',
      createdAt: instant(2, 3),
      updatedAt: instant(3, 4),
    });

    const response = await api(getApp().app).get(ROLES_URL, {
      headers: auth(tokenValue),
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual([
      {
        id: roleId,
        title: 'Editor',
        description: 'Can edit posts',
        status: 'inactive',
        createdAt: '2024-05-02T03:00:00.000Z',
        updatedAt: '2024-05-03T04:00:00.000Z',
        createdBy: null,
        updatedBy: null,
      },
    ]);
  });

  it('gets a role by id and 404s for an unknown role', async () => {
    const tokenValue = await token(getApp().app);
    await clearRoles(getApp().db);
    const roleId = await seedRole(getApp().db, {
      title: 'Editor',
      description: 'Can edit posts',
    });

    const found = await api(getApp().app).get(`${ROLES_URL}/${roleId}`, {
      headers: auth(tokenValue),
    });
    const missing = await api(getApp().app).get(`${ROLES_URL}/rol_missing`, {
      headers: auth(tokenValue),
    });

    expect(found.statusCode).toBe(200);
    const body = found.json();
    expect(body.id).toBe(roleId);
    expect(body.title).toBe('Editor');
    expect(body.description).toBe('Can edit posts');
    expect(body.status).toBe('active');
    expect(body.createdAt).toBe('2024-05-01T00:00:00.000Z');
    expect(body.updatedAt).toBe('2024-05-01T00:00:00.000Z');
    await assertContractResponse('getRole', 200, body);

    expect(missing.statusCode).toBe(404);
    expect(missing.json().code).toBe('not_found');
  });

  it('filters title_like case-insensitively', async () => {
    const tokenValue = await token(getApp().app);
    await clearRoles(getApp().db);
    for (const title of ['Alpha team', 'alpha squad', 'Beta team']) {
      await seedRole(getApp().db, { title });
    }

    const response = await api(getApp().app).get(`${ROLES_URL}?title_like=ALPHA`, {
      headers: auth(tokenValue),
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers['x-total-count']).toBe('2');
    expect(new Set(response.json().map((role: { title: string }) => role.title))).toEqual(
      new Set(['Alpha team', 'alpha squad']),
    );
  });

  it('escapes LIKE wildcards in title_like', async () => {
    const tokenValue = await token(getApp().app);
    await clearRoles(getApp().db);
    for (const title of ['50% off', '50 back', 'under_score', 'underXscore']) {
      await seedRole(getApp().db, { title });
    }

    const percent = await api(getApp().app).get(`${ROLES_URL}?title_like=50%25`, {
      headers: auth(tokenValue),
    });
    const underscore = await api(getApp().app).get(`${ROLES_URL}?title_like=under_`, {
      headers: auth(tokenValue),
    });

    expect(percent.statusCode).toBe(200);
    expect(percent.json().map((role: { title: string }) => role.title)).toEqual(['50% off']);
    expect(underscore.statusCode).toBe(200);
    expect(underscore.json().map((role: { title: string }) => role.title)).toEqual(['under_score']);
  });

  it('filters description_like case-insensitively and escapes wildcards', async () => {
    const tokenValue = await token(getApp().app);
    await clearRoles(getApp().db);
    await seedRole(getApp().db, { title: 'Billing', description: 'Handles BILLING' });
    await seedRole(getApp().db, { title: 'Support', description: 'handles support' });
    await seedRole(getApp().db, { title: 'Remote', description: '100% remote' });
    await seedRole(getApp().db, { title: 'Hybrid', description: '100x remote' });
    await seedRole(getApp().db, { title: 'Untitled' });

    const billing = await api(getApp().app).get(`${ROLES_URL}?description_like=billing`, {
      headers: auth(tokenValue),
    });
    const percent = await api(getApp().app).get(`${ROLES_URL}?description_like=100%25`, {
      headers: auth(tokenValue),
    });

    expect(billing.statusCode).toBe(200);
    expect(billing.json().map((role: { title: string }) => role.title)).toEqual(['Billing']);
    expect(percent.statusCode).toBe(200);
    expect(percent.json().map((role: { title: string }) => role.title)).toEqual(['Remote']);
  });

  it('filters by repeated status with OR semantics', async () => {
    const tokenValue = await token(getApp().app);
    await clearRoles(getApp().db);
    for (const [title, status] of [
      ['Active A', 'active'],
      ['Active B', 'active'],
      ['Inactive A', 'inactive'],
      ['Inactive B', 'inactive'],
    ] as const) {
      await seedRole(getApp().db, { title, status });
    }

    const both = await api(getApp().app).get(`${ROLES_URL}?status=active&status=inactive`, {
      headers: auth(tokenValue),
    });
    const inactive = await api(getApp().app).get(`${ROLES_URL}?status=inactive`, {
      headers: auth(tokenValue),
    });

    expect(both.statusCode).toBe(200);
    expect(both.headers['x-total-count']).toBe('4');
    expect(inactive.statusCode).toBe(200);
    expect(inactive.headers['x-total-count']).toBe('2');
    expect(new Set(inactive.json().map((role: { title: string }) => role.title))).toEqual(
      new Set(['Inactive A', 'Inactive B']),
    );
  });

  it('ignores empty status repeats', async () => {
    const tokenValue = await token(getApp().app);
    await clearRoles(getApp().db);
    await seedRole(getApp().db, { title: 'Active A' });
    await seedRole(getApp().db, { title: 'Inactive A', status: 'inactive' });

    const response = await api(getApp().app).get(`${ROLES_URL}?status=&status=active`, {
      headers: auth(tokenValue),
    });

    expect(response.statusCode).toBe(200);
    expect(response.json().map((role: { title: string }) => role.title)).toEqual(['Active A']);
  });

  it('rejects an invalid status with 422', async () => {
    const tokenValue = await token(getApp().app);

    const response = await api(getApp().app).get(`${ROLES_URL}?status=bogus`, {
      headers: auth(tokenValue),
    });

    expect(response.statusCode).toBe(422);
    expect(response.json().code).toBe('validation_error');
    expect(response.json().detail).toBe('Unknown role status.');
  });

  it('filters created_at range inclusively with explicit offsets', async () => {
    const tokenValue = await token(getApp().app);
    await clearRoles(getApp().db);
    await seedRole(getApp().db, { title: 'Early', createdAt: instant(1) });
    await seedRole(getApp().db, { title: 'Boundary', createdAt: instant(2) });
    await seedRole(getApp().db, { title: 'Late', createdAt: instant(3) });

    const response = await api(getApp().app).get(
      `${ROLES_URL}?createdAt_gte=2024-05-02T07:00:00%2B07:00&createdAt_lte=2024-05-02T07:00:00%2B07:00`,
      { headers: auth(tokenValue) },
    );

    expect(response.statusCode).toBe(200);
    expect(response.headers['x-total-count']).toBe('1');
    expect(response.json().map((role: { title: string }) => role.title)).toEqual(['Boundary']);
  });

  it('filters updated_at range inclusively', async () => {
    const tokenValue = await token(getApp().app);
    await clearRoles(getApp().db);
    await seedRole(getApp().db, { title: 'Old', updatedAt: instant(1) });
    await seedRole(getApp().db, { title: 'Mid', updatedAt: instant(2) });
    await seedRole(getApp().db, { title: 'New', updatedAt: instant(3) });

    const response = await api(getApp().app).get(
      `${ROLES_URL}?updatedAt_gte=2024-05-02T00:00:00Z&updatedAt_lte=2024-05-03T00:00:00Z`,
      { headers: auth(tokenValue) },
    );

    expect(response.statusCode).toBe(200);
    expect(new Set(response.json().map((role: { title: string }) => role.title))).toEqual(
      new Set(['Mid', 'New']),
    );
  });

  it('rejects date-only and offsetless instants', async () => {
    const tokenValue = await token(getApp().app);

    const dateOnly = await api(getApp().app).get(`${ROLES_URL}?createdAt_gte=2024-05-02`, {
      headers: auth(tokenValue),
    });
    const offsetless = await api(getApp().app).get(
      `${ROLES_URL}?updatedAt_lte=2024-05-02T00:00:00`,
      { headers: auth(tokenValue) },
    );

    expect(dateOnly.statusCode).toBe(422);
    expect(dateOnly.json().code).toBe('validation_error');
    expect(offsetless.statusCode).toBe(422);
    expect(offsetless.json().code).toBe('validation_error');
  });

  it('paginates with start/end and counts before pagination', async () => {
    const tokenValue = await token(getApp().app);
    await clearRoles(getApp().db);
    for (const title of ['Alpha', 'Bravo', 'Charlie', 'Delta']) {
      await seedRole(getApp().db, { title });
    }

    const response = await api(getApp().app).get(`${ROLES_URL}?_start=1&_end=3`, {
      headers: auth(tokenValue),
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers['x-total-count']).toBe('4');
    expect(response.json().map((role: { title: string }) => role.title)).toEqual([
      'Bravo',
      'Charlie',
    ]);
  });

  it('defaults to case-insensitive title ascending order', async () => {
    const tokenValue = await token(getApp().app);
    await clearRoles(getApp().db);
    for (const title of ['banana', 'Apple', 'Cherry']) {
      await seedRole(getApp().db, { title });
    }

    const response = await api(getApp().app).get(ROLES_URL, {
      headers: auth(tokenValue),
    });

    expect(response.statusCode).toBe(200);
    expect(response.json().map((role: { title: string }) => role.title)).toEqual([
      'Apple',
      'banana',
      'Cherry',
    ]);
  });

  it('sorts by title descending', async () => {
    const tokenValue = await token(getApp().app);
    await clearRoles(getApp().db);
    for (const title of ['banana', 'Apple', 'Cherry']) {
      await seedRole(getApp().db, { title });
    }

    const response = await api(getApp().app).get(`${ROLES_URL}?_sort=title&_order=desc`, {
      headers: auth(tokenValue),
    });

    expect(response.statusCode).toBe(200);
    expect(response.json().map((role: { title: string }) => role.title)).toEqual([
      'Cherry',
      'banana',
      'Apple',
    ]);
  });

  it('sorts active before inactive', async () => {
    const tokenValue = await token(getApp().app);
    await clearRoles(getApp().db);
    for (const [title, status] of [
      ['Retired A', 'inactive'],
      ['Current A', 'active'],
      ['Retired B', 'inactive'],
      ['Current B', 'active'],
    ] as const) {
      await seedRole(getApp().db, { title, status });
    }

    const response = await api(getApp().app).get(`${ROLES_URL}?_sort=status`, {
      headers: auth(tokenValue),
    });

    expect(response.statusCode).toBe(200);
    expect(response.json().map((role: { status: string }) => role.status)).toEqual([
      'active',
      'active',
      'inactive',
      'inactive',
    ]);
  });

  it('sorts by createdAt desc and updatedAt asc', async () => {
    const tokenValue = await token(getApp().app);
    await clearRoles(getApp().db);
    await seedRole(getApp().db, {
      title: 'Middle',
      createdAt: instant(2),
      updatedAt: instant(3),
    });
    await seedRole(getApp().db, {
      title: 'Newest',
      createdAt: instant(3),
      updatedAt: instant(1),
    });
    await seedRole(getApp().db, {
      title: 'Oldest',
      createdAt: instant(1),
      updatedAt: instant(2),
    });

    const byCreated = await api(getApp().app).get(`${ROLES_URL}?_sort=createdAt&_order=desc`, {
      headers: auth(tokenValue),
    });
    const byUpdated = await api(getApp().app).get(`${ROLES_URL}?_sort=updatedAt&_order=asc`, {
      headers: auth(tokenValue),
    });

    expect(byCreated.json().map((role: { title: string }) => role.title)).toEqual([
      'Newest',
      'Middle',
      'Oldest',
    ]);
    expect(byUpdated.json().map((role: { title: string }) => role.title)).toEqual([
      'Newest',
      'Oldest',
      'Middle',
    ]);
  });

  it('breaks sort ties by id ascending', async () => {
    const tokenValue = await token(getApp().app);
    await clearRoles(getApp().db);
    const shared = instant(2);
    await seedRole(getApp().db, { id: 'rol_zulu', title: 'Zulu', createdAt: shared });
    await seedRole(getApp().db, { id: 'rol_alpha', title: 'Alpha', createdAt: shared });

    const response = await api(getApp().app).get(`${ROLES_URL}?_sort=createdAt`, {
      headers: auth(tokenValue),
    });

    expect(response.statusCode).toBe(200);
    expect(response.json().map((role: { id: string }) => role.id)).toEqual([
      'rol_alpha',
      'rol_zulu',
    ]);
  });

  it('rejects an unknown sort field with 400', async () => {
    const tokenValue = await token(getApp().app);

    const response = await api(getApp().app).get(`${ROLES_URL}?_sort=bogus`, {
      headers: auth(tokenValue),
    });

    expect(response.statusCode).toBe(400);
    expect(response.json().code).toBe('validation_error');
    expect(response.json().detail).toBe('Unknown sort field.');
  });

  it('rejects negative and empty pagination bounds with 422', async () => {
    const tokenValue = await token(getApp().app);

    const negative = await api(getApp().app).get(`${ROLES_URL}?_start=-1`, {
      headers: auth(tokenValue),
    });
    const empty = await api(getApp().app).get(`${ROLES_URL}?_end=`, {
      headers: auth(tokenValue),
    });

    expect(negative.statusCode).toBe(422);
    expect(negative.json().code).toBe('validation_error');
    expect(empty.statusCode).toBe(422);
    expect(empty.json().code).toBe('validation_error');
  });

  it('rejects an invalid order with 422', async () => {
    const tokenValue = await token(getApp().app);

    const response = await api(getApp().app).get(`${ROLES_URL}?_order=sideways`, {
      headers: auth(tokenValue),
    });

    expect(response.statusCode).toBe(422);
    expect(response.json().code).toBe('validation_error');
  });

  it('combines filters with pagination', async () => {
    const tokenValue = await token(getApp().app);
    await clearRoles(getApp().db);
    for (const [title, status] of [
      ['Ship A', 'active'],
      ['Ship B', 'active'],
      ['Ship C', 'active'],
      ['Write tests', 'active'],
      ['Ship retired', 'inactive'],
    ] as const) {
      await seedRole(getApp().db, { title, status });
    }

    const response = await api(getApp().app).get(
      `${ROLES_URL}?title_like=ship&status=active&_start=0&_end=2`,
      { headers: auth(tokenValue) },
    );

    expect(response.statusCode).toBe(200);
    expect(response.headers['x-total-count']).toBe('3');
    expect(response.json().map((role: { title: string }) => role.title)).toEqual([
      'Ship A',
      'Ship B',
    ]);
  });
});
