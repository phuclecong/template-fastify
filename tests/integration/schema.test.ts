import type { Pool } from 'pg';
import { describe, expect, it } from 'vitest';

import { useTestApp } from '../support/app.js';

interface ColumnRow {
  column_name: string;
  data_type: string;
  character_maximum_length: number | null;
  is_nullable: 'YES' | 'NO';
  column_default: string | null;
}

interface ConstraintRow {
  conname: string;
  contype: string;
  definition: string;
}

interface IndexRow {
  indexname: string;
  indexdef: string;
}

interface ExpectedColumn {
  type: string;
  length?: number;
  nullable: boolean;
  default?: string;
}

type ExpectedColumns = Record<string, ExpectedColumn>;

const VARCHAR = 'character varying';
const TEXT = 'text';
const INTEGER = 'integer';
const TIMESTAMPTZ = 'timestamp with time zone';

const EXPECTED_COLUMNS: Record<string, ExpectedColumns> = {
  users: {
    id: { type: VARCHAR, length: 36, nullable: false },
    name: { type: VARCHAR, length: 255, nullable: false },
    email: { type: VARCHAR, length: 255, nullable: false },
    hashed_password: { type: VARCHAR, length: 255, nullable: true },
    created_at: { type: TIMESTAMPTZ, nullable: false },
    updated_at: { type: TIMESTAMPTZ, nullable: false },
    created_by: { type: VARCHAR, length: 36, nullable: true },
    updated_by: { type: VARCHAR, length: 36, nullable: true },
    deleted_by: { type: VARCHAR, length: 36, nullable: true },
    deleted_at: { type: TIMESTAMPTZ, nullable: true },
    password_version: { type: INTEGER, nullable: false, default: '0' },
    google_sub: { type: VARCHAR, length: 255, nullable: true },
  },
  roles: {
    id: { type: VARCHAR, length: 40, nullable: false },
    title: { type: VARCHAR, length: 100, nullable: false },
    description: { type: VARCHAR, length: 500, nullable: true },
    status: { type: VARCHAR, length: 16, nullable: false },
    created_at: { type: TIMESTAMPTZ, nullable: false },
    updated_at: { type: TIMESTAMPTZ, nullable: false },
    created_by: { type: VARCHAR, length: 36, nullable: true },
    updated_by: { type: VARCHAR, length: 36, nullable: true },
    deleted_by: { type: VARCHAR, length: 36, nullable: true },
    deleted_at: { type: TIMESTAMPTZ, nullable: true },
  },
  user_roles: {
    user_id: { type: VARCHAR, length: 36, nullable: false },
    role_id: { type: VARCHAR, length: 40, nullable: false },
  },
  tasks: {
    id: { type: VARCHAR, length: 36, nullable: false },
    title: { type: VARCHAR, length: 255, nullable: false },
    description: { type: TEXT, nullable: true },
    status: { type: VARCHAR, length: 16, nullable: false },
    priority: { type: VARCHAR, length: 16, nullable: true },
    assignee_id: { type: VARCHAR, length: 36, nullable: true },
    due_date: { type: TIMESTAMPTZ, nullable: true },
    created_at: { type: TIMESTAMPTZ, nullable: false },
    updated_at: { type: TIMESTAMPTZ, nullable: false },
    previous_status: { type: VARCHAR, length: 16, nullable: true },
    created_by: { type: VARCHAR, length: 36, nullable: true },
    updated_by: { type: VARCHAR, length: 36, nullable: true },
    deleted_by: { type: VARCHAR, length: 36, nullable: true },
    deleted_at: { type: TIMESTAMPTZ, nullable: true },
  },
  sessions: {
    id: { type: VARCHAR, length: 36, nullable: false },
    user_id: { type: VARCHAR, length: 36, nullable: false },
    refresh_token_hash: { type: VARCHAR, length: 64, nullable: false },
    created_at: { type: TIMESTAMPTZ, nullable: false },
    expires_at: { type: TIMESTAMPTZ, nullable: false },
    revoked_at: { type: TIMESTAMPTZ, nullable: true },
    previous_refresh_token_hash: { type: VARCHAR, length: 64, nullable: true },
  },
  password_reset_tokens: {
    id: { type: VARCHAR, length: 36, nullable: false },
    user_id: { type: VARCHAR, length: 36, nullable: false },
    token_hash: { type: VARCHAR, length: 64, nullable: false },
    created_at: { type: TIMESTAMPTZ, nullable: false },
    expires_at: { type: TIMESTAMPTZ, nullable: false },
    used_at: { type: TIMESTAMPTZ, nullable: true },
  },
};

