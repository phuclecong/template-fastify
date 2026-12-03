import { and, asc, count, desc, eq, isNotNull, isNull, lt, ne } from 'drizzle-orm';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';

import { tasks, users } from '../../db/schema/index.js';
import { TASK_STATUSES } from '../../lib/task-serializer.js';
import { toIsoInstant } from '../../lib/time.js';

/** The contract's declared chart order, never alphabetical. */
const STATUS_ORDER = TASK_STATUSES;
const PRIORITY_ORDER = ['low', 'medium', 'high', 'unassigned'] as const;
const TOP_ASSIGNEES = 5;

const statusCountSchema = z.object({
  status: z.enum(TASK_STATUSES),
  count: z.number().int(),
});

const priorityCountSchema = z.object({
  priority: z.enum(PRIORITY_ORDER),
  count: z.number().int(),
});

const assigneeCountSchema = z.object({
  assigneeId: z.string().nullable(),
  name: z.string(),
  count: z.number().int(),
});

/** The public Dashboard summary (contract `DashboardSummary`). */
export const dashboardSummarySchema = z.object({
  totals: z.object({
    total: z.number().int(),
    open: z.number().int(),
    overdue: z.number().int(),
    completionRate: z.number(),
  }),
  byStatus: statusCountSchema.array(),
  byPriority: priorityCountSchema.array(),
  byAssignee: assigneeCountSchema.array(),
  generatedAt: z.string(),
});

export type DashboardSummary = z.infer<typeof dashboardSummarySchema>;

/**
 * Dashboard module: a workspace-wide Task summary for every authenticated User.
 *
 * Aggregates live Tasks only. The response always lists every status and
 * priority in declared order (zero-filled), plus the five busiest live
 * assignees and an Unassigned bucket appended last when non-empty.
 */
export const dashboardModule: FastifyPluginAsyncZod = async (app) => {
  app.get(
    '/summary',
    {
      schema: {
        tags: ['dashboard'],
        summary: 'Get the Task summary the Dashboard renders',
        response: { 200: dashboardSummarySchema },
      },
      config: { operationId: 'getDashboardSummary' },
      preHandler: app.requireAuth,
    },
    async () => {
      const db = app.db.orm;
      const now = new Date();

      const statusRows = await db
        .select({ status: tasks.status, count: count() })
        .from(tasks)
        .where(isNull(tasks.deletedAt))
        .groupBy(tasks.status);
      const statusCounts = new Map(statusRows.map((row) => [row.status, row.count]));
      const total = statusRows.reduce((sum, row) => sum + row.count, 0);
      const done = statusCounts.get('done') ?? 0;
      const open = total - done;

      const [overdueRow] = await db
        .select({ count: count() })
        .from(tasks)
        .where(
          and(
            isNull(tasks.deletedAt),
            ne(tasks.status, 'done'),
            isNotNull(tasks.dueDate),
            lt(tasks.dueDate, now),
          ),
        );
      const overdue = overdueRow?.count ?? 0;
      const completionRate = total > 0 ? done / total : 0;

      const priorityRows = await db
        .select({ priority: tasks.priority, count: count() })
        .from(tasks)
        .where(isNull(tasks.deletedAt))
        .groupBy(tasks.priority);
      const priorityCounts = new Map<string, number>();
      for (const row of priorityRows) {
        priorityCounts.set(row.priority ?? 'unassigned', row.count);
      }

      const assigneeRows = await db
        .select({ assigneeId: tasks.assigneeId, name: users.name, count: count() })
        .from(tasks)
        .innerJoin(users, eq(users.id, tasks.assigneeId))
        .where(and(isNull(tasks.deletedAt), isNull(users.deletedAt)))
        .groupBy(tasks.assigneeId, users.name)
        .orderBy(desc(count()), asc(users.name), asc(tasks.assigneeId))
        .limit(TOP_ASSIGNEES);

      const [unassignedRow] = await db
        .select({ count: count() })
        .from(tasks)
        .where(and(isNull(tasks.deletedAt), isNull(tasks.assigneeId)));
      const unassignedCount = unassignedRow?.count ?? 0;

      const byAssignee = assigneeRows.map((row) => ({
        assigneeId: row.assigneeId,
        name: row.name,
        count: row.count,
      }));
      if (unassignedCount > 0) {
        byAssignee.push({ assigneeId: null, name: '', count: unassignedCount });
      }

      return {
        totals: { total, open, overdue, completionRate },
        byStatus: STATUS_ORDER.map((status) => ({
          status,
          count: statusCounts.get(status) ?? 0,
        })),
        byPriority: PRIORITY_ORDER.map((priority) => ({
          priority,
          count: priorityCounts.get(priority) ?? 0,
        })),
        byAssignee,
        generatedAt: toIsoInstant(now),
      };
    },
  );
};
