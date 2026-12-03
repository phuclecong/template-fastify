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

/** The stable seven-token reason vocabulary for an invalid import row. */
export const IMPORT_REASONS = [
  'duplicate_id',
  'not_found',
  'invalid_title',
  'invalid_status',
  'invalid_priority',
  'unknown_assignee',
  'invalid_due_date',
] as const;

export type ImportReason = (typeof IMPORT_REASONS)[number];

/** At most 5,000 parsed rows may be submitted in one import. */
export const IMPORT_MAX_ROWS = 5000;

/**
 * One parsed CSV row.
 *
 * Only the columns present in the header are set, so every cell is optional and
 * nullable. Unknown keys (including client-supplied audit fields) are stripped.
 * The key is `dueDate`, never `due_date`.
 */
export const taskImportRowSchema = z.object({
  line: z.number().int().min(1),
  id: z.string().nullable().optional(),
  title: z.string().nullable().optional(),
  description: z.string().nullable().optional(),
  status: z.string().nullable().optional(),
  priority: z.string().nullable().optional(),
  assignee: z.string().nullable().optional(),
  dueDate: z.string().nullable().optional(),
});

export type TaskImportRow = z.infer<typeof taskImportRowSchema>;

/** Body of `POST /tasks/import`: parsed rows plus the preview/apply switch. */
export const importTasksBodySchema = z.object({
  dryRun: z.boolean(),
  rows: z.array(taskImportRowSchema).max(IMPORT_MAX_ROWS),
});

export type ImportTasksBody = z.infer<typeof importTasksBodySchema>;

/** One dry-run classification. `id` is present only for updates, `reason` only for invalid rows. */
export const importPlanEntrySchema = z.object({
  line: z.number().int(),
  action: z.enum(['create', 'update', 'invalid']),
  id: z.string().optional(),
  reason: z.enum(IMPORT_REASONS).optional(),
});

/** Result of a dry-run import (contract `TaskImportPreviewResponse`). */
export const importPreviewResponseSchema = z.object({
  plan: z.array(importPlanEntrySchema),
  summary: z.object({
    create: z.number().int(),
    update: z.number().int(),
    invalid: z.number().int(),
  }),
});

/** One applied row. `id` is present for created/updated, `reason` only for failed rows. */
export const importResultEntrySchema = z.object({
  line: z.number().int(),
  status: z.enum(['created', 'updated', 'failed']),
  id: z.string().optional(),
  reason: z.enum(IMPORT_REASONS).optional(),
});

/** Result of an applied import (contract `TaskImportApplyResponse`). */
export const importApplyResponseSchema = z.object({
  results: z.array(importResultEntrySchema),
  summary: z.object({
    created: z.number().int(),
    updated: z.number().int(),
    failed: z.number().int(),
  }),
});
