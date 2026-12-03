import { sql } from 'drizzle-orm';
import { foreignKey, pgTable, timestamp, uniqueIndex, varchar } from 'drizzle-orm/pg-core';

import { users } from './users.js';

export const ADMIN_ROLE_ID = 'rol_admin';
export const MEMBER_ROLE_ID = 'rol_member';
export const SYSTEM_ROLE_IDS = [ADMIN_ROLE_ID, MEMBER_ROLE_ID] as const;

/**
 * Mirrors the FastAPI `roles` table exactly.
 *
 * Titles are unique case-insensitively among live rows only, so a soft-deleted
 * Role's title can be reused.
 */
export const roles = pgTable(
  'roles',
  {
    id: varchar('id', { length: 40 }).primaryKey(),
    title: varchar('title', { length: 100 }).notNull(),
    description: varchar('description', { length: 500 }),
    status: varchar('status', { length: 16 }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
    createdBy: varchar('created_by', { length: 36 }),
    updatedBy: varchar('updated_by', { length: 36 }),
    deletedBy: varchar('deleted_by', { length: 36 }),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
  },
  (table) => [
    foreignKey({
      name: 'fk_roles_created_by_users',
      columns: [table.createdBy],
      foreignColumns: [users.id],
    }).onDelete('set null'),
    foreignKey({
      name: 'fk_roles_updated_by_users',
      columns: [table.updatedBy],
      foreignColumns: [users.id],
    }).onDelete('set null'),
    foreignKey({
      name: 'fk_roles_deleted_by_users',
      columns: [table.deletedBy],
      foreignColumns: [users.id],
    }).onDelete('set null'),
    uniqueIndex('ix_roles_title_lower')
      .on(sql`lower(${table.title})`)
      .where(sql`${table.deletedAt} is null`),
  ],
);
