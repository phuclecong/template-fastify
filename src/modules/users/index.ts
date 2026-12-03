import { eq } from 'drizzle-orm';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';

import { users } from '../../db/schema/index.js';
import { authenticatedUser } from '../../lib/auth-guards.js';
import { ERROR_CODES, ProblemDetailError } from '../../lib/errors.js';
import { serializeUser, userResponseSchema } from '../../lib/user-serializer.js';

const MALFORMED_BODY_DETAIL = 'The request body is malformed.';
const NAME_REQUIRED_DETAIL = 'A name is required.';
const NAME_LENGTH_DETAIL = 'The name must be between 1 and 100 characters.';

/**
 * Sentinel returned by the profile body parser for anything that is not
 * parseable JSON. Identity comparison is safe because only this parser
 * produces it.
 */
const MALFORMED_BODY = Object.freeze({ malformed: true });

function malformedBody(): ProblemDetailError {
  return new ProblemDetailError(400, ERROR_CODES.validationError, MALFORMED_BODY_DETAIL);
}

/** Require the hand-parsed request body to be a JSON object. */
function jsonObjectBody(body: unknown): Record<string, unknown> {
  if (body === MALFORMED_BODY) {
    throw malformedBody();
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw malformedBody();
  }
  return body as Record<string, unknown>;
}

/**
 * Validate the profile name exactly as the reference does.
 *
 * Pydantic trims before its length constraints and reports a missing or
 * non-string name as "required"; an empty (after trim) or over-long name as a
 * length failure. Both are 400 `validation_error`, never a schema 422.
 */
function profileName(body: Record<string, unknown>): string {
  if (!Object.hasOwn(body, 'name')) {
    throw new ProblemDetailError(400, ERROR_CODES.validationError, NAME_REQUIRED_DETAIL);
  }
  const value = body.name;
  if (typeof value !== 'string') {
    throw new ProblemDetailError(400, ERROR_CODES.validationError, NAME_REQUIRED_DETAIL);
  }

  const trimmed = value.trim();
  // Count code points to match Python's `len`, not UTF-16 code units.
  const length = Array.from(trimmed).length;
  if (length < 1 || length > 100) {
    throw new ProblemDetailError(400, ERROR_CODES.validationError, NAME_LENGTH_DETAIL);
  }
  return trimmed;
}

/**
 * Profile route scope.
 *
 * `PATCH /users/me` is hand-parsed (ADR-0012), so the default JSON parser is
 * replaced in this encapsulated scope: malformed JSON and empty bodies become
 * a 400 `validation_error` with one fixed detail instead of Fastify's parse
 * error. No body schema is attached, so framework validation never yields 422
 * for this endpoint.
 */
const profileRoutes: FastifyPluginAsyncZod = async (scope) => {
  scope.removeContentTypeParser('application/json');
  scope.addContentTypeParser('application/json', { parseAs: 'string' }, (_request, body, done) => {
    const raw = typeof body === 'string' ? body : body.toString('utf8');
    if (raw.length === 0) {
      done(null, MALFORMED_BODY);
      return;
    }
    try {
      done(null, JSON.parse(raw) as unknown);
    } catch {
      done(null, MALFORMED_BODY);
    }
  });

  scope.patch(
    '/me',
    {
      schema: {
        tags: ['users'],
        summary: "Update the authenticated user's profile",
        response: { 200: userResponseSchema },
      },
      config: { operationId: 'updateCurrentUser' },
      preHandler: scope.requireAuth,
    },
    async (request) => {
      const user = authenticatedUser(request);
      const name = profileName(jsonObjectBody(request.body));

      // `touch(user, user.id)`: createdAt/createdBy are untouched, and even a
      // same-value name advances the updated pair.
      const updatedAt = new Date(Math.max(Date.now(), user.updatedAt.getTime() + 1));
      const [updated] = await scope.db.orm
        .update(users)
        .set({ name, updatedAt, updatedBy: user.id })
        .where(eq(users.id, user.id))
        .returning();

      if (updated === undefined) {
        // The authenticated User row cannot disappear mid-request; treat a
        // missing returning row as an internal failure rather than a client 400.
        throw new Error('Profile update did not return the updated user row');
      }
      return serializeUser(scope.db, updated);
    },
  );
};

/**
 * Users module: me (implemented), list, delete, role-set replacement (later
 * tickets).
 */
export const usersModule: FastifyPluginAsyncZod = async (app) => {
  app.get(
    '/me',
    {
      schema: {
        tags: ['users'],
        summary: "Get the authenticated user's profile",
        response: { 200: userResponseSchema },
      },
      config: { operationId: 'getCurrentUser' },
      preHandler: app.requireAuth,
    },
    async (request) => {
      return serializeUser(app.db, authenticatedUser(request));
    },
  );

  // Encapsulated so the custom JSON parser applies only to the hand-parsed
  // profile route, not to the framework-validated routes added later.
  app.register(profileRoutes);
};
