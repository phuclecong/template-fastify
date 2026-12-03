import { beforeAll, describe, expect, it } from 'vitest';

import type { AppInstance } from '../../src/app.js';
import type { DbClient } from '../../src/db/client.js';
import { auth, createAdmin, PASSWORD } from '../support/auth.js';
import { api } from '../support/request.js';
import { useTestApp } from '../support/app.js';

const AUTH_PROBE = '/_test/require-auth';
const ADMIN_PROBE = '/_test/require-admin';

async function memberToken(app: AppInstance): Promise<string> {
  const response = await api(app).post('/api/v1/auth/register', {
    payload: { name: 'Ada Lovelace', email: 'ada@example.com', password: PASSWORD },
  });
  expect(response.statusCode).toBe(201);
  return response.json().accessToken;
}

async function adminToken(app: AppInstance, db: DbClient): Promise<string> {
  await createAdmin(db);
  const response = await api(app).post('/api/v1/auth/login', {
    payload: { email: 'admin@example.com', password: PASSWORD },
  });
  expect(response.statusCode).toBe(200);
  return response.json().accessToken;
}

describe('shared auth guards', () => {
  const getApp = useTestApp({ seedRoles: true });

  beforeAll(() => {
    const app = getApp().app;
    app.get(AUTH_PROBE, { preHandler: app.requireAuth }, async (request) => ({
      userId: request.authUser?.id,
    }));
    app.get(ADMIN_PROBE, { preHandler: app.requireAdmin }, async () => ({ ok: true }));
  });

  it('requireAuth rejects a missing or malformed bearer token with 401', async () => {
    const missing = await api(getApp().app).get(AUTH_PROBE);
    expect(missing.statusCode).toBe(401);
    expect(missing.json().code).toBe('unauthorized');

    const malformed = await api(getApp().app).get(AUTH_PROBE, {
      headers: { authorization: 'Basic abc' },
    });
    expect(malformed.statusCode).toBe(401);
  });

  it('requireAuth resolves the live User and rejects a Deleted User', async () => {
    const token = await memberToken(getApp().app);

    const ok = await api(getApp().app).get(AUTH_PROBE, { headers: auth(token) });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().userId).toBeTruthy();

    await getApp().db.pool.query('UPDATE users SET deleted_at = now() WHERE email = $1', [
      'ada@example.com',
    ]);

    const deleted = await api(getApp().app).get(AUTH_PROBE, { headers: auth(token) });
    expect(deleted.statusCode).toBe(401);
    expect(deleted.json().code).toBe('unauthorized');
  });

  it('requireAdmin returns 403 forbidden for a Member', async () => {
    const token = await memberToken(getApp().app);

    const response = await api(getApp().app).get(ADMIN_PROBE, { headers: auth(token) });

    expect(response.statusCode).toBe(403);
    const body = response.json();
    expect(body.code).toBe('forbidden');
    expect(body.detail).toBe('You do not have permission to perform this action.');
  });

  it('requireAdmin admits an Administrator', async () => {
    const token = await adminToken(getApp().app, getApp().db);

    const response = await api(getApp().app).get(ADMIN_PROBE, { headers: auth(token) });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ ok: true });
  });

  it('requireAdmin rejects an anonymous request with 401 rather than 403', async () => {
    const response = await api(getApp().app).get(ADMIN_PROBE);

    expect(response.statusCode).toBe(401);
    expect(response.json().code).toBe('unauthorized');
  });
});
