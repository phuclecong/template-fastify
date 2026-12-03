import { createHmac, createSign, generateKeyPairSync, type KeyObject } from 'node:crypto';

import { OAuth2Client } from 'google-auth-library';
import { describe, expect, it } from 'vitest';

import { loadConfig } from '../../src/config/index.js';
import { ProblemDetailError } from '../../src/lib/errors.js';
import {
  createGoogleVerifier,
  GOOGLE_ISSUERS,
  GoogleIdTokenVerifier,
  InvalidGoogleTokenError,
} from '../../src/lib/google-verifier.js';

const CLIENT_ID = 'test-client-id';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const otherPrivateKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();

type CertsResponse = Awaited<ReturnType<OAuth2Client['getFederatedSignonCertsAsync']>>;

/** An OAuth2Client whose certificate lookup serves the locally generated key. */
class LocalCertClient extends OAuth2Client {
  constructor() {
    super({ clientId: CLIENT_ID, issuers: [...GOOGLE_ISSUERS] });
  }

  override async getFederatedSignonCertsAsync(): Promise<CertsResponse> {
    return {
      certs: { 'test-kid': publicKeyPem },
      format: 'PEM' as CertsResponse['format'],
    };
  }
}

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

function base64url(value: string): string {
  return Buffer.from(value, 'utf8').toString('base64url');
}

function claims(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    sub: 'google-sub-1',
    email: 'grace@example.com',
    name: 'Grace Google',
    email_verified: true,
    iss: 'https://accounts.google.com',
    aud: CLIENT_ID,
    iat: nowSeconds(),
    exp: nowSeconds() + 300,
    ...overrides,
  };
}

function signJwt(
  payload: Record<string, unknown>,
  options: { key?: KeyObject; algorithm?: 'RS256' | 'HS256'; kid?: string } = {},
): string {
  const algorithm = options.algorithm ?? 'RS256';
  const header = base64url(
    JSON.stringify({ alg: algorithm, typ: 'JWT', kid: options.kid ?? 'test-kid' }),
  );
  const body = base64url(JSON.stringify(payload));
  const signingInput = `${header}.${body}`;
  const signature =
    algorithm === 'RS256'
      ? createSign('RSA-SHA256')
          .update(signingInput)
          .sign(options.key ?? privateKey)
          .toString('base64url')
      : createHmac('sha256', 'x'.repeat(32)).update(signingInput).digest('base64url');
  return `${signingInput}.${signature}`;
}

function token(overrides: Record<string, unknown> = {}): string {
  return signJwt(claims(overrides));
}

function verifier(clockSkewSeconds = 0): GoogleIdTokenVerifier {
  return new GoogleIdTokenVerifier({
    clientId: CLIENT_ID,
    clockSkewSeconds,
    oauthClient: new LocalCertClient(),
  });
}

async function expectInvalid(idToken: string): Promise<void> {
  await expect(verifier().verify(idToken)).rejects.toBeInstanceOf(InvalidGoogleTokenError);
}

describe('GoogleIdTokenVerifier', () => {
  it('accepts a valid token and normalizes the email', async () => {
    const identity = await verifier().verify(token({ email: 'Grace@Example.COM' }));

    expect(identity).toEqual({
      subject: 'google-sub-1',
      email: 'grace@example.com',
      name: 'Grace Google',
    });
  });

  it('accepts the bare issuer spelling', async () => {
    const identity = await verifier().verify(token({ iss: 'accounts.google.com' }));

    expect(identity.subject).toBe('google-sub-1');
  });

  it('honours the configured clock skew on expiry', async () => {
    const justExpired = token({ exp: nowSeconds() - 10 });

    await expect(verifier(60).verify(justExpired)).resolves.toMatchObject({
      subject: 'google-sub-1',
    });
    await expect(verifier(0).verify(justExpired)).rejects.toBeInstanceOf(InvalidGoogleTokenError);
  });

  it.each([
    ['expired token', { exp: nowSeconds() - 10 }],
    ['wrong audience', { aud: 'some-other-client' }],
    ['wrong issuer', { iss: 'https://accounts.evil.example.com' }],
    ['unverified email (false)', { email_verified: false }],
    ['unverified email (string)', { email_verified: 'true' }],
    ['unverified email (null)', { email_verified: null }],
    ['blank subject', { sub: '' }],
    ['blank email', { email: '' }],
    ['whitespace name', { name: '   ' }],
    ['over-long name', { name: 'x'.repeat(256) }],
    ['invalid email', { email: 'not-an-email' }],
    ['future issued-at', { iat: nowSeconds() + 3600 }],
    ['non-numeric issued-at', { iat: 'yesterday' }],
  ])('rejects a token with a %s', async (_label, overrides) => {
    await expectInvalid(token(overrides));
  });

  it.each(['sub', 'email', 'name', 'exp'])(
    'rejects a token missing the %s claim',
    async (claim) => {
      const payload = claims();
      delete payload[claim];

      await expectInvalid(signJwt(payload));
    },
  );

  it('rejects a token signed by another key', async () => {
    await expectInvalid(signJwt(claims(), { key: otherPrivateKey }));
  });

  it('rejects a non-RS256 token', async () => {
    await expectInvalid(signJwt(claims(), { algorithm: 'HS256' }));
  });

  it('rejects a malformed token', async () => {
    await expectInvalid('not-a-google-id-token');
  });

  it('treats an unconfigured client id as a server error', async () => {
    const config = loadConfig({ NODE_ENV: 'test' });
    expect(config.googleClientId).toBeUndefined();

    await expect(createGoogleVerifier(config).verify('anything')).rejects.toMatchObject({
      constructor: ProblemDetailError,
      statusCode: 500,
      code: 'internal_error',
    });
  });
});
