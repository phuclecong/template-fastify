import { foreignKey, index, pgTable, text, timestamp, varchar } from 'drizzle-orm/pg-core';

import { users } from './users.js';

/** Mirrors the FastAPI `tasks` table exactly. */
export const tasks = pgTable(
  'tasks',
  {
    id: varchar('id', { length: 36 }).primaryKey(),
    title: varchar('title', { length: 255 }).notNull(),
    description: text('description'),
    status: varchar('status', { length: 16 }).notNull(),
    priority: varchar('priority', { length: 16 }),
    assigneeId: varchar('assignee_id', { length: 36 }),
    dueDate: timestamp('due_date', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
    previousStatus: varchar('previous_status', { length: 16 }),
    createdBy: varchar('created_by', { length: 36 }),
    updatedBy: varchar('updated_by', { length: 36 }),
    deletedBy: varchar('deleted_by', { length: 36 }),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
  },
  (table) => [
    foreignKey({
      name: 'tasks_assignee_id_fkey',
      columns: [table.assigneeId],
      foreignColumns: [users.id],
    }).onDelete('set null'),
    foreignKey({
      name: 'fk_tasks_created_by_users',
      columns: [table.createdBy],
      foreignColumns: [users.id],
    }).onDelete('set null'),
    foreignKey({
      name: 'fk_tasks_updated_by_users',
      columns: [table.updatedBy],
      foreignColumns: [users.id],
    }).onDelete('set null'),
    foreignKey({
      name: 'fk_tasks_deleted_by_users',
      columns: [table.deletedBy],
      foreignColumns: [users.id],
    }).onDelete('set null'),
    index('ix_tasks_assignee_id').on(table.assigneeId),
  ],
);
