import { Client, type Pool } from 'pg';

export const TEST_SCHEMA_PREFIX = 'test_w';

const DEFAULT_TEST_DATABASE_URL = 'postgresql://localhost:5432/template_fastify_test';

/** The database used by integration tests. Never the development database. */
export function testDatabaseUrl(): string {
  return process.env.TEST_DATABASE_URL ?? DEFAULT_TEST_DATABASE_URL;
}

/**
 * One schema per Vitest worker process.
 *
 * Tests within a worker share the schema; rows are truncated between tests.
 * The pid is stable for the life of the worker, and the prefix lets global
 * teardown remove anything a crashed run left behind.
 */
export function testSchemaName(): string {
  const worker = process.env.VITEST_POOL_ID ?? process.env.VITEST_WORKER_ID ?? '0';
  return `${TEST_SCHEMA_PREFIX}${process.pid}_${worker}`;
}

/** Quote an identifier for safe interpolation into SQL. */
export function quoteIdentifier(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`;
}

/** Build a connection URL with the same credentials but a different database. */
function withDatabase(connectionString: string, database: string): string {
  const url = new URL(connectionString);
  url.pathname = `/${database}`;
  return url.toString();
}

/**
 * Create the per-worker schema if it does not exist.
 *
 * Returns the schema name so callers can set a pool search_path to it.
 */
export async function ensureTestSchema(schema = testSchemaName()): Promise<string> {
  const client = new Client({ connectionString: testDatabaseUrl() });
  await client.connect();
  try {
    await client.query(`CREATE SCHEMA IF NOT EXISTS ${quoteIdentifier(schema)}`);
  } finally {
    await client.end();
  }
  return schema;
}

/** Drop one schema, including every table in it. */
export async function dropTestSchema(schema = testSchemaName()): Promise<void> {
  const client = new Client({ connectionString: testDatabaseUrl() });
  await client.connect();
  try {
    await client.query(`DROP SCHEMA IF EXISTS ${quoteIdentifier(schema)} CASCADE`);
  } finally {
    await client.end();
  }
}

/** List user tables in a schema. */
export async function listTables(pool: Pool, schema: string): Promise<string[]> {
  const result = await pool.query<{ tablename: string }>(
    `SELECT tablename FROM pg_tables WHERE schemaname = $1 ORDER BY tablename`,
    [schema],
  );
  return result.rows.map((row) => row.tablename);
}

/**
 * Truncate every table in the test schema.
 *
 * Called between tests. `RESTART IDENTITY CASCADE` keeps sequences deterministic
 * and avoids foreign-key ordering concerns as the schema grows.
 */
export async function truncateAllTables(pool: Pool, schema: string): Promise<void> {
  const tables = (await listTables(pool, schema)).filter(
    // Drizzle's migration ledger describes the schema, not test data.
    (table) => table !== '__drizzle_migrations',
  );
  if (tables.length === 0) {
    return;
  }

  const qualified = tables
    .map((table) => `${quoteIdentifier(schema)}.${quoteIdentifier(table)}`)
    .join(', ');
  await pool.query(`TRUNCATE TABLE ${qualified} RESTART IDENTITY CASCADE`);
}

/** Create the target database if it does not already exist. */
export async function ensureTestDatabase(connectionString = testDatabaseUrl()): Promise<void> {
  const url = new URL(connectionString);
  const database = decodeURIComponent(url.pathname.replace(/^\//, ''));
  if (database === '') {
    throw new Error('TEST_DATABASE_URL must include a database name');
  }

  const client = new Client({ connectionString: withDatabase(connectionString, 'postgres') });
  await client.connect();
  try {
    const existing = await client.query('SELECT 1 FROM pg_database WHERE datname = $1', [database]);
    if (existing.rowCount === 0) {
      await client.query(`CREATE DATABASE ${quoteIdentifier(database)}`);
    }
  } finally {
    await client.end();
  }
}

/** Drop every per-worker schema left behind by test runs. */
export async function dropAllTestSchemas(connectionString = testDatabaseUrl()): Promise<void> {
  const client = new Client({ connectionString });
  await client.connect();
  try {
    const result = await client.query<{ nspname: string }>(
      `SELECT nspname FROM pg_namespace WHERE nspname LIKE $1`,
      [`${TEST_SCHEMA_PREFIX}%`],
    );
    for (const row of result.rows) {
      await client.query(`DROP SCHEMA IF EXISTS ${quoteIdentifier(row.nspname)} CASCADE`);
    }
  } finally {
    await client.end();
  }
}
