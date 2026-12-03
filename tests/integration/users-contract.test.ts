import { describe, expect, it } from 'vitest';

import { MEMBER_ROLE_ID } from '../../src/db/schema/index.js';
import { adminToken, auth, PASSWORD } from '../support/auth.js';
import { assertContractResponse } from '../support/contract.js';
import { api } from '../support/request.js';
import { useTestApp } from '../support/app.js';

const USERS_URL = '/api/v1/users';

/**
 * Response-conformance coverage for the three directory operations added by
 * this ticket. DELETE has no response body, so its 204 is asserted directly.
 */
describe('users directory contract conformance', () => {
  const getApp = useTestApp({ seedRoles: true });

  it('conforms for list, role-set replacement, and delete', async () => {
    const app = getApp().app;
    const token = await adminToken(app, getApp().db);
    const headers = auth(token);

    const registered = await api(app).post('/api/v1/auth/register', {
      payload: { name: 'Ada Lovelace', email: 'ada@example.com', password: PASSWORD },
    });
    expect(registered.statusCode).toBe(201);
    const memberId = registered.json().user.id as string;

    const list = await api(app).get(USERS_URL, { headers });
    expect(list.statusCode).toBe(200);
    await assertContractResponse('listUsers', 200, list.json());

    const updated = await api(app).put(`${USERS_URL}/${memberId}/roles`, {
      payload: { roleIds: [MEMBER_ROLE_ID] },
      headers,
    });
    expect(updated.statusCode).toBe(200);
    await assertContractResponse('updateUserRoles', 200, updated.json());

    const conflict = await api(app).put(`${USERS_URL}/${memberId}/roles`, {
      payload: { roleIds: ['rol_missing'] },
      headers,
    });
    expect(conflict.statusCode).toBe(400);
    await assertContractResponse('updateUserRoles', 400, conflict.json());

    const deleted = await api(app).delete(`${USERS_URL}/${memberId}`, { headers });
    expect(deleted.statusCode).toBe(204);
    expect(deleted.body).toBe('');
  });

  it('conforms for the last-administrator conflict', async () => {
    const app = getApp().app;
    const token = await adminToken(app, getApp().db);
    const adminId = (await api(app).get(`${USERS_URL}/me`, { headers: auth(token) })).json()
      .id as string;

    const response = await api(app).put(`${USERS_URL}/${adminId}/roles`, {
      payload: { roleIds: [MEMBER_ROLE_ID] },
      headers: auth(token),
    });

    expect(response.statusCode).toBe(409);
    await assertContractResponse('updateUserRoles', 409, response.json());
  });

  it('conforms for a forbidden deletion', async () => {
    const app = getApp().app;
    const token = await adminToken(app, getApp().db);
    const adminId = (await api(app).get(`${USERS_URL}/me`, { headers: auth(token) })).json()
      .id as string;

    const response = await api(app).delete(`${USERS_URL}/${adminId}`, {
      headers: auth(token),
    });

    expect(response.statusCode).toBe(403);
    await assertContractResponse('deleteUser', 403, response.json());
  });

  it('conforms for a not-found deletion', async () => {
    const app = getApp().app;
    const token = await adminToken(app, getApp().db);

    const response = await api(app).delete(
      `${USERS_URL}/00000000-0000-0000-0000-000000000000`,
      { headers: auth(token) },
    );

    expect(response.statusCode).toBe(404);
    await assertContractResponse('deleteUser', 404, response.json());
  });
});
