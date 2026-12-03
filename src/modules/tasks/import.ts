import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';

import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';

import type { DbClient } from '../../db/client.js';
import { tasks, users } from '../../db/schema/index.js';
import { stampCreation, touch } from '../../lib/audit.js';
import { authenticatedUser } from '../../lib/auth-guards.js';
import { ERROR_CODES, ProblemDetailError } from '../../lib/errors.js';
import { TASK_PRIORITIES, TASK_STATUSES, type TaskRow } from '../../lib/task-serializer.js';
import { awareDateTimeSchema } from '../../lib/time.js';
import { publishTaskEvent } from '../events/bus.js';
import {
  importApplyResponseSchema,
  importPreviewResponseSchema,
  importTasksBodySchema,
  type ImportReason,
  type TaskImportRow,
} from './schemas.js';

/** The contract's raw-body cap: exactly 5 MiB is allowed, anything larger is a 400. */
export const IMPORT_MAX_BODY_BYTES = 5 * 1024 * 1024;
export const IMPORT_BODY_TOO_LARGE_DETAIL = 'The request body must not exceed 5 MB.';
const MAX_TITLE_LENGTH = 255;

/** Trim + lowercase, matching the reference's `normalize_email`. */
function normalizeEmail(value: string): string {
  return value.trim().toLowerCase();
}

/** Columns resolved from the cells present on one row. Absent keys mean "unchanged". */
interface ResolvedImportValues {
  title?: string;
  description?: string | null;
  status?: string;
  priority?: string | null;
  assigneeId?: string | null;
  dueDate?: Date | null;
}

/** The shared classification of one row, used by both preview and apply. */
interface ImportDecision {
  line: number;
  action: 'create' | 'update' | 'invalid';
  task?: TaskRow;
  reason?: ImportReason;
  values: ResolvedImportValues;
}

function isImportReason(value: ResolvedImportValues | ImportReason): value is ImportReason {
  return typeof value === 'string';
}

