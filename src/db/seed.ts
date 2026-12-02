import 'dotenv/config';

import { pathToFileURL } from 'node:url';

import type { Config } from '../config/index.js';
import { loadConfig } from '../config/index.js';
import { createDbClient, type DbClient } from './client.js';

export interface SeedResult {
  systemRoles: number;
  administrators: number;
  skippedReason?: string;
}

/**
 * Idempotent seed of System Roles and the first Administrator.
 *
 * The Users/Roles tables and their seed logic arrive with the database ticket;
 * this entry point exists so the startup contract (`db:seed`) is stable.
 */
export async function seedDatabase(_db: DbClient, _config: Config): Promise<SeedResult> {
  return { systemRoles: 0, administrators: 0, skippedReason: 'database ticket not implemented' };
}

async function main(): Promise<void> {
  const config = loadConfig();
  const db = createDbClient({
    connectionString: config.databaseUrl,
    max: config.dbPoolMax,
    schema: config.dbSchema,
  });

  try {
    const result = await seedDatabase(db, config);
    console.log(
      result.skippedReason === undefined
        ? `Seed complete: ${result.systemRoles} system role(s), ${result.administrators} administrator(s).`
        : `Seed skipped: ${result.skippedReason}.`,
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
