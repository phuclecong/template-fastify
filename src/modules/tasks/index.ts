import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';

import { and, eq, isNull } from 'drizzle-orm';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';

import type { AppInstance } from '../../app.js';
import type { DbClient } from '../../db/client.js';
import { ADMIN_ROLE_ID, tasks, userRoles, users } from '../../db/schema/index.js';
import { markDeleted, stampCreation, touch } from '../../lib/audit.js';
import { authenticatedUser, FORBIDDEN_DETAIL } from '../../lib/auth-guards.js';
import { csvRecord, TASK_EXPORT_COLUMNS } from '../../lib/csv.js';
import { ERROR_CODES, ProblemDetailError } from '../../lib/errors.js';
import {
  serializeTask,
  type TaskRow,
  type TaskStatus,
  taskResponseSchema,
} from '../../lib/task-serializer.js';
import { toIsoInstant } from '../../lib/time.js';
import { publishTaskEvent } from '../events/bus.js';
import { importTasksModule } from './import.js';
import {
  ASSIGNEE_NOT_FOUND_DETAIL,
  buildTaskMatchQuery,
  findAllTaskMatches,
  findTaskPage,
  taskListFilterQuerySchema,
  taskListQuerySchema,
  type TaskExportRow,
} from './query.js';
import {
  bulkUpdateTasksBodySchema,
  bulkUpdateTasksResponseSchema,
  createTaskBodySchema,
  taskIdParamsSchema,
  updateTaskBodySchema,
} from './schemas.js';

const TASK_NOT_FOUND_DETAIL = 'No task exists with this id.';
const BORN_DONE_DETAIL = 'A task cannot be created with status done.';
const INVALID_STATUS_TRANSITION_DETAIL = 'Invalid status transition.';

/** Reject an assignee that is unknown or Deleted with 400 `validation_error`. */
async function requireLiveAssignee(db: DbClient, assigneeId: string): Promise<void> {
  const [assignee] = await db.orm
    .select({ id: users.id })
    .from(users)
    .where(and(eq(users.id, assigneeId), isNull(users.deletedAt)))
    .limit(1);

  if (assignee === undefined) {
    throw new ProblemDetailError(400, ERROR_CODES.validationError, ASSIGNEE_NOT_FOUND_DETAIL);
  }
}

/** Yield the header then one CRLF-terminated record per Task. */
function* exportCsv(rows: readonly TaskExportRow[]): Generator<Buffer> {
  yield csvRecord(TASK_EXPORT_COLUMNS);
  for (const row of rows) {
    yield csvRecord([
      row.id,
      row.title,
      row.description ?? '',
      row.status,
      row.priority ?? '',
      row.assigneeEmail ?? '',
      row.dueDate === null ? '' : toIsoInstant(row.dueDate),
    ]);
  }
}

function taskNotFound(): ProblemDetailError {
  return new ProblemDetailError(404, ERROR_CODES.notFound, TASK_NOT_FOUND_DETAIL);
}

/** Look up a live Task; a soft-deleted row is treated as absent. */
async function findLiveTask(app: AppInstance, id: string): Promise<TaskRow | undefined> {
  const [task] = await app.db.orm
    .select()
    .from(tasks)
    .where(and(eq(tasks.id, id), isNull(tasks.deletedAt)))
    .limit(1);
  return task;
}

async function isAdministrator(app: AppInstance, userId: string): Promise<boolean> {
  const [link] = await app.db.orm
    .select({ userId: userRoles.userId })
    .from(userRoles)
    .where(and(eq(userRoles.userId, userId), eq(userRoles.roleId, ADMIN_ROLE_ID)))
    .limit(1);
  return link !== undefined;
}

/** Return true if `callerId` is the Task's Assignee or an Administrator. */
async function isAssigneeOrAdmin(
  app: AppInstance,
  task: TaskRow,
  callerId: string,
): Promise<boolean> {
  return task.assigneeId === callerId || (await isAdministrator(app, callerId));
}