/** Parse an ISO 8601 instant carrying `Z` or an offset; a date-only value is rejected. */
function parseImportDueDate(value: string): Date | undefined {
  const parsed = awareDateTimeSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

/**
 * Resolve the columns present on `row` to stored values, or the invalid reason.
 *
 * Presence is key presence, never truthiness. Trimming only decides whether a
 * cell is empty; values are otherwise stored verbatim and enums must match
 * exactly. Absent create columns take their defaults.
 */
function resolveImportColumns(
  row: TaskImportRow,
  isCreate: boolean,
  assignees: ReadonlyMap<string, string>,
): ResolvedImportValues | ImportReason {
  const values: ResolvedImportValues = {};

  if (Object.hasOwn(row, 'title')) {
    const title = row.title;
    // Python's len counts code points; Array.from avoids UTF-16 surrogate splits.
    if (
      title === null ||
      title === undefined ||
      title.trim() === '' ||
      Array.from(title).length > MAX_TITLE_LENGTH
    ) {
      return 'invalid_title';
    }
    values.title = title;
  } else if (isCreate) {
    return 'invalid_title';
  }

  if (Object.hasOwn(row, 'description')) {
    const description = row.description;
    values.description =
      description === null || description === undefined || description.trim() === ''
        ? null
        : description;
  }

  if (Object.hasOwn(row, 'status')) {
    const status = row.status;
    if (status === null || status === undefined || status.trim() === '') {
      if (isCreate) {
        values.status = 'todo';
      } else {
        return 'invalid_status';
      }
    } else if (!(TASK_STATUSES as readonly string[]).includes(status)) {
      return 'invalid_status';
    } else {
      values.status = status;
    }
  } else if (isCreate) {
    values.status = 'todo';
  }

  if (Object.hasOwn(row, 'priority')) {
    const priority = row.priority;
    if (priority === null || priority === undefined || priority.trim() === '') {
      values.priority = null;
    } else if (!(TASK_PRIORITIES as readonly string[]).includes(priority)) {
      return 'invalid_priority';
    } else {
      values.priority = priority;
    }
  }

  if (Object.hasOwn(row, 'assignee')) {
    const assignee = row.assignee;
    if (assignee === null || assignee === undefined || assignee.trim() === '') {
      values.assigneeId = null;
    } else {
      const userId = assignees.get(normalizeEmail(assignee));
      if (userId === undefined) {
        return 'unknown_assignee';
      }
      values.assigneeId = userId;
    }
  }

  if (Object.hasOwn(row, 'dueDate')) {
    const dueDate = row.dueDate;
    if (dueDate === null || dueDate === undefined || dueDate.trim() === '') {
      values.dueDate = null;
    } else {
      const parsed = parseImportDueDate(dueDate);
      if (parsed === undefined) {
        return 'invalid_due_date';
      }
      values.dueDate = parsed;
    }
  }

  return values;
}

/** Classify one row as create, update, or invalid, in the reference's precedence order. */
function classifyImportRow(
  row: TaskImportRow,
  strippedId: string,
  duplicates: ReadonlySet<string>,
  tasksById: ReadonlyMap<string, TaskRow>,
  assignees: ReadonlyMap<string, string>,
): ImportDecision {
  if (strippedId !== '' && duplicates.has(strippedId)) {
    return { line: row.line, action: 'invalid', reason: 'duplicate_id', values: {} };
  }

  const task = strippedId === '' ? undefined : tasksById.get(strippedId);
  if (strippedId !== '' && task === undefined) {
    return { line: row.line, action: 'invalid', reason: 'not_found', values: {} };
  }

  const values = resolveImportColumns(row, task === undefined, assignees);
  if (isImportReason(values)) {
    return { line: row.line, action: 'invalid', reason: values, values: {} };
  }

  return { line: row.line, action: task === undefined ? 'create' : 'update', task, values };
}

/**
 * Load the live Tasks and Users a batch refers to, then classify every row.
 *
 * This single pass is shared by preview and apply so the plan and the results
 * can never disagree.
 */
async function classifyImportRows(
  db: DbClient,
  rows: readonly TaskImportRow[],
): Promise<ImportDecision[]> {
  const strippedIds = rows.map((row) => (row.id ?? '').trim());

  const counts = new Map<string, number>();
  for (const id of strippedIds) {
    if (id !== '') {
      counts.set(id, (counts.get(id) ?? 0) + 1);
    }
  }
  const duplicates = new Set(
    [...counts.entries()].filter(([, count]) => count > 1).map(([id]) => id),
  );

  const uniqueIds = [...new Set(strippedIds.filter((id) => id !== '' && !duplicates.has(id)))];
  const tasksById = new Map<string, TaskRow>();
  if (uniqueIds.length > 0) {
    const loaded = await db.orm
      .select()
      .from(tasks)
      .where(and(inArray(tasks.id, uniqueIds), isNull(tasks.deletedAt)));
    for (const task of loaded) {
      tasksById.set(task.id, task);
    }
  }

  const emails = new Set<string>();
  for (const row of rows) {
    if (row.assignee !== null && row.assignee !== undefined && row.assignee.trim() !== '') {
      emails.add(normalizeEmail(row.assignee));
    }
  }
  const assignees = new Map<string, string>();
  if (emails.size > 0) {
    const pairs = await db.orm
      .select({ id: users.id, email: users.email })
      .from(users)
      .where(and(inArray(sql`lower(${users.email})`, [...emails]), isNull(users.deletedAt)));
    for (const pair of pairs) {
      assignees.set(normalizeEmail(pair.email), pair.id);
    }
  }

  return rows.map((row, index) =>
    classifyImportRow(row, strippedIds[index] ?? '', duplicates, tasksById, assignees),
  );
}

/** Render the dry-run plan and its create/update/invalid counts. */
function buildImportPreview(decisions: readonly ImportDecision[]) {
  const plan: Array<{
    line: number;
    action: 'create' | 'update' | 'invalid';
    id?: string;
    reason?: ImportReason;
  }> = [];
  let create = 0;
  let update = 0;
  let invalid = 0;

  for (const decision of decisions) {
    if (decision.action === 'create') {
      plan.push({ line: decision.line, action: 'create' });
      create += 1;
    } else if (decision.action === 'update') {
      plan.push({ line: decision.line, action: 'update', id: decision.task?.id });
      update += 1;
    } else {
      plan.push({ line: decision.line, action: 'invalid', reason: decision.reason });
      invalid += 1;
    }
  }

  return { plan, summary: { create, update, invalid } };
}

/** Write one valid row, bypassing the status machine and recording the acting admin. */
async function applyImportDecision(
  tx: Parameters<Parameters<DbClient['orm']['transaction']>[0]>[0],
  decision: ImportDecision,
  actorId: string,
): Promise<string> {
  const { values } = decision;

  if (decision.action === 'create') {
    const status = values.status ?? 'todo';
    const now = new Date();
    const [created] = await tx
      .insert(tasks)
      .values({
        id: randomUUID(),
        title: values.title ?? '',
        description: values.description ?? null,
        status,
        // A Task born blocked has no prior state; unblocking resumes from todo.
        previousStatus: status === 'blocked' ? 'todo' : null,
        priority: values.priority ?? null,
        assigneeId: values.assigneeId ?? null,
        dueDate: values.dueDate ?? null,
        ...stampCreation(actorId, now),
      })
      .returning({ id: tasks.id });

    if (created === undefined) {
      throw new Error('Task insert returned no row');
    }
    return created.id;
  }

  const existing = decision.task;
  if (existing === undefined) {
    throw new Error('Import update decision is missing its Task');
  }

  const changes: Partial<TaskRow> = {};
  if (Object.hasOwn(values, 'title') && values.title !== undefined) {
    changes.title = values.title;
  }
  if (Object.hasOwn(values, 'description')) {
    changes.description = values.description ?? null;
  }
  if (Object.hasOwn(values, 'priority')) {
    changes.priority = values.priority ?? null;
  }
  if (Object.hasOwn(values, 'assigneeId')) {
    changes.assigneeId = values.assigneeId ?? null;
  }
  if (Object.hasOwn(values, 'dueDate')) {
    changes.dueDate = values.dueDate ?? null;
  }
  if (Object.hasOwn(values, 'status') && values.status !== undefined) {
    const newStatus = values.status;
    let previous = existing.previousStatus;
    if (newStatus === 'blocked') {
      if (existing.status === 'todo' || existing.status === 'in-progress') {
        previous = existing.status;
      } else if (existing.status !== 'blocked') {
        previous = 'todo';
      }
    } else {
      previous = null;
    }
    changes.status = newStatus;
    changes.previousStatus = previous;
  }

  // Guarantee the audit pair advances even within the same millisecond.
  const now = new Date(Math.max(Date.now(), existing.updatedAt.getTime() + 1));
  Object.assign(changes, touch(actorId, now));

  await tx.update(tasks).set(changes).where(eq(tasks.id, existing.id));
  return existing.id;
}

/** Apply valid rows in file order in one transaction, then publish after commit. */
async function applyImport(db: DbClient, decisions: readonly ImportDecision[], actorId: string) {
  const records: Array<{
    line: number;
    status: 'created' | 'updated' | 'failed';
    id?: string;
    reason?: ImportReason;
  }> = [];
  const createdIds: string[] = [];
  const updatedIds: string[] = [];

  await db.orm.transaction(async (tx) => {
    for (const decision of decisions) {
      if (decision.action === 'invalid') {
        records.push({ line: decision.line, status: 'failed', reason: decision.reason });
        continue;
      }
      const id = await applyImportDecision(tx, decision, actorId);
      if (decision.action === 'create') {
        records.push({ line: decision.line, status: 'created', id });
        createdIds.push(id);
      } else {
        records.push({ line: decision.line, status: 'updated', id });
        updatedIds.push(id);
      }
    }
  });

  // Publish only after the single commit so a client refetch sees the rows.
  publishTaskEvent('created', createdIds);
  publishTaskEvent('updated', updatedIds);

  return {
    results: records,
    summary: {
      created: records.filter((record) => record.status === 'created').length,
      updated: records.filter((record) => record.status === 'updated').length,
      failed: records.filter((record) => record.status === 'failed').length,
    },
  };
}

/**
 * Enforce the 5 MiB cap on the raw body before parsing.
 *
 * The hook runs after `onRequest` (authentication and the Administrator check)
 * and before the content type parser, so an oversized unauthenticated or
 * non-Administrator request is still a 401/403 rather than a 400.
 */
async function enforceImportBodyLimit(
  _request: unknown,
  _reply: unknown,
  payload: Readable,
): Promise<Readable> {
  const chunks: Buffer[] = [];
  let total = 0;
  let exceeded = false;

  for await (const chunk of payload) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    total += buffer.length;
    if (total > IMPORT_MAX_BODY_BYTES) {
      exceeded = true;
      // Drain the rest without retaining it; the response is already an error.
      chunks.length = 0;
      continue;
    }
    chunks.push(buffer);
  }

  if (exceeded) {
    throw new ProblemDetailError(400, ERROR_CODES.validationError, IMPORT_BODY_TOO_LARGE_DETAIL);
  }

  return Readable.from([Buffer.concat(chunks)]);
}

