import 'dotenv/config';

import { pathToFileURL } from 'node:url';

import { readMigrationFiles } from 'drizzle-orm/migrator';

import { loadConfig } from '../config/index.js';
import { createDbClient, type DbClient } from './client.js';
import { MIGRATIONS_FOLDER, MIGRATIONS_TABLE } from './migrate.js';

const SAFE_SCHEMA = /^[A-Za-z_][A-Za-z0-9_]*$/;

function quoteIdentifier(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`;
}

export interface BaselineOptions {
  migrationsFolder?: string;
  migrationsSchema?: string | undefined;
}

/**
 * Mark the introspected schema's migrations as already applied without running
 * their DDL, so `db:migrate` becomes a no-op on a clone that already has the
 * tables from the FastAPI/Alembic implementation.
 *
 * Returns the number of newly recorded migrations. With no migration files it
 * is a no-op.
 */
export async function baselineDatabase(
  db: DbClient,
  options: BaselineOptions = {},
): Promise<number> {
  const migrations = readMigrationFiles({
    migrationsFolder: options.migrationsFolder ?? MIGRATIONS_FOLDER,
  });
  if (migrations.length === 0) {
    return 0;
  }

  const schema = options.migrationsSchema ?? 'drizzle';
  if (!SAFE_SCHEMA.test(schema)) {
    throw new Error(`Unsafe migrations schema name: ${schema}`);
  }

  let recorded = 0;
  await db.pool.query(`CREATE SCHEMA IF NOT EXISTS ${quoteIdentifier(schema)}`);
  await db.pool.query(
    `CREATE TABLE IF NOT EXISTS ${quoteIdentifier(schema)}.${quoteIdentifier(MIGRATIONS_TABLE)} (
       id SERIAL PRIMARY KEY,
       hash text NOT NULL,
       created_at bigint
     )`,
  );

  for (const migration of migrations) {
    const existing = await db.pool.query(
      `SELECT 1 FROM ${quoteIdentifier(schema)}.${quoteIdentifier(MIGRATIONS_TABLE)} WHERE hash = $1`,
      [migration.hash],
    );
    if (existing.rowCount === 0) {
      await db.pool.query(
        `INSERT INTO ${quoteIdentifier(schema)}.${quoteIdentifier(MIGRATIONS_TABLE)} ("hash", "created_at")
         VALUES ($1, $2)`,
        [migration.hash, migration.folderMillis],
      );
      recorded += 1;
    }
  }

  return recorded;
}

async function main(): Promise<void> {
  const config = loadConfig();
  const db = createDbClient({
    connectionString: config.databaseUrl,
    max: config.dbPoolMax,
    schema: config.dbSchema,
  });

  try {
    const recorded = await baselineDatabase(db, { migrationsSchema: config.dbSchema });
    console.log(
      recorded === 0
        ? 'Baseline skipped: no migrations to record.'
        : `Baseline recorded ${recorded} migration(s) without running DDL.`,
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
