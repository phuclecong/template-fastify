import { describe, expect, it } from 'vitest';

import { loadConfig, type Config } from '../../src/config/index.js';
import { createDbClient, type DbClient } from '../../src/db/client.js';
import { runStartupTasks } from '../../src/db/startup.js';
import {
  dropTestSchema,
  ensureTestSchema,
  testDatabaseUrl,
  testSchemaName,
} from '../support/database.js';

function startupConfig(schema: string): Config {
  return loadConfig({
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    DATABASE_URL: testDatabaseUrl(),
    DB_SCHEMA: schema,
    ADMIN_NAME: 'Root Admin',
    ADMIN_EMAIL: 'root@example.com',
    ADMIN_PASSWORD: 'admin-password-123',
  });
}

async function withSchema(
  suffix: string,
  run: (db: DbClient, config: Config) => Promise<void>,
): Promise<void> {
  const schema = `${testSchemaName()}_${suffix}`;
  await ensureTestSchema(schema);
  const db = createDbClient({ connectionString: testDatabaseUrl(), schema });
  try {
    await run(db, startupConfig(schema));
  } finally {
    await db.close();
    await dropTestSchema(schema);
  }
}

async function tableNames(db: DbClient): Promise<string[]> {
  const result = await db.pool.query<{ tablename: string }>(
    'SELECT tablename FROM pg_tables WHERE schemaname = current_schema() ORDER BY tablename',
  );
  return result.rows.map((row) => row.tablename);
}

async function counts(db: DbClient): Promise<{ roles: number; users: number; links: number }> {
  const result = await db.pool.query<{ roles: number; users: number; links: number }>(
    `SELECT
       (SELECT count(*)::int FROM roles) AS roles,
       (SELECT count(*)::int FROM users) AS users,
       (SELECT count(*)::int FROM user_roles) AS links`,
  );
  const row = result.rows[0];
  if (row === undefined) {
    throw new Error('count query returned no rows');
  }
  return row;
}

describe('startup migrations and seed', () => {
  it('creates the full schema and seed on a fresh database', async () => {
    await withSchema('fresh', async (db, config) => {
      expect(await tableNames(db)).not.toContain('users');

      const result = await runStartupTasks(db, config);

      expect(result).toMatchObject({ systemRoles: 2, administrators: 1 });
      const tables = await tableNames(db);
      for (const table of [
        'users',
        'roles',
        'user_roles',
        'tasks',
        'sessions',
        'password_reset_tokens',
      ]) {
        expect(tables).toContain(table);
      }

      const roles = await db.pool.query<{ id: string; title: string }>(
        'SELECT id, title FROM roles ORDER BY id',
      );
      expect(roles.rows).toEqual([
        { id: 'rol_admin', title: 'Administrator' },
        { id: 'rol_member', title: 'Member' },
      ]);

      const admin = await db.pool.query<{ email: string; role_id: string }>(
        `SELECT u.email, ur.role_id
           FROM users u JOIN user_roles ur ON ur.user_id = u.id`,
      );
      expect(admin.rows).toEqual([{ email: 'root@example.com', role_id: 'rol_admin' }]);
    });
  });

  it('is idempotent: a second run changes nothing', async () => {
    await withSchema('repeat', async (db, config) => {
      await runStartupTasks(db, config);
      const before = await counts(db);
      const roleSnapshot = await db.pool.query('SELECT * FROM roles ORDER BY id');
      const userSnapshot = await db.pool.query('SELECT * FROM users ORDER BY id');

      const second = await runStartupTasks(db, config);

      expect(second).toMatchObject({ systemRoles: 0, administrators: 0 });
      expect(await counts(db)).toEqual(before);
      expect((await db.pool.query('SELECT * FROM roles ORDER BY id')).rows).toEqual(
        roleSnapshot.rows,
      );
      expect((await db.pool.query('SELECT * FROM users ORDER BY id')).rows).toEqual(
        userSnapshot.rows,
      );
    });
  });

  it('serializes concurrent starts on the advisory lock', async () => {
    const schema = `${testSchemaName()}_concurrent`;
    await ensureTestSchema(schema);
    const config = startupConfig(schema);
    const first = createDbClient({ connectionString: testDatabaseUrl(), schema });
    const second = createDbClient({ connectionString: testDatabaseUrl(), schema });

    try {
      const results = await Promise.all([
        runStartupTasks(first, config),
        runStartupTasks(second, config),
      ]);

      // Exactly one process performed the work; the other waited and saw it done.
      expect(results.map((result) => result.systemRoles).sort()).toEqual([0, 2]);
      expect(results.map((result) => result.administrators).sort()).toEqual([0, 1]);
      expect(await counts(first)).toEqual({ roles: 2, users: 1, links: 1 });
    } finally {
      await first.close();
      await second.close();
      await dropTestSchema(schema);
    }
  });

  it('preserves existing data across a re-run', async () => {
    await withSchema('existing', async (db, config) => {
      await runStartupTasks(db, config);
      await db.pool.query(
        `INSERT INTO tasks (id, title, status, created_at, updated_at)
         VALUES ('task-kept', 'Kept Task', 'todo', now(), now())`,
      );

      const second = await runStartupTasks(db, config);

      expect(second).toMatchObject({ systemRoles: 0, administrators: 0 });
      const task = await db.pool.query<{ title: string }>(
        `SELECT title FROM tasks WHERE id = 'task-kept'`,
      );
      expect(task.rows).toEqual([{ title: 'Kept Task' }]);
      expect(await counts(db)).toEqual({ roles: 2, users: 1, links: 1 });
    });
  });
});
