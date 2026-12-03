import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import type { AppInstance } from '../../src/app.js';
import { assertContractResponse } from '../support/contract.js';
import { auth, PASSWORD } from '../support/auth.js';
import { api } from '../support/request.js';
import { useTestApp } from '../support/app.js';

const REGISTER_URL = '/api/v1/auth/register';
const LOGIN_URL = '/api/v1/auth/login';
const REFRESH_URL = '/api/v1/auth/refresh';
const LOGOUT_URL = '/api/v1/auth/logout';
const ME_URL = '/api/v1/users/me';

interface AccessTokenClaims {
  sub: string;
  sid: string;
  pv?: number;
}

interface AuthBody {
  accessToken: string;
  refreshToken: string;
  user: { id: string; email: string; hasPassword: boolean };
}

async function register(
  app: AppInstance,
  email = 'ada@example.com',
  password = PASSWORD,
): Promise<AuthBody> {
  const response = await api(app).post(REGISTER_URL, {
    payload: { name: 'Ada Lovelace', email, password },
  });
  expect(response.statusCode).toBe(201);
  return response.json();
}

function login(app: AppInstance, email = 'ada@example.com', password = PASSWORD) {
  return api(app).post(LOGIN_URL, { payload: { email, password } });
}

function refresh(app: AppInstance, refreshToken: string) {
  return api(app).post(REFRESH_URL, { payload: { refreshToken } });
}

function logout(app: AppInstance, accessToken: string) {
  return api(app).post(LOGOUT_URL, { headers: auth(accessToken) });
}

function sidOf(app: AppInstance, accessToken: string): string {
  return app.jwt.verify<AccessTokenClaims>(accessToken).sid;
}

describe('POST /api/v1/auth/login', () => {
  const getApp = useTestApp({ seedRoles: true });

  it('returns 200 with tokens and the user', async () => {
    const registered = await register(getApp().app);

    const response = await login(getApp().app);

    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(Object.keys(body).sort()).toEqual(['accessToken', 'refreshToken', 'user']);
    await assertContractResponse('login', 200, body);
    expect(body.user.email).toBe('ada@example.com');
    expect(body.user.roles).toEqual([{ id: 'rol_member', title: 'Member', status: 'active' }]);
    expect(body.user.id).toBe(registered.user.id);
    expect(body.accessToken).toBeTruthy();
    expect(body.refreshToken).toBeTruthy();

    const claims = getApp().app.jwt.verify<AccessTokenClaims>(body.accessToken);
    expect(claims.sub).toBe(registered.user.id);
    expect(claims.sid).toBeTruthy();
  });

  it('rejects a wrong password with 401 invalid_credentials', async () => {
    await register(getApp().app);

    const response = await login(getApp().app, 'ada@example.com', 'wrong password here');

    expect(response.statusCode).toBe(401);
    expect(response.json().code).toBe('invalid_credentials');
  });

  it('rejects an unknown email with 401 invalid_credentials', async () => {
    const response = await login(getApp().app, 'nobody@example.com');

    expect(response.statusCode).toBe(401);
    expect(response.json().code).toBe('invalid_credentials');
  });

  it('rejects a Deleted User with 401 invalid_credentials', async () => {
    const registered = await register(getApp().app);
    await getApp().db.pool.query('UPDATE users SET deleted_at = now() WHERE id = $1', [
      registered.user.id,
    ]);

    const response = await login(getApp().app);

    expect(response.statusCode).toBe(401);
    expect(response.json().code).toBe('invalid_credentials');
  });
});

