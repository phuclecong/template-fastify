import { randomUUID } from 'node:crypto';

import { and, eq, isNull, or } from 'drizzle-orm';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';

import type { AppInstance } from '../../app.js';
import { MEMBER_ROLE_ID, roles, sessions, userRoles, users } from '../../db/schema/index.js';
import {
  createAccessToken,
  generateRefreshToken,
  hashToken,
} from '../../lib/auth-tokens.js';
import { sessionIdFromRequest } from '../../lib/auth-guards.js';
import { ERROR_CODES, ProblemDetailError } from '../../lib/errors.js';
import { hashPassword, verifyPassword } from '../../lib/password.js';
import { normalizeEmail } from '../../lib/text.js';
import { serializeUser, type UserRow } from '../../lib/user-serializer.js';
import {
  authResponseSchema,
  loginBodySchema,
  refreshBodySchema,
  refreshResponseSchema,
  registerBodySchema,
} from './schemas.js';

const DUPLICATE_EMAIL_DETAIL = 'A user with this email already exists.';
const INVALID_CREDENTIALS_DETAIL = 'Invalid email or password.';
const INVALID_REFRESH_TOKEN_DETAIL = 'Invalid refresh token.';
const REFRESH_REUSE_DETAIL = 'Refresh token reuse detected; session revoked.';
const MEMBER_ROLE_MISSING_DETAIL = 'The Member System Role is not seeded.';

const DAY_MS = 24 * 60 * 60 * 1000;

function addDays(date: Date, days: number): Date {
  return new Date(date.getTime() + days * DAY_MS);
}

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === '23505'
  );
}

interface IssuedTokens {
  accessToken: string;
  refreshToken: string;
}

/** Create a Session for `user` and mint its access + refresh token pair. */
async function issueSession(app: AppInstance, user: UserRow): Promise<IssuedTokens> {
  const sessionId = randomUUID();
  const refreshToken = generateRefreshToken();
  const now = new Date();

  await app.db.orm.insert(sessions).values({
    id: sessionId,
    userId: user.id,
    refreshTokenHash: hashToken(refreshToken),
    createdAt: now,
    expiresAt: addDays(now, app.config.refreshTokenExpireDays),
  });

  return {
    accessToken: createAccessToken(app, {
      sub: user.id,
      sessionId,
      passwordVersion: user.passwordVersion,
    }),
    refreshToken,
  };
}

async function findLiveUserByEmail(
  app: AppInstance,
  email: string,
): Promise<UserRow | undefined> {
  const [user] = await app.db.orm
    .select()
    .from(users)
    .where(and(eq(users.email, email), isNull(users.deletedAt)))
    .limit(1);
  return user;
}

/**
 * Auth module (phase 1): register, login, refresh, logout.
 *
 * Google sign-in and password reset are separate tickets. Every adopted route
 * keeps the contract operationId and applies the shared rate-limit guard.
 */
