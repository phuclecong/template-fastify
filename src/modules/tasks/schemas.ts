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

/** Path parameters for the single-task routes. */
export const taskIdParamsSchema = z.object({ id: z.string() });
