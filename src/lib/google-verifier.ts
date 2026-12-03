import { createPublicKey, type JsonWebKey } from 'node:crypto';

import { OAuth2Client, type LoginTicket, type TokenPayload } from 'google-auth-library';
import { z } from 'zod';

import type { Config } from '../config/index.js';
import { ERROR_CODES, ProblemDetailError } from './errors.js';
import { normalizeEmail } from './text.js';

/**
 * Google Identity Services ID-token verification.
 *
 * The SPA exchanges a Google ID token for the application's own session. A
 * token is only trusted after its RS256 signature, audience, issuer, expiry,
 * issue time, and `email_verified` claim have been checked. The browser-side
 * decode is not a security boundary; this adapter is.
 */

/** Google documents both spellings as valid `iss` values. */
export const GOOGLE_ISSUERS: readonly string[] = [
  'accounts.google.com',
  'https://accounts.google.com',
];

export const GOOGLE_JWKS_URL = 'https://www.googleapis.com/oauth2/v3/certs';

/** Matches the storage width of `users.name`/`email`/`google_sub`. */
const MAX_CLAIM_LENGTH = 255;
const DEFAULT_CLOCK_SKEW_SECONDS = 60;
const DEFAULT_JWKS_CACHE_SECONDS = 3600;

export const GOOGLE_NOT_CONFIGURED_DETAIL = 'Google sign-in is not configured.';

const emailSchema = z.email();

/** The verified claims the account model needs; the raw token is discarded. */
export interface GoogleIdentity {
  subject: string;
  email: string;
  name: string;
}

/** The ID token failed verification for any reason the client can fix. */
export class InvalidGoogleTokenError extends Error {
  constructor(message = 'The Google ID token is invalid.', options?: ErrorOptions) {
    super(message, options);
    this.name = 'InvalidGoogleTokenError';
  }
}

/** The seam between the route and Google's token verification. */
export interface GoogleTokenVerifier {
  verify(idToken: string): Promise<GoogleIdentity>;
}

/** The subset of `OAuth2Client` the verifier needs; tests inject a local one. */
export interface IdTokenClient {
  verifyIdToken(options: {
    idToken: string;
    audience?: string | string[];
  }): Promise<{ getPayload(): TokenPayload | undefined }>;
}

export interface GoogleIdTokenVerifierOptions {
  clientId: string;
  clockSkewSeconds?: number;
  jwksUrl?: string;
  /** Override the Google-backed client; tests supply locally signed certs. */
  oauthClient?: IdTokenClient;
}

type CertsResponse = Awaited<ReturnType<OAuth2Client['getFederatedSignonCertsAsync']>>;

function cacheTtlMs(cacheControl: string | null): number {
  const maxAge = cacheControl === null ? undefined : /max-age=(\d+)/.exec(cacheControl)?.[1];
  return (maxAge === undefined ? DEFAULT_JWKS_CACHE_SECONDS : Number(maxAge)) * 1000;
}

/**
 * Google JWKS client with the project's configured URL.
 *
 * `google-auth-library` verifies signatures, audience, issuer, and the token's
 * time window. Its Node build fetches PEM certificates; this client fetches the
 * configured JWK set, converts each key to PEM, and re-fetches once when a
 * rotated `kid` is unknown (mirroring the reference's JWKS cache).
 */
class JwksOAuth2Client extends OAuth2Client {
  private readonly jwksUrl: string;
  private cachedCerts: CertsResponse['certs'] | undefined;
  private cacheExpiresAt = 0;

  constructor(clientId: string, jwksUrl: string) {
    super({ clientId, issuers: [...GOOGLE_ISSUERS] });
    this.jwksUrl = jwksUrl;
  }

  override async getFederatedSignonCertsAsync(): Promise<CertsResponse> {
    if (this.cachedCerts !== undefined && Date.now() < this.cacheExpiresAt) {
      return { certs: this.cachedCerts, format: 'PEM' as CertsResponse['format'] };
    }

    const response = await fetch(this.jwksUrl, { headers: { accept: 'application/json' } });
    if (!response.ok) {
      throw new Error(`Failed to retrieve verification certificates: ${response.status}`);
    }

    const body = (await response.json()) as { keys?: JsonWebKey[] };
    const certs: Record<string, string> = {};
    for (const jwk of body.keys ?? []) {
      if (typeof jwk.kid !== 'string' || jwk.kid.length === 0) {
        continue;
      }
      certs[jwk.kid] = createPublicKey({ key: jwk, format: 'jwk' })
        .export({ type: 'spki', format: 'pem' })
        .toString();
    }

    this.cachedCerts = certs;
    this.cacheExpiresAt = Date.now() + cacheTtlMs(response.headers.get('cache-control'));
    return { certs, format: 'PEM' as CertsResponse['format'] };
  }

