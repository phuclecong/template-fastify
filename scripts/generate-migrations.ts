import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Wrap `drizzle-kit generate` and make the SQL schema-agnostic.
 *
 * drizzle-kit qualifies every foreign key with `"public".`, but the service runs
 * migrations with the pool's `search_path` pointed at the target schema (tests
 * use one schema per worker). Stripping the qualifier is what lets the same SQL
 * create tables in `public` in production and in an isolated schema in tests.
 */
const migrationsFolder = fileURLToPath(new URL('../src/db/migrations', import.meta.url));

const generated = spawnSync('pnpm', ['exec', 'drizzle-kit', 'generate', ...process.argv.slice(2)], {
  stdio: 'inherit',
});
if (generated.status !== 0) {
  process.exit(generated.status ?? 1);
}

let normalized = 0;
for (const file of readdirSync(migrationsFolder)) {
  if (!file.endsWith('.sql')) {
    continue;
  }
  const path = join(migrationsFolder, file);
  const sql = readFileSync(path, 'utf8');
  const schemaAgnostic = sql.replaceAll('"public".', '');
  if (schemaAgnostic !== sql) {
    writeFileSync(path, schemaAgnostic);
    normalized += 1;
  }
}

if (normalized > 0) {
  console.log(`Normalized ${normalized} migration file(s) to resolve tables through search_path.`);
}