async function tableColumns(pool: Pool, schema: string, table: string): Promise<ColumnRow[]> {
  const result = await pool.query<ColumnRow>(
    `SELECT column_name, data_type, character_maximum_length, is_nullable, column_default
       FROM information_schema.columns
      WHERE table_schema = $1 AND table_name = $2
      ORDER BY ordinal_position`,
    [schema, table],
  );
  return result.rows;
}

async function tableConstraints(
  pool: Pool,
  schema: string,
  table: string,
): Promise<ConstraintRow[]> {
  const result = await pool.query<ConstraintRow>(
    `SELECT c.conname, c.contype::text AS contype, pg_get_constraintdef(c.oid) AS definition
       FROM pg_constraint c
       JOIN pg_class t ON t.oid = c.conrelid
       JOIN pg_namespace n ON n.oid = t.relnamespace
      WHERE n.nspname = $1 AND t.relname = $2
        AND c.contype IN ('p', 'f', 'u')
      ORDER BY c.conname`,
    [schema, table],
  );
  return result.rows;
}

async function tableIndexes(pool: Pool, schema: string, table: string): Promise<IndexRow[]> {
  const result = await pool.query<IndexRow>(
    `SELECT indexname, indexdef FROM pg_indexes
      WHERE schemaname = $1 AND tablename = $2
      ORDER BY indexname`,
    [schema, table],
  );
  return result.rows;
}

function byName(rows: ConstraintRow[]): Map<string, ConstraintRow> {
  return new Map(rows.map((row) => [row.conname, row]));
}

function expectForeignKey(
  constraint: ConstraintRow | undefined,
  target: string,
  action: string,
): void {
  expect(constraint, `missing foreign key to ${target}`).toBeDefined();
  expect(constraint?.contype).toBe('f');
  expect(constraint?.definition).toContain(`REFERENCES ${target}(`);
  expect(constraint?.definition).toContain(`ON DELETE ${action}`);
}

