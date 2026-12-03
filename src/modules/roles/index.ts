import { randomUUID } from 'node:crypto';

import { and, asc, desc, eq, gte, ilike, inArray, isNull, lte, ne, sql } from 'drizzle-orm';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';

import type { AppInstance } from '../../app.js';
import { roles, SYSTEM_ROLE_IDS, userRoles, users } from '../../db/schema/index.js';
import { markDeleted } from '../../lib/audit.js';
import { authenticatedUser } from '../../lib/auth-guards.js';
import { ERROR_CODES, ProblemDetailError } from '../../lib/errors.js';
import {
  roleBulkDeleteResponseSchema,
  roleBulkUpdateResponseSchema,
  roleResponseSchema,
  roleStatusSchema,
  serializeRole,
  type RoleBulkFailure,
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
export const MALFORMED_BODY_DETAIL = 'The request body is malformed.';
export const INVALID_IDS_DETAIL = 'The ids field must be a non-empty array of strings.';
export const BULK_TITLE_DETAIL = 'A title cannot be bulk updated.';
export const BULK_NO_FIELDS_DETAIL = 'At least one of description or status is required.';
export const INVALID_DESCRIPTION_DETAIL = 'The description must be a string or null.';
export const INVALID_BULK_STATUS_DETAIL = 'The status must be active or inactive.';

const MAX_DESCRIPTION_LENGTH = 500;

/**
 * Sentinel returned by the bulk body parser for anything unparseable.
 * Identity comparison is safe because only this parser produces it.
 */
const MALFORMED_BODY = Object.freeze({ malformed: true });

function malformedBody(): ProblemDetailError {
  return new ProblemDetailError(400, ERROR_CODES.validationError, MALFORMED_BODY_DETAIL);
}

/** Require the hand-parsed bulk request body to be a JSON object. */
function jsonObjectBody(body: unknown): Record<string, unknown> {
  if (body === MALFORMED_BODY) {
    throw malformedBody();
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw malformedBody();
  }
  return body as Record<string, unknown>;
}

/** Return the deduplicated `ids` in first-seen order, or reject a malformed list. */
function bulkIds(body: Record<string, unknown>): string[] {
  const raw = body.ids;
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new ProblemDetailError(400, ERROR_CODES.validationError, INVALID_IDS_DETAIL);
  }

  const ids: string[] = [];
  const seen = new Set<string>();
  for (const value of raw) {
    if (typeof value !== 'string') {
      throw new ProblemDetailError(400, ERROR_CODES.validationError, INVALID_IDS_DETAIL);
    }
    // A repeated id is applied and reported once.
    if (!seen.has(value)) {
      seen.add(value);
      ids.push(value);
    }
  }
  return ids;
}

interface BulkDescription {
  present: boolean;
  /** Trimmed value; blank normalises to null. */
  value: string | null;
  /**
   * An over-length description is an input-valued per-id failure, not a
   * malformed request: it fails every targeted id as `validation`.
   */
  tooLong: boolean;
}

function bulkDescription(body: Record<string, unknown>): BulkDescription {
  if (!Object.hasOwn(body, 'description')) {
    return { present: false, value: null, tooLong: false };
  }
  const value = body.description;
  if (value === null) {
    return { present: true, value: null, tooLong: false };
  }
  if (typeof value !== 'string') {
    throw new ProblemDetailError(
      400,
      ERROR_CODES.validationError,
      INVALID_DESCRIPTION_DETAIL,
    );
  }
  const trimmed = value.trim();
  // Count code points to match Python's `len`, not UTF-16 code units.
  if (Array.from(trimmed).length > MAX_DESCRIPTION_LENGTH) {
    return { present: true, value: null, tooLong: true };
  }
  return { present: true, value: trimmed === '' ? null : trimmed, tooLong: false };
}

interface BulkStatus {
  present: boolean;
  value: RoleStatus | null;
}

function bulkStatus(body: Record<string, unknown>): BulkStatus {
  if (!Object.hasOwn(body, 'status')) {
    return { present: false, value: null };
  }
  const value = body.status;
  if (value !== 'active' && value !== 'inactive') {
    throw new ProblemDetailError(400, ERROR_CODES.validationError, INVALID_BULK_STATUS_DETAIL);
  }
  return { present: true, value };
}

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
 * Bulk Role routes.
 *
 * Both are hand-parsed (ADR-0012): every malformed payload is a 400
 * `validation_error` matching the reference, never a framework 422. The custom
 * JSON parser is scoped to this plugin so the framework-validated routes are
 * unaffected.
 */
