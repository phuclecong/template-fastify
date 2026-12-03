import { z } from 'zod';

import { TASK_PRIORITIES, TASK_STATUSES } from '../../lib/task-serializer.js';
import { awareDateTimeSchema } from '../../lib/time.js';

/**
 * Body of `POST /tasks`.
 *
 * Audit fields are not declared, so unknown client keys are ignored. A missing
 * `status` defaults to `todo`; nullable fields default to `null`.
 */
export const createTaskBodySchema = z.object({
  title: z.string().min(1).max(255),
  description: z.string().nullable().default(null),
  status: z.enum(TASK_STATUSES).default('todo'),
  priority: z.enum(TASK_PRIORITIES).nullable().default(null),
  assigneeId: z.string().nullable().default(null),
  dueDate: awareDateTimeSchema.nullable().default(null),
});

export type CreateTaskBody = z.infer<typeof createTaskBodySchema>;

/**
 * Body of `PATCH /tasks/{id}`.
 *
 * Every field is optional: an omitted key leaves the stored value unchanged.
 * `description`, `priority`, `assigneeId`, and `dueDate` accept explicit `null`
 * to clear them; `title` and `status` do not, so `null` is a schema 422 exactly
 * like the reference's non-nullable fields.
 */
export const updateTaskBodySchema = z.object({
  title: z.string().min(1).max(255).optional(),
  description: z.string().nullable().optional(),
  status: z.enum(TASK_STATUSES).optional(),
  priority: z.enum(TASK_PRIORITIES).nullable().optional(),
  assigneeId: z.string().nullable().optional(),
  dueDate: awareDateTimeSchema.nullable().optional(),
});

export type UpdateTaskBody = z.infer<typeof updateTaskBodySchema>;

/**
 * Body of `PATCH /tasks/bulk`.
 *
 * `ids` is a non-empty array; a duplicate id is applied and reported once. At
 * least one writable field must be present. `status` is not nullable, while
 * `priority`, `assigneeId`, and `dueDate` accept explicit `null` to clear them.
 * Unknown keys (including client-supplied audit fields) are stripped.
 */
export const bulkUpdateTasksBodySchema = z
  .object({
    ids: z.array(z.string()).min(1),
    status: z.enum(TASK_STATUSES).optional(),
    priority: z.enum(TASK_PRIORITIES).nullable().optional(),
    assigneeId: z.string().nullable().optional(),
    dueDate: awareDateTimeSchema.nullable().optional(),
  })
  .refine(
    (body) =>
      Object.hasOwn(body, 'status') ||
      Object.hasOwn(body, 'priority') ||
      Object.hasOwn(body, 'assigneeId') ||
      Object.hasOwn(body, 'dueDate'),
    { message: 'At least one of status, priority, assigneeId, or dueDate is required.' },
  );

export type BulkUpdateTasksBody = z.infer<typeof bulkUpdateTasksBodySchema>;

/** A single id that was not updated, and the human-readable reason. */
export const bulkFailureSchema = z.object({ id: z.string(), reason: z.string() });

/** Result of a bulk update (contract `TaskBulkUpdateResponse`). */
export const bulkUpdateTasksResponseSchema = z.object({
  updated: z.number().int(),
  failed: z.array(bulkFailureSchema),
});

/** Path parameters for the single-task routes. */
export const taskIdParamsSchema = z.object({ id: z.string() });
