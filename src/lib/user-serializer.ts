import { eq } from 'drizzle-orm';
import { z } from 'zod';

import type { DbClient } from '../db/client.js';
import { roles, userRoles, type users } from '../db/schema/index.js';
import { toIsoInstant } from './time.js';

/** A User row as stored; serialization never exposes the password hash. */
export type UserRow = typeof users.$inferSelect;

export const roleSummarySchema = z.object({
  id: z.string(),
  title: z.string(),
  status: z.enum(['active', 'inactive']),
});

export const userResponseSchema = z.object({
  id: z.string(),
  name: z.string(),
  email: z.string(),
  roles: z.array(roleSummarySchema),
  hasPassword: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
  createdBy: z.string().nullable(),
  updatedBy: z.string().nullable(),
});

export type SerializedUser = z.infer<typeof userResponseSchema>;
export type RoleSummary = z.infer<typeof roleSummarySchema>;

function compareSummaries(left: RoleSummary, right: RoleSummary): number {
  const leftTitle = left.title.toLowerCase();
  const rightTitle = right.title.toLowerCase();
  if (leftTitle < rightTitle) {
    return -1;
  }
  if (leftTitle > rightTitle) {
    return 1;
  }
  if (left.id < right.id) {
    return -1;
  }
  return left.id > right.id ? 1 : 0;
}

/**
 * Serialize a User for the API.
 *
 * Roles are every held Role (inactive included) sorted case-insensitively by
 * title then id, mirroring the Python projection. A missing Role row (a
 * referential gap) degrades to a summary derived from the stored id rather
 * than failing the request.
 */
export async function serializeUser(db: DbClient, user: UserRow): Promise<SerializedUser> {
  const rows = await db.orm
    .select({
      roleId: userRoles.roleId,
      id: roles.id,
      title: roles.title,
      status: roles.status,
    })
    .from(userRoles)
    .leftJoin(roles, eq(userRoles.roleId, roles.id))
    .where(eq(userRoles.userId, user.id));

  const summaries: RoleSummary[] = rows
    .map((row) => {
      if (row.id === null) {
        return { id: row.roleId, title: row.roleId, status: 'active' as const };
      }
      return {
        id: row.id,
        title: row.title ?? row.roleId,
        status: row.status === 'inactive' ? ('inactive' as const) : ('active' as const),
      };
    })
    .sort(compareSummaries);

  return {
    id: user.id,
    name: user.name,
    email: user.email,
    roles: summaries,
    hasPassword: user.hashedPassword !== null,
    createdAt: toIsoInstant(user.createdAt),
    updatedAt: toIsoInstant(user.updatedAt),
    createdBy: user.createdBy,
    updatedBy: user.updatedBy,
  };
}
