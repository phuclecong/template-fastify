import { describe, expect, it } from 'vitest';

import type { DbClient } from '../../src/db/client.js';
import type { AppInstance } from '../../src/app.js';
import { userRoles } from '../../src/db/schema/index.js';
import { assertContractResponse } from '../support/contract.js';
import { adminToken, auth, createDeletedUser, memberToken, PASSWORD } from '../support/auth.js';
import { api } from '../support/request.js';
import { useTestApp } from '../support/app.js';

const ROLES_URL = '/api/v1/roles';

interface RoleBody {
  id: string;
  title: string;
  description: string | null;
  status: 'active' | 'inactive';
  createdAt: string;
  updatedAt: string;
  createdBy: string | null;
  updatedBy: string | null;
}

function create(app: AppInstance, token: string, payload: Record<string, unknown>) {
  return api(app).post(ROLES_URL, { payload, headers: auth(token) });
}

function patch(app: AppInstance, token: string, roleId: string, payload: Record<string, unknown>) {
  return api(app).patch(`${ROLES_URL}/${roleId}`, { payload, headers: auth(token) });
}

function remove(app: AppInstance, token: string, roleId: string) {
  return api(app).delete(`${ROLES_URL}/${roleId}`, { headers: auth(token) });
}

async function newRole(
  app: AppInstance,
  token: string,
  options: { title: string; description?: string; status?: string },
): Promise<RoleBody> {
  const payload: Record<string, unknown> = { title: options.title };
  if (options.description !== undefined) {
    payload.description = options.description;
  }
  if (options.status !== undefined) {
    payload.status = options.status;
  }
  const response = await create(app, token, payload);
  expect(response.statusCode).toBe(201);
  return response.json();
}

async function userId(app: AppInstance, token: string): Promise<string> {
  const response = await api(app).get('/api/v1/users/me', { headers: auth(token) });
  expect(response.statusCode).toBe(200);
  return response.json().id;
}

async function holdRole(db: DbClient, userIdValue: string, roleId: string): Promise<void> {
  await db.orm.insert(userRoles).values({ userId: userIdValue, roleId });
}