const bulkRoutes: FastifyPluginAsyncZod = async (scope) => {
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
    '/bulk',
    {
      schema: {
        tags: ['roles'],
        summary: 'Update several roles at once',
        response: { 200: roleBulkUpdateResponseSchema },
      },
      config: { operationId: 'bulkUpdateRoles' },
      preHandler: scope.requireAdmin,
    },
    async (request) => {
      const admin = authenticatedUser(request);
      const body = jsonObjectBody(request.body);
      const ids = bulkIds(body);

      if (Object.hasOwn(body, 'title')) {
        throw new ProblemDetailError(400, ERROR_CODES.validationError, BULK_TITLE_DETAIL);
      }

      const description = bulkDescription(body);
      const status = bulkStatus(body);
      if (!description.present && !status.present) {
        throw new ProblemDetailError(400, ERROR_CODES.validationError, BULK_NO_FIELDS_DETAIL);
      }

      return scope.db.orm.transaction(async (tx) => {
        const rows = await tx
          .select()
          .from(roles)
          .where(and(inArray(roles.id, ids), isNull(roles.deletedAt)));
        const rolesById = new Map(rows.map((role) => [role.id, role]));

        let updated = 0;
        const failed: RoleBulkFailure[] = [];

        for (const roleId of ids) {
          const role = rolesById.get(roleId);
          if (role === undefined) {
            failed.push({ id: roleId, reason: 'not_found' });
            continue;
          }
          // Only deactivation is prohibited; a System Role may be renamed or
          // given a description through the other paths.
          if (status.present && status.value === 'inactive' && isSystemRole(role.id)) {
            failed.push({ id: roleId, reason: 'system_role' });
            continue;
          }
          // An over-length description skips the whole row, including status.
          if (description.tooLong) {
            failed.push({ id: roleId, reason: 'validation' });
            continue;
          }

          const changes: Partial<RoleRow> = {};
          if (status.present && status.value !== null) {
            changes.status = status.value;
          }
          if (description.present) {
            changes.description = description.value;
          }
          // Guarantee the audit pair advances even when the write lands in the
          // same millisecond as the previous one (JS Date has ms resolution).
          changes.updatedAt = new Date(Math.max(Date.now(), role.updatedAt.getTime() + 1));
          changes.updatedBy = admin.id;

          await tx.update(roles).set(changes).where(eq(roles.id, role.id));
          updated += 1;
        }

        return { updated, failed };
      });
    },
  );

  scope.post(
    '/bulk-delete',
    {
      schema: {
        tags: ['roles'],
        summary: 'Delete several roles at once',
        response: { 200: roleBulkDeleteResponseSchema },
      },
      config: { operationId: 'bulkDeleteRoles' },
      preHandler: scope.requireAdmin,
    },
    async (request) => {
      const admin = authenticatedUser(request);
      const body = jsonObjectBody(request.body);
      const ids = bulkIds(body);

      return scope.db.orm.transaction(async (tx) => {
        const rows = await tx
          .select()
          .from(roles)
          .where(and(inArray(roles.id, ids), isNull(roles.deletedAt)));
        const rolesById = new Map(rows.map((role) => [role.id, role]));

        // Only live Users pin a Role; a Role held exclusively by Deleted Users
        // is deletable.
        const heldRows = await tx
          .selectDistinct({ roleId: userRoles.roleId })
          .from(userRoles)
          .innerJoin(users, eq(users.id, userRoles.userId))
          .where(and(inArray(userRoles.roleId, ids), isNull(users.deletedAt)));
        const heldIds = new Set(heldRows.map((row) => row.roleId));

        let deleted = 0;
        const failed: RoleBulkFailure[] = [];

        for (const roleId of ids) {
          const role = rolesById.get(roleId);
          if (role === undefined) {
            failed.push({ id: roleId, reason: 'not_found' });
          } else if (isSystemRole(role.id)) {
            // System Role protection wins over the referenced check.
            failed.push({ id: roleId, reason: 'system_role' });
          } else if (heldIds.has(role.id)) {
            failed.push({ id: roleId, reason: 'referenced' });
          } else {
            await tx
              .update(roles)
              .set(markDeleted(admin.id))
              .where(eq(roles.id, role.id));
            deleted += 1;
          }
        }

        return { deleted, failed };
      });
    },
  );
};

/**
 * Roles module: catalogue reads, Administrator single-role writes, and
 * per-id-failure bulk update/delete.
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

  // Encapsulated so the hand-parsed JSON parser applies only to the bulk routes.
  app.register(bulkRoutes);
};
