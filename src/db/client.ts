import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';

import * as schema from './schema/index.js';

export type Database = NodePgDatabase<typeof schema>;

export interface DbClient {
  readonly pool: Pool;
  readonly orm: Database;
  close(): Promise<void>;
}

export interface CreateDbClientOptions {
  connectionString: string;
  max?: number;
  /** Isolated schema used by tests; production leaves this undefined. */
  schema?: string;
  /** Bound on acquiring a connection so readiness probes fail promptly. */
  connectionTimeoutMillis?: number;
}

const SAFE_SCHEMA = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Create the PostgreSQL pool and Drizzle client.
 *
 * The pool connects lazily: constructing the client does not require the
 * database to be reachable, which keeps `/health` independent of DB outages.
 */
export function createDbClient(options: CreateDbClientOptions): DbClient {
  if (options.schema !== undefined && !SAFE_SCHEMA.test(options.schema)) {
    throw new Error(`Unsafe database schema name: ${options.schema}`);
  }

  const pool = new Pool({
    connectionString: options.connectionString,
    max: options.max,
    connectionTimeoutMillis: options.connectionTimeoutMillis ?? 5_000,
    options: options.schema === undefined ? undefined : `-c search_path=${options.schema},public`,
  });

  // A pool error is emitted for idle-client failures; log-and-continue is the
  // pool's contract, but an unhandled 'error' event would crash the process.
  pool.on('error', (error) => {
    console.error('Unexpected PostgreSQL pool error', error);
  });

  const orm = drizzle(pool, { schema });

  return {
    pool,
    orm,
    async close() {
      await pool.end();
    },
  };
}
