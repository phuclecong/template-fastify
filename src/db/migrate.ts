import 'dotenv/config';

import { fileURLToPath, pathToFileURL } from 'node:url';

import { migrate } from 'drizzle-orm/node-postgres/migrator';

import { loadConfig } from '../config/index.js';
import { createDbClient, type DbClient } from './client.js';

export const MIGRATIONS_FOLDER = fileURLToPath(new URL('./migrations', import.meta.url));
export const MIGRATIONS_TABLE = '__drizzle_migrations';

export interface MigrationOptions {
  migrationsFolder?: string;
  migrationsSchema?: string | undefined;
}

/** Apply pending Drizzle migrations. Safe to run repeatedly. */
export async function runMigrations(db: DbClient, options: MigrationOptions = {}): Promise<void> {
  await migrate(db.orm, {
    migrationsFolder: options.migrationsFolder ?? MIGRATIONS_FOLDER,
    migrationsTable: MIGRATIONS_TABLE,
    ...(options.migrationsSchema === undefined
      ? {}
      : { migrationsSchema: options.migrationsSchema }),
  });
}

async function main(): Promise<void> {
  const config = loadConfig();
  const db = createDbClient({
    connectionString: config.databaseUrl,
    max: config.dbPoolMax,
    schema: config.dbSchema,
  });

  try {
    await runMigrations(db, { migrationsSchema: config.dbSchema });
    console.log('Migrations applied.');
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