/**
 * Enforce "the Assignee or an Administrator" for a mutation.
 *
 * Runs after the live lookup (404) and before any body semantics, so a Member
 * can neither mutate nor acquire a Task they do not already own. An unassigned
 * Task is mutable only by an Administrator.
 */
async function ensureAssigneeOrAdmin(
  app: AppInstance,
  task: TaskRow,
  callerId: string,
): Promise<void> {
  if (await isAssigneeOrAdmin(app, task, callerId)) {
    return;
  }
  throw new ProblemDetailError(403, ERROR_CODES.forbidden, FORBIDDEN_DETAIL);
}

function invalidStatusTransition(): ProblemDetailError {
  return new ProblemDetailError(400, ERROR_CODES.validationError, INVALID_STATUS_TRANSITION_DETAIL);
}

/**
 * Move a Task to `next` under the status machine.
 *
 * Forward path is `todo -> in-progress -> done`; `blocked` is a pause entered
 * from `todo`/`in-progress` that records the prior state and, on unblock,
 * restores it regardless of the requested target. `done` is terminal.
 */
function applyStatusTransition(
  task: TaskRow,
  next: TaskStatus,
): { status: string; previousStatus: string | null } {
  const current = task.status;

  if (next === current) {
    return { status: task.status, previousStatus: task.previousStatus };
  }

  if (next === 'blocked') {
    if (current === 'todo' || current === 'in-progress') {
      return { status: 'blocked', previousStatus: current };
    }
    throw invalidStatusTransition();
  }

  if (current === 'blocked') {
    // Unblocking returns to the prior state; done is never reachable from blocked.
    if (next === 'done' || task.previousStatus === null) {
      throw invalidStatusTransition();
    }
    return { status: task.previousStatus, previousStatus: null };
  }

  if (current === 'todo' && next === 'in-progress') {
    return { status: 'in-progress', previousStatus: task.previousStatus };
  }
  if (current === 'in-progress' && next === 'done') {
    return { status: 'done', previousStatus: task.previousStatus };
  }

  throw invalidStatusTransition();
}

/**
 * Tasks module: list, create, read, update (with the status machine), delete,
 * streamed CSV export, bulk update, and Administrator CSV import.
 */
