import { createHash, randomBytes } from 'node:crypto';

import type { AppInstance } from '../app.js';

/**
 * Access-token claims, matching the FastAPI reference exactly.
 *
 * `pv` is the User's password version at issue time; a Password reset bumps it
 * so tokens minted earlier stop resolving. A legacy token without `pv` reads as
 * zero (see `hasCurrentPasswordVersion`).
 */
export interface AccessTokenClaims {
  sub: string;
  sid: string;
  pv?: number;
  iat?: number;
  exp?: number;
}

export interface CreateAccessTokenOptions {
  sub: string;
  sessionId: string;
  passwordVersion: number;
}

/** Mint an HS256 access token carrying the user id, session id, and version. */
export function createAccessToken(app: AppInstance, options: CreateAccessTokenOptions): string {
  return app.jwt.sign(
    { sub: options.sub, sid: options.sessionId, pv: options.passwordVersion },
    { expiresIn: app.config.accessTokenExpireMinutes * 60 },
  );
}

/** Generate an opaque, URL-safe refresh token (43 characters). */
export function generateRefreshToken(): string {
  return randomBytes(32).toString('base64url');
}

/** Generate an opaque, URL-safe Reset token (43 characters). */
export function generateResetToken(): string {
  return randomBytes(32).toString('base64url');
}

/**
 * Hash an opaque token for storage.
 *
 * Refresh (and Reset) tokens are stored only as a SHA-256 hex digest, never in
 * plaintext.
 */
export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/** Whether the token's `pv` still matches the User's current password version. */
export function hasCurrentPasswordVersion(
  payload: AccessTokenClaims,
  passwordVersion: number,
): boolean {
  const version = payload.pv ?? 0;
  return typeof version === 'number' && version === passwordVersion;
}
