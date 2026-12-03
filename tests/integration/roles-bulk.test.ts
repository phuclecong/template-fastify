import { randomUUID } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import type { AppInstance } from '../../src/app.js';
import type { DbClient } from '../../src/db/client.js';
import { roles, userRoles } from '../../src/db/schema/index.js';
import { assertContractResponse } from '../support/contract.js';
import {
  adminToken,
  auth,
  createDeletedUser,
  memberToken,
  PASSWORD,
} from '../support/auth.js';
import { api } from '../support/request.js';
import { useTestApp } from '../support/app.js';

const ROLES_URL = '/api/v1/roles';
const BULK_URL = `${ROLES_URL}/bulk`;
const BULK_DELETE_URL = `${ROLES_URL}/bulk-delete`;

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

async function newRole(
  app: AppInstance,
  token: string,
  options: { title: string; description?: string | null; status?: 'active' | 'inactive' },
): Promise<RoleBody> {
  const payload: Record<string, unknown> = { title: options.title };
  if (options.description !== undefined) {
    payload.description = options.description;
  }
  if (options.status !== undefined) {
    payload.status = options.status;
  }
  const response = await api(app).post(ROLES_URL, { payload, headers: auth(token) });
  expect(response.statusCode).toBe(201);
  return response.json() as RoleBody;
}

function bulkUpdate(app: AppInstance, token: string, payload: Record<string, unknown>) {
  return api(app).patch(BULK_URL, { payload, headers: auth(token) });
}

function bulkDelete(app: AppInstance, token: string, payload: Record<string, unknown>) {
  return api(app).post(BULK_DELETE_URL, { payload, headers: auth(token) });
}

async function getRole(app: AppInstance, token: string, roleId: string): Promise<RoleBody> {
  const response = await api(app).get(`${ROLES_URL}/${roleId}`, { headers: auth(token) });
  expect(response.statusCode).toBe(200);
  return response.json() as RoleBody;
}

async function currentUserId(app: AppInstance, token: string): Promise<string> {
  const response = await api(app).get('/api/v1/users/me', { headers: auth(token) });
  expect(response.statusCode).toBe(200);
  return response.json().id as string;
}

/** Assign a Role directly; the role-set HTTP endpoint is a later ticket. */
async function holdRole(db: DbClient, userId: string, roleId: string): Promise<void> {
  await db.orm.insert(userRoles).values({ userId, roleId });
}

async function registerUser(app: AppInstance, email = 'ada@example.com'): Promise<string> {
  const response = await api(app).post('/api/v1/auth/register', {
    payload: { name: 'Ada Lovelace', email, password: PASSWORD },
  });
  expect(response.statusCode).toBe(201);
  return response.json().user.id as string;
}

async function seedRawRole(db: DbClient, title: string): Promise<string> {
  const id = `rol_${randomUUID()}`;
  const now = new Date();
  await db.orm.insert(roles).values({
    id,
    title,
    description: null,
    status: 'active',
    createdAt: now,
    updatedAt: now,
  });
  return id;
}

