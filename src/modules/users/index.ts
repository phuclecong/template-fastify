import { and, asc, desc, eq, exists, ilike, inArray, isNull, or, sql } from 'drizzle-orm';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';

import type { AppInstance } from '../../app.js';
import { ADMIN_ROLE_ID, roles, sessions, tasks, userRoles, users } from '../../db/schema/index.js';
import { advanceAuditTime, markDeleted } from '../../lib/audit.js';
import { authenticatedUser, isAdministrator } from '../../lib/auth-guards.js';
import { ERROR_CODES, ProblemDetailError } from '../../lib/errors.js';
import { addHandParsedJsonBodyParser, jsonObjectBody } from '../../lib/json-body.js';
import { INVALID_SORT_FIELD_DETAIL, nonNegativeIntSchema } from '../../lib/query-schemas.js';
import { escapeLike } from '../../lib/text.js';
import { serializeUser, userResponseSchema, type UserRow } from '../../lib/user-serializer.js';

const USER_NOT_FOUND_DETAIL = 'No user exists with this id.';
const SELF_DELETE_DETAIL = 'An admin cannot delete their own account.';
const LAST_ADMIN_DELETE_DETAIL = 'Cannot delete the last admin.';
const LAST_ADMINISTRATOR_DETAIL =
  'Cannot remove the Administrator role from the last administrator.';
