/**
 * State assertions for the local cutover clone.
 *
 * The clone procedure is deliberately staged (`clone.sh`):
 *
 *   1. create a fresh PostgreSQL database and apply the original Alembic schema;
 *   2. insert representative pre-existing rows (`seed-pre-existing.sql`);
 *   3. snapshot the public schema and fixture rows;
 *   4. run the Fastify `db:baseline`, `db:migrate`, and `db:seed` jobs;
 *   5. assert nothing was recreated or lost, and that the seed is idempotent.
 *
 * This helper performs the structural and row comparisons. It never mutates
 * data. All commands take a local `postgresql://` URL; nothing here can reach a
 * remote host by design (the caller passes a 127.0.0.1 clone).
 *
 * Commands:
 *   snapshot   --url URL --out FILE
 *   survival   --url URL --before FILE [--seeded-admin-email EMAIL]
 *   idempotent --url URL --before FILE
 *   ledger     --url URL --expect N
 */
import { readFile, writeFile } from 'node:fs/promises';

import { Client } from 'pg';

/** Fixture prefixes from `seed-pre-existing.sql`. */
const FIXTURE_FILTERS = {
  users: `id LIKE 'a0000000-%'`,
  roles: `id LIKE 'rol_%'`,
  user_roles: `user_id LIKE 'a0000000-%'`,
  sessions: `id LIKE 'c0000000-%'`,
  tasks: `id LIKE 'b0000000-%'`,
} as const;

type FixtureTable = keyof typeof FIXTURE_FILTERS;

interface Snapshot {
  tables: Array<{ name: string; oid: string }>;
  counts: Record<string, number>;
  fixture: Record<FixtureTable, unknown[]>;
  ledgerCount: number | null;
}

function parseArgs(argv: string[]): Map<string, string> {
  const args = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === undefined || !token.startsWith('--')) {
      continue;
    }
    const key = token.slice(2);
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) {
      args.set(key, 'true');
      continue;
    }
    args.set(key, value);
    index += 1;
  }
  return args;
}

function required(args: Map<string, string>, name: string): string {
  const value = args.get(name);
  if (value === undefined) {
    throw new Error(`Missing required argument --${name}`);
  }
  return value;
}

async function withClient<T>(url: string, run: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    return await run(client);
  } finally {
    await client.end();
  }
}

async function publicTables(client: Client): Promise<Array<{ name: string; oid: string }>> {
  const result = await client.query<{ name: string; oid: string }>(
    `SELECT c.relname AS name, c.oid::text AS oid
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind = 'r'
      ORDER BY c.relname`,
  );
  return result.rows;
}

async function tableNames(client: Client): Promise<string[]> {
  return (await publicTables(client)).map((table) => table.name);
}

async function tableCounts(client: Client): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (const name of await tableNames(client)) {
    const result = await client.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM ${quoteIdentifier(name)}`,
    );
    counts[name] = Number(result.rows[0]?.count ?? '0');
  }
  return counts;
}

function quoteIdentifier(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`;
}

async function fixtureRows(client: Client): Promise<Record<FixtureTable, unknown[]>> {
  const rows = {} as Record<FixtureTable, unknown[]>;
  for (const [table, predicate] of Object.entries(FIXTURE_FILTERS) as Array<
    [FixtureTable, string]
  >) {
    const result = await client.query(
      `SELECT * FROM ${quoteIdentifier(table)} WHERE ${predicate} ORDER BY 1`,
    );
    rows[table] = result.rows;
  }
  return rows;
}

async function ledgerCount(client: Client): Promise<number | null> {
  const present = await client.query<{ present: boolean }>(
    `SELECT to_regclass('drizzle.__drizzle_migrations') IS NOT NULL AS present`,
  );
  if (present.rows[0]?.present !== true) {
    return null;
  }
  const result = await client.query<{ count: string }>(
    `SELECT count(*)::text AS count FROM drizzle.__drizzle_migrations`,
  );
  return Number(result.rows[0]?.count ?? '0');
}

async function snapshot(client: Client): Promise<Snapshot> {
  return {
    tables: await publicTables(client),
    counts: await tableCounts(client),
    fixture: await fixtureRows(client),
    ledgerCount: await ledgerCount(client),
  };
}

