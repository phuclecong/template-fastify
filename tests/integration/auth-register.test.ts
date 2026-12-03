import { describe, expect, it } from 'vitest';

import type { AppInstance } from '../../src/app.js';
import { verifyPassword } from '../../src/lib/password.js';
import { assertContractResponse } from '../support/contract.js';
import { api } from '../support/request.js';
import { PASSWORD, createDeletedUser } from '../support/auth.js';
import { useTestApp } from '../support/app.js';

const URL = '/api/v1/auth/register';

interface AccessTokenClaims {
  sub: string;
  sid: string;
  pv: number;
  iat: number;
  exp: number;
}

function register(
  app: AppInstance,
  overrides: Partial<{ name: string; email: string; password: string }> = {},
) {
  return api(app).post(URL, {
    payload: {
      name: overrides.name ?? 'Ada Lovelace',
      email: overrides.email ?? 'ada@example.com',
      password: overrides.password ?? PASSWORD,
    },
  });
}

describe('POST /api/v1/auth/register', () => {
  const getApp = useTestApp({ seedRoles: true });

  it('returns 201 with tokens and a Member whose audit actor is itself', async () => {
    const response = await register(getApp().app);

    expect(response.statusCode).toBe(201);
    const body = response.json();
    expect(Object.keys(body).sort()).toEqual(['accessToken', 'refreshToken', 'user']);
    await assertContractResponse('register', 201, body);

    const user = body.user;
    expect(Object.keys(user).sort()).toEqual([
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
    expect(user.hasPassword).toBe(true);
    expect(user.name).toBe('Ada Lovelace');
    expect(user.email).toBe('ada@example.com');
    expect(user.roles).toEqual([{ id: 'rol_member', title: 'Member', status: 'active' }]);
    expect(user.id).toBeTruthy();
    // Self-registration is its own Audit actor, recorded at one instant.
    expect(user.createdBy).toBe(user.id);
    expect(user.updatedBy).toBe(user.id);
    expect(user.createdAt).toBe(user.updatedAt);

    expect(body.accessToken).toBeTruthy();
    expect(body.refreshToken).toBeTruthy();
    expect(body.accessToken).not.toBe(body.refreshToken);

    const claims = getApp().app.jwt.verify<AccessTokenClaims>(body.accessToken);
    expect(claims.sub).toBe(user.id);
    expect(typeof claims.sid).toBe('string');
    expect(claims.sid.length).toBeGreaterThan(0);
    expect(claims.pv).toBe(0);
    expect(claims.exp).toBeGreaterThan(claims.iat);
    // Access tokens live for the configured 15 minutes.
    expect((claims.exp ?? 0) - (claims.iat ?? 0)).toBe(15 * 60);

    const stored = await getApp().db.pool.query<{ hashed_password: string }>(
      'SELECT hashed_password FROM users WHERE id = $1',
      [user.id],
    );
    const hash = stored.rows[0]?.hashed_password ?? '';
    expect(hash).toMatch(/^\$argon2id\$/);
    expect(hash).not.toBe(PASSWORD);
    expect(await verifyPassword(hash, PASSWORD)).toBe(true);
  });

  it('ignores client-supplied audit fields', async () => {
    const response = await api(getApp().app).post(URL, {
      payload: {
        name: 'Ada Lovelace',
        email: 'ada@example.com',
        password: PASSWORD,
        createdBy: 'forged-user',
        updatedBy: 'forged-user',
        createdAt: '2000-01-01T00:00:00Z',
        updatedAt: '2000-01-01T00:00:00Z',
      },
    });

    expect(response.statusCode).toBe(201);
    const user = response.json().user;
    expect(user.createdBy).toBe(user.id);
    expect(user.updatedBy).toBe(user.id);
    expect(user.createdAt).toBe(user.updatedAt);
    expect(user.createdAt).not.toBe('2000-01-01T00:00:00Z');
  });

  it('lowercases and trims the email', async () => {
    const response = await register(getApp().app, { email: '  Alice@Example.COM  ' });

    expect(response.statusCode).toBe(201);
    expect(response.json().user.email).toBe('alice@example.com');
  });

  it('rejects a live duplicate email case-insensitively with 409 conflict', async () => {
    expect((await register(getApp().app, { email: 'Alice@Example.com' })).statusCode).toBe(201);

    const second = await register(getApp().app, { email: 'alice@example.com' });

    expect(second.statusCode).toBe(409);
    const body = second.json();
    expect(Object.keys(body).sort()).toEqual([
      'code',
      'detail',
      'message',
      'status',
      'title',
      'type',
    ]);
    expect(body.status).toBe(409);
    expect(body.code).toBe('conflict');
    expect(body.message).toBe(body.detail);
  });

  it('reuses the email of a Deleted User as a new identity', async () => {
    const deletedId = await createDeletedUser(getApp().db, {
      email: 'reborn@example.com',
    });

    const response = await register(getApp().app, { email: 'reborn@example.com' });

    expect(response.statusCode).toBe(201);
    const user = response.json().user;
    expect(user.email).toBe('reborn@example.com');
    expect(user.id).not.toBe(deletedId);
    expect(user.hasPassword).toBe(true);
  });

  it('requires a password of at least 8 characters', async () => {
    const response = await register(getApp().app, { password: 'short' });

    expect(response.statusCode).toBe(422);
    expect(response.json().code).toBe('validation_error');
  });

  it('requires a valid email', async () => {
    const response = await register(getApp().app, { email: 'not-an-email' });

    expect(response.statusCode).toBe(422);
    expect(response.json().code).toBe('validation_error');
  });
});
