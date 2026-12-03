import { foreignKey, index, pgTable, timestamp, unique, varchar } from 'drizzle-orm/pg-core';

import { users } from './users.js';

/**
 * Mirrors the FastAPI `sessions` table exactly.
 *
 * A Session is a credential lifecycle, not workspace content: it has no audit
 * or soft-delete columns.
 */
export const sessions = pgTable(
  'sessions',
  {
    id: varchar('id', { length: 36 }).primaryKey(),
    userId: varchar('user_id', { length: 36 }).notNull(),
    refreshTokenHash: varchar('refresh_token_hash', { length: 64 }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    previousRefreshTokenHash: varchar('previous_refresh_token_hash', { length: 64 }),
  },
  (table) => [
    foreignKey({
      name: 'sessions_user_id_fkey',
      columns: [table.userId],
      foreignColumns: [users.id],
    }).onDelete('cascade'),
    unique('sessions_refresh_token_hash_key').on(table.refreshTokenHash),
    index('ix_sessions_user_id').on(table.userId),
  ],
);