function canonical(value: unknown): string {
  return JSON.stringify(value);
}

function assertEqual(label: string, before: unknown, after: unknown): void {
  if (canonical(before) !== canonical(after)) {
    throw new Error(`${label} changed.\nBefore: ${canonical(before)}\nAfter:  ${canonical(after)}`);
  }
}

async function commandSnapshot(args: Map<string, string>): Promise<void> {
  const url = required(args, 'url');
  const out = required(args, 'out');
  const snapshotValue = await withClient(url, snapshot);
  await writeFile(out, `${JSON.stringify(snapshotValue, null, 2)}\n`, 'utf8');
  console.log(
    `Snapshot written to ${out}: ${snapshotValue.tables.length} tables, ` +
      `ledger=${String(snapshotValue.ledgerCount)}.`,
  );
}

async function commandSurvival(args: Map<string, string>): Promise<void> {
  const url = required(args, 'url');
  const before = JSON.parse(await readFile(required(args, 'before'), 'utf8')) as Snapshot;
  const seededAdminEmail = args.get('seeded-admin-email');

  await withClient(url, async (client) => {
    const after = await snapshot(client);
    assertEqual('public table set/OIDs', before.tables, after.tables);
    for (const [table, rows] of Object.entries(before.fixture) as Array<
      [FixtureTable, unknown[]]
    >) {
      assertEqual(`fixture rows in ${table}`, rows, after.fixture[table]);
    }

    const systemRoles = await client.query<{ id: string }>(
      `SELECT id FROM roles WHERE id IN ('rol_admin', 'rol_member') ORDER BY id`,
    );
    assertEqual(
      'System Roles',
      ['rol_admin', 'rol_member'],
      systemRoles.rows.map((row) => row.id),
    );

    if (seededAdminEmail !== undefined) {
      const seeded = await client.query<{ id: string }>(
        `SELECT id FROM users WHERE email = $1 AND deleted_at IS NULL`,
        [seededAdminEmail],
      );
      if (seeded.rowCount !== 1) {
        throw new Error(
          `Expected exactly one live seeded administrator ${seededAdminEmail}; found ${String(
            seeded.rowCount,
          )}.`,
        );
      }
      const adminLink = await client.query(
        `SELECT 1 FROM user_roles WHERE user_id = $1 AND role_id = 'rol_admin'`,
        [seeded.rows[0]?.id],
      );
      if (adminLink.rowCount !== 1) {
        throw new Error('Seeded administrator does not hold the Administrator System Role.');
      }
      console.log(`Seeded administrator ${seededAdminEmail} exists with rol_admin.`);
    }

    console.log(
      `Rows survived: ${Object.entries(after.fixture)
        .map(([table, rows]) => `${table}=${rows.length}`)
        .join(', ')}; table OIDs unchanged.`,
    );
  });
}

async function commandIdempotent(args: Map<string, string>): Promise<void> {
  const url = required(args, 'url');
  const before = JSON.parse(await readFile(required(args, 'before'), 'utf8')) as Snapshot;
  await withClient(url, async (client) => {
    const after = await snapshot(client);
    assertEqual('table counts after a second seed', before.counts, after.counts);
    console.log(
      `Seed is idempotent; table counts unchanged (${Object.entries(after.counts)
        .map(([table, count]) => `${table}=${count}`)
        .join(', ')}).`,
    );
  });
}

async function commandLedger(args: Map<string, string>): Promise<void> {
  const url = required(args, 'url');
  const expected = Number(required(args, 'expect'));
  await withClient(url, async (client) => {
    const count = await ledgerCount(client);
    if (count !== expected) {
      throw new Error(
        `Expected ${expected} recorded Drizzle migration(s); found ${String(count)}.`,
      );
    }
    console.log(`Drizzle ledger records ${String(count)} baseline migration(s).`);
  });
}

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);
  const args = parseArgs(rest);
  switch (command) {
    case 'snapshot':
      await commandSnapshot(args);
      return;
    case 'survival':
      await commandSurvival(args);
      return;
    case 'idempotent':
      await commandIdempotent(args);
      return;
    case 'ledger':
      await commandLedger(args);
      return;
    default:
      throw new Error(`Unknown command: ${String(command)}`);
  }
}

await main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
