import { afterAll, beforeAll, beforeEach } from 'vitest';

import { buildApp, type AppInstance } from '../../src/app.js';
import { loadConfig, type Config } from '../../src/config/index.js';
import type { DbClient } from '../../src/db/client.js';
import { runMigrations } from '../../src/db/migrate.js';
import { seedSystemRoles } from '../../src/db/seed.js';
import {
  dropTestSchema,
  ensureTestSchema,
  testDatabaseUrl,
  truncateAllTables,
} from './database.js';

export interface TestAppContext {
  app: AppInstance;
  db: DbClient;
  schema: string;
  config: Config;
  truncate(): Promise<void>;
  close(): Promise<void>;
}

export interface BuildTestAppOptions {
  /** Extra environment overrides; database test settings always win. */
  env?: NodeJS.ProcessEnv;
  /**
   * Re-seed the two System Roles after each truncate. Auth and profile tests
   * need them because registration assigns `rol_member`.
   */
  seedRoles?: boolean;
}

/**
 * Build the real application against a real PostgreSQL schema.
 *
 * One schema per worker process; the schema is dropped when the app closes.
 * The app is not readied here so individual tests may register probe routes.
 */
export async function buildTestApp(options: BuildTestAppOptions = {}): Promise<TestAppContext> {
  const schema = await ensureTestSchema(options.env?.DB_SCHEMA);

  const config = loadConfig({
    ...process.env,
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    DATABASE_URL: testDatabaseUrl(),
    DB_SCHEMA: schema,
    ...options.env,
  });

  const app = await buildApp({ config, logger: false });
  // Apply the same migrations production uses; later tickets add tables here.
  await runMigrations(app.db, { migrationsSchema: schema });

  return {
    app,
    db: app.db,
    schema,
    config,
    truncate: () => truncateAllTables(app.db.pool, schema),
    close: async () => {
      await app.close();
      await dropTestSchema(schema);
    },
  };
}

/**
 * File-level fixture: build once, truncate between tests, drop at the end.
 *
 * Usage:
 *   const getApp = useTestApp();
 *   it('...', async () => { await getApp().app.inject(...) });
 */
export function useTestApp(options: BuildTestAppOptions = {}): () => TestAppContext {
  let context: TestAppContext | undefined;

  beforeAll(async () => {
    context = await buildTestApp(options);
  });

  beforeEach(async () => {
    if (context !== undefined) {
      await context.truncate();
      if (options.seedRoles === true) {
        await seedSystemRoles(context.db);
      }
      // Auth rate limiting is process-wide in the reference; reset it so tests
      // (and separate cases in one file) start from a clean budget.
      context.app.authRateLimiter.reset();
    }
  });

  afterAll(async () => {
    if (context !== undefined) {
      await context.close();
    }
  });

  return () => {
    if (context === undefined) {
      throw new Error('Test app is not ready; useTestApp hooks run before the test body');
    }
    return context;
  };
}
