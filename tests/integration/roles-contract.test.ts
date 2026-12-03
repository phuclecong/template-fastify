import { describe, expect, it } from 'vitest';

import { assertContractResponse } from '../support/contract.js';
import { adminToken, auth } from '../support/auth.js';
import { api } from '../support/request.js';
import { useTestApp } from '../support/app.js';

const ROLES_URL = '/api/v1/roles';

/**
 * Response-conformance coverage for the five Role catalogue operations.
 *
 * They validate their actual Fastify responses against the frozen contract's
 * success schemas; DELETE has no response body, so only its 204 is asserted.
 */
describe('role catalogue contract conformance', () => {
  const getApp = useTestApp({ seedRoles: true });

  it('conforms for list, create, get, update, and delete', async () => {
    const app = getApp().app;
    const token = await adminToken(app, getApp().db);
    const headers = auth(token);

    const created = await api(app).post(ROLES_URL, {
      payload: { title: 'Contract Role', description: 'Conformance' },
      headers,
    });
    expect(created.statusCode).toBe(201);
    await assertContractResponse('createRole', 201, created.json());
    const roleId = created.json().id as string;

    const list = await api(app).get(ROLES_URL, { headers });
    expect(list.statusCode).toBe(200);
    await assertContractResponse('listRoles', 200, list.json());

    const fetched = await api(app).get(`${ROLES_URL}/${roleId}`, { headers });
    expect(fetched.statusCode).toBe(200);
    await assertContractResponse('getRole', 200, fetched.json());

    const updated = await api(app).patch(`${ROLES_URL}/${roleId}`, {
      payload: { description: 'Updated' },
      headers,
    });
    expect(updated.statusCode).toBe(200);
    await assertContractResponse('updateRole', 200, updated.json());

    const deleted = await api(app).delete(`${ROLES_URL}/${roleId}`, { headers });
    expect(deleted.statusCode).toBe(204);
    expect(deleted.body).toBe('');
  });

  it('conforms for bulk update and bulk delete, including per-id failures', async () => {
    const app = getApp().app;
    const token = await adminToken(app, getApp().db);
    const headers = auth(token);

    const updatedRole = await api(app).post(ROLES_URL, {
      payload: { title: 'Bulk Contract Role' },
      headers,
    });
    expect(updatedRole.statusCode).toBe(201);
    const roleId = updatedRole.json().id as string;

    const bulkUpdate = await api(app).patch(`${ROLES_URL}/bulk`, {
      payload: { ids: [roleId, 'rol_missing'], status: 'inactive' },
      headers,
    });
    expect(bulkUpdate.statusCode).toBe(200);
    await assertContractResponse('bulkUpdateRoles', 200, bulkUpdate.json());

    const bulkDelete = await api(app).post(`${ROLES_URL}/bulk-delete`, {
      payload: { ids: ['rol_admin', roleId, 'rol_missing'] },
      headers,
    });
    expect(bulkDelete.statusCode).toBe(200);
    await assertContractResponse('bulkDeleteRoles', 200, bulkDelete.json());
  });
});
