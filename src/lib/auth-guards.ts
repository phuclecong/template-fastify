import { and, eq, isNull } from 'drizzle-orm';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import fp from 'fastify-plugin';

import type { AppInstance } from '../app.js';
import { ADMIN_ROLE_ID, userRoles, users } from '../db/schema/index.js';
import { hasCurrentPasswordVersion, type AccessTokenClaims } from './auth-tokens.js';
import { ERROR_CODES, ProblemDetailError } from './errors.js';
import type { UserRow } from './user-serializer.js';

export const INVALID_ACCESS_TOKEN_DETAIL = 'Invalid or expired access token.';
export const FORBIDDEN_DETAIL = 'You do not have permission to perform this action.';

function invalidAccessToken(): ProblemDetailError {
  return new ProblemDetailError(401, ERROR_CODES.unauthorized, INVALID_ACCESS_TOKEN_DETAIL);
}

function bearerToken(request: FastifyRequest): string {
  const header = request.headers.authorization;
  if (typeof header !== 'string') {
    throw invalidAccessToken();
  }
  const match = /^Bearer\s+(.+)$/i.exec(header);
  const token = match?.[1];
  if (token === undefined || token.length === 0) {
    throw invalidAccessToken();
  }
  return token;
}

export interface Authenticated {
  user: UserRow;
  payload: AccessTokenClaims;
}

/**
 * Resolve the live User behind an access token.
 *
 * Rejects a missing/malformed/expired token, a Deleted User, and a token whose
 * `pv` no longer matches the User's password version. Roles are deliberately
 * not part of the token: every request reloads the User, so Role changes apply
 * immediately.
 */
async function resolveAuthenticated(app: AppInstance, token: string): Promise<Authenticated> {
  let payload: AccessTokenClaims;
  try {
    payload = app.jwt.verify<AccessTokenClaims>(token);
  } catch {
    throw invalidAccessToken();
  }

  const userId = payload.sub;
  if (typeof userId !== 'string' || userId.length === 0) {
    throw invalidAccessToken();
  }

  const [user] = await app.db.orm
    .select()
    .from(users)
    .where(and(eq(users.id, userId), isNull(users.deletedAt)))
    .limit(1);

  if (user === undefined || !hasCurrentPasswordVersion(payload, user.passwordVersion)) {
    throw invalidAccessToken();
  }

  return { user, payload };
}

async function authenticate(app: AppInstance, request: FastifyRequest): Promise<Authenticated> {
  return resolveAuthenticated(app, bearerToken(request));
}

/**
 * Resolve the live User behind a token supplied outside the Authorization
 * header (the SSE `access_token` query parameter, because `EventSource` cannot
 * set headers). Missing or empty tokens are rejected exactly like invalid ones.
 */
export async function authenticateAccessToken(
  app: AppInstance,
  token: string | undefined,
): Promise<Authenticated> {
  if (token === undefined || token.length === 0) {
    throw invalidAccessToken();
  }
  return resolveAuthenticated(app, token);
}

/** Return the User set by a guard, or throw 401 if a route forgot to apply one. */
export function authenticatedUser(request: FastifyRequest): UserRow {
  if (request.authUser === null) {
    throw invalidAccessToken();
  }
  return request.authUser;
}

/** Return the bearer token's non-empty `sid` claim, or throw 401. */
export function sessionIdFromRequest(request: FastifyRequest): string {
  const sessionId = request.authPayload?.sid;
  if (typeof sessionId !== 'string' || sessionId.length === 0) {
    throw invalidAccessToken();
  }
  return sessionId;
}

/**
 * Shared auth guards, reusable by every authenticated route.
 *
 * `requireAuth` resolves `request.authUser` / `request.authPayload` from the
 * bearer token. `requireAdmin` does the same, then requires the Administrator
 * System Role link (403 `forbidden` otherwise).
 */
export const authGuardsPlugin: FastifyPluginAsync = fp(
  async (app) => {
    app.decorateRequest('authUser', null);
    app.decorateRequest('authPayload', null);

    app.decorate('requireAuth', async (request: FastifyRequest) => {
      const authenticated = await authenticate(app, request);
      request.authUser = authenticated.user;
      request.authPayload = authenticated.payload;
    });

    app.decorate('requireAdmin', async (request: FastifyRequest) => {
      const authenticated = await authenticate(app, request);
      request.authUser = authenticated.user;
      request.authPayload = authenticated.payload;

      const [link] = await app.db.orm
        .select({ userId: userRoles.userId })
        .from(userRoles)
        .where(
          and(eq(userRoles.userId, authenticated.user.id), eq(userRoles.roleId, ADMIN_ROLE_ID)),
        )
        .limit(1);

      if (link === undefined) {
        throw new ProblemDetailError(403, ERROR_CODES.forbidden, FORBIDDEN_DETAIL);
      }
    });
  },
  { name: 'auth-guards' },
);
