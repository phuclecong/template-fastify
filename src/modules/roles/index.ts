import { randomUUID } from 'node:crypto';

import { and, asc, desc, eq, gte, ilike, inArray, isNull, lte, ne, sql } from 'drizzle-orm';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';

import type { AppInstance } from '../../app.js';
import { roles, SYSTEM_ROLE_IDS, userRoles, users } from '../../db/schema/index.js';
import { authenticatedUser } from '../../lib/auth-guards.js';
import { ERROR_CODES, ProblemDetailError } from '../../lib/errors.js';
import {
  roleResponseSchema,
  roleStatusSchema,
  serializeRole,
  type RoleRow,
  type RoleStatus,
} from '../../lib/role-serializer.js';
import { escapeLike } from '../../lib/text.js';

export const ROLE_NOT_FOUND_DETAIL = 'No role exists with this id.';
export const INVALID_SORT_FIELD_DETAIL = 'Unknown sort field.';
export const INVALID_STATUS_DETAIL = 'Unknown role status.';
export const DUPLICATE_TITLE_DETAIL = 'A role with this title already exists.';
export const SYSTEM_ROLE_INACTIVE_DETAIL = 'A system role cannot be set inactive.';
export const SYSTEM_ROLE_DELETE_DETAIL = 'A system role cannot be deleted.';
export const ROLE_IN_USE_DETAIL = 'A role held by a user cannot be deleted.';

const roleIdParamsSchema = z.object({ id: z.string() });

const nonNegativeIntSchema = z.preprocess(
  // An empty number is a parse failure (422), not zero, matching the reference.
  (value) => (typeof value === 'string' && value.trim() === '' ? Number.NaN : value),
  z.coerce.number().int().min(0),
);

const trimmedTitleSchema = z.preprocess(
  (value) => (typeof value === 'string' ? value.trim() : value),
  z.string().min(1).max(100),
);

const trimmedDescriptionSchema = z.preprocess((value) => {
  if (typeof value !== 'string') {
    return value;
  }
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}, z.string().max(500).nullable());

const createRoleBodySchema = z.object({
  title: trimmedTitleSchema,
  description: trimmedDescriptionSchema.optional(),
  status: roleStatusSchema.default('active'),
});

const updateRoleBodySchema = z.object({
  title: trimmedTitleSchema.optional(),
  description: trimmedDescriptionSchema.optional(),
  status: roleStatusSchema.optional(),
});

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === '23505'
  );
}

function isSystemRole(roleId: string): boolean {
  return (SYSTEM_ROLE_IDS as readonly string[]).includes(roleId);
}

/**
 * Return true if another live Role already uses `title`, ignoring case.
 *
 * A Deleted Role does not reserve its title, so the partial unique index is the
 * race backstop rather than the only guard.
 */
async function titleIsTaken(app: AppInstance, title: string, excludeId?: string): Promise<boolean> {
  const conditions = [isNull(roles.deletedAt), sql`lower(${roles.title}) = lower(${title})`];
  if (excludeId !== undefined) {
    conditions.push(ne(roles.id, excludeId));
  }
  const [row] = await app.db.orm
    .select({ id: roles.id })
    .from(roles)
    .where(and(...conditions))
    .limit(1);
  return row !== undefined;
}

/** Set the create-time audit pair on a Role. */
function stampCreation(role: RoleRow, actorId: string): void {
  const now = new Date();
  role.createdAt = now;
  role.updatedAt = now;
  role.createdBy = actorId;
  role.updatedBy = actorId;
}

function roleHeldByLiveUser(app: AppInstance, roleId: string): Promise<boolean> {
  return app.db.orm
    .select({ id: users.id })
    .from(userRoles)
    .innerJoin(users, eq(users.id, userRoles.userId))
    .where(and(eq(userRoles.roleId, roleId), isNull(users.deletedAt)))
    .limit(1)
    .then((rows) => rows.length > 0);
}

const listRolesQuerySchema = z.object({
  title_like: z.string().optional(),
  description_like: z.string().optional(),
  // Repeated query parameters arrive as a string (one) or an array (many).
  status: z.preprocess(
    (value) => (value === undefined ? undefined : Array.isArray(value) ? value : [value]),
    z.array(z.string()).optional(),
  ),
  createdAt_gte: z.iso.datetime({ offset: true }).optional(),
  createdAt_lte: z.iso.datetime({ offset: true }).optional(),
  updatedAt_gte: z.iso.datetime({ offset: true }).optional(),
  updatedAt_lte: z.iso.datetime({ offset: true }).optional(),
  _start: nonNegativeIntSchema.default(0),
  _end: nonNegativeIntSchema.optional(),
  _sort: z.string().default('title'),
  _order: z.enum(['asc', 'desc']).default('asc'),
});