export const authModule: FastifyPluginAsyncZod = async (app) => {
  app.post(
    '/register',
    {
      schema: {
        tags: ['auth'],
        summary: 'Register a new account',
        body: registerBodySchema,
        response: { 201: authResponseSchema },
      },
      config: { operationId: 'register' },
      preHandler: app.authRateLimit,
    },
    async (request, reply) => {
      const { name, password } = request.body;
      const email = normalizeEmail(request.body.email);

      if ((await findLiveUserByEmail(app, email)) !== undefined) {
        throw new ProblemDetailError(409, ERROR_CODES.conflict, DUPLICATE_EMAIL_DETAIL);
      }

      const [memberRole] = await app.db.orm
        .select({ id: roles.id })
        .from(roles)
        .where(and(eq(roles.id, MEMBER_ROLE_ID), isNull(roles.deletedAt)))
        .limit(1);
      if (memberRole === undefined) {
        throw new ProblemDetailError(
          500,
          ERROR_CODES.internalError,
          MEMBER_ROLE_MISSING_DETAIL,
        );
      }

      const userId = randomUUID();
      const sessionId = randomUUID();
      const refreshToken = generateRefreshToken();
      const hashedPassword = await hashPassword(password);
      const now = new Date();

      const user: UserRow = {
        id: userId,
        name,
        email,
        hashedPassword,
        createdAt: now,
        updatedAt: now,
        createdBy: userId,
        updatedBy: userId,
        deletedBy: null,
        deletedAt: null,
        passwordVersion: 0,
        googleSub: null,
      };

      try {
        await app.db.orm.transaction(async (tx) => {
          await tx.insert(users).values(user);
          await tx.insert(userRoles).values({ userId, roleId: MEMBER_ROLE_ID });
          await tx.insert(sessions).values({
            id: sessionId,
            userId,
            refreshTokenHash: hashToken(refreshToken),
            createdAt: now,
            expiresAt: addDays(now, app.config.refreshTokenExpireDays),
          });
        });
      } catch (error) {
        // Backstop for the partial unique-email index under concurrent registration.
        if (isUniqueViolation(error)) {
          throw new ProblemDetailError(409, ERROR_CODES.conflict, DUPLICATE_EMAIL_DETAIL);
        }
        throw error;
      }

      const accessToken = createAccessToken(app, {
        sub: userId,
        sessionId,
        passwordVersion: user.passwordVersion,
      });
      const serialized = await serializeUser(app.db, user);
      return reply.code(201).send({ accessToken, refreshToken, user: serialized });
    },
  );

  app.post(
    '/login',
    {
      schema: {
        tags: ['auth'],
        summary: 'Log in with email and password',
        body: loginBodySchema,
        response: { 200: authResponseSchema },
      },
      config: { operationId: 'login' },
      preHandler: app.authRateLimit,
    },
    async (request) => {
      const email = normalizeEmail(request.body.email);
      const user = await findLiveUserByEmail(app, email);

      // A Google-only User has no stored password, so no supplied value can
      // match. The generic error keeps the sign-in method undisclosed.
      if (
        user === undefined ||
        user.hashedPassword === null ||
        !(await verifyPassword(user.hashedPassword, request.body.password))
      ) {
        throw new ProblemDetailError(
          401,
          ERROR_CODES.invalidCredentials,
          INVALID_CREDENTIALS_DETAIL,
        );
      }

      const tokens = await issueSession(app, user);
      const serialized = await serializeUser(app.db, user);
      return { ...tokens, user: serialized };
    },
  );

  app.post(
    '/refresh',
    {
      schema: {
        tags: ['auth'],
        summary: 'Exchange a refresh token for a new access token',
        body: refreshBodySchema,
        response: { 200: refreshResponseSchema },
      },
      config: { operationId: 'refresh' },
      preHandler: app.authRateLimit,
    },
    async (request) => {
      const presentedHash = hashToken(request.body.refreshToken);
      const [session] = await app.db.orm
        .select()
        .from(sessions)
        .where(
          or(
            eq(sessions.refreshTokenHash, presentedHash),
            eq(sessions.previousRefreshTokenHash, presentedHash),
          ),
        )
        .limit(1);

      if (session === undefined) {
        throw new ProblemDetailError(
          401,
          ERROR_CODES.unauthorized,
          INVALID_REFRESH_TOKEN_DETAIL,
        );
      }

      const now = new Date();
      if (session.revokedAt !== null || session.expiresAt.getTime() <= now.getTime()) {
        throw new ProblemDetailError(
          401,
          ERROR_CODES.unauthorized,
          INVALID_REFRESH_TOKEN_DETAIL,
        );
      }

      if (session.previousRefreshTokenHash === presentedHash) {
        // Reuse of an already-rotated token revokes the whole session. Persist
        // before raising so the revocation survives the error response.
        await app.db.orm
          .update(sessions)
          .set({ revokedAt: now })
          .where(eq(sessions.id, session.id));
        throw new ProblemDetailError(401, ERROR_CODES.unauthorized, REFRESH_REUSE_DETAIL);
      }

      const [user] = await app.db.orm
        .select()
        .from(users)
        .where(and(eq(users.id, session.userId), isNull(users.deletedAt)))
        .limit(1);
      if (user === undefined) {
        throw new ProblemDetailError(
          401,
          ERROR_CODES.unauthorized,
          INVALID_REFRESH_TOKEN_DETAIL,
        );
      }

      const refreshToken = generateRefreshToken();
      await app.db.orm
        .update(sessions)
        .set({
          previousRefreshTokenHash: session.refreshTokenHash,
          refreshTokenHash: hashToken(refreshToken),
          expiresAt: addDays(now, app.config.refreshTokenExpireDays),
        })
        .where(eq(sessions.id, session.id));

      return {
        accessToken: createAccessToken(app, {
          sub: user.id,
          sessionId: session.id,
          passwordVersion: user.passwordVersion,
        }),
        refreshToken,
        user: await serializeUser(app.db, user),
      };
    },
  );

  app.post(
    '/logout',
    {
      schema: {
        tags: ['auth'],
        summary: 'Log out and invalidate the session',
      },
      config: { operationId: 'logout' },
      preHandler: app.requireAuth,
    },
    async (request, reply) => {
      const sessionId = sessionIdFromRequest(request);
      await app.db.orm
        .update(sessions)
        .set({ revokedAt: new Date() })
        .where(and(eq(sessions.id, sessionId), isNull(sessions.revokedAt)));
      return reply.code(204).send();
    },
  );
};
