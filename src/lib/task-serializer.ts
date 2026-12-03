import { z } from 'zod';

import type { tasks } from '../db/schema/index.js';
import { toIsoInstant } from './time.js';

/** Task lifecycle values in their declared contract order. */
export const TASK_STATUSES = ['todo', 'in-progress', 'done', 'blocked'] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

/** Task importance values in their declared contract order. */
export const TASK_PRIORITIES = ['low', 'medium', 'high'] as const;
export type TaskPriority = (typeof TASK_PRIORITIES)[number];

/** A Task row as stored; `previousStatus` is internal and never serialized. */
export type TaskRow = typeof tasks.$inferSelect;

/** The public Task representation (contract `Task`). */
export const taskResponseSchema = z.object({
  id: z.string(),
  title: z.string(),
  description: z.string().nullable(),
  status: z.enum(TASK_STATUSES),
  priority: z.enum(TASK_PRIORITIES).nullable(),
  assigneeId: z.string().nullable(),
  dueDate: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  createdBy: z.string().nullable(),
  updatedBy: z.string().nullable(),
});

export type SerializedTask = z.infer<typeof taskResponseSchema>;

/**
 * Project a stored Task onto its public JSON shape.
 *
 * Timestamps (including `dueDate`) are UTC instants ending in `Z`; nullable
 * fields stay `null` rather than becoming empty strings.
 */
export function serializeTask(task: TaskRow): SerializedTask {
  return {
    id: task.id,
    title: task.title,
    description: task.description,
    status: task.status as TaskStatus,
    priority: task.priority as TaskPriority | null,
    assigneeId: task.assigneeId,
    dueDate: task.dueDate === null ? null : toIsoInstant(task.dueDate),
    createdAt: toIsoInstant(task.createdAt),
    updatedAt: toIsoInstant(task.updatedAt),
    createdBy: task.createdBy,
    updatedBy: task.updatedBy,
  };
}