type ListRolesQuery = z.infer<typeof listRolesQuerySchema>;

/** Map repeated `status` values to Role statuses, ignoring empty repeats. */
function parseStatuses(raw: readonly string[] | undefined): RoleStatus[] {
  const statuses: RoleStatus[] = [];
  for (const value of raw ?? []) {
    if (value.trim() === '') {
      continue;
    }
    if (value !== 'active' && value !== 'inactive') {
      throw new ProblemDetailError(422, ERROR_CODES.validationError, INVALID_STATUS_DETAIL);
    }
    statuses.push(value);
  }
  return statuses;
}

/**
 * The SQL expression for a sort field.
 *
 * Title sorts case-insensitively; status uses the contract's declared order
 * (active, then inactive, unknown last). Other keys sort on the raw column.
 */
function sortExpression(key: string): Parameters<typeof asc>[0] | undefined {
  switch (key) {
    case 'title':
      return sql`lower(${roles.title})`;
    case 'status':
      return sql`case when ${roles.status} = 'active' then 0 when ${roles.status} = 'inactive' then 1 else 2 end`;
    case 'createdAt':
      return roles.createdAt;
    case 'updatedAt':
      return roles.updatedAt;
    default:
      return undefined;
  }
}

function listConditions(query: ListRolesQuery) {
  const conditions = [isNull(roles.deletedAt)];

  if (query.title_like !== undefined) {
    conditions.push(ilike(roles.title, `%${escapeLike(query.title_like)}%`));
  }
  if (query.description_like !== undefined) {
    conditions.push(ilike(roles.description, `%${escapeLike(query.description_like)}%`));
  }

  const statuses = parseStatuses(query.status);
  if (statuses.length > 0) {
    conditions.push(inArray(roles.status, statuses));
  }

  if (query.createdAt_gte !== undefined) {
    conditions.push(gte(roles.createdAt, new Date(query.createdAt_gte)));
  }
  if (query.createdAt_lte !== undefined) {
    conditions.push(lte(roles.createdAt, new Date(query.createdAt_lte)));
  }
  if (query.updatedAt_gte !== undefined) {
    conditions.push(gte(roles.updatedAt, new Date(query.updatedAt_gte)));
  }
  if (query.updatedAt_lte !== undefined) {
    conditions.push(lte(roles.updatedAt, new Date(query.updatedAt_lte)));
  }

  return and(...conditions);
}

async function findLiveRole(app: AppInstance, id: string) {
  const [row] = await app.db.orm
    .select()
    .from(roles)
    .where(and(eq(roles.id, id), isNull(roles.deletedAt)))
    .limit(1);
  return row;
}

/**
 * Roles module: catalogue reads and Administrator single-role writes.
 * Bulk update/delete arrive in a later ticket.
 */
