import { foreignKey, index, pgTable, primaryKey, varchar } from 'drizzle-orm/pg-core';

import { roles } from './roles.js';
import { users } from './users.js';

/**
 * Mirrors the FastAPI `user_roles` join table exactly.
 *
 * Membership has no audit or soft-delete columns: it survives User soft-delete.
 */
export const userRoles = pgTable(
  'user_roles',
  {
    userId: varchar('user_id', { length: 36 }).notNull(),
    roleId: varchar('role_id', { length: 40 }).notNull(),
  },
  (table) => [
    primaryKey({ name: 'user_roles_pkey', columns: [table.userId, table.roleId] }),
    foreignKey({
      name: 'fk_user_roles_user_id_users',
      columns: [table.userId],
      foreignColumns: [users.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'fk_user_roles_role_id_roles',
      columns: [table.roleId],
      foreignColumns: [roles.id],
    }).onDelete('restrict'),
    index('ix_user_roles_role_id').on(table.roleId),
  ],
);