describe('database schema mirror', () => {
  const getApp = useTestApp();

  it('mirrors every table and column type, length, nullability, and default', async () => {
    const { db, schema } = getApp();

    for (const [table, expected] of Object.entries(EXPECTED_COLUMNS)) {
      const columns = await tableColumns(db.pool, schema, table);
      expect(columns.length, `table ${table} should have columns`).toBeGreaterThan(0);
      // Match the physical order the Alembic history produces, not just names.
      expect(columns.map((column) => column.column_name)).toEqual(Object.keys(expected));

      const actual = Object.fromEntries(
        columns.map((column) => [
          column.column_name,
          {
            type: column.data_type,
            ...(column.character_maximum_length === null
              ? {}
              : { length: column.character_maximum_length }),
            nullable: column.is_nullable === 'YES',
            ...(column.column_default === null ? {} : { default: column.column_default }),
          },
        ]),
      );

      expect(actual, `columns of ${table}`).toEqual(expected);
    }
  });

  it('mirrors primary, foreign, and unique constraints with their delete rules', async () => {
    const { db, schema } = getApp();

    const users = byName(await tableConstraints(db.pool, schema, 'users'));
    expect([...users.keys()].sort()).toEqual([
      'fk_users_created_by_users',
      'fk_users_deleted_by_users',
      'fk_users_updated_by_users',
      'users_pkey',
    ]);
    expect(users.get('users_pkey')?.definition).toBe('PRIMARY KEY (id)');
    for (const actor of ['created_by', 'updated_by', 'deleted_by']) {
      expectForeignKey(users.get(`fk_users_${actor}_users`), 'users', 'SET NULL');
    }

    const roles = byName(await tableConstraints(db.pool, schema, 'roles'));
    expect([...roles.keys()].sort()).toEqual([
      'fk_roles_created_by_users',
      'fk_roles_deleted_by_users',
      'fk_roles_updated_by_users',
      'roles_pkey',
    ]);
    for (const actor of ['created_by', 'updated_by', 'deleted_by']) {
      expectForeignKey(roles.get(`fk_roles_${actor}_users`), 'users', 'SET NULL');
    }

    const userRoles = byName(await tableConstraints(db.pool, schema, 'user_roles'));
    expect([...userRoles.keys()].sort()).toEqual([
      'fk_user_roles_role_id_roles',
      'fk_user_roles_user_id_users',
      'user_roles_pkey',
    ]);
    expect(userRoles.get('user_roles_pkey')?.definition).toBe('PRIMARY KEY (user_id, role_id)');
    expectForeignKey(userRoles.get('fk_user_roles_user_id_users'), 'users', 'CASCADE');
    expectForeignKey(userRoles.get('fk_user_roles_role_id_roles'), 'roles', 'RESTRICT');

    const tasks = byName(await tableConstraints(db.pool, schema, 'tasks'));
    expect([...tasks.keys()].sort()).toEqual([
      'fk_tasks_created_by_users',
      'fk_tasks_deleted_by_users',
      'fk_tasks_updated_by_users',
      'tasks_assignee_id_fkey',
      'tasks_pkey',
    ]);
    expectForeignKey(tasks.get('tasks_assignee_id_fkey'), 'users', 'SET NULL');
    for (const actor of ['created_by', 'updated_by', 'deleted_by']) {
      expectForeignKey(tasks.get(`fk_tasks_${actor}_users`), 'users', 'SET NULL');
    }

    const sessions = byName(await tableConstraints(db.pool, schema, 'sessions'));
    expect([...sessions.keys()].sort()).toEqual([
      'sessions_pkey',
      'sessions_refresh_token_hash_key',
      'sessions_user_id_fkey',
    ]);
    expectForeignKey(sessions.get('sessions_user_id_fkey'), 'users', 'CASCADE');
    expect(sessions.get('sessions_refresh_token_hash_key')?.contype).toBe('u');
    expect(sessions.get('sessions_refresh_token_hash_key')?.definition).toBe(
      'UNIQUE (refresh_token_hash)',
    );

    const resetTokens = byName(await tableConstraints(db.pool, schema, 'password_reset_tokens'));
    expect([...resetTokens.keys()].sort()).toEqual([
      'password_reset_tokens_pkey',
      'password_reset_tokens_token_hash_key',
      'password_reset_tokens_user_id_fkey',
      'password_reset_tokens_user_id_key',
    ]);
    expectForeignKey(resetTokens.get('password_reset_tokens_user_id_fkey'), 'users', 'CASCADE');
    expect(resetTokens.get('password_reset_tokens_user_id_key')?.definition).toBe(
      'UNIQUE (user_id)',
    );
    expect(resetTokens.get('password_reset_tokens_token_hash_key')?.definition).toBe(
      'UNIQUE (token_hash)',
    );
  });

  it('mirrors the indexes, including partial uniqueness on live rows', async () => {
    const { db, schema } = getApp();

    const expectedNames: Record<string, string[]> = {
      users: ['ix_users_email', 'ix_users_google_sub', 'users_pkey'],
      roles: ['ix_roles_title_lower', 'roles_pkey'],
      user_roles: ['ix_user_roles_role_id', 'user_roles_pkey'],
      tasks: ['ix_tasks_assignee_id', 'tasks_pkey'],
      sessions: ['ix_sessions_user_id', 'sessions_pkey', 'sessions_refresh_token_hash_key'],
      password_reset_tokens: [
        'password_reset_tokens_pkey',
        'password_reset_tokens_token_hash_key',
        'password_reset_tokens_user_id_key',
      ],
    };

    for (const [table, names] of Object.entries(expectedNames)) {
      const indexes = await tableIndexes(db.pool, schema, table);
      expect(indexes.map((row) => row.indexname)).toEqual(names);
    }

    const usersEmail = (await tableIndexes(db.pool, schema, 'users')).find(
      (row) => row.indexname === 'ix_users_email',
    );
    expect(usersEmail?.indexdef).toMatch(/CREATE UNIQUE INDEX/);
    expect(usersEmail?.indexdef).toContain('(email)');
    expect(usersEmail?.indexdef).toContain('WHERE (deleted_at IS NULL)');

    const usersGoogle = (await tableIndexes(db.pool, schema, 'users')).find(
      (row) => row.indexname === 'ix_users_google_sub',
    );
    expect(usersGoogle?.indexdef).toMatch(/CREATE UNIQUE INDEX/);
    expect(usersGoogle?.indexdef).toContain('(google_sub)');
    expect(usersGoogle?.indexdef).toContain('WHERE (deleted_at IS NULL)');

    const rolesTitle = (await tableIndexes(db.pool, schema, 'roles')).find(
      (row) => row.indexname === 'ix_roles_title_lower',
    );
    expect(rolesTitle?.indexdef).toMatch(/CREATE UNIQUE INDEX/);
    expect(rolesTitle?.indexdef).toContain('lower');
    expect(rolesTitle?.indexdef).toContain('title');
    expect(rolesTitle?.indexdef).toContain('WHERE (deleted_at IS NULL)');

    const roleId = (await tableIndexes(db.pool, schema, 'user_roles')).find(
      (row) => row.indexname === 'ix_user_roles_role_id',
    );
    expect(roleId?.indexdef).not.toMatch(/UNIQUE/);
    expect(roleId?.indexdef).toContain('(role_id)');

    const assignee = (await tableIndexes(db.pool, schema, 'tasks')).find(
      (row) => row.indexname === 'ix_tasks_assignee_id',
    );
    expect(assignee?.indexdef).not.toMatch(/UNIQUE/);
    expect(assignee?.indexdef).toContain('(assignee_id)');
  });

  it('enforces partial uniqueness only for live users and roles', async () => {
    const { db } = getApp();

    await db.pool.query(
      `INSERT INTO users (id, name, email, created_at, updated_at)
       VALUES ('u-live', 'Live', 'shared@example.com', now(), now())`,
    );
    await expect(
      db.pool.query(
        `INSERT INTO users (id, name, email, created_at, updated_at)
         VALUES ('u-dup', 'Dup', 'shared@example.com', now(), now())`,
      ),
    ).rejects.toMatchObject({ code: '23505' });

    await db.pool.query(
      `INSERT INTO users (id, name, email, created_at, updated_at, deleted_at)
       VALUES ('u-deleted', 'Deleted', 'shared@example.com', now(), now(), now())`,
    );

    await db.pool.query(
      `INSERT INTO users (id, name, email, google_sub, created_at, updated_at)
       VALUES ('u-google', 'Google', 'google@example.com', 'sub-1', now(), now())`,
    );
    await expect(
      db.pool.query(
        `INSERT INTO users (id, name, email, google_sub, created_at, updated_at)
         VALUES ('u-google-dup', 'Dup', 'other@example.com', 'sub-1', now(), now())`,
      ),
    ).rejects.toMatchObject({ code: '23505' });
    await db.pool.query(
      `INSERT INTO users (id, name, email, google_sub, created_at, updated_at, deleted_at)
       VALUES ('u-google-deleted', 'Deleted', 'gone@example.com', 'sub-1', now(), now(), now())`,
    );

    await db.pool.query(
      `INSERT INTO roles (id, title, status, created_at, updated_at)
       VALUES ('rol_live', 'Editor', 'active', now(), now())`,
    );
    await expect(
      db.pool.query(
        `INSERT INTO roles (id, title, status, created_at, updated_at)
         VALUES ('rol_dup', 'EDITOR', 'active', now(), now())`,
      ),
    ).rejects.toMatchObject({ code: '23505' });
    await db.pool.query(
      `INSERT INTO roles (id, title, status, created_at, updated_at, deleted_at)
       VALUES ('rol_deleted', 'editor', 'active', now(), now(), now())`,
    );
  });

  it('applies the password_version default and the declared foreign-key actions', async () => {
    const { db } = getApp();

    await db.pool.query(
      `INSERT INTO users (id, name, email, created_at, updated_at)
       VALUES ('u-actor', 'Actor', 'actor@example.com', now(), now())`,
    );
    const inserted = await db.pool.query<{ password_version: number }>(
      `SELECT password_version FROM users WHERE id = 'u-actor'`,
    );
    expect(inserted.rows[0]?.password_version).toBe(0);

    await db.pool.query(
      `INSERT INTO roles (id, title, status, created_at, updated_at)
       VALUES ('rol_holder', 'Holder', 'active', now(), now())`,
    );
    await db.pool.query(
      `INSERT INTO user_roles (user_id, role_id) VALUES ('u-actor', 'rol_holder')`,
    );
    await db.pool.query(
      `INSERT INTO tasks (id, title, status, assignee_id, created_by, created_at, updated_at)
       VALUES ('task-1', 'Task', 'todo', 'u-actor', 'u-actor', now(), now())`,
    );
    await db.pool.query(
      `INSERT INTO sessions (id, user_id, refresh_token_hash, created_at, expires_at)
       VALUES ('session-1', 'u-actor', 'hash-1', now(), now() + interval '1 day')`,
    );
    await db.pool.query(
      `INSERT INTO password_reset_tokens (id, user_id, token_hash, created_at, expires_at)
       VALUES ('reset-1', 'u-actor', 'reset-hash-1', now(), now() + interval '1 day')`,
    );

    await db.pool.query(`DELETE FROM users WHERE id = 'u-actor'`);

    const counts = await db.pool.query<{
      sessions: string;
      resets: string;
      links: string;
      roles: string;
      task_assignee: string | null;
      task_creator: string | null;
    }>(
      `SELECT
         (SELECT count(*) FROM sessions) AS sessions,
         (SELECT count(*) FROM password_reset_tokens) AS resets,
         (SELECT count(*) FROM user_roles) AS links,
         (SELECT count(*) FROM roles WHERE id = 'rol_holder') AS roles,
         (SELECT assignee_id FROM tasks WHERE id = 'task-1') AS task_assignee,
         (SELECT created_by FROM tasks WHERE id = 'task-1') AS task_creator`,
    );
    expect(counts.rows[0]).toEqual({
      sessions: '0',
      resets: '0',
      links: '0',
      roles: '1',
      task_assignee: null,
      task_creator: null,
    });
  });
});
