import type { Pool } from 'pg';
import { describe, expect, it } from 'vitest';

import { baselineDatabase } from '../../src/db/baseline.js';
import { createDbClient, type DbClient } from '../../src/db/client.js';
import { runMigrations } from '../../src/db/migrate.js';
import { seedDatabase } from '../../src/db/seed.js';
import { loadConfig } from '../../src/config/index.js';
import {
  dropTestSchema,
  ensureTestSchema,
  quoteIdentifier,
  testDatabaseUrl,
  testSchemaName,
} from '../support/database.js';

interface SchemaSnapshot {
  tables: unknown[];
  columns: unknown[];
  constraints: unknown[];
  indexes: unknown[];
}

/** Structural snapshot excluding Drizzle's own ledger, which baseline recreates. */
async function schemaSnapshot(pool: Pool, schema: string): Promise<SchemaSnapshot> {
  const tables = await pool.query(
    `SELECT tablename FROM pg_tables
      WHERE schemaname = $1 AND tablename <> '__drizzle_migrations'
      ORDER BY tablename`,
    [schema],
  );
  const columns = await pool.query(
    `SELECT table_name, column_name, data_type, character_maximum_length,
            is_nullable, column_default
       FROM information_schema.columns
      WHERE table_schema = $1 AND table_name <> '__drizzle_migrations'
      ORDER BY table_name, ordinal_position`,
    [schema],
  );
  const constraints = await pool.query(
    `SELECT t.relname AS table_name, c.conname, c.contype::text AS contype,
            pg_get_constraintdef(c.oid) AS definition
       FROM pg_constraint c
       JOIN pg_class t ON t.oid = c.conrelid
       JOIN pg_namespace n ON n.oid = t.relnamespace
      WHERE n.nspname = $1 AND t.relname <> '__drizzle_migrations'
      ORDER BY t.relname, c.conname`,
    [schema],
  );
  const indexes = await pool.query(
    `SELECT tablename, indexname, indexdef FROM pg_indexes
      WHERE schemaname = $1 AND tablename <> '__drizzle_migrations'
      ORDER BY tablename, indexname`,
    [schema],
  );

  return {
    tables: tables.rows,
    columns: columns.rows,
    constraints: constraints.rows,
    indexes: indexes.rows,
  };
}

async function insertApplicationRows(db: DbClient): Promise<void> {
  await db.pool.query(
    `INSERT INTO users (id, name, email, created_at, updated_at)
     VALUES ('user-kept', 'Kept User', 'kept@example.com', '2025-05-01T12:34:56Z', '2025-05-01T12:34:56Z')`,
  );
  await db.pool.query(
    `INSERT INTO roles (id, title, description, status, created_at, updated_at)
     VALUES ('rol_kept', 'Kept Role', 'Survives baseline', 'active',
             '2025-05-01T12:34:56Z', '2025-05-01T12:34:56Z')`,
  );
  await db.pool.query(`INSERT INTO user_roles (user_id, role_id) VALUES ('user-kept', 'rol_kept')`);
  await db.pool.query(
    `INSERT INTO tasks (id, title, description, status, priority, assignee_id,
                        due_date, created_at, updated_at, created_by, updated_by)
     VALUES ('task-kept', 'Kept Task', 'Survives baseline', 'in-progress', 'high',
             'user-kept', '2026-03-04T00:00:00Z', '2025-05-01T12:34:56Z',
             '2025-05-01T12:34:56Z', 'user-kept', 'user-kept')`,
  );
  await db.pool.query(
    `INSERT INTO sessions (id, user_id, refresh_token_hash, created_at, expires_at)
     VALUES ('session-kept', 'user-kept', 'refresh-hash-kept',
             '2025-05-01T12:34:56Z', '2025-06-01T12:34:56Z')`,
  );
  await db.pool.query(
    `INSERT INTO password_reset_tokens (id, user_id, token_hash, created_at, expires_at)
     VALUES ('reset-kept', 'user-kept', 'reset-hash-kept',
             '2025-05-01T12:34:56Z', '2025-05-01T13:04:56Z')`,
  );
}

interface RowCounts {
  users: number;
  roles: number;
  user_roles: number;
  tasks: number;
  sessions: number;
  password_reset_tokens: number;
}

async function rowCounts(db: DbClient): Promise<RowCounts> {
  const result = await db.pool.query<{
    users: number;
    roles: number;
    user_roles: number;
    tasks: number;
    sessions: number;
    password_reset_tokens: number;
  }>(
    `SELECT
       (SELECT count(*)::int FROM users) AS users,
       (SELECT count(*)::int FROM roles) AS roles,
       (SELECT count(*)::int FROM user_roles) AS user_roles,
       (SELECT count(*)::int FROM tasks) AS tasks,
       (SELECT count(*)::int FROM sessions) AS sessions,
       (SELECT count(*)::int FROM password_reset_tokens) AS password_reset_tokens`,
  );
  const row = result.rows[0];
  if (row === undefined) {
    throw new Error('row counts query returned no rows');
  }
  return row;
}