describe('role catalogue writes', () => {
  const getApp = useTestApp({ seedRoles: true });

  it('creates a role with trimmed input and the active default', async () => {
    const token = await adminToken(getApp().app, getApp().db);

    const response = await create(getApp().app, token, {
      title: '  Editor  ',
      description: '  Can edit posts  ',
    });

    expect(response.statusCode).toBe(201);
    const body = response.json() as RoleBody;
    expect(body.id).toMatch(/^rol_/);
    expect(body.title).toBe('Editor');
    expect(body.description).toBe('Can edit posts');
    expect(body.status).toBe('active');
    expect(body.createdAt).toBe(body.updatedAt);
    await assertContractResponse('createRole', 201, body);

    const fetched = await api(getApp().app).get(`${ROLES_URL}/${body.id}`, {
      headers: auth(token),
    });
    expect(fetched.statusCode).toBe(200);
    expect(fetched.json()).toEqual(body);
  });

  it('records the acting administrator as creator and updater', async () => {
    const token = await adminToken(getApp().app, getApp().db);
    const adminId = await userId(getApp().app, token);

    const response = await create(getApp().app, token, { title: 'Editor' });

    expect(response.statusCode).toBe(201);
    expect(response.json().createdBy).toBe(adminId);
    expect(response.json().updatedBy).toBe(adminId);
  });

  it('leaves the seeded System Roles with null audit actors', async () => {
    const token = await adminToken(getApp().app, getApp().db);

    for (const roleId of ['rol_admin', 'rol_member']) {
      const response = await api(getApp().app).get(`${ROLES_URL}/${roleId}`, {
        headers: auth(token),
      });
      expect(response.statusCode).toBe(200);
      expect(response.json().createdBy).toBeNull();
      expect(response.json().updatedBy).toBeNull();
    }
  });

  it('creates a rol_-prefixed 40-character id', async () => {
    const token = await adminToken(getApp().app, getApp().db);

    const response = await create(getApp().app, token, { title: 'Editor' });

    expect(response.statusCode).toBe(201);
    const roleId = response.json().id as string;
    expect(roleId).toMatch(/^rol_[0-9a-f-]{36}$/);
    expect(roleId).toHaveLength(40);
  });

  it('stores a blank description as null', async () => {
    const token = await adminToken(getApp().app, getApp().db);

    const response = await create(getApp().app, token, {
      title: 'Editor',
      description: '   ',
    });

    expect(response.statusCode).toBe(201);
    expect(response.json().description).toBeNull();
  });

  it('requires authentication to create', async () => {
    const response = await api(getApp().app).post(ROLES_URL, {
      payload: { title: 'Editor' },
    });

    expect(response.statusCode).toBe(401);
    expect(response.json().code).toBe('unauthorized');
  });

  it('forbids a non-administrator from creating', async () => {
    const token = await memberToken(getApp().app);

    const response = await create(getApp().app, token, { title: 'Editor' });

    expect(response.statusCode).toBe(403);
    expect(response.json().code).toBe('forbidden');
  });

  it('rejects a live duplicate title case-insensitively with 409', async () => {
    const token = await adminToken(getApp().app, getApp().db);
    expect((await create(getApp().app, token, { title: 'Editor' })).statusCode).toBe(201);

    const sameCase = await create(getApp().app, token, { title: 'Editor' });
    const differentCase = await create(getApp().app, token, { title: '  eDiToR  ' });

    expect(sameCase.statusCode).toBe(409);
    expect(sameCase.json().code).toBe('conflict');
    expect(differentCase.statusCode).toBe(409);
    expect(differentCase.json().code).toBe('conflict');
  });

  it('validates trimmed title and description lengths', async () => {
    const token = await adminToken(getApp().app, getApp().db);

    const blankTitle = await create(getApp().app, token, { title: '   ' });
    const longTitle = await create(getApp().app, token, { title: 'x'.repeat(101) });
    const longDescription = await create(getApp().app, token, {
      title: 'Editor',
      description: 'x'.repeat(501),
    });
    const atLimit = await create(getApp().app, token, {
      title: 'y'.repeat(100),
      description: 'z'.repeat(500),
    });

    expect(blankTitle.statusCode).toBe(422);
    expect(longTitle.statusCode).toBe(422);
    expect(longDescription.statusCode).toBe(422);
    expect(atLimit.statusCode).toBe(201);
    expect(atLimit.json().title).toBe('y'.repeat(100));
    expect(atLimit.json().description).toBe('z'.repeat(500));
  });

  it('accepts an explicit inactive status', async () => {
    const token = await adminToken(getApp().app, getApp().db);

    const response = await create(getApp().app, token, {
      title: 'Retired',
      status: 'inactive',
    });

    expect(response.statusCode).toBe(201);
    expect(response.json().status).toBe('inactive');
  });

  it('patches only the supplied fields', async () => {
    const token = await adminToken(getApp().app, getApp().db);
    const created = await newRole(getApp().app, token, {
      title: 'Editor',
      description: 'Can edit posts',
    });

    const response = await patch(getApp().app, token, created.id, {
      title: '  Senior Editor  ',
    });

    expect(response.statusCode).toBe(200);
    const body = response.json() as RoleBody;
    expect(body.id).toBe(created.id);
    expect(body.title).toBe('Senior Editor');
    expect(body.description).toBe('Can edit posts');
    expect(body.status).toBe('active');
    expect(body.createdAt).toBe(created.createdAt);
    await assertContractResponse('updateRole', 200, body);
  });

  it('ignores server-managed fields', async () => {
    const token = await adminToken(getApp().app, getApp().db);
    const created = await newRole(getApp().app, token, { title: 'Editor' });

    const response = await patch(getApp().app, token, created.id, {
      id: 'rol_hacked',
      createdAt: '2000-01-01T00:00:00Z',
      updatedAt: '2000-01-01T00:00:00Z',
      title: 'Editor',
    });

    expect(response.statusCode).toBe(200);
    const body = response.json() as RoleBody;
    expect(body.id).toBe(created.id);
    expect(body.createdAt).toBe(created.createdAt);
    expect(body.updatedAt).not.toBe('2000-01-01T00:00:00Z');
  });

  it('records the acting administrator as the last updater', async () => {
    const token = await adminToken(getApp().app, getApp().db);
    const adminId = await userId(getApp().app, token);
    const seeded = await api(getApp().app).get(`${ROLES_URL}/rol_admin`, {
      headers: auth(token),
    });
    expect(seeded.json().createdBy).toBeNull();
    expect(seeded.json().updatedBy).toBeNull();

    const response = await patch(getApp().app, token, 'rol_admin', {
      title: 'Workspace Owner',
    });

    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.createdBy).toBeNull();
    expect(body.updatedBy).toBe(adminId);
    expect(body.updatedAt).not.toBe(seeded.json().updatedAt);
  });

  it('ignores client-supplied audit fields on create and patch', async () => {
    const token = await adminToken(getApp().app, getApp().db);
    const adminId = await userId(getApp().app, token);

    const created = await create(getApp().app, token, {
      title: 'Editor',
      createdBy: 'usr_forged',
      updatedBy: 'usr_forged',
    });
    expect(created.statusCode).toBe(201);
    expect(created.json().createdBy).toBe(adminId);
    expect(created.json().updatedBy).toBe(adminId);

    const patched = await patch(getApp().app, token, created.json().id, {
      description: 'Edited',
      createdBy: 'usr_forged',
      updatedBy: 'usr_forged',
    });
    expect(patched.statusCode).toBe(200);
    expect(patched.json().createdBy).toBe(adminId);
    expect(patched.json().updatedBy).toBe(adminId);
  });

  it('treats an empty patch as a no-op without bumping updatedAt', async () => {
    const token = await adminToken(getApp().app, getApp().db);
    const created = await newRole(getApp().app, token, {
      title: 'Editor',
      description: 'Can edit posts',
    });

    const response = await patch(getApp().app, token, created.id, {});

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual(created);
  });

  it('returns 404 when patching an unknown role', async () => {
    const token = await adminToken(getApp().app, getApp().db);

    const response = await patch(getApp().app, token, 'rol_missing', { title: 'Nope' });

    expect(response.statusCode).toBe(404);
    expect(response.json().code).toBe('not_found');
  });

  it('rejects a duplicate patch title but excludes the role itself', async () => {
    const token = await adminToken(getApp().app, getApp().db);
    const editor = await newRole(getApp().app, token, { title: 'Editor' });
    await newRole(getApp().app, token, { title: 'Reviewer' });

    const conflict = await patch(getApp().app, token, editor.id, { title: 'reviewer' });
    const sameRole = await patch(getApp().app, token, editor.id, { title: 'EDITOR' });

    expect(conflict.statusCode).toBe(409);
    expect(conflict.json().code).toBe('conflict');
    expect(sameRole.statusCode).toBe(200);
    expect(sameRole.json().title).toBe('EDITOR');
  });

  it('clears the description on explicit null or a blank value', async () => {
    const token = await adminToken(getApp().app, getApp().db);
    const created = await newRole(getApp().app, token, {
      title: 'Editor',
      description: 'Can edit posts',
    });

    const explicitNull = await patch(getApp().app, token, created.id, {
      description: null,
    });
    expect(explicitNull.statusCode).toBe(200);
    expect(explicitNull.json().description).toBeNull();

    const restored = await patch(getApp().app, token, created.id, {
      description: 'Can edit posts',
    });
    expect(restored.json().description).toBe('Can edit posts');

    const blank = await patch(getApp().app, token, created.id, { description: '   ' });
    expect(blank.statusCode).toBe(200);
    expect(blank.json().description).toBeNull();
  });

  it('rejects a null title or status', async () => {
    const token = await adminToken(getApp().app, getApp().db);
    const created = await newRole(getApp().app, token, { title: 'Editor' });

    const nullTitle = await patch(getApp().app, token, created.id, { title: null });
    const nullStatus = await patch(getApp().app, token, created.id, { status: null });

    expect(nullTitle.statusCode).toBe(422);
    expect(nullStatus.statusCode).toBe(422);
  });

  it('bumps updatedAt on a successful write', async () => {
    const token = await adminToken(getApp().app, getApp().db);
    const created = await newRole(getApp().app, token, { title: 'Editor' });
    await new Promise((resolve) => setTimeout(resolve, 5));

    const response = await patch(getApp().app, token, created.id, {
      status: 'inactive',
    });

    expect(response.statusCode).toBe(200);
    expect(response.json().updatedAt).not.toBe(created.updatedAt);
    expect(response.json().status).toBe('inactive');
  });

  it('cannot set a System Role inactive', async () => {
    const token = await adminToken(getApp().app, getApp().db);

    for (const roleId of ['rol_admin', 'rol_member']) {
      const response = await patch(getApp().app, token, roleId, { status: 'inactive' });
      expect(response.statusCode).toBe(409);
      expect(response.json().code).toBe('conflict');
    }

    const unchanged = await api(getApp().app).get(`${ROLES_URL}/rol_admin`, {
      headers: auth(token),
    });
    expect(unchanged.json().status).toBe('active');
  });

  it('renames a System Role without changing its identity', async () => {
    const token = await adminToken(getApp().app, getApp().db);

    const response = await patch(getApp().app, token, 'rol_admin', {
      title: 'Workspace Owner',
    });

    expect(response.statusCode).toBe(200);
    expect(response.json().id).toBe('rol_admin');
    expect(response.json().title).toBe('Workspace Owner');

    // Authorization is by identity, so the renamed System Role still gates writes.
    const created = await create(getApp().app, token, { title: 'Editor' });
    expect(created.statusCode).toBe(201);
  });

  it('deletes an unused custom role', async () => {
    const token = await adminToken(getApp().app, getApp().db);
    const created = await newRole(getApp().app, token, { title: 'Editor' });

    const response = await remove(getApp().app, token, created.id);

    expect(response.statusCode).toBe(204);
    expect(response.body).toBe('');
    const fetched = await api(getApp().app).get(`${ROLES_URL}/${created.id}`, {
      headers: auth(token),
    });
    expect(fetched.statusCode).toBe(404);
  });

  it('excludes deleted roles from lists, filters, and totals and reuses the title', async () => {
    const token = await adminToken(getApp().app, getApp().db);
    const created = await newRole(getApp().app, token, { title: 'Editor' });
    expect((await remove(getApp().app, token, created.id)).statusCode).toBe(204);

    const list = await api(getApp().app).get(ROLES_URL, { headers: auth(token) });
    expect(list.headers['x-total-count']).toBe('2');
    expect(list.json().map((role: RoleBody) => role.id)).not.toContain(created.id);

    const filtered = await api(getApp().app).get(`${ROLES_URL}?title_like=editor`, {
      headers: auth(token),
    });
    expect(filtered.headers['x-total-count']).toBe('0');

    const recreated = await create(getApp().app, token, { title: 'eDiToR' });
    expect(recreated.statusCode).toBe(201);
    expect(recreated.json().id).not.toBe(created.id);
  });

  it('rejects deleting a System Role', async () => {
    const token = await adminToken(getApp().app, getApp().db);

    for (const roleId of ['rol_admin', 'rol_member']) {
      const response = await remove(getApp().app, token, roleId);
      expect(response.statusCode).toBe(409);
      expect(response.json().code).toBe('conflict');
    }

    const stillThere = await api(getApp().app).get(`${ROLES_URL}/rol_admin`, {
      headers: auth(token),
    });
    expect(stillThere.statusCode).toBe(200);
  });

  it('rejects deleting a role held by a live user', async () => {
    const token = await adminToken(getApp().app, getApp().db);
    const created = await newRole(getApp().app, token, { title: 'Editor' });
    const registered = await api(getApp().app).post('/api/v1/auth/register', {
      payload: { name: 'Ada Lovelace', email: 'ada@example.com', password: PASSWORD },
    });
    await holdRole(getApp().db, registered.json().user.id, created.id);

    const response = await remove(getApp().app, token, created.id);

    expect(response.statusCode).toBe(409);
    expect(response.json().code).toBe('conflict');
    expect(response.json().detail).toBe('A role held by a user cannot be deleted.');
  });

  it('deletes a role held only by Deleted users', async () => {
    const token = await adminToken(getApp().app, getApp().db);
    const created = await newRole(getApp().app, token, { title: 'Editor' });
    const deletedUserId = await createDeletedUser(getApp().db);
    await holdRole(getApp().db, deletedUserId, created.id);

    const response = await remove(getApp().app, token, created.id);

    expect(response.statusCode).toBe(204);
  });

  it('returns 404 when deleting an unknown role', async () => {
    const token = await adminToken(getApp().app, getApp().db);

    const response = await remove(getApp().app, token, 'rol_missing');

    expect(response.statusCode).toBe(404);
    expect(response.json().code).toBe('not_found');
  });

  it('requires authentication to patch and delete', async () => {
    const patched = await api(getApp().app).patch(`${ROLES_URL}/rol_member`, {
      payload: { title: 'Nope' },
    });
    const deleted = await api(getApp().app).delete(`${ROLES_URL}/rol_member`);

    expect(patched.statusCode).toBe(401);
    expect(patched.json().code).toBe('unauthorized');
    expect(deleted.statusCode).toBe(401);
    expect(deleted.json().code).toBe('unauthorized');
  });

  it('forbids non-administrators from patching and deleting', async () => {
    const token = await memberToken(getApp().app);

    const patched = await patch(getApp().app, token, 'rol_member', { title: 'Nope' });
    const deleted = await remove(getApp().app, token, 'rol_member');

    expect(patched.statusCode).toBe(403);
    expect(patched.json().code).toBe('forbidden');
    expect(deleted.statusCode).toBe(403);
    expect(deleted.json().code).toBe('forbidden');
  });
});