const INVALID_ROLE_IDS_DETAIL = 'The roleIds field must be an array of non-empty strings.';
const EMPTY_ROLES_DETAIL = 'A user must hold at least one role.';
const DUPLICATE_ROLES_DETAIL = 'The role set contains duplicate role ids.';
const UNKNOWN_ROLE_DETAIL = 'One or more role ids do not identify a live role.';
const INACTIVE_ROLE_DETAIL = 'A role that is not already held is inactive.';
const NAME_REQUIRED_DETAIL = 'A name is required.';
const NAME_LENGTH_DETAIL = 'The name must be between 1 and 100 characters.';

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
 * Parse the role-set body's `roleIds`.
 *
 * Structural failures are deliberately `400 invalid_request` (not the
 * framework's 422): the endpoint is hand-parsed. An empty array is
 * structurally valid and rejected later as `empty_roles`.
 */
function roleIdsFrom(body: Record<string, unknown>): string[] {
  const value = body.roleIds;
  if (
    !Array.isArray(value) ||
    value.some((roleId) => typeof roleId !== 'string' || roleId.length === 0)
  ) {
    throw new ProblemDetailError(400, ERROR_CODES.invalidRequest, INVALID_ROLE_IDS_DETAIL);
  }
  return value as string[];
}

const listUsersQuerySchema = z.object({
  q: z.string().optional(),
  roleId: z.string().optional(),
  _start: nonNegativeIntSchema.default(0),
  _end: nonNegativeIntSchema.optional(),
  _sort: z.string().default('name'),
  _order: z.enum(['asc', 'desc']).default('asc'),
});

type ListUsersQuery = z.infer<typeof listUsersQuerySchema>;

const userIdParamsSchema = z.object({ id: z.string() });

/** The raw column for a `_sort` key; `roleId` is deliberately not sortable. */
function sortColumn(key: string): Parameters<typeof asc>[0] | undefined {
  switch (key) {
    case 'name':
      return users.name;
    case 'email':
      return users.email;
    case 'createdAt':
      return users.createdAt;
    default:
      return undefined;
  }
}

/** Live-only filters for the user directory. */
function listConditions(app: AppInstance, query: ListUsersQuery) {
  const conditions = [isNull(users.deletedAt)];

  if (query.q !== undefined) {
    const pattern = `%${escapeLike(query.q)}%`;
    const match = or(ilike(users.name, pattern), ilike(users.email, pattern));
    if (match !== undefined) {
      conditions.push(match);
    }
  }
  if (query.roleId !== undefined) {
    conditions.push(
      exists(
        app.db.orm
          .select({ one: sql`1` })
          .from(userRoles)
          .where(and(eq(userRoles.userId, users.id), eq(userRoles.roleId, query.roleId))),
      ),
    );
  }

  return and(...conditions);
}

async function findLiveUser(app: AppInstance, id: string): Promise<UserRow | undefined> {
  const [user] = await app.db.orm
    .select()
    .from(users)
    .where(and(eq(users.id, id), isNull(users.deletedAt)))
    .limit(1);
  return user;
}

/** Count live Users holding the Administrator System Role. */
async function liveAdministratorCount(
  tx: Pick<AppInstance['db']['orm'], 'select'>,
): Promise<number> {
  const [counted] = await tx
    .select({ total: sql<number>`count(*)::int` })
    .from(userRoles)
    .innerJoin(users, eq(users.id, userRoles.userId))
    .where(and(eq(userRoles.roleId, ADMIN_ROLE_ID), isNull(users.deletedAt)));
  return counted?.total ?? 0;
}

/**
 * Hand-parsed route scope.
 *
 * `PATCH /me` and `PUT /:id/roles` are hand-parsed (ADR-0012), so the default
 * JSON parser is replaced in this encapsulated scope: malformed JSON and empty
 * bodies become a sentinel that each route maps to its contract error instead
 * of Fastify's parse error. No body schema is attached, so framework validation
 * never yields 422 for these endpoints.
 */
const handParsedRoutes: FastifyPluginAsyncZod = async (scope) => {
  addHandParsedJsonBodyParser(scope);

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
      const name = profileName(jsonObjectBody(request.body, { code: ERROR_CODES.validationError }));

      // `touch(user, user.id)`: createdAt/createdBy are untouched, and even a
      // same-value name advances the updated pair.
      const updatedAt = advanceAuditTime(user.updatedAt);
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

  scope.put(
    '/:id/roles',
    {
      schema: {
        tags: ['users'],
        summary: "Replace a user's Role set",
        params: userIdParamsSchema,
        response: { 200: userResponseSchema },
      },
      config: { operationId: 'updateUserRoles' },
      preHandler: scope.requireAdmin,
    },
    async (request) => {
      const admin = authenticatedUser(request);
      const target = await findLiveUser(scope, request.params.id);
      if (target === undefined) {
        throw new ProblemDetailError(404, ERROR_CODES.notFound, USER_NOT_FOUND_DETAIL);
      }

      const roleIds = roleIdsFrom(
        jsonObjectBody(request.body, { code: ERROR_CODES.invalidRequest }),
      );

      if (roleIds.length === 0) {
        throw new ProblemDetailError(400, ERROR_CODES.emptyRoles, EMPTY_ROLES_DETAIL);
      }
      if (new Set(roleIds).size !== roleIds.length) {
        throw new ProblemDetailError(400, ERROR_CODES.duplicateRoles, DUPLICATE_ROLES_DETAIL);
      }

      const now = new Date();
      const updated = await scope.db.orm.transaction(async (tx) => {
        const liveRoles = await tx
          .select()
          .from(roles)
          .where(and(inArray(roles.id, roleIds), isNull(roles.deletedAt)));
        const rolesById = new Map(liveRoles.map((role) => [role.id, role]));

        if (roleIds.some((roleId) => !rolesById.has(roleId))) {
          throw new ProblemDetailError(400, ERROR_CODES.unknownRole, UNKNOWN_ROLE_DETAIL);
        }

        const held = await tx
          .select({ roleId: userRoles.roleId })
          .from(userRoles)
          .where(eq(userRoles.userId, target.id));
        const heldIds = new Set(held.map((link) => link.roleId));

        if (
          roleIds.some(
            (roleId) => rolesById.get(roleId)?.status !== 'active' && !heldIds.has(roleId),
          )
        ) {
          throw new ProblemDetailError(400, ERROR_CODES.inactiveRole, INACTIVE_ROLE_DETAIL);
        }

        if (heldIds.has(ADMIN_ROLE_ID) && !roleIds.includes(ADMIN_ROLE_ID)) {
          // Lock the Administrator Role row so concurrent demotions serialize on
          // PostgreSQL before counting the remaining live administrators.
          await tx
            .select({ id: roles.id })
            .from(roles)
            .where(eq(roles.id, ADMIN_ROLE_ID))
            .for('update');

          if ((await liveAdministratorCount(tx)) <= 1) {
            throw new ProblemDetailError(
              409,
              ERROR_CODES.lastAdministrator,
              LAST_ADMINISTRATOR_DETAIL,
            );
          }
        }

        // Replace the whole set atomically; the join table has no soft-delete.
        await tx.delete(userRoles).where(eq(userRoles.userId, target.id));
        await tx.insert(userRoles).values(roleIds.map((roleId) => ({ userId: target.id, roleId })));
        const [row] = await tx
          .update(users)
          .set({ updatedAt: now, updatedBy: admin.id })
          .where(eq(users.id, target.id))
          .returning();
        if (row === undefined) {
          throw new Error('Role-set update did not return the updated user row');
        }
        return row;
      });

      return serializeUser(scope.db, updated);
    },
  );
};

/**
 * Users module: me, directory listing, role-set replacement, and deletion.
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

  app.get(
    '',
    {
      schema: {
        tags: ['users'],
        summary: 'List users',
        querystring: listUsersQuerySchema,
        response: { 200: z.array(userResponseSchema) },
      },
      config: { operationId: 'listUsers' },
      preHandler: app.requireAuth,
    },
    async (request, reply) => {
      const query = request.query;
      const where = listConditions(app, query);

      const sortKey = sortColumn(query._sort);
      if (sortKey === undefined) {
        throw new ProblemDetailError(400, ERROR_CODES.validationError, INVALID_SORT_FIELD_DETAIL);
      }

      const [counted] = await app.db.orm
        .select({ total: sql<number>`count(*)::int` })
        .from(users)
        .where(where);

      const base = app.db.orm
        .select()
        .from(users)
        .where(where)
        .orderBy(query._order === 'asc' ? asc(sortKey) : desc(sortKey), asc(users.id));
      const limited =
        query._end === undefined ? base : base.limit(Math.max(0, query._end - query._start));

      const rows = await limited.offset(query._start);
      reply.header('x-total-count', String(counted?.total ?? 0));
      return Promise.all(rows.map((row) => serializeUser(app.db, row)));
    },
  );

  app.delete(
    '/:id',
    {
      schema: {
        tags: ['users'],
        summary: 'Delete a user',
        params: userIdParamsSchema,
      },
      config: { operationId: 'deleteUser' },
      preHandler: app.requireAdmin,
    },
    async (request, reply) => {
      const admin = authenticatedUser(request);
      const target = await findLiveUser(app, request.params.id);
      if (target === undefined) {
        throw new ProblemDetailError(404, ERROR_CODES.notFound, USER_NOT_FOUND_DETAIL);
      }

      const now = new Date();
      await app.db.orm.transaction(async (tx) => {
        // Last-admin protection is checked before self-deletion, matching the
        // reference: a sole administrator deleting themselves sees this detail.
        if (await isAdministrator(tx, target.id)) {
          await tx
            .select({ id: roles.id })
            .from(roles)
            .where(eq(roles.id, ADMIN_ROLE_ID))
            .for('update');

          if ((await liveAdministratorCount(tx)) <= 1) {
            throw new ProblemDetailError(403, ERROR_CODES.forbidden, LAST_ADMIN_DELETE_DETAIL);
          }
        }

        if (target.id === admin.id) {
          throw new ProblemDetailError(403, ERROR_CODES.forbidden, SELF_DELETE_DETAIL);
        }

        // Unassign every Task, including already-Deleted ones; Tasks survive.
        await tx
          .update(tasks)
          .set({ assigneeId: null, updatedAt: now, updatedBy: admin.id })
          .where(eq(tasks.assigneeId, target.id));
        // Revoke every non-revoked Session so the Deleted identity cannot refresh.
        await tx
          .update(sessions)
          .set({ revokedAt: now })
          .where(and(eq(sessions.userId, target.id), isNull(sessions.revokedAt)));
        await tx.update(users).set(markDeleted(admin.id, now)).where(eq(users.id, target.id));
      });

      return reply.code(204).send();
    },
  );

  // Encapsulated so the custom JSON parser applies only to the hand-parsed
  // routes, not to the framework-validated routes above.
  app.register(handParsedRoutes);
};
