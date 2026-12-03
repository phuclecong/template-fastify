import {
  and,
  asc,
  desc,
  eq,
  gte,
  ilike,
  inArray,
  isNull,
  lte,
  or,
  sql,
  type SQL,
} from 'drizzle-orm';
import { z } from 'zod';

import type { AppInstance } from '../../app.js';
import { tasks, users } from '../../db/schema/index.js';
import { ERROR_CODES, ProblemDetailError } from '../../lib/errors.js';
import { TASK_PRIORITIES, TASK_STATUSES, type TaskRow } from '../../lib/task-serializer.js';
import { escapeLike } from '../../lib/text.js';

export const INVALID_SORT_FIELD_DETAIL = 'Unknown sort field.';
export const ASSIGNEE_NOT_FOUND_DETAIL = 'No user exists with the given assigneeId.';

const nonNegativeIntSchema = z.preprocess(
  // An empty number is a parse failure (422), not zero, matching the reference.
  (value) => (typeof value === 'string' && value.trim() === '' ? Number.NaN : value),
  z.coerce.number().int().min(0),
);

/** Repeated query parameters arrive as a string (one) or an array (many). */
const repeatedStringSchema = z.preprocess(
  (value) => (value === undefined ? undefined : Array.isArray(value) ? value : [value]),
  z.array(z.string()),
);

/**
 * Filters and ordering shared by `GET /tasks` and `GET /tasks/export`.
 *
 * Deliberately excludes `_start`/`_end`: export ignores pagination and exports
 * the whole filtered view. `_sort` stays a free string so an unknown field is
 * a semantic 400 in `buildTaskMatchQuery`, not a framework 422.
 */
export const taskListFilterQuerySchema = z.object({
  q: z.string().optional(),
  status: repeatedStringSchema.optional(),
  priority: repeatedStringSchema.optional(),
  assigneeId: repeatedStringSchema.optional(),
  dueDate_gte: z.iso.datetime({ offset: true }).optional(),
  dueDate_lte: z.iso.datetime({ offset: true }).optional(),
  _sort: z.string().default('title'),
  _order: z.enum(['asc', 'desc']).default('asc'),
});

/** The `GET /tasks` query: the shared filters plus pagination. */
export const taskListQuerySchema = taskListFilterQuerySchema.extend({
  _start: nonNegativeIntSchema.default(0),
  _end: nonNegativeIntSchema.optional(),
});

export type TaskListFilterQuery = z.infer<typeof taskListFilterQuerySchema>;
export type TaskListQuery = z.infer<typeof taskListQuerySchema>;

/**
 * A resolved Task view: the SQL predicate, ordering, and pre-pagination count.
 *
 * Ticket #16 (CSV export) consumes this directly: reuse `where` and `orderBy`
 * in its own projection, and read `total` only for the list header.
 */
export interface TaskMatchQuery {
  where: SQL | undefined;
  orderBy: SQL[];
  total: number;
}

/** Validate repeated `status` values; an empty repeat is ignored. */
function parseStatuses(raw: readonly string[] | undefined): string[] {
  const values = (raw ?? []).filter((value) => value !== '');
  for (const value of values) {
    if (!(TASK_STATUSES as readonly string[]).includes(value)) {
      throw new ProblemDetailError(
        422,
        ERROR_CODES.validationError,
        `Invalid status value: ${value}.`,
      );
    }
  }
  return values;
}

/** Validate repeated `priority` values; an empty repeat is ignored. */
function parsePriorities(raw: readonly string[] | undefined): string[] {
  const values = (raw ?? []).filter((value) => value !== '');
  for (const value of values) {
    if (!(TASK_PRIORITIES as readonly string[]).includes(value)) {
      throw new ProblemDetailError(
        422,
        ERROR_CODES.validationError,
        `Invalid priority value: ${value}.`,
      );
    }
  }
  return values;
}

/**
 * Build the assignee predicate: any listed live User, or unassigned.
 *
 * Non-empty ids are de-duplicated and every one must reference a live User,
 * otherwise 400. The literal `unassigned` adds `assignee_id IS NULL` and may
 * be combined with ids (OR).
 */
async function assigneePredicate(
  app: AppInstance,
  raw: readonly string[] | undefined,
): Promise<SQL | undefined> {
  const values = (raw ?? []).filter((value) => value !== '');
  if (values.length === 0) {
    return undefined;
  }

  const userIds = [...new Set(values.filter((value) => value !== 'unassigned'))];
  if (userIds.length > 0) {
    const existing = await app.db.orm
      .select({ id: users.id })
      .from(users)
      .where(and(inArray(users.id, userIds), isNull(users.deletedAt)));
    const existingIds = new Set(existing.map((row) => row.id));
    if (userIds.some((id) => !existingIds.has(id))) {
      throw new ProblemDetailError(400, ERROR_CODES.validationError, ASSIGNEE_NOT_FOUND_DETAIL);
    }
  }

  const branches: SQL[] = [];
  if (userIds.length > 0) {
    branches.push(inArray(tasks.assigneeId, userIds));
  }
  if (values.includes('unassigned')) {
    branches.push(isNull(tasks.assigneeId));
  }
  return or(...branches);
}

