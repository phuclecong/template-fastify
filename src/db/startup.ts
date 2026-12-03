import { Client } from 'pg';

import type { Config } from '../config/index.js';
import type { DbClient } from './client.js';
import { runMigrations } from './migrate.js';
import { seedDatabase, type SeedResult } from './seed.js';

/**
 * Fixed key for the PostgreSQL session-level advisory lock that serializes
 * startup migrations/seed across concurrently starting containers.
 *
 * The value is arbitrary but must never change: two processes only coordinate
 * when they hash to the same key.
 */
export const STARTUP_ADVISORY_LOCK_KEY = 72_616_471;

export type StartupLog = (message: string, fields?: Record<string, unknown>) => void;

/**
 * Apply pending migrations and the idempotent seed under one advisory lock.
 *
 * Called by the entrypoint before `listen()`, never by `buildApp()` (tests
 * manage their own schema). Safe on:
 *
 * - a fresh database: the baseline migration creates every table;
 * - an already-baselined database: migrations are a no-op and the seed is
 *   idempotent;
 * - concurrent starts: the advisory lock makes the second process wait, then
 *   observe the completed work instead of racing it.
 *
 * The lock is acquired on a dedicated connection and always released in a
 * `finally`, including when migration or seed fails. A process crash releases
 * it when the connection drops. The caller owns the pool; this function does
 * not close `db`.
 */
export async function runStartupTasks(
  db: DbClient,
  config: Config,
  log: StartupLog = () => undefined,
): Promise<SeedResult> {
  // Reuse the pool's connection settings (including DB_SCHEMA's search_path)
  // without borrowing a pooled connection that migrations might need.
  const poolOptions = db.pool.options;
  const lockClient = new Client({
    connectionString: poolOptions.connectionString,
    ...(poolOptions.options === undefined ? {} : { options: poolOptions.options }),
    ...(poolOptions.connectionTimeoutMillis === undefined
      ? {}
      : { connectionTimeoutMillis: poolOptions.connectionTimeoutMillis }),
  });

  await lockClient.connect();

  let locked = false;
  try {
    await lockClient.query('SELECT pg_advisory_lock($1)', [STARTUP_ADVISORY_LOCK_KEY]);
    locked = true;
    log('startup: acquired advisory lock');

    await runMigrations(db, { migrationsSchema: config.dbSchema });
    log('startup: migrations applied');

    const result = await seedDatabase(db, config);
    log('startup: seed complete', {
      systemRoles: result.systemRoles,
      administrators: result.administrators,
    });
    return result;
  } finally {
    if (locked) {
      try {
        await lockClient.query('SELECT pg_advisory_unlock($1)', [STARTUP_ADVISORY_LOCK_KEY]);
      } catch {
        // The lock is released with the connection even if the explicit unlock
        // fails; never mask the original failure.
      }
    }
    await lockClient.end();
  }
}