describe('db:baseline on an existing clone', () => {
  it('stamps the baseline, leaves data and schema untouched, and makes migrate a no-op', async () => {
    const schema = `${testSchemaName()}_clone`;
    await ensureTestSchema(schema);
    const db = createDbClient({ connectionString: testDatabaseUrl(), schema });

    try {
      // Create the final schema and rows, then remove only the Drizzle ledger to
      // model a clone produced by the FastAPI/Alembic implementation.
      await runMigrations(db, { migrationsSchema: schema });
      await insertApplicationRows(db);
      const before = await schemaSnapshot(db.pool, schema);
      const beforeCounts = await rowCounts(db);

      await db.pool.query(
        `DROP TABLE ${quoteIdentifier(schema)}.${quoteIdentifier('__drizzle_migrations')}`,
      );

      const recorded = await baselineDatabase(db, { migrationsSchema: schema });
      expect(recorded).toBe(1);

      const ledgerAfterBaseline = await db.pool.query<{ hash: string; created_at: string }>(
        `SELECT hash, created_at FROM ${quoteIdentifier(schema)}.${quoteIdentifier(
          '__drizzle_migrations',
        )}`,
      );
      expect(ledgerAfterBaseline.rowCount).toBe(1);
      expect(ledgerAfterBaseline.rows[0]?.hash).toMatch(/^[0-9a-f]{64}$/);

      // The clone already has every application table; migrate must not run any DDL.
      await runMigrations(db, { migrationsSchema: schema });

      expect(await schemaSnapshot(db.pool, schema)).toEqual(before);
      expect(await rowCounts(db)).toEqual(beforeCounts);

      const kept = await db.pool.query<{ email: string; title: string; assignee_id: string }>(
        `SELECT u.email, t.title, t.assignee_id
           FROM users u JOIN tasks t ON t.assignee_id = u.id
          WHERE u.id = 'user-kept'`,
      );
      expect(kept.rows[0]).toEqual({
        email: 'kept@example.com',
        title: 'Kept Task',
        assignee_id: 'user-kept',
      });

      // Seeding after baseline + migrate is additive: it adds the System Roles
      // and, when configured, an Administrator without touching existing rows.
      const seedConfig = loadConfig({ ADMIN_EMAIL: '', ADMIN_PASSWORD: '' });
      const seeded = await seedDatabase(db, seedConfig);
      expect(seeded.systemRoles).toBe(2);
      expect(seeded.administrators).toBe(0);

      const afterSeed = await rowCounts(db);
      expect(afterSeed).toEqual({ ...beforeCounts, roles: beforeCounts.roles + 2 });
      const seededRoles = await db.pool.query<{ id: string; title: string; status: string }>(
        `SELECT id, title, status FROM roles
          WHERE id IN ('rol_admin', 'rol_member') ORDER BY id`,
      );
      expect(seededRoles.rows).toEqual([
        { id: 'rol_admin', title: 'Administrator', status: 'active' },
        { id: 'rol_member', title: 'Member', status: 'active' },
      ]);
      expect(await seedDatabase(db, seedConfig)).toMatchObject({
        systemRoles: 0,
        administrators: 0,
      });
      expect(await rowCounts(db)).toEqual(afterSeed);

      // Both commands are idempotent.
      expect(await baselineDatabase(db, { migrationsSchema: schema })).toBe(0);
      await runMigrations(db, { migrationsSchema: schema });
      const ledgerAfterSecondMigrate = await db.pool.query<{ count: string }>(
        `SELECT count(*)::text AS count FROM ${quoteIdentifier(schema)}.${quoteIdentifier(
          '__drizzle_migrations',
        )}`,
      );
      expect(ledgerAfterSecondMigrate.rows[0]?.count).toBe('1');
      expect(await rowCounts(db)).toEqual(afterSeed);
    } finally {
      await db.close();
      await dropTestSchema(schema);
    }
  });

  it('refuses to stamp a database that does not already have the application tables', async () => {
    const schema = `${testSchemaName()}_empty`;
    await ensureTestSchema(schema);
    const db = createDbClient({ connectionString: testDatabaseUrl(), schema });

    try {
      await expect(baselineDatabase(db, { migrationsSchema: schema })).rejects.toThrow(
        /application tables/i,
      );
    } finally {
      await db.close();
      await dropTestSchema(schema);
    }
  });
});
