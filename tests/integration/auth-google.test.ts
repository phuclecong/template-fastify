import { describe, expect, it } from 'vitest';

import type { AppInstance } from '../../src/app.js';
import { ADMIN_ROLE_ID } from '../../src/db/schema/index.js';
import {
  type GoogleIdentity,
  type GoogleTokenVerifier,
  InvalidGoogleTokenError,
} from '../../src/lib/google-verifier.js';
import { assertContractResponse } from '../support/contract.js';
import { auth, PASSWORD } from '../support/auth.js';
import { recordingMailer, tokenFromResetLink } from '../support/mailer.js';
import { api } from '../support/request.js';
import { useTestApp } from '../support/app.js';

const GOOGLE_URL = '/api/v1/auth/google';
const LOGIN_URL = '/api/v1/auth/login';
const ME_URL = '/api/v1/users/me';
const PASSWORD_URL = '/api/v1/password';
const FORGOT_URL = '/api/v1/auth/forgot-password';
const RESET_URL = '/api/v1/auth/reset-password';

const NEW_PASSWORD = 'brand new secret phrase';

const GRACE: GoogleIdentity = {
  subject: 'google-sub-1',
  email: 'grace@example.com',
  name: 'Grace Google',
};

/** Maps opaque token strings to verified identities for endpoint tests. */
class StubVerifier implements GoogleTokenVerifier {
  readonly identities = new Map<string, GoogleIdentity>();

  async verify(idToken: string): Promise<GoogleIdentity> {
    const identity = this.identities.get(idToken);
    if (identity === undefined) {
      throw new InvalidGoogleTokenError();
    }
    return identity;
  }
}

/** Install a fresh stub for one test (the app-level seam is replaceable). */
function stubVerifier(app: AppInstance): StubVerifier {
  const stub = new StubVerifier();
  app.googleVerifier = stub;
  return stub;
}

function googleLogin(app: AppInstance, idToken: unknown) {
  return api(app).post(GOOGLE_URL, { payload: { idToken } });
}

interface AuthBody {
  accessToken: string;
  refreshToken: string;
  user: {
    id: string;
    name: string;
    email: string;
    hasPassword: boolean;
    roles: { id: string; title: string; status: string }[];
    createdAt: string;
    updatedAt: string;
    createdBy: string | null;
    updatedBy: string | null;
  };
}

