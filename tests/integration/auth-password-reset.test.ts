import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import type { AppInstance } from '../../src/app.js';
import { assertContractResponse } from '../support/contract.js';
import { auth, createDeletedUser, PASSWORD } from '../support/auth.js';
import { api } from '../support/request.js';
import { useTestApp } from '../support/app.js';
import { recordingMailer, tokenFromResetLink } from '../support/mailer.js';

const REGISTER_URL = '/api/v1/auth/register';
const FORGOT_URL = '/api/v1/auth/forgot-password';
const RESET_URL = '/api/v1/auth/reset-password';
const LOGIN_URL = '/api/v1/auth/login';
const REFRESH_URL = '/api/v1/auth/refresh';
const ME_URL = '/api/v1/users/me';

const NEW_PASSWORD = 'brand new secret phrase';

interface AuthBody {
  accessToken: string;
  refreshToken: string;
  user: { id: string; createdAt: string; updatedAt: string };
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

function forgot(app: AppInstance, email: string) {
  return api(app).post(FORGOT_URL, { payload: { email } });
}

function reset(app: AppInstance, token: string, newPassword: string) {
  return api(app).post(RESET_URL, { payload: { token, newPassword } });
}

function login(app: AppInstance, email: string, password: string) {
  return api(app).post(LOGIN_URL, { payload: { email, password } });
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

describe('POST /api/v1/auth/forgot-password', () => {
  const getApp = useTestApp({ seedRoles: true });

  it('delivers the link once and answers 202 without leaking the token', async () => {
    await register(getApp().app);
    const mailer = recordingMailer(getApp().app);

    const response = await forgot(getApp().app, 'Ada@Example.COM');

    expect(response.statusCode).toBe(202);
    expect(response.body).toBe('');
    expect(mailer.sent).toHaveLength(1);
    const sent = mailer.sent[0];
    expect(sent?.to).toBe('ada@example.com');
    expect(sent?.expiresInMinutes).toBe(30);
    const token = tokenFromResetLink(sent?.resetLink ?? '');
    expect(sent?.resetLink).toBe(
      `http://localhost:5173/reset-password?token=${encodeURIComponent(token)}`,
    );
    expect(response.body).not.toContain(token);
  });

  it('treats unknown and Deleted addresses identically', async () => {
    await createDeletedUser(getApp().db, { email: 'deleted@example.com' });
    const mailer = recordingMailer(getApp().app);

    const unknown = await forgot(getApp().app, 'nobody@example.com');
    const deleted = await forgot(getApp().app, 'deleted@example.com');

    expect(unknown.statusCode).toBe(202);
    expect(deleted.statusCode).toBe(202);
    expect(unknown.body).toBe('');
    expect(deleted.body).toBe('');
    expect(mailer.sent).toEqual([]);
  });

  it('stays 202 when email delivery fails', async () => {
    await register(getApp().app);
    getApp().app.mailer = {
      async sendPasswordReset(): Promise<void> {
        throw new Error('transport down');
      },
    };

    const response = await forgot(getApp().app, 'ada@example.com');

    expect(response.statusCode).toBe(202);
    expect(response.body).toBe('');
  });

  it('rejects a malformed address with 400 validation_error', async () => {
    const response = await forgot(getApp().app, 'not-an-email');

    expect(response.statusCode).toBe(400);
    const body = response.json();
    expect(body.code).toBe('validation_error');
    expect(body.type).toBe('https://api.example.com/problems/validation_error');
    await assertContractResponse('forgotPassword', 400, body);
  });

  it('requires an email field with 422 validation_error', async () => {
    const response = await api(getApp().app).post(FORGOT_URL, { payload: {} });

    expect(response.statusCode).toBe(422);
    expect(response.json().code).toBe('validation_error');
  });

  it('supersedes the previous token so only the newest one redeems', async () => {
    await register(getApp().app);
    const mailer = recordingMailer(getApp().app);

    await forgot(getApp().app, 'ada@example.com');
    await forgot(getApp().app, 'ada@example.com');
    const first = tokenFromResetLink(mailer.sent[0]?.resetLink ?? '');
    const second = tokenFromResetLink(mailer.sent[1]?.resetLink ?? '');
    expect(first).not.toBe(second);

    const superseded = await reset(getApp().app, first, NEW_PASSWORD);
    expect(superseded.statusCode).toBe(400);
    expect(superseded.json().code).toBe('invalid_token');

    expect((await reset(getApp().app, second, NEW_PASSWORD)).statusCode).toBe(204);
  });

  it('stores only the token hash with a 30 minute lifetime', async () => {
    await register(getApp().app);
    const mailer = recordingMailer(getApp().app);

    await forgot(getApp().app, 'ada@example.com');
    const token = tokenFromResetLink(mailer.sent[0]?.resetLink ?? '');

    const stored = await getApp().db.pool.query<{
      token_hash: string;
      created_at: Date;
      expires_at: Date;
    }>('SELECT token_hash, created_at, expires_at FROM password_reset_tokens');

    expect(stored.rows).toHaveLength(1);
    expect(stored.rows[0]?.token_hash).toBe(sha256(token));
    expect(stored.rows[0]?.token_hash).not.toContain(token);
    const lifetimeMinutes =
      ((stored.rows[0]?.expires_at.getTime() ?? 0) - (stored.rows[0]?.created_at.getTime() ?? 0)) /
      60_000;
    expect(Math.round(lifetimeMinutes)).toBe(30);
  });
});

describe('POST /api/v1/auth/reset-password', () => {
  const getApp = useTestApp({ seedRoles: true });

  it('sets the new password, consumes the token, and answers 204', async () => {
    await register(getApp().app);
    const mailer = recordingMailer(getApp().app);
    await forgot(getApp().app, 'ada@example.com');
    const token = tokenFromResetLink(mailer.sent[0]?.resetLink ?? '');

    const response = await reset(getApp().app, token, NEW_PASSWORD);

    expect(response.statusCode).toBe(204);
    expect(response.body).toBe('');
    expect((await login(getApp().app, 'ada@example.com', PASSWORD)).statusCode).toBe(401);
    expect((await login(getApp().app, 'ada@example.com', NEW_PASSWORD)).statusCode).toBe(200);

    const replay = await reset(getApp().app, token, 'another secret phrase');
    expect(replay.statusCode).toBe(400);
    expect(replay.json().code).toBe('invalid_token');
  });

  it('rejects invalid, expired, and Deleted-user tokens', async () => {
    const invalid = await reset(getApp().app, 'not-a-real-token', NEW_PASSWORD);
    expect(invalid.statusCode).toBe(400);
    const invalidBody = invalid.json();
    expect(invalidBody.code).toBe('invalid_token');
    expect(invalidBody.type).toBe('https://api.example.com/problems/invalid_token');
    expect(invalidBody.title).toBe('Invalid token');
    await assertContractResponse('resetPassword', 400, invalidBody);

    const registered = await register(getApp().app);
    const mailer = recordingMailer(getApp().app);

    await forgot(getApp().app, 'ada@example.com');
    const expiredToken = tokenFromResetLink(mailer.sent[0]?.resetLink ?? '');
    await getApp().db.pool.query(
      `UPDATE password_reset_tokens SET expires_at = now() - interval '1 minute' WHERE token_hash = $1`,
      [sha256(expiredToken)],
    );
    const expired = await reset(getApp().app, expiredToken, NEW_PASSWORD);
    expect(expired.statusCode).toBe(400);
    expect(expired.json().code).toBe('invalid_token');

    // A token issued before the User was Deleted cannot authorise a write.
    await forgot(getApp().app, 'ada@example.com');
    const deletedToken = tokenFromResetLink(mailer.sent[1]?.resetLink ?? '');
    await getApp().db.pool.query('UPDATE users SET deleted_at = now() WHERE id = $1', [
      registered.user.id,
    ]);
    const deleted = await reset(getApp().app, deletedToken, NEW_PASSWORD);
    expect(deleted.statusCode).toBe(400);
    expect(deleted.json().code).toBe('invalid_token');
  });

  it.each([
    ['empty', ''],
    ['whitespace only', '   '],
    ['too short', 'short'],
  ])('rejects a %s password with 400 validation_error', async (_label, password) => {
    const response = await reset(getApp().app, 'irrelevant-token', password);

    expect(response.statusCode).toBe(400);
    const body = response.json();
    expect(body.code).toBe('validation_error');
    await assertContractResponse('resetPassword', 400, body);
  });

  it('requires token and newPassword with 422 validation_error', async () => {
    const response = await api(getApp().app).post(RESET_URL, { payload: {} });

    expect(response.statusCode).toBe(422);
    expect(response.json().code).toBe('validation_error');
  });

  it('revokes every Session issued before the reset', async () => {
    const registered = await register(getApp().app);
    const second = await login(getApp().app, 'ada@example.com', PASSWORD);
    expect(second.statusCode).toBe(200);
    const secondBody = second.json() as AuthBody;

    const mailer = recordingMailer(getApp().app);
    await forgot(getApp().app, 'ada@example.com');
    const token = tokenFromResetLink(mailer.sent[0]?.resetLink ?? '');
    expect((await reset(getApp().app, token, NEW_PASSWORD)).statusCode).toBe(204);

    for (const staleAccess of [registered.accessToken, secondBody.accessToken]) {
      const me = await api(getApp().app).get(ME_URL, { headers: auth(staleAccess) });
      expect(me.statusCode).toBe(401);
      expect(me.json().code).toBe('unauthorized');
    }

    for (const staleRefresh of [registered.refreshToken, secondBody.refreshToken]) {
      const refreshed = await api(getApp().app).post(REFRESH_URL, {
        payload: { refreshToken: staleRefresh },
      });
      expect(refreshed.statusCode).toBe(401);
    }

    expect((await login(getApp().app, 'ada@example.com', NEW_PASSWORD)).statusCode).toBe(200);
  });

  it('records the User as its own updater without changing its creation audit', async () => {
    const registered = await register(getApp().app);
    const before = registered.user;

    const mailer = recordingMailer(getApp().app);
    await forgot(getApp().app, 'ada@example.com');
    const token = tokenFromResetLink(mailer.sent[0]?.resetLink ?? '');
    expect((await reset(getApp().app, token, NEW_PASSWORD)).statusCode).toBe(204);

    const loggedIn = await login(getApp().app, 'ada@example.com', NEW_PASSWORD);
    const me = await api(getApp().app).get(ME_URL, {
      headers: auth((loggedIn.json() as AuthBody).accessToken),
    });

    expect(me.statusCode).toBe(200);
    const after = me.json();
    expect(after.updatedBy).toBe(before.id);
    expect(after.createdBy).toBe(before.id);
    expect(after.createdAt).toBe(before.createdAt);
    expect(after.updatedAt).not.toBe(before.updatedAt);
  });

  it('bumps password_version so tokens minted earlier stop resolving', async () => {
    const registered = await register(getApp().app);
    const mailer = recordingMailer(getApp().app);
    await forgot(getApp().app, 'ada@example.com');
    const token = tokenFromResetLink(mailer.sent[0]?.resetLink ?? '');

    await reset(getApp().app, token, NEW_PASSWORD);

    const stored = await getApp().db.pool.query<{ password_version: number }>(
      'SELECT password_version FROM users WHERE id = $1',
      [registered.user.id],
    );
    expect(stored.rows[0]?.password_version).toBe(1);
  });
});