  override async verifySignedJwtWithCertsAsync(
    jwt: string,
    certs: CertsResponse['certs'],
    requiredAudience?: string | string[],
    issuers?: string[],
    maxExpiry?: number,
  ): Promise<LoginTicket> {
    try {
      return await super.verifySignedJwtWithCertsAsync(
        jwt,
        certs,
        requiredAudience,
        issuers,
        maxExpiry,
      );
    } catch (error) {
      // A key rotation introduces a kid we have not cached; refetch once.
      if (error instanceof Error && error.message.startsWith('No pem found')) {
        this.cachedCerts = undefined;
        const fresh = await this.getFederatedSignonCertsAsync();
        return super.verifySignedJwtWithCertsAsync(
          jwt,
          fresh.certs,
          requiredAudience,
          issuers,
          maxExpiry,
        );
      }
      throw error;
    }
  }
}

function nonEmptyClaim(claims: Record<string, unknown>, key: string): string {
  const value = claims[key];
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > MAX_CLAIM_LENGTH) {
    throw new InvalidGoogleTokenError();
  }
  return value;
}

function numericClaim(claims: Record<string, unknown>, key: string): number | undefined {
  const value = claims[key];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value === 'boolean' || typeof value !== 'number' || !Number.isFinite(value)) {
    throw new InvalidGoogleTokenError();
  }
  return value;
}

interface ClaimCheckOptions {
  clientId: string;
  leewaySeconds: number;
}

/**
 * Apply the claim checks the signature verifier does not perform itself.
 *
 * A verified email is the whole point: an unverified address must never become
 * an account, or it could be used to claim someone else's identity.
 */
export function identityFromClaims(
  payload: TokenPayload,
  options: ClaimCheckOptions,
): GoogleIdentity {
  const claims = payload as unknown as Record<string, unknown>;

  if (claims.email_verified !== true) {
    throw new InvalidGoogleTokenError();
  }

  const issuer = claims.iss;
  if (typeof issuer !== 'string' || !GOOGLE_ISSUERS.includes(issuer)) {
    throw new InvalidGoogleTokenError();
  }

  const audience = claims.aud;
  const audienceMatches =
    audience === options.clientId ||
    (Array.isArray(audience) && audience.includes(options.clientId));
  if (!audienceMatches) {
    throw new InvalidGoogleTokenError();
  }

  const subject = nonEmptyClaim(claims, 'sub');
  const rawEmail = nonEmptyClaim(claims, 'email');
  const name = nonEmptyClaim(claims, 'name');

  const parsedEmail = emailSchema.safeParse(rawEmail.trim());
  if (!parsedEmail.success) {
    throw new InvalidGoogleTokenError();
  }
  const email = normalizeEmail(parsedEmail.data);

  // The signature verifier polices a fixed time window; this applies the
  // configured skew and rejects a token issued in the future.
  const now = Date.now() / 1000;
  const issuedAt = numericClaim(claims, 'iat');
  const expiresAt = numericClaim(claims, 'exp');
  if (issuedAt !== undefined && issuedAt > now + options.leewaySeconds) {
    throw new InvalidGoogleTokenError();
  }
  if (expiresAt === undefined || expiresAt + options.leewaySeconds <= now) {
    throw new InvalidGoogleTokenError();
  }

  return { subject, email, name };
}

/** Verify a Google ID token whose signing key is selected by its `kid`. */
export class GoogleIdTokenVerifier implements GoogleTokenVerifier {
  private readonly clientId: string;
  private readonly clockSkewSeconds: number;
  private readonly oauthClient: IdTokenClient;

  constructor(options: GoogleIdTokenVerifierOptions) {
    this.clientId = options.clientId;
    this.clockSkewSeconds = options.clockSkewSeconds ?? DEFAULT_CLOCK_SKEW_SECONDS;
    this.oauthClient =
      options.oauthClient ??
      new JwksOAuth2Client(options.clientId, options.jwksUrl ?? GOOGLE_JWKS_URL);
  }

  async verify(idToken: string): Promise<GoogleIdentity> {
    let payload: TokenPayload | undefined;
    try {
      const ticket = await this.oauthClient.verifyIdToken({
        idToken,
        audience: this.clientId,
      });
      payload = ticket.getPayload();
    } catch (error) {
      if (error instanceof InvalidGoogleTokenError) {
        throw error;
      }
      throw new InvalidGoogleTokenError('The Google ID token is invalid or has expired.', {
        cause: error,
      });
    }

    if (payload === undefined) {
      throw new InvalidGoogleTokenError();
    }
    return identityFromClaims(payload, {
      clientId: this.clientId,
      leewaySeconds: this.clockSkewSeconds,
    });
  }
}

/** Reported when `GOOGLE_CLIENT_ID` is unset; a configuration error, not a 401. */
export class UnconfiguredGoogleVerifier implements GoogleTokenVerifier {
  async verify(): Promise<GoogleIdentity> {
    throw new ProblemDetailError(500, ERROR_CODES.internalError, GOOGLE_NOT_CONFIGURED_DETAIL);
  }
}

/** Build the app-level verifier from configuration. */
export function createGoogleVerifier(config: Config): GoogleTokenVerifier {
  if (config.googleClientId === undefined) {
    return new UnconfiguredGoogleVerifier();
  }
  return new GoogleIdTokenVerifier({
    clientId: config.googleClientId,
    clockSkewSeconds: config.googleClockSkewSeconds,
    jwksUrl: config.googleJwksUrl,
  });
}