export const rolesModule: FastifyPluginAsyncZod = async (app) => {
  app.get(
    '',
    {
      schema: {
        tags: ['roles'],
        summary: 'List roles',
        querystring: listRolesQuerySchema,
        response: { 200: z.array(roleResponseSchema) },
      },
      config: { operationId: 'listRoles' },
      preHandler: app.requireAuth,
    },
    async (request, reply) => {
      const query = request.query;
      const where = listConditions(query);

      const [counted] = await app.db.orm
        .select({ total: sql<number>`count(*)::int` })
        .from(roles)
        .where(where);

      const sortKey = sortExpression(query._sort);
      if (sortKey === undefined) {
        throw new ProblemDetailError(400, ERROR_CODES.validationError, INVALID_SORT_FIELD_DETAIL);
      }

      const base = app.db.orm
        .select()
        .from(roles)
        .where(where)
        .orderBy(query._order === 'asc' ? asc(sortKey) : desc(sortKey), asc(roles.id));
      const limited =
        query._end === undefined ? base : base.limit(Math.max(0, query._end - query._start));

      const rows = await limited.offset(query._start);
      reply.header('x-total-count', String(counted?.total ?? 0));
      return rows.map(serializeRole);
    },
  );

  app.post(
    '',
    {
      schema: {
        tags: ['roles'],
        summary: 'Create a role',
        body: createRoleBodySchema,
        response: { 201: roleResponseSchema },
      },
      config: { operationId: 'createRole' },
      preHandler: app.requireAdmin,
    },
    async (request, reply) => {
      const admin = authenticatedUser(request);
      const body = request.body;

      if (await titleIsTaken(app, body.title)) {
        throw new ProblemDetailError(409, ERROR_CODES.conflict, DUPLICATE_TITLE_DETAIL);
      }

      const role: RoleRow = {
        id: `rol_${randomUUID()}`,
        title: body.title,
        description: body.description ?? null,
        status: body.status,
        createdAt: new Date(0),
        updatedAt: new Date(0),
        createdBy: null,
        updatedBy: null,
        deletedBy: null,
        deletedAt: null,
      };
      stampCreation(role, admin.id);

      try {
        const [created] = await app.db.orm.insert(roles).values(role).returning();
        if (created === undefined) {
          throw new ProblemDetailError(
            500,
            ERROR_CODES.internalError,
            'An internal error occurred.',
          );
        }
        return reply.code(201).send(serializeRole(created));
      } catch (error) {
        // The lower(title) unique index is the last line of defence for a race.
        if (isUniqueViolation(error)) {
          throw new ProblemDetailError(409, ERROR_CODES.conflict, DUPLICATE_TITLE_DETAIL);
        }
        throw error;
      }
    },
  );

  app.patch(
    '/:id',
    {
      schema: {
        tags: ['roles'],
        summary: 'Update a role',
        params: roleIdParamsSchema,
        body: updateRoleBodySchema,
        response: { 200: roleResponseSchema },
      },
      config: { operationId: 'updateRole' },
      preHandler: app.requireAdmin,
    },
    async (request) => {
      const admin = authenticatedUser(request);
      const role = await findLiveRole(app, request.params.id);
      if (role === undefined) {
        throw new ProblemDetailError(404, ERROR_CODES.notFound, ROLE_NOT_FOUND_DETAIL);
      }

      const body = request.body;
      const supplied = Object.keys(body);
      const changes: Partial<RoleRow> = {};

      if (Object.hasOwn(body, 'title') && body.title !== undefined) {
        if (await titleIsTaken(app, body.title, role.id)) {
          throw new ProblemDetailError(409, ERROR_CODES.conflict, DUPLICATE_TITLE_DETAIL);
        }
        changes.title = body.title;
      }
      if (Object.hasOwn(body, 'description')) {
        changes.description = body.description ?? null;
      }
      if (Object.hasOwn(body, 'status') && body.status !== undefined) {
        if (isSystemRole(role.id) && body.status === 'inactive') {
          throw new ProblemDetailError(409, ERROR_CODES.conflict, SYSTEM_ROLE_INACTIVE_DETAIL);
        }
        changes.status = body.status;
      }

      // An empty body (or only ignored fields) is a 200 no-op that must not bump the pair.
      if (supplied.length === 0) {
        return serializeRole(role);
      }
      changes.updatedAt = new Date();
      changes.updatedBy = admin.id;

      try {
        const [updated] = await app.db.orm
          .update(roles)
          .set(changes)
          .where(eq(roles.id, role.id))
          .returning();
        if (updated === undefined) {
          throw new ProblemDetailError(404, ERROR_CODES.notFound, ROLE_NOT_FOUND_DETAIL);
        }
        return serializeRole(updated);
      } catch (error) {
        if (isUniqueViolation(error)) {
          throw new ProblemDetailError(409, ERROR_CODES.conflict, DUPLICATE_TITLE_DETAIL);
        }
        throw error;
      }
    },
  );

  app.delete(
    '/:id',
    {
      schema: {
        tags: ['roles'],
        summary: 'Delete a role',
        params: roleIdParamsSchema,
      },
      config: { operationId: 'deleteRole' },
      preHandler: app.requireAdmin,
    },
    async (request, reply) => {
      const admin = authenticatedUser(request);
      const role = await findLiveRole(app, request.params.id);
      if (role === undefined) {
        throw new ProblemDetailError(404, ERROR_CODES.notFound, ROLE_NOT_FOUND_DETAIL);
      }

      if (isSystemRole(role.id)) {
        throw new ProblemDetailError(409, ERROR_CODES.conflict, SYSTEM_ROLE_DELETE_DETAIL);
      }
      if (await roleHeldByLiveUser(app, role.id)) {
        throw new ProblemDetailError(409, ERROR_CODES.conflict, ROLE_IN_USE_DETAIL);
      }

      const now = new Date();
      await app.db.orm
        .update(roles)
        .set({
          deletedAt: now,
          deletedBy: admin.id,
          updatedAt: now,
          updatedBy: admin.id,
        })
        .where(eq(roles.id, role.id));
      return reply.code(204).send();
    },
  );

  app.get(
    '/:id',
    {
      schema: {
        tags: ['roles'],
        summary: 'Get a role',
        params: roleIdParamsSchema,
        response: { 200: roleResponseSchema },
      },
      config: { operationId: 'getRole' },
      preHandler: app.requireAuth,
    },
    async (request) => {
      const row = await findLiveRole(app, request.params.id);
      if (row === undefined) {
        throw new ProblemDetailError(404, ERROR_CODES.notFound, ROLE_NOT_FOUND_DETAIL);
      }
      return serializeRole(row);
    },
  );
};