export const tasksModule: FastifyPluginAsyncZod = async (app) => {
  // Import lives in its own encapsulated scope so its raw-body limit and
  // malformed-JSON handling do not affect the other Task routes.
  await app.register(importTasksModule);

  app.get(
    '',
    {
      schema: {
        tags: ['tasks'],
        summary: 'List tasks',
        querystring: taskListQuerySchema,
        response: { 200: taskResponseSchema.array() },
      },
      config: { operationId: 'listTasks' },
      preHandler: app.requireAuth,
    },
    async (request, reply) => {
      const query = request.query;
      const match = await buildTaskMatchQuery(app, query);
      const rows = await findTaskPage(app, match, {
        start: query._start,
        end: query._end,
      });

      reply.header('x-total-count', String(match.total));
      return rows.map(serializeTask);
    },
  );

  app.get(
    '/export',
    {
      schema: {
        tags: ['tasks'],
        summary: 'Export the filtered task view as CSV',
        querystring: taskListFilterQuerySchema,
      },
      config: { operationId: 'exportTasks' },
      preHandler: app.requireAuth,
    },
    async (request, reply) => {
      // Validate filters/sort before touching the response so a bad query is a
      // normal problem-detail response, not a truncated download.
      const match = await buildTaskMatchQuery(app, request.query);
      const rows = await findAllTaskMatches(app, match);

      reply.header('content-type', 'text/csv; charset=utf-8');
      reply.header('content-disposition', 'attachment; filename="tasks.csv"');
      return reply.send(Readable.from(exportCsv(rows)));
    },
  );

  app.post(
    '/',
    {
      schema: {
        tags: ['tasks'],
        summary: 'Create a task',
        body: createTaskBodySchema,
        response: { 201: taskResponseSchema },
      },
      config: { operationId: 'createTask' },
      preHandler: app.requireAuth,
    },
    async (request, reply) => {
      const caller = authenticatedUser(request);
      const body = request.body;

      // `done` is terminal and cannot be a birth status.
      if (body.status === 'done') {
        throw new ProblemDetailError(400, ERROR_CODES.validationError, BORN_DONE_DETAIL);
      }

      if (body.assigneeId !== null) {
        await requireLiveAssignee(app.db, body.assigneeId);
      }

      const [created] = await app.db.orm
        .insert(tasks)
        .values({
          id: randomUUID(),
          title: body.title,
          description: body.description,
          status: body.status,
          // A task born blocked has no prior state; unblocking resumes from todo.
          previousStatus: body.status === 'blocked' ? 'todo' : null,
          priority: body.priority,
          assigneeId: body.assigneeId,
          dueDate: body.dueDate,
          ...stampCreation(caller.id),
        })
        .returning();

      if (created === undefined) {
        throw new Error('Task insert returned no row');
      }

      // The insert commits before control returns; publish only after commit.
      publishTaskEvent('created', [created.id]);

      return reply.code(201).send(serializeTask(created));
    },
  );

  app.patch(
    '/bulk',
    {
      schema: {
        tags: ['tasks'],
        summary: 'Update several tasks at once',
        body: bulkUpdateTasksBodySchema,
        response: { 200: bulkUpdateTasksResponseSchema },
      },
      config: { operationId: 'bulkUpdateTasks' },
      preHandler: app.requireAuth,
    },
    async (request) => {
      const caller = authenticatedUser(request);
      const body = request.body;

      // Classify each id first: missing/Deleted -> not_found, not the Assignee
      // or an Administrator -> forbidden. A repeated id is reported once.
      const failed: Array<{ id: string; reason: string }> = [];
      const updatable: TaskRow[] = [];
      const seen = new Set<string>();

      for (const taskId of body.ids) {
        if (seen.has(taskId)) {
          continue;
        }
        seen.add(taskId);

        const task = await findLiveTask(app, taskId);
        if (task === undefined) {
          failed.push({ id: taskId, reason: TASK_NOT_FOUND_DETAIL });
          continue;
        }
        if (!(await isAssigneeOrAdmin(app, task, caller.id))) {
          failed.push({ id: taskId, reason: FORBIDDEN_DETAIL });
          continue;
        }
        updatable.push(task);
      }

      // Validate the new Assignee only when it will actually be applied to a
      // Task the caller can touch. An unknown assignee on only-others' Tasks
      // therefore yields per-id forbidden failures (200), not a 400.
      if (
        Object.hasOwn(body, 'assigneeId') &&
        body.assigneeId !== null &&
        body.assigneeId !== undefined &&
        updatable.length > 0
      ) {
        await requireLiveAssignee(app.db, body.assigneeId);
      }

      let updated = 0;
      const updatedIds: string[] = [];

      await app.db.orm.transaction(async (tx) => {
        for (const task of updatable) {
          const changes: Partial<TaskRow> = {};

          // Status is applied first through the shared status machine. An
          // invalid transition fails only this Task, leaving it untouched.
          if (Object.hasOwn(body, 'status') && body.status !== undefined) {
            try {
              const transitioned = applyStatusTransition(task, body.status);
              changes.status = transitioned.status;
              changes.previousStatus = transitioned.previousStatus;
            } catch (error) {
              if (error instanceof ProblemDetailError) {
                failed.push({ id: task.id, reason: error.message });
                continue;
              }
              throw error;
            }
          }
          if (Object.hasOwn(body, 'priority')) {
            changes.priority = body.priority ?? null;
          }
          if (Object.hasOwn(body, 'assigneeId')) {
            changes.assigneeId = body.assigneeId ?? null;
          }
          if (Object.hasOwn(body, 'dueDate')) {
            changes.dueDate = body.dueDate ?? null;
          }

          // Guarantee the audit pair advances even when the write lands in the
          // same millisecond as the previous one (JS Date has ms resolution).
          const now = new Date(Math.max(Date.now(), task.updatedAt.getTime() + 1));
          Object.assign(changes, touch(caller.id, now));

          await tx.update(tasks).set(changes).where(eq(tasks.id, task.id));
          updated += 1;
          updatedIds.push(task.id);
        }
      });

      // One invalidation event per bulk request, after the single commit.
      publishTaskEvent('updated', updatedIds);

      return { updated, failed };
    },
  );

  app.get(
    '/:id',
    {
      schema: {
        tags: ['tasks'],
        summary: 'Get a task',
        params: taskIdParamsSchema,
        response: { 200: taskResponseSchema },
      },
      config: { operationId: 'getTask' },
      preHandler: app.requireAuth,
    },
    async (request) => {
      const task = await findLiveTask(app, request.params.id);
      if (task === undefined) {
        throw taskNotFound();
      }
      return serializeTask(task);
    },
  );

  app.patch(
    '/:id',
    {
      schema: {
        tags: ['tasks'],
        summary: 'Update a task',
        params: taskIdParamsSchema,
        body: updateTaskBodySchema,
        response: { 200: taskResponseSchema },
      },
      config: { operationId: 'updateTask' },
      preHandler: app.requireAuth,
    },
    async (request) => {
      const caller = authenticatedUser(request);
      const task = await findLiveTask(app, request.params.id);
      if (task === undefined) {
        throw taskNotFound();
      }

      // Ownership is checked after the body parses (422) and before any
      // semantic field processing, so a non-owner gets 403 rather than a
      // 400 for an unknown assignee and cannot acquire the Task.
      await ensureAssigneeOrAdmin(app, task, caller.id);

      const body = request.body;
      const changes: Partial<TaskRow> = {};

      if (Object.hasOwn(body, 'title') && body.title !== undefined) {
        changes.title = body.title;
      }
      if (Object.hasOwn(body, 'description')) {
        changes.description = body.description ?? null;
      }
      if (Object.hasOwn(body, 'priority')) {
        changes.priority = body.priority ?? null;
      }
      if (Object.hasOwn(body, 'dueDate')) {
        changes.dueDate = body.dueDate ?? null;
      }
      if (Object.hasOwn(body, 'assigneeId')) {
        if (body.assigneeId !== null && body.assigneeId !== undefined) {
          await requireLiveAssignee(app.db, body.assigneeId);
        }
        changes.assigneeId = body.assigneeId ?? null;
      }
      if (Object.hasOwn(body, 'status') && body.status !== undefined) {
        const transitioned = applyStatusTransition(task, body.status);
        changes.status = transitioned.status;
        changes.previousStatus = transitioned.previousStatus;
      }

      // An empty (or all-unknown) body is a 200 no-op that must not bump the
      // audit pair; any recognized field, even a same-value one, does.
      if (Object.keys(body).length === 0) {
        return serializeTask(task);
      }

      const now = new Date(Math.max(Date.now(), task.updatedAt.getTime() + 1));
      Object.assign(changes, touch(caller.id, now));

      const [updated] = await app.db.orm
        .update(tasks)
        .set(changes)
        .where(eq(tasks.id, task.id))
        .returning();
      if (updated === undefined) {
        throw taskNotFound();
      }

      publishTaskEvent('updated', [updated.id]);

      return serializeTask(updated);
    },
  );

  app.delete(
    '/:id',
    {
      schema: {
        tags: ['tasks'],
        summary: 'Delete a task',
        params: taskIdParamsSchema,
      },
      config: { operationId: 'deleteTask' },
      preHandler: app.requireAuth,
    },
    async (request, reply) => {
      const caller = authenticatedUser(request);
      const task = await findLiveTask(app, request.params.id);
      if (task === undefined) {
        throw taskNotFound();
      }

      await ensureAssigneeOrAdmin(app, task, caller.id);

      const now = new Date(Math.max(Date.now(), task.updatedAt.getTime() + 1));
      await app.db.orm.update(tasks).set(markDeleted(caller.id, now)).where(eq(tasks.id, task.id));

      publishTaskEvent('deleted', [task.id]);

      return reply.code(204).send();
    },
  );
};
