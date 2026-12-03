import { z } from 'zod';

import type { roles } from '../db/schema/index.js';

/** A Role row as stored; deletion columns are never serialized. */
export type RoleRow = typeof roles.$inferSelect;

export const roleStatusSchema = z.enum(['active', 'inactive']);
export type RoleStatus = z.infer<typeof roleStatusSchema>;

export const roleResponseSchema = z.object({
  id: z.string(),
  title: z.string(),
  description: z.string().nullable(),
  status: roleStatusSchema,
  createdAt: z.string(),
  updatedAt: z.string(),
  createdBy: z.string().nullable(),
  updatedBy: z.string().nullable(),
});

export type SerializedRole = z.infer<typeof roleResponseSchema>;

/**
 * Serialize a Role for the API.
 *
 * Timestamps are normalized to UTC ISO-8601 instants; the audit actors stay
 * nullable for seeded rows. Server-managed deletion columns are dropped.
 */
export function serializeRole(row: RoleRow): SerializedRole {
  return {
    id: row.id,
    title: row.title,
    description: row.description,
    status: row.status === 'inactive' ? 'inactive' : 'active',
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    createdBy: row.createdBy,
    updatedBy: row.updatedBy,
  };
}
