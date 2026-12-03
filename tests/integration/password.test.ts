import { describe, expect, it } from 'vitest';

import type { AppInstance } from '../../src/app.js';
import { assertContractResponse } from '../support/contract.js';
import { auth, PASSWORD } from '../support/auth.js';
import { api } from '../support/request.js';
import { useTestApp } from '../support/app.js';

const REGISTER_URL = '/api/v1/auth/register';
const LOGIN_URL = '/api/v1/auth/login';
const REFRESH_URL = '/api/v1/auth/refresh';
const ME_URL = '/api/v1/users/me';
const PASSWORD_URL = '/api/v1/password';

const OLD_PASSWORD = PASSWORD;
const NEW_PASSWORD = 'brand new secret phrase';

interface AuthBody {
  accessToken: string;
  refreshToken: string;
  user: {
    id: string;
    createdAt: string;
    updatedAt: string;
    createdBy: string | null;
    updatedBy: string | null;
  };
}

interface AccessTokenClaims {
  sub: string;
  sid: string;
  pv?: number;
}

async function register(
  app: AppInstance,
  overrides: Partial<{ email: string; password: string }> = {},
): Promise<AuthBody> {
  const response = await api(app).post(REGISTER_URL, {
    payload: {
      name: 'Ada Lovelace',
      email: overrides.email ?? 'ada@example.com',
      password: overrides.password ?? OLD_PASSWORD,
    },
  });
  expect(response.statusCode).toBe(201);
  return response.json();
}

function login(app: AppInstance, password = OLD_PASSWORD) {
  return api(app).post(LOGIN_URL, {
    payload: { email: 'ada@example.com', password },
  });
}

function updatePassword(
  app: AppInstance,
  accessToken: string,
  currentPassword: string = OLD_PASSWORD,
  newPassword: string = NEW_PASSWORD,
) {
  return api(app).put(PASSWORD_URL, {
    payload: { currentPassword, newPassword },
    headers: auth(accessToken),
  });
}

describe('PUT /api/v1/password', () => {
  const getApp = useTestApp({ seedRoles: true });

  it('returns 204 and rotates the credentials', async () => {
    const registered = await register(getApp().app);

    const response = await updatePassword(getApp().app, registered.accessToken);

    expect(response.statusCode).toBe(204);
    expect(response.body).toBe('');

    const oldLogin = await login(getApp().app, OLD_PASSWORD);
    expect(oldLogin.statusCode).toBe(401);
    expect(oldLogin.json().code).toBe('invalid_credentials');

    const newLogin = await login(getApp().app, NEW_PASSWORD);
    expect(newLogin.statusCode).toBe(200);
  });

  it('records the user as its own updater but does not bump the password version', async () => {
    const registered = await register(getApp().app);
    const before = registered.user;
    const pvBefore = getApp().app.jwt.verify<AccessTokenClaims>(registered.accessToken).pv;

    const response = await updatePassword(getApp().app, registered.accessToken);
    expect(response.statusCode).toBe(204);

    const me = await api(getApp().app).get(ME_URL, {
      headers: auth(registered.accessToken),
    });
    expect(me.statusCode).toBe(200);
    const after = me.json();
    expect(after.id).toBe(before.id);
    expect(after.createdAt).toBe(before.createdAt);
    expect(after.createdBy).toBe(registered.user.createdBy);
    expect(after.updatedBy).toBe(registered.user.id);
    expect(new Date(after.updatedAt).getTime()).toBeGreaterThan(
      new Date(before.updatedAt).getTime(),
    );

    // The current access token still resolves: `pv` did not change.
    expect(getApp().app.jwt.verify<AccessTokenClaims>(registered.accessToken).pv).toBe(pvBefore);
    const stored = await getApp().db.pool.query<{ password_version: number }>(
      'SELECT password_version FROM users WHERE id = $1',
      [registered.user.id],
    );
    expect(stored.rows[0]?.password_version).toBe(0);
  });

  it('rejects a wrong current password with 400 validation_error and changes nothing', async () => {
    const registered = await register(getApp().app);

    const response = await updatePassword(
      getApp().app,
      registered.accessToken,
      'totally wrong password',
      NEW_PASSWORD,
    );

    expect(response.statusCode).toBe(400);
    const body = response.json();
    expect(body.code).toBe('validation_error');
    expect(body.detail).toBe('Current password is incorrect.');
    await assertContractResponse('updatePassword', 400, body);

    const oldLogin = await login(getApp().app, OLD_PASSWORD);
    expect(oldLogin.statusCode).toBe(200);
  });

  it('revokes every other session while keeping the current one', async () => {
    const first = await register(getApp().app);

    const second = await login(getApp().app);
    expect(second.statusCode).toBe(200);
    const secondBody: AuthBody = second.json();

    const response = await updatePassword(getApp().app, secondBody.accessToken);
    expect(response.statusCode).toBe(204);

    const firstRefresh = await api(getApp().app).post(REFRESH_URL, {
      payload: { refreshToken: first.refreshToken },
    });
    expect(firstRefresh.statusCode).toBe(401);
    expect(firstRefresh.json().code).toBe('unauthorized');

    const keptRefresh = await api(getApp().app).post(REFRESH_URL, {
      payload: { refreshToken: secondBody.refreshToken },
    });
    expect(keptRefresh.statusCode).toBe(200);
  });

  it('rejects a missing bearer token with 401 unauthorized', async () => {
    const response = await api(getApp().app).put(PASSWORD_URL, {
      payload: { currentPassword: OLD_PASSWORD, newPassword: NEW_PASSWORD },
    });

    expect(response.statusCode).toBe(401);
    expect(response.json().code).toBe('unauthorized');
  });

  it('rejects a too-short new password with 422 validation_error', async () => {
    const registered = await register(getApp().app);

    const response = await updatePassword(
      getApp().app,
      registered.accessToken,
      OLD_PASSWORD,
      'short',
    );

    expect(response.statusCode).toBe(422);
    expect(response.json().code).toBe('validation_error');

    // Nothing changed.
    const oldLogin = await login(getApp().app, OLD_PASSWORD);
    expect(oldLogin.statusCode).toBe(200);
  });
});