/**
 * `POST /tasks/import`: Administrator-only preview and apply of parsed CSV rows.
 *
 * Registered as its own encapsulated scope so the hand-tuned JSON parser (which
 * turns malformed JSON into the reference's 422 rather than Fastify's 400) does
 * not affect the other Task routes.
 */
export const importTasksModule: FastifyPluginAsyncZod = async (scope) => {
  scope.removeContentTypeParser('application/json');
  scope.addContentTypeParser('application/json', { parseAs: 'string' }, (_request, body, done) => {
    const raw = typeof body === 'string' ? body : body.toString('utf8');
    try {
      done(null, JSON.parse(raw) as unknown);
    } catch {
      done(
        new ProblemDetailError(
          422,
          ERROR_CODES.validationError,
          'The request body must be valid JSON.',
        ),
        undefined,
      );
    }
  });

  scope.post(
    '/import',
    {
      schema: {
        tags: ['tasks'],
        summary: 'Preview or apply a Task CSV import (administrators only)',
        body: importTasksBodySchema,
        response: {
          200: z.union([importPreviewResponseSchema, importApplyResponseSchema]),
        },
      },
      config: { operationId: 'importTasks' },
      onRequest: scope.requireAdmin,
      preParsing: enforceImportBodyLimit,
    },
    async (request) => {
      const admin = authenticatedUser(request);
      const body = request.body;
      const decisions = await classifyImportRows(scope.db, body.rows);

      if (body.dryRun) {
        return buildImportPreview(decisions);
      }
      return applyImport(scope.db, decisions, admin.id);
    },
  );
};
