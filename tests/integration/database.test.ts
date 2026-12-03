import { describe, expect, it } from 'vitest';

import { baselineDatabase } from '../../src/db/baseline.js';
import { listTables, testSchemaName, truncateAllTables } from '../support/database.js';
import { useTestApp } from '../support/app.js';

describe('per-worker database harness', () => {
  const getApp = useTestApp();

  it('connects to real PostgreSQL inside an isolated schema', async () => {
    const { db, schema } = getApp();

    expect(schema).toBe(testSchemaName());
    const result = await db.pool.query<{ current_schema: string }>('SELECT current_schema()');
    expect(result.rows[0]?.current_schema).toBe(schema);
  });

  it('applies the Drizzle migration ledger inside the worker schema', async () => {
    const { db, schema } = getApp();

    expect(await listTables(db.pool, schema)).toContain('__drizzle_migrations');
  });

  it('db:baseline records nothing when migrations are already applied', async () => {
    const { db, schema } = getApp();

    await expect(baselineDatabase(db, { migrationsSchema: schema })).resolves.toBe(0);
  });

  it('truncates every table in the worker schema between tests', async () => {
    const { db, schema } = getApp();
    await db.pool.query(
      'CREATE TABLE IF NOT EXISTS harness_probe (id serial primary key, value text)',
    );
    await db.pool.query("INSERT INTO harness_probe (value) VALUES ('first')");

    expect(await listTables(db.pool, schema)).toContain('harness_probe');
    await truncateAllTables(db.pool, schema);

    const count = await db.pool.query<{ count: string }>('SELECT count(*) FROM harness_probe');
    expect(count.rows[0]?.count).toBe('0');
  });
});
