import { and, eq, isNull, ne } from 'drizzle-orm';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';

import { sessions, users } from '../../db/schema/index.js';
import { advanceAuditTime } from '../../lib/audit.js';
import { authenticatedUser, sessionIdFromRequest } from '../../lib/auth-guards.js';
import { ERROR_CODES, ProblemDetailError } from '../../lib/errors.js';
import { hashPassword, MIN_PASSWORD_LENGTH, verifyPassword } from '../../lib/password.js';

const WRONG_CURRENT_PASSWORD_DETAIL = 'Current password is incorrect.';

/**
 * Body of `PUT /password`.
 *
 * The minimum length is enforced by the schema, so a short new password is a
 * framework 422 `validation_error` exactly as in the reference. The contract
 * does not express `minLength`, but the service behaviour does.
 */
const passwordUpdateBodySchema = z.object({
  currentPassword: z.string(),
  newPassword: z.string().min(MIN_PASSWORD_LENGTH),
});

/**
 * Password module: authenticated password change.
 *
 * Deliberately does not bump `password_version`: the current session (and its
 * already-issued access token) must keep working. Every other live Session is
 * revoked so other refresh tokens stop working immediately.
 */
export const passwordModule: FastifyPluginAsyncZod = async (app) => {
  app.put(
    '/password',
    {
      schema: {
        tags: ['password'],
        summary: "Update the authenticated user's password",
        body: passwordUpdateBodySchema,
      },
      config: { operationId: 'updatePassword' },
      preHandler: app.requireAuth,
    },
    async (request, reply) => {
      const user = authenticatedUser(request);
      const sessionId = sessionIdFromRequest(request);
      const { currentPassword, newPassword } = request.body;

      // A Google-only User has no current password to verify; only a Password
      // reset can set a first password.
      if (
        user.hashedPassword === null ||
        !(await verifyPassword(user.hashedPassword, currentPassword))
      ) {
        throw new ProblemDetailError(
          400,
          ERROR_CODES.validationError,
          WRONG_CURRENT_PASSWORD_DETAIL,
        );
      }

      const hashedPassword = await hashPassword(newPassword);
      const now = new Date();
      // `touch(user, user.id)`; guarantee the audit timestamp advances.
      const updatedAt = advanceAuditTime(user.updatedAt, now);

      await app.db.orm.transaction(async (tx) => {
        await tx
          .update(users)
          .set({ hashedPassword, updatedAt, updatedBy: user.id })
          .where(eq(users.id, user.id));

        await tx
          .update(sessions)
          .set({ revokedAt: now })
          .where(
            and(
              eq(sessions.userId, user.id),
              ne(sessions.id, sessionId),
              isNull(sessions.revokedAt),
            ),
          );
      });

      return reply.code(204).send();
    },
  );
};