/**
 * SQL ordering for a Task view.
 *
 * Status and priority use the contract's declared order via `CASE`, not string
 * order. Due dates sort `NULLS LAST` in both directions; priority does not (a
 * null priority sorts last ascending, first descending, matching the
 * reference). The id tie-break is always ascending.
 */
export function taskOrderBy(sort: string, order: 'asc' | 'desc'): SQL[] {
  const direction = order === 'asc' ? asc : desc;
  let primary: SQL;

  switch (sort) {
    case 'title':
      primary = direction(tasks.title);
      break;
    case 'status':
      primary = direction(
        sql`case ${tasks.status} when 'todo' then 0 when 'in-progress' then 1 when 'done' then 2 when 'blocked' then 3 else 4 end`,
      );
      break;
    case 'priority':
      primary = direction(
        sql`case ${tasks.priority} when 'low' then 0 when 'medium' then 1 when 'high' then 2 else 3 end`,
      );
      break;
    case 'dueDate':
      primary = sql`${tasks.dueDate} ${sql.raw(order)} nulls last`;
      break;
    default:
      throw new ProblemDetailError(400, ERROR_CODES.validationError, INVALID_SORT_FIELD_DETAIL);
  }

  return [primary, asc(tasks.id)];
}

/**
 * Resolve the shared Task view from validated query filters.
 *
 * Always excludes Deleted Tasks. Throws 422 for an invalid status/priority and
 * 400 for an unknown sort field or unknown/Deleted assignee id. The count is
 * taken before pagination.
 */
export async function buildTaskMatchQuery(
  app: AppInstance,
  query: TaskListFilterQuery,
): Promise<TaskMatchQuery> {
  const conditions: SQL[] = [isNull(tasks.deletedAt)];

  if (query.q !== undefined) {
    conditions.push(ilike(tasks.title, `%${escapeLike(query.q)}%`));
  }

  const statuses = parseStatuses(query.status);
  if (statuses.length > 0) {
    conditions.push(inArray(tasks.status, statuses));
  }

  const priorities = parsePriorities(query.priority);
  if (priorities.length > 0) {
    conditions.push(inArray(tasks.priority, priorities));
  }

  const assignee = await assigneePredicate(app, query.assigneeId);
  if (assignee !== undefined) {
    conditions.push(assignee);
  }

  if (query.dueDate_gte !== undefined) {
    conditions.push(gte(tasks.dueDate, new Date(query.dueDate_gte)));
  }
  if (query.dueDate_lte !== undefined) {
    conditions.push(lte(tasks.dueDate, new Date(query.dueDate_lte)));
  }

  const orderBy = taskOrderBy(query._sort, query._order);
  const where = and(...conditions);

  const [counted] = await app.db.orm
    .select({ total: sql<number>`count(*)::int` })
    .from(tasks)
    .where(where);

  return { where, orderBy, total: counted?.total ?? 0 };
}

/**
 * Load one page of a resolved Task view.
 *
 * `_end` is exclusive; a bound below `_start` yields an empty page rather than
 * an error. Omitting `_end` returns every match after `_start`.
 */
export async function findTaskPage(
  app: AppInstance,
  match: TaskMatchQuery,
  pagination: { start: number; end?: number | undefined },
): Promise<TaskRow[]> {
  const base = app.db.orm
    .select()
    .from(tasks)
    .where(match.where)
    .orderBy(...match.orderBy);
  const limited =
    pagination.end === undefined
      ? base
      : base.limit(Math.max(0, pagination.end - pagination.start));
  return limited.offset(pagination.start);
}

/** One Task projected for CSV export, with its live Assignee's email (if any). */
export interface TaskExportRow {
  id: string;
  title: string;
  description: string | null;
  status: string;
  priority: string | null;
  dueDate: Date | null;
  assigneeEmail: string | null;
}

/**
 * Load every match in a resolved Task view, unpaginated (for CSV export).
 *
 * A single `LEFT JOIN users ... AND users.deleted_at IS NULL` resolves the
 * Assignee email: an unassigned Task, or one pointing at a missing or Deleted
 * User, yields `null` without a second lookup so a Deleted email never leaks.
 */
export async function findAllTaskMatches(
  app: AppInstance,
  match: TaskMatchQuery,
): Promise<TaskExportRow[]> {
  return app.db.orm
    .select({
      id: tasks.id,
      title: tasks.title,
      description: tasks.description,
      status: tasks.status,
      priority: tasks.priority,
      dueDate: tasks.dueDate,
      assigneeEmail: users.email,
    })
    .from(tasks)
    .leftJoin(users, and(eq(tasks.assigneeId, users.id), isNull(users.deletedAt)))
    .where(match.where)
    .orderBy(...match.orderBy);
}
