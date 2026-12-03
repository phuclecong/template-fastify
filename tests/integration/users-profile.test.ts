import type { InjectOptions } from 'fastify';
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

interface AuthBody {
  accessToken: string;
  refreshToken: string;
  user: {
    id: string;
    name: string;
    email: string;
    roles: Array<{ id: string; title: string; status: string }>;
    hasPassword: boolean;
    createdAt: string;
    updatedAt: string;
    createdBy: string | null;
    updatedBy: string | null;
  };
}

async function register(
  app: AppInstance,
  overrides: Partial<{ name: string; email: string; password: string }> = {},
): Promise<AuthBody> {
  const response = await api(app).post(REGISTER_URL, {
    payload: {
      name: overrides.name ?? 'Ada Lovelace',
      email: overrides.email ?? 'ada@example.com',
      password: overrides.password ?? PASSWORD,
    },
  });
  expect(response.statusCode).toBe(201);
  return response.json();
}

function patchMe(
  app: AppInstance,
  payload: InjectOptions['payload'],
  headers: Record<string, string> = {},
) {
  return api(app).patch(ME_URL, { payload, headers });
}

describe('PATCH /api/v1/users/me', () => {
  const getApp = useTestApp({ seedRoles: true });

  it('trims and persists the name, returns the full User, and conforms to the contract', async () => {
    const registered = await register(getApp().app);

    const response = await patchMe(
      getApp().app,
      { name: '  Ada Byron  ' },
      auth(registered.accessToken),
    );

    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.name).toBe('Ada Byron');
    expect(Object.keys(body).sort()).toEqual([
      'createdAt',
      'createdBy',
      'email',
      'hasPassword',
      'id',
      'name',
      'roles',
      'updatedAt',
      'updatedBy',
    ]);
    expect(body.hasPassword).toBe(true);
    expect(body.roles).toEqual([{ id: 'rol_member', title: 'Member', status: 'active' }]);
    await assertContractResponse('updateCurrentUser', 200, body);

    const read = await api(getApp().app).get(ME_URL, {
      headers: auth(registered.accessToken),
    });
    expect(read.statusCode).toBe(200);
    expect(read.json().name).toBe('Ada Byron');
  });

  it('records the caller as updater and leaves identity fields alone', async () => {
    const registered = await register(getApp().app);
    const before = registered.user;

    const response = await patchMe(
      getApp().app,
      { name: 'Ada Renamed' },
      auth(registered.accessToken),
    );

    expect(response.statusCode).toBe(200);
    const after = response.json();
    expect(after.id).toBe(before.id);
    expect(after.email).toBe(before.email);
    expect(after.roles).toEqual(before.roles);
    expect(after.createdAt).toBe(before.createdAt);
    expect(after.createdBy).toBe(before.createdBy);
    expect(after.updatedBy).toBe(before.id);
    expect(new Date(after.updatedAt).getTime()).toBeGreaterThan(
      new Date(before.updatedAt).getTime(),
    );
  });

  it('advances the audit pair even when the trimmed name is unchanged', async () => {
    const registered = await register(getApp().app);
    const before = registered.user;

    const response = await patchMe(
      getApp().app,
      { name: `  ${before.name}  ` },
      auth(registered.accessToken),
    );

    expect(response.statusCode).toBe(200);
    const after = response.json();
    expect(after.name).toBe(before.name);
    expect(after.updatedBy).toBe(before.id);
    expect(after.updatedAt).not.toBe(before.updatedAt);
  });

  it.each([
    [{}, 'A name is required.'],
    [{ name: null }, 'A name is required.'],
    [{ name: 42 }, 'A name is required.'],
    [{ name: '' }, 'The name must be between 1 and 100 characters.'],
    [{ name: '   ' }, 'The name must be between 1 and 100 characters.'],
    [{ name: 'a'.repeat(101) }, 'The name must be between 1 and 100 characters.'],
  ])('rejects an invalid name %j with 400 and persists nothing', async (payload, detail) => {
    const registered = await register(getApp().app);

    const response = await patchMe(getApp().app, payload, auth(registered.accessToken));

    expect(response.statusCode).toBe(400);
    const body = response.json();
    expect(body.code).toBe('validation_error');
    expect(body.detail).toBe(detail);
    await assertContractResponse('updateCurrentUser', 400, body);

    const read = await api(getApp().app).get(ME_URL, {
      headers: auth(registered.accessToken),
    });
    expect(read.json().name).toBe('Ada Lovelace');
  });

  it('accepts the 100 character boundary', async () => {
    const registered = await register(getApp().app);
    const name = 'a'.repeat(100);

    const response = await patchMe(getApp().app, { name }, auth(registered.accessToken));

    expect(response.statusCode).toBe(200);
    expect(response.json().name).toBe(name);
  });

  it('ignores a supplied email field', async () => {
    const registered = await register(getApp().app);

    const response = await patchMe(
      getApp().app,
      { name: 'Ada Renamed', email: 'evil@example.com' },
      auth(registered.accessToken),
    );

    expect(response.statusCode).toBe(200);
    expect(response.json().name).toBe('Ada Renamed');
    expect(response.json().email).toBe('ada@example.com');

    const read = await api(getApp().app).get(ME_URL, {
      headers: auth(registered.accessToken),
    });
    expect(read.json().email).toBe('ada@example.com');
  });

  it.each([
    ['', 'empty body'],
    ['{', 'malformed JSON'],
    ['[]', 'JSON array'],
    ['"Ada"', 'JSON string'],
  ])('rejects %s (%s) with 400 validation_error', async (payload) => {
    const registered = await register(getApp().app);

    const response = await api(getApp().app).patch(ME_URL, {
      payload,
      headers: { ...auth(registered.accessToken), 'content-type': 'application/json' },
    });

    expect(response.statusCode).toBe(400);
    const body = response.json();
    expect(body.code).toBe('validation_error');
    expect(body.detail).toBe('The request body is malformed.');
    await assertContractResponse('updateCurrentUser', 400, body);
  });

  it('rejects a missing or invalid bearer token with 401 unauthorized', async () => {
    const missing = await api(getApp().app).patch(ME_URL, { payload: { name: 'Nobody' } });
    expect(missing.statusCode).toBe(401);
    expect(missing.json().code).toBe('unauthorized');

    const invalid = await api(getApp().app).patch(ME_URL, {
      payload: { name: 'Nobody' },
      headers: auth('not-a-valid-token'),
    });
    expect(invalid.statusCode).toBe(401);
    expect(invalid.json().code).toBe('unauthorized');
  });

  it('rejects a Deleted user with 401 unauthorized', async () => {
    const registered = await register(getApp().app);
    await getApp().db.pool.query('UPDATE users SET deleted_at = now() WHERE id = $1', [
      registered.user.id,
    ]);

    const response = await patchMe(getApp().app, { name: 'Ghost' }, auth(registered.accessToken));

    expect(response.statusCode).toBe(401);
    expect(response.json().code).toBe('unauthorized');
  });

  it('keeps the session and password valid', async () => {
    const registered = await register(getApp().app);
    const { accessToken, refreshToken } = registered;

    const response = await patchMe(getApp().app, { name: 'Ada Renamed' }, auth(accessToken));
    expect(response.statusCode).toBe(200);

    const me = await api(getApp().app).get(ME_URL, { headers: auth(accessToken) });
    expect(me.statusCode).toBe(200);

    const login = await api(getApp().app).post(LOGIN_URL, {
      payload: { email: 'ada@example.com', password: PASSWORD },
    });
    expect(login.statusCode).toBe(200);
    expect(login.json().user.name).toBe('Ada Renamed');

    const refreshed = await api(getApp().app).post(REFRESH_URL, {
      payload: { refreshToken },
    });
    expect(refreshed.statusCode).toBe(200);
    expect(refreshed.json().user.name).toBe('Ada Renamed');
  });
});