describe('POST /api/v1/auth/google', () => {
  const getApp = useTestApp({ seedRoles: true });

  it('provisions a passwordless Member on first sign-in', async () => {
    const stub = stubVerifier(getApp().app);
    stub.identities.set('google-token', GRACE);

    const response = await googleLogin(getApp().app, 'google-token');

    expect(response.statusCode).toBe(200);
    const body = response.json() as AuthBody;
    expect(Object.keys(body).sort()).toEqual(['accessToken', 'refreshToken', 'user']);
    await assertContractResponse('googleLogin', 200, body);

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
    expect(user.name).toBe('Grace Google');
    expect(user.email).toBe('grace@example.com');
    expect(user.hasPassword).toBe(false);
    expect(user.roles).toEqual([{ id: 'rol_member', title: 'Member', status: 'active' }]);
    expect(user.createdBy).toBe(user.id);
    expect(user.updatedBy).toBe(user.id);
    expect(user.createdAt).toBe(user.updatedAt);
    expect(body.accessToken).toBeTruthy();
    expect(body.refreshToken).toBeTruthy();

    const me = await api(getApp().app).get(ME_URL, { headers: auth(body.accessToken) });
    expect(me.statusCode).toBe(200);
    expect(me.json()).toEqual(user);
  });

  it('does not let a Google-only User log in with or change a password', async () => {
    const stub = stubVerifier(getApp().app);
    stub.identities.set('google-token', GRACE);
    const session = (await googleLogin(getApp().app, 'google-token')).json() as AuthBody;

    const login = await api(getApp().app).post(LOGIN_URL, {
      payload: { email: 'grace@example.com', password: PASSWORD },
    });
    expect(login.statusCode).toBe(401);
    expect(login.json().code).toBe('invalid_credentials');

    const change = await api(getApp().app).put(PASSWORD_URL, {
      payload: { currentPassword: PASSWORD, newPassword: NEW_PASSWORD },
      headers: auth(session.accessToken),
    });
    expect(change.statusCode).toBe(400);
    expect(change.json().code).toBe('validation_error');
  });

  it('matches a returning identity by subject and keeps the edited profile', async () => {
    const stub = stubVerifier(getApp().app);
    stub.identities.set('first', GRACE);
    const first = (await googleLogin(getApp().app, 'first')).json() as AuthBody;

    const patched = await api(getApp().app).patch(ME_URL, {
      payload: { name: 'Grace Hopper' },
      headers: auth(first.accessToken),
    });
    expect(patched.statusCode).toBe(200);

    // A Google-side rename changes the claims but not the matched User.
    stub.identities.set('second', {
      subject: 'google-sub-1',
      email: 'other@example.com',
      name: 'Someone Else',
    });
    const second = await googleLogin(getApp().app, 'second');

    expect(second.statusCode).toBe(200);
    const user = (second.json() as AuthBody).user;
    expect(user.id).toBe(first.user.id);
    expect(user.name).toBe('Grace Hopper');
    expect(user.email).toBe('grace@example.com');

    // The users directory is a later ticket; assert the row count directly.
    const rows = await getApp().db.pool.query<{ count: number }>(
      'SELECT count(*)::int AS count FROM users',
    );
    expect(rows.rows[0]?.count).toBe(1);
  });

  it('keeps an Administrator Role assigned to a returning identity', async () => {
    const stub = stubVerifier(getApp().app);
    stub.identities.set('first', GRACE);
    const first = (await googleLogin(getApp().app, 'first')).json() as AuthBody;

    await getApp().db.pool.query('DELETE FROM user_roles WHERE user_id = $1', [first.user.id]);
    await getApp().db.pool.query('INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)', [
      first.user.id,
      ADMIN_ROLE_ID,
    ]);

    stub.identities.set('second', GRACE);
    const second = await googleLogin(getApp().app, 'second');

    expect(second.statusCode).toBe(200);
    expect((second.json() as AuthBody).user.roles).toEqual([
      { id: 'rol_admin', title: 'Administrator', status: 'active' },
    ]);
  });

  it('refuses a verified email owned by a password User without linking', async () => {
    const registered = await api(getApp().app).post('/api/v1/auth/register', {
      payload: { name: 'Grace Google', email: 'grace@example.com', password: PASSWORD },
    });
    expect(registered.statusCode).toBe(201);
    const ownerId = registered.json().user.id as string;

    const stub = stubVerifier(getApp().app);
    stub.identities.set('google-token', GRACE);
    const response = await googleLogin(getApp().app, 'google-token');

    expect(response.statusCode).toBe(409);
    expect(response.json().code).toBe('email_taken');
    await assertContractResponse('googleLogin', 409, response.json());

    const rows = await getApp().db.pool.query<{ google_sub: string | null }>(
      'SELECT google_sub FROM users WHERE id = $1',
      [ownerId],
    );
    expect(rows.rows[0]?.google_sub).toBeNull();
  });

  it('provisions a new User when the previous Google User was Deleted', async () => {
    const stub = stubVerifier(getApp().app);
    stub.identities.set('first', GRACE);
    const first = (await googleLogin(getApp().app, 'first')).json() as AuthBody;

    await getApp().db.pool.query('UPDATE users SET deleted_at = now() WHERE id = $1', [
      first.user.id,
    ]);

    stub.identities.set('second', GRACE);
    const second = await googleLogin(getApp().app, 'second');

    expect(second.statusCode).toBe(200);
    const user = (second.json() as AuthBody).user;
    expect(user.id).not.toBe(first.user.id);
    expect(user.email).toBe('grace@example.com');
  });

  it.each([
    ['missing idToken', {}],
    ['non-string idToken', { idToken: 123 }],
    ['empty idToken', { idToken: '' }],
    ['blank idToken', { idToken: '   ' }],
  ])('rejects a %s with 400 invalid_request', async (_label, payload) => {
    stubVerifier(getApp().app);

    const response = await api(getApp().app).post(GOOGLE_URL, { payload });

    expect(response.statusCode).toBe(400);
    const body = response.json();
    expect(body.code).toBe('invalid_request');
    expect(body.detail).toBe('idToken is required.');
    await assertContractResponse('googleLogin', 400, body);
  });

  it.each([
    ['array body', []],
    ['string body', '"a-token"'],
    ['null body', 'null'],
  ])('rejects a %s with 400 invalid_request', async (_label, payload) => {
    stubVerifier(getApp().app);

    const response = await api(getApp().app).post(GOOGLE_URL, {
      payload,
      headers: { 'content-type': 'application/json' },
    });

    expect(response.statusCode).toBe(400);
    const body = response.json();
    expect(body.code).toBe('invalid_request');
    expect(body.detail).toBe('The request body must be a JSON object.');
    await assertContractResponse('googleLogin', 400, body);
  });

  it('rejects malformed JSON with 400 invalid_request', async () => {
    stubVerifier(getApp().app);

    const response = await api(getApp().app).post(GOOGLE_URL, {
      payload: '{not json',
      headers: { 'content-type': 'application/json' },
    });

    expect(response.statusCode).toBe(400);
    const body = response.json();
    expect(body.code).toBe('invalid_request');
    expect(body.detail).toBe('The request body must be a JSON object.');
    await assertContractResponse('googleLogin', 400, body);
  });

  it('rejects an unverifiable ID token with 401 invalid_google_token', async () => {
    stubVerifier(getApp().app);

    const response = await googleLogin(getApp().app, 'unknown-token');

    expect(response.statusCode).toBe(401);
    const body = response.json();
    expect(body.code).toBe('invalid_google_token');
    await assertContractResponse('googleLogin', 401, body);
  });

  it('sets a first password through Password reset and keeps Google sign-in', async () => {
    const stub = stubVerifier(getApp().app);
    stub.identities.set('google-token', GRACE);
    const first = (await googleLogin(getApp().app, 'google-token')).json() as AuthBody;
    const preResetAccess = first.accessToken;
    const mailer = recordingMailer(getApp().app);

    const forgot = await api(getApp().app).post(FORGOT_URL, {
      payload: { email: 'grace@example.com' },
    });
    expect(forgot.statusCode).toBe(202);
    expect(mailer.sent).toHaveLength(1);

    const reset = await api(getApp().app).post(RESET_URL, {
      payload: {
        token: tokenFromResetLink(mailer.sent[0]?.resetLink ?? ''),
        newPassword: NEW_PASSWORD,
      },
    });
    expect(reset.statusCode).toBe(204);

    // The reset revokes the Google-issued session's access token.
    const stale = await api(getApp().app).get(ME_URL, { headers: auth(preResetAccess) });
    expect(stale.statusCode).toBe(401);

    const login = await api(getApp().app).post(LOGIN_URL, {
      payload: { email: 'grace@example.com', password: NEW_PASSWORD },
    });
    expect(login.statusCode).toBe(200);
    expect((login.json() as AuthBody).user.hasPassword).toBe(true);

    // Google sign-in still resolves the same identity and reports the password.
    const again = await googleLogin(getApp().app, 'google-token');
    expect(again.statusCode).toBe(200);
    const againBody = again.json() as AuthBody;
    expect(againBody.user.id).toBe(first.user.id);
    expect(againBody.user.hasPassword).toBe(true);

    const change = await api(getApp().app).put(PASSWORD_URL, {
      payload: { currentPassword: NEW_PASSWORD, newPassword: 'third secret phrase' },
      headers: auth(againBody.accessToken),
    });
    expect(change.statusCode).toBe(204);
  });
});

