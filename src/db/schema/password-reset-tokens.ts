import { foreignKey, pgTable, timestamp, unique, varchar } from 'drizzle-orm/pg-core';

import { users } from './users.js';

/**
 * Mirrors the FastAPI `password_reset_tokens` table exactly.
 *
 * At most one Reset token exists per User; both the User and the token hash are
 * unique. Credential lifecycle columns replace the audit mixin.
 */
export const passwordResetTokens = pgTable(
  'password_reset_tokens',
  {
    id: varchar('id', { length: 36 }).primaryKey(),
    userId: varchar('user_id', { length: 36 }).notNull(),
    tokenHash: varchar('token_hash', { length: 64 }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    usedAt: timestamp('used_at', { withTimezone: true }),
  },
  (table) => [
    foreignKey({
      name: 'password_reset_tokens_user_id_fkey',
      columns: [table.userId],
      foreignColumns: [users.id],
    }).onDelete('cascade'),
    unique('password_reset_tokens_user_id_key').on(table.userId),
    unique('password_reset_tokens_token_hash_key').on(table.tokenHash),
  ],
);
