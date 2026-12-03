import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';

import { and, eq, isNull } from 'drizzle-orm';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';

import type { DbClient } from '../../db/client.js';
import { tasks, users } from '../../db/schema/index.js';
import { stampCreation } from '../../lib/audit.js';
import { authenticatedUser } from '../../lib/auth-guards.js';
import { csvRecord, TASK_EXPORT_COLUMNS } from '../../lib/csv.js';
import { ERROR_CODES, ProblemDetailError } from '../../lib/errors.js';
import { serializeTask, taskResponseSchema } from '../../lib/task-serializer.js';
import { toIsoInstant } from '../../lib/time.js';
import {
  ASSIGNEE_NOT_FOUND_DETAIL,
  buildTaskMatchQuery,
  findAllTaskMatches,
  findTaskPage,
  taskListFilterQuerySchema,
  taskListQuerySchema,
  type TaskExportRow,
} from './query.js';
import { createTaskBodySchema, taskIdParamsSchema } from './schemas.js';

const TASK_NOT_FOUND_DETAIL = 'No task exists with this id.';
const BORN_DONE_DETAIL = 'A task cannot be created with status done.';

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

/**
 * Tasks module.
 *
 * List/filter/sort and CSV export are here; update/delete, bulk, and import are
 * later tickets.
 */
export const tasksModule: FastifyPluginAsyncZod = async (app) => {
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

      return reply.code(201).send(serializeTask(created));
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
      const [task] = await app.db.orm
        .select()
        .from(tasks)
        .where(and(eq(tasks.id, request.params.id), isNull(tasks.deletedAt)))
        .limit(1);

      if (task === undefined) {
        throw new ProblemDetailError(404, ERROR_CODES.notFound, TASK_NOT_FOUND_DETAIL);
      }

      return serializeTask(task);
    },
  );
};
