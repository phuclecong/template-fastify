import 'dotenv/config';

import { pathToFileURL } from 'node:url';

import { readMigrationFiles } from 'drizzle-orm/migrator';

import { loadConfig } from '../config/index.js';
import { createDbClient, type DbClient } from './client.js';
import { MIGRATIONS_FOLDER, MIGRATIONS_TABLE } from './migrate.js';

const SAFE_SCHEMA = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** The final schema produced by the FastAPI/Alembic history. */
export const APPLICATION_TABLES = [
  'users',
  'roles',
  'user_roles',
  'tasks',
  'sessions',
  'password_reset_tokens',
] as const;

function quoteIdentifier(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`;
}

export interface BaselineOptions {
  migrationsFolder?: string;
  migrationsSchema?: string | undefined;
  /**
   * Schema holding the application tables. Defaults to the search path, which is
   * correct when `DB_SCHEMA` is unset and the tables live in `public`.
   */
  applicationSchema?: string | undefined;
}

async function missingApplicationTables(
  db: DbClient,
  schema: string | undefined,
): Promise<string[]> {
  const missing: string[] = [];
  for (const table of APPLICATION_TABLES) {
    const qualified =
      schema === undefined
        ? quoteIdentifier(table)
        : `${quoteIdentifier(schema)}.${quoteIdentifier(table)}`;
    const result = await db.pool.query<{ present: boolean }>(
      'SELECT to_regclass($1) IS NOT NULL AS present',
      [qualified],
    );
    if (result.rows[0]?.present !== true) {
      missing.push(table);
    }
  }
  return missing;
}

/**
 * Mark the introspected baseline as already applied without running its DDL, so
 * `db:migrate` becomes a no-op on a clone that already has the tables from the
 * FastAPI/Alembic implementation.
 *
 * Only the first (baseline) migration is stamped; later incremental migrations
 * remain pending. The application tables must already exist, otherwise this
 * refuses rather than leaving a fresh database permanently empty.
 *
 * Returns the number of newly recorded migrations (0 or 1).
 */
export async function baselineDatabase(
  db: DbClient,
  options: BaselineOptions = {},
): Promise<number> {
  const migrations = readMigrationFiles({
    migrationsFolder: options.migrationsFolder ?? MIGRATIONS_FOLDER,
  });
  const baselineMigration = migrations[0];
  if (baselineMigration === undefined) {
    return 0;
  }

  const schema = options.migrationsSchema ?? 'drizzle';
  if (!SAFE_SCHEMA.test(schema)) {
    throw new Error(`Unsafe migrations schema name: ${schema}`);
  }

  const missing = await missingApplicationTables(
    db,
    options.applicationSchema ?? options.migrationsSchema,
  );
  if (missing.length > 0) {
    throw new Error(
      `Cannot baseline: the application tables are missing (${missing.join(', ')}). ` +
        'Run db:migrate on a fresh database instead.',
    );
  }

  await db.pool.query(`CREATE SCHEMA IF NOT EXISTS ${quoteIdentifier(schema)}`);
  await db.pool.query(
    `CREATE TABLE IF NOT EXISTS ${quoteIdentifier(schema)}.${quoteIdentifier(MIGRATIONS_TABLE)} (
       id SERIAL PRIMARY KEY,
       hash text NOT NULL,
       created_at bigint
     )`,
  );

  const existing = await db.pool.query(
    `SELECT 1 FROM ${quoteIdentifier(schema)}.${quoteIdentifier(MIGRATIONS_TABLE)} WHERE hash = $1`,
    [baselineMigration.hash],
  );
  if (existing.rowCount !== 0) {
    return 0;
  }

  await db.pool.query(
    `INSERT INTO ${quoteIdentifier(schema)}.${quoteIdentifier(MIGRATIONS_TABLE)} ("hash", "created_at")
     VALUES ($1, $2)`,
    [baselineMigration.hash, baselineMigration.folderMillis],
  );

  return 1;
}

async function main(): Promise<void> {
  const config = loadConfig();
  const db = createDbClient({
    connectionString: config.databaseUrl,
    max: config.dbPoolMax,
    schema: config.dbSchema,
  });

  try {
    const recorded = await baselineDatabase(db, {
      migrationsSchema: config.dbSchema,
      applicationSchema: config.dbSchema,
    });
    console.log(
      recorded === 0
        ? 'Baseline skipped: the baseline migration is already recorded.'
        : 'Baseline recorded without running DDL.',
    );
  } finally {
    await db.close();
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main().catch((error: unknown) => {
    console.error(error);
    process.exit(1);
  });
}