describe('POST /api/v1/auth/google rate limiting', () => {
  const getApp = useTestApp({
    seedRoles: true,
    env: {
      AUTH_RATE_LIMIT_MAX_ATTEMPTS: '2',
      AUTH_RATE_LIMIT_WINDOW_SECONDS: '3600',
    },
  });

  it('limits attempts per endpoint', async () => {
    stubVerifier(getApp().app);

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const response = await googleLogin(getApp().app, 'unknown-token');
      expect(response.statusCode).toBe(401);
      expect(response.json().code).toBe('invalid_google_token');
    }

    const limited = await googleLogin(getApp().app, 'unknown-token');
    expect(limited.statusCode).toBe(429);
    const body = limited.json();
    expect(body.code).toBe('too_many_requests');
    await assertContractResponse('googleLogin', 429, body);
  });
});

describe('POST /api/v1/auth/google without GOOGLE_CLIENT_ID', () => {
  const getApp = useTestApp({
    seedRoles: true,
    env: { GOOGLE_CLIENT_ID: '' },
  });

  it('reports an unconfigured sign-in as 500 internal_error', async () => {
    const response = await googleLogin(getApp().app, 'any-token');

    expect(response.statusCode).toBe(500);
    const body = response.json();
    expect(body.code).toBe('internal_error');
    expect(body.detail).toBe('Google sign-in is not configured.');
  });
});