describe('role bulk operations', () => {
  const getApp = useTestApp({ seedRoles: true });

  describe('PATCH /roles/bulk', () => {
    it('requires authentication', async () => {
      const response = await api(getApp().app).patch(BULK_URL, {
        payload: { ids: ['rol_member'] },
      });

      expect(response.statusCode).toBe(401);
      expect(response.json().code).toBe('unauthorized');
    });

    it('is forbidden for non-administrators', async () => {
      const token = await memberToken(getApp().app);

      const response = await bulkUpdate(getApp().app, token, {
        ids: ['rol_member'],
        description: 'Nope',
      });

      expect(response.statusCode).toBe(403);
      expect(response.json().code).toBe('forbidden');
    });

    it('applies fields to every id and bumps updatedAt', async () => {
      const token = await adminToken(getApp().app, getApp().db);
      const first = await newRole(getApp().app, token, {
        title: 'Editor',
        description: 'Can edit posts',
      });
      const second = await newRole(getApp().app, token, { title: 'Reviewer' });

      const response = await bulkUpdate(getApp().app, token, {
        ids: [first.id, second.id],
        description: '  Shared  ',
        status: 'inactive',
      });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ updated: 2, failed: [] });
      await assertContractResponse('bulkUpdateRoles', 200, response.json());

      for (const created of [first, second]) {
        const stored = await getRole(getApp().app, token, created.id);
        expect(stored.description).toBe('Shared');
        expect(stored.status).toBe('inactive');
        expect(stored.updatedAt).not.toBe(created.updatedAt);
      }
    });

    it('records the acting administrator as last updater', async () => {
      const token = await adminToken(getApp().app, getApp().db);
      const adminId = await currentUserId(getApp().app, token);
      const first = await newRole(getApp().app, token, { title: 'Editor' });
      const second = await newRole(getApp().app, token, { title: 'Reviewer' });

      const response = await bulkUpdate(getApp().app, token, {
        ids: [first.id, second.id],
        status: 'inactive',
      });

      expect(response.statusCode).toBe(200);
      for (const created of [first, second]) {
        const stored = await getRole(getApp().app, token, created.id);
        expect(stored.createdBy).toBe(adminId);
        expect(stored.updatedBy).toBe(adminId);
        expect(stored.updatedAt).not.toBe(created.updatedAt);
      }
    });

    it('ignores client-supplied audit fields', async () => {
      const token = await adminToken(getApp().app, getApp().db);
      const adminId = await currentUserId(getApp().app, token);
      const created = await newRole(getApp().app, token, { title: 'Editor' });

      const response = await bulkUpdate(getApp().app, token, {
        ids: [created.id],
        status: 'inactive',
        createdBy: 'usr_forged',
        updatedBy: 'usr_forged',
      });

      expect(response.statusCode).toBe(200);
      const stored = await getRole(getApp().app, token, created.id);
      expect(stored.createdBy).toBe(adminId);
      expect(stored.updatedBy).toBe(adminId);
    });

    it('deduplicates ids', async () => {
      const token = await adminToken(getApp().app, getApp().db);
      const created = await newRole(getApp().app, token, { title: 'Editor' });

      const response = await bulkUpdate(getApp().app, token, {
        ids: [created.id, created.id],
        status: 'inactive',
      });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ updated: 1, failed: [] });
      expect((await getRole(getApp().app, token, created.id)).status).toBe('inactive');
    });

    it('reports unknown ids as not_found', async () => {
      const token = await adminToken(getApp().app, getApp().db);
      const created = await newRole(getApp().app, token, { title: 'Editor' });

      const response = await bulkUpdate(getApp().app, token, {
        ids: [created.id, 'rol_missing'],
        status: 'inactive',
      });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({
        updated: 1,
        failed: [{ id: 'rol_missing', reason: 'not_found' }],
      });
    });

    it('reports system_role when setting a System Role inactive', async () => {
      const token = await adminToken(getApp().app, getApp().db);
      const custom = await newRole(getApp().app, token, { title: 'Editor' });

      const response = await bulkUpdate(getApp().app, token, {
        ids: ['rol_admin', 'rol_member', custom.id],
        status: 'inactive',
      });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({
        updated: 1,
        failed: [
          { id: 'rol_admin', reason: 'system_role' },
          { id: 'rol_member', reason: 'system_role' },
        ],
      });
      expect((await getRole(getApp().app, token, 'rol_admin')).status).toBe('active');
      expect((await getRole(getApp().app, token, custom.id)).status).toBe('inactive');
    });

    it('treats an over-length description as per-id validation', async () => {
      const token = await adminToken(getApp().app, getApp().db);
      const first = await newRole(getApp().app, token, {
        title: 'Editor',
        description: 'Can edit posts',
      });
      const second = await newRole(getApp().app, token, { title: 'Reviewer' });

      const response = await bulkUpdate(getApp().app, token, {
        ids: [first.id, second.id],
        description: 'x'.repeat(501),
      });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({
        updated: 0,
        failed: [
          { id: first.id, reason: 'validation' },
          { id: second.id, reason: 'validation' },
        ],
      });
      const stored = await getRole(getApp().app, token, first.id);
      expect(stored.description).toBe('Can edit posts');
      expect(stored.updatedAt).toBe(first.updatedAt);
    });

    it('trims and clears the description', async () => {
      const token = await adminToken(getApp().app, getApp().db);
      const created = await newRole(getApp().app, token, {
        title: 'Editor',
        description: 'Can edit posts',
      });

      const cleared = await bulkUpdate(getApp().app, token, {
        ids: [created.id],
        description: null,
      });
      expect(cleared.statusCode).toBe(200);
      expect(cleared.json()).toEqual({ updated: 1, failed: [] });
      expect((await getRole(getApp().app, token, created.id)).description).toBeNull();

      const blank = await bulkUpdate(getApp().app, token, {
        ids: [created.id],
        description: '   ',
      });
      expect(blank.statusCode).toBe(200);
      expect((await getRole(getApp().app, token, created.id)).description).toBeNull();

      const atLimit = await bulkUpdate(getApp().app, token, {
        ids: [created.id],
        description: 'z'.repeat(500),
      });
      expect(atLimit.statusCode).toBe(200);
      expect((await getRole(getApp().app, token, created.id)).description).toBe('z'.repeat(500));
    });

    it('only status leaves the description unchanged', async () => {
      const token = await adminToken(getApp().app, getApp().db);
      const created = await newRole(getApp().app, token, {
        title: 'Editor',
        description: 'Can edit posts',
      });

      const response = await bulkUpdate(getApp().app, token, {
        ids: [created.id],
        status: 'inactive',
      });

      expect(response.statusCode).toBe(200);
      const stored = await getRole(getApp().app, token, created.id);
      expect(stored.status).toBe('inactive');
      expect(stored.description).toBe('Can edit posts');
    });

    it('rejects a title with 400', async () => {
      const token = await adminToken(getApp().app, getApp().db);
      const created = await newRole(getApp().app, token, { title: 'Editor' });

      const response = await bulkUpdate(getApp().app, token, {
        ids: [created.id],
        title: 'Hacked',
      });

      expect(response.statusCode).toBe(400);
      expect(response.json().code).toBe('validation_error');
      expect(response.json().detail).toBe('A title cannot be bulk updated.');
      expect((await getRole(getApp().app, token, created.id)).title).toBe('Editor');
    });

    it('requires description or status', async () => {
      const token = await adminToken(getApp().app, getApp().db);
      const created = await newRole(getApp().app, token, { title: 'Editor' });

      const response = await bulkUpdate(getApp().app, token, { ids: [created.id] });

      expect(response.statusCode).toBe(400);
      expect(response.json().code).toBe('validation_error');
      expect(response.json().detail).toBe('At least one of description or status is required.');
    });

    it('rejects empty or malformed ids', async () => {
      const token = await adminToken(getApp().app, getApp().db);

      const noIds = await bulkUpdate(getApp().app, token, { description: 'x' });
      const emptyIds = await bulkUpdate(getApp().app, token, { ids: [], description: 'x' });
      const nonArray = await bulkUpdate(getApp().app, token, {
        ids: 'rol_member',
        description: 'x',
      });
      const nonString = await bulkUpdate(getApp().app, token, { ids: [1], description: 'x' });

      for (const response of [noIds, emptyIds, nonArray, nonString]) {
        expect(response.statusCode).toBe(400);
        expect(response.json().code).toBe('validation_error');
        expect(response.json().detail).toBe('The ids field must be a non-empty array of strings.');
      }
    });

    it('rejects a malformed body with 400', async () => {
      const token = await adminToken(getApp().app, getApp().db);
      const headers = { ...auth(token), 'content-type': 'application/json' };

      const invalidJson = await api(getApp().app).patch(BULK_URL, {
        payload: '{not json',
        headers,
      });
      const notAnObject = await api(getApp().app).patch(BULK_URL, {
        payload: '[]',
        headers,
      });
      const invalidStatus = await bulkUpdate(getApp().app, token, {
        ids: ['rol_member'],
        status: 'retired',
      });
      const nullStatus = await bulkUpdate(getApp().app, token, {
        ids: ['rol_member'],
        status: null,
      });
      const invalidDescription = await bulkUpdate(getApp().app, token, {
        ids: ['rol_member'],
        description: 42,
      });

      for (const response of [
        invalidJson,
        notAnObject,
        invalidStatus,
        nullStatus,
        invalidDescription,
      ]) {
        expect(response.statusCode).toBe(400);
        expect(response.json().code).toBe('validation_error');
      }
      expect(invalidJson.json().detail).toBe('The request body is malformed.');
      expect(notAnObject.json().detail).toBe('The request body is malformed.');
      expect(invalidStatus.json().detail).toBe('The status must be active or inactive.');
      expect(nullStatus.json().detail).toBe('The status must be active or inactive.');
      expect(invalidDescription.json().detail).toBe(
        'The description must be a string or null.',
      );
    });

    it('reports a duplicate not_found id once', async () => {
      const token = await adminToken(getApp().app, getApp().db);

      const response = await bulkUpdate(getApp().app, token, {
        ids: ['rol_missing', 'rol_missing'],
        status: 'inactive',
      });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({
        updated: 0,
        failed: [{ id: 'rol_missing', reason: 'not_found' }],
      });
    });

    it('classifies each id independently', async () => {
      const token = await adminToken(getApp().app, getApp().db);
      const created = await newRole(getApp().app, token, { title: 'Editor' });

      const response = await bulkUpdate(getApp().app, token, {
        ids: ['rol_missing', created.id],
        description: 'x'.repeat(501),
      });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({
        updated: 0,
        failed: [
          { id: 'rol_missing', reason: 'not_found' },
          { id: created.id, reason: 'validation' },
        ],
      });
    });

    it('reports a deleted role as not_found', async () => {
      const token = await adminToken(getApp().app, getApp().db);
      const deletedRole = await newRole(getApp().app, token, { title: 'Retired' });
      const liveRole = await newRole(getApp().app, token, { title: 'Editor' });
      expect(
        (await api(getApp().app).delete(`${ROLES_URL}/${deletedRole.id}`, { headers: auth(token) }))
          .statusCode,
      ).toBe(204);

      const response = await bulkUpdate(getApp().app, token, {
        ids: [deletedRole.id, liveRole.id],
        status: 'inactive',
      });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({
        updated: 1,
        failed: [{ id: deletedRole.id, reason: 'not_found' }],
      });
    });
  });

  describe('POST /roles/bulk-delete', () => {
    it('requires authentication', async () => {
      const response = await api(getApp().app).post(BULK_DELETE_URL, {
        payload: { ids: ['rol_member'] },
      });

      expect(response.statusCode).toBe(401);
      expect(response.json().code).toBe('unauthorized');
    });

    it('is forbidden for non-administrators', async () => {
      const token = await memberToken(getApp().app);

      const response = await bulkDelete(getApp().app, token, { ids: ['rol_member'] });

      expect(response.statusCode).toBe(403);
      expect(response.json().code).toBe('forbidden');
    });

    it('removes unused roles and deduplicates ids', async () => {
      const token = await adminToken(getApp().app, getApp().db);
      const first = await newRole(getApp().app, token, { title: 'Editor' });
      const second = await newRole(getApp().app, token, { title: 'Reviewer' });

      const response = await bulkDelete(getApp().app, token, {
        ids: [first.id, second.id, first.id],
      });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ deleted: 2, failed: [] });
      await assertContractResponse('bulkDeleteRoles', 200, response.json());
      for (const created of [first, second]) {
        const fetched = await api(getApp().app).get(`${ROLES_URL}/${created.id}`, {
          headers: auth(token),
        });
        expect(fetched.statusCode).toBe(404);
      }
    });

    it('reports not_found per id', async () => {
      const token = await adminToken(getApp().app, getApp().db);
      const created = await newRole(getApp().app, token, { title: 'Editor' });

      const response = await bulkDelete(getApp().app, token, {
        ids: [created.id, 'rol_missing'],
      });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({
        deleted: 1,
        failed: [{ id: 'rol_missing', reason: 'not_found' }],
      });
    });

    it('reports system_role before referenced', async () => {
      const token = await adminToken(getApp().app, getApp().db);

      // The Administrator holds rol_admin, so checking references first would
      // wrongly report `referenced`; the System Role guard must win.
      const response = await bulkDelete(getApp().app, token, { ids: ['rol_admin'] });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({
        deleted: 0,
        failed: [{ id: 'rol_admin', reason: 'system_role' }],
      });
      expect((await getRole(getApp().app, token, 'rol_admin')).id).toBe('rol_admin');
    });

    it('reports a role held by a live user as referenced', async () => {
      const token = await adminToken(getApp().app, getApp().db);
      const created = await newRole(getApp().app, token, { title: 'Editor' });
      const userId = await registerUser(getApp().app);
      await holdRole(getApp().db, userId, created.id);

      const response = await bulkDelete(getApp().app, token, { ids: [created.id] });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({
        deleted: 0,
        failed: [{ id: created.id, reason: 'referenced' }],
      });
      expect((await getRole(getApp().app, token, created.id)).id).toBe(created.id);
    });

    it('reports a mixed batch each id once in order', async () => {
      const token = await adminToken(getApp().app, getApp().db);
      const unused = await newRole(getApp().app, token, { title: 'Editor' });
      const held = await newRole(getApp().app, token, { title: 'Reviewer' });
      const userId = await registerUser(getApp().app);
      await holdRole(getApp().db, userId, held.id);

      const response = await bulkDelete(getApp().app, token, {
        ids: ['rol_missing', 'rol_admin', held.id, unused.id, unused.id],
      });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({
        deleted: 1,
        failed: [
          { id: 'rol_missing', reason: 'not_found' },
          { id: 'rol_admin', reason: 'system_role' },
          { id: held.id, reason: 'referenced' },
        ],
      });
    });

    it('rejects empty or malformed ids with 400', async () => {
      const token = await adminToken(getApp().app, getApp().db);
      const headers = { ...auth(token), 'content-type': 'application/json' };

      const noIds = await bulkDelete(getApp().app, token, {});
      const emptyIds = await bulkDelete(getApp().app, token, { ids: [] });
      const nonArray = await bulkDelete(getApp().app, token, { ids: 'rol_member' });
      const nonString = await bulkDelete(getApp().app, token, { ids: [null] });
      const invalidJson = await api(getApp().app).post(BULK_DELETE_URL, {
        payload: '{not json',
        headers,
      });

      for (const response of [noIds, emptyIds, nonArray, nonString, invalidJson]) {
        expect(response.statusCode).toBe(400);
        expect(response.json().code).toBe('validation_error');
      }
      expect(invalidJson.json().detail).toBe('The request body is malformed.');
    });

    it('reports a deleted role as not_found', async () => {
      const token = await adminToken(getApp().app, getApp().db);
      const role = await newRole(getApp().app, token, { title: 'Editor' });
      expect(
        (await api(getApp().app).delete(`${ROLES_URL}/${role.id}`, { headers: auth(token) }))
          .statusCode,
      ).toBe(204);

      const response = await bulkDelete(getApp().app, token, { ids: [role.id] });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({
        deleted: 0,
        failed: [{ id: role.id, reason: 'not_found' }],
      });
    });

    it('deletes a role held only by Deleted users', async () => {
      const token = await adminToken(getApp().app, getApp().db);
      const roleId = await seedRawRole(getApp().db, 'Editor');
      const deletedUserId = await createDeletedUser(getApp().db);
      await holdRole(getApp().db, deletedUserId, roleId);

      const response = await bulkDelete(getApp().app, token, { ids: [roleId] });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ deleted: 1, failed: [] });
      const fetched = await api(getApp().app).get(`${ROLES_URL}/${roleId}`, {
        headers: auth(token),
      });
      expect(fetched.statusCode).toBe(404);
    });
  });
});
