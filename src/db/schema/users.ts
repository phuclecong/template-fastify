import { sql } from 'drizzle-orm';
import { foreignKey, integer, pgTable, timestamp, uniqueIndex, varchar } from 'drizzle-orm/pg-core';

/**
 * Mirrors the FastAPI `users` table exactly.
 *
 * Partial unique indexes make an email and a Google subject reusable once a row
 * is soft-deleted. Audit actors are self-references with `ON DELETE SET NULL`.
 */
export const users = pgTable(
  'users',
  {
    id: varchar('id', { length: 36 }).primaryKey(),
    name: varchar('name', { length: 255 }).notNull(),
    email: varchar('email', { length: 255 }).notNull(),
    hashedPassword: varchar('hashed_password', { length: 255 }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
    createdBy: varchar('created_by', { length: 36 }),
    updatedBy: varchar('updated_by', { length: 36 }),
    deletedBy: varchar('deleted_by', { length: 36 }),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
    passwordVersion: integer('password_version').notNull().default(0),
    googleSub: varchar('google_sub', { length: 255 }),
  },
  (table) => [
    foreignKey({
      name: 'fk_users_created_by_users',
      columns: [table.createdBy],
      foreignColumns: [table.id],
    }).onDelete('set null'),
    foreignKey({
      name: 'fk_users_updated_by_users',
      columns: [table.updatedBy],
      foreignColumns: [table.id],
    }).onDelete('set null'),
    foreignKey({
      name: 'fk_users_deleted_by_users',
      columns: [table.deletedBy],
      foreignColumns: [table.id],
    }).onDelete('set null'),
    uniqueIndex('ix_users_email')
      .on(table.email)
      .where(sql`${table.deletedAt} is null`),
    uniqueIndex('ix_users_google_sub')
      .on(table.googleSub)
      .where(sql`${table.deletedAt} is null`),
  ],
);