describe('refresh, logout, and /users/me', () => {
  const getApp = useTestApp({ seedRoles: true });

  it('login, refresh, and logout leave the User audit fields unchanged', async () => {
    const registered = await register(getApp().app);
    const originalUser = registered.user;

    const loggedIn = await login(getApp().app);
    expect(loggedIn.statusCode).toBe(200);
    expect(loggedIn.json().user).toEqual(originalUser);

    const refreshed = await refresh(getApp().app, loggedIn.json().refreshToken);
    expect(refreshed.statusCode).toBe(200);
    await assertContractResponse('refresh', 200, refreshed.json());
    expect(refreshed.json().user).toEqual(originalUser);

    expect((await logout(getApp().app, refreshed.json().accessToken)).statusCode).toBe(204);

    // Access tokens are not session-bound: logout revokes refresh, not the
    // already-minted access token (matching the reference).
    const me = await api(getApp().app).get(ME_URL, {
      headers: auth(registered.accessToken),
    });
    expect(me.statusCode).toBe(200);
    await assertContractResponse('getCurrentUser', 200, me.json());
    expect(me.json()).toEqual(originalUser);
  });

  it('stores only the refresh token hash with a 30 day lifetime', async () => {
    const registered = await register(getApp().app);

    const stored = await getApp().db.pool.query<{
      refresh_token_hash: string;
      created_at: Date;
      expires_at: Date;
    }>('SELECT refresh_token_hash, created_at, expires_at FROM sessions WHERE user_id = $1', [
      registered.user.id,
    ]);
    const session = stored.rows[0];
    expect(session).toBeDefined();
    const expectedHash = createHash('sha256').update(registered.refreshToken).digest('hex');
    expect(session?.refresh_token_hash).toBe(expectedHash);
    expect(session?.refresh_token_hash).not.toBe(registered.refreshToken);
    const lifetimeDays =
      ((session?.expires_at.getTime() ?? 0) - (session?.created_at.getTime() ?? 0)) / 86_400_000;
    expect(Math.round(lifetimeDays)).toBe(30);
  });

  it('rotates the refresh token within the same session', async () => {
    const registered = await register(getApp().app);

    const response = await refresh(getApp().app, registered.refreshToken);

    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(Object.keys(body).sort()).toEqual(['accessToken', 'refreshToken', 'user']);
    expect(body.refreshToken).not.toBe(registered.refreshToken);
    expect(body.refreshToken).toBeTruthy();
    expect(body.accessToken).toBeTruthy();
    expect(body.user.id).toBe(registered.user.id);
    expect(sidOf(getApp().app, body.accessToken)).toBe(
      sidOf(getApp().app, registered.accessToken),
    );
  });

  it('revokes the session when an already-rotated refresh token is reused', async () => {
    const registered = await register(getApp().app);

    const rotated = await refresh(getApp().app, registered.refreshToken);
    expect(rotated.statusCode).toBe(200);
    const newRefresh = rotated.json().refreshToken;

    const stale = await refresh(getApp().app, registered.refreshToken);
    expect(stale.statusCode).toBe(401);
    expect(stale.json().code).toBe('unauthorized');

    // The whole session is gone: even the newest refresh token now fails.
    const revoked = await refresh(getApp().app, newRefresh);
    expect(revoked.statusCode).toBe(401);
    expect(revoked.json().code).toBe('unauthorized');
  });

  it('rejects an unknown refresh token with 401', async () => {
    const response = await refresh(getApp().app, 'not-a-real-token');

    expect(response.statusCode).toBe(401);
    expect(response.json().code).toBe('unauthorized');
  });

  it('logout revokes the session so its refresh token stops working', async () => {
    const registered = await register(getApp().app);

    expect((await logout(getApp().app, registered.accessToken)).statusCode).toBe(204);

    const after = await refresh(getApp().app, registered.refreshToken);
    expect(after.statusCode).toBe(401);
  });

  it('logout requires a bearer token and is idempotent', async () => {
    const without = await api(getApp().app).post(LOGOUT_URL);
    expect(without.statusCode).toBe(401);
    expect(without.json().code).toBe('unauthorized');

    const registered = await register(getApp().app);
    expect((await logout(getApp().app, registered.accessToken)).statusCode).toBe(204);
    expect((await logout(getApp().app, registered.accessToken)).statusCode).toBe(204);
  });

  it('returns 401 for a Deleted User on /users/me', async () => {
    const registered = await register(getApp().app);
    await getApp().db.pool.query('UPDATE users SET deleted_at = now() WHERE id = $1', [
      registered.user.id,
    ]);

    const response = await api(getApp().app).get(ME_URL, {
      headers: auth(registered.accessToken),
    });

    expect(response.statusCode).toBe(401);
    expect(response.json().code).toBe('unauthorized');
  });

  it('rejects an access token whose password version is stale', async () => {
    const registered = await register(getApp().app);
    await getApp().db.pool.query('UPDATE users SET password_version = 1 WHERE id = $1', [
      registered.user.id,
    ]);

    const response = await api(getApp().app).get(ME_URL, {
      headers: auth(registered.accessToken),
    });

    expect(response.statusCode).toBe(401);
    expect(response.json().code).toBe('unauthorized');
  });
});
