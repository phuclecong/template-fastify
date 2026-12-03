#!/usr/bin/env bash
#
# Reproducible local production-like clone of the FastAPI/Alembic database.
#
# This proves the cutover database path without touching Supabase:
#
#   1. create a fresh local PostgreSQL database;
#   2. apply the ORIGINAL FastAPI/Alembic schema (uv + alembic, DATABASE_URL
#      explicitly overridden to the clone);
#   3. insert representative synthetic pre-existing Users/Roles/Tasks;
#   4. run the Fastify db:baseline, db:migrate, and db:seed jobs against it;
#   5. assert the schema is not recreated, rows survive, and the seed is
#      idempotent.
#
# Safety: only a loopback PostgreSQL host and a database name with the
# template_fastify_ prefix are accepted. The script refuses to run if the
# worktree contains an ignored .env file, so it can never pick up Supabase
# credentials. No production data, remote host, or Docker service is used.
#
# Usage:
#   scripts/verify-cutover/clone.sh
#
# Overridable environment (all optional):
#   CLONE_DB=template_fastify_cutover_clone
#   PGHOST=127.0.0.1 PGPORT=5432 PGUSER=$(id -un)
#   FIXTURE_PASSWORD=cutover-fixture-password
#   SEED_ADMIN_EMAIL=cutover-admin@example.com
#   SEED_ADMIN_PASSWORD=cutover-admin-password
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"

# `uv run` from the primary checkout exports VIRTUAL_ENV; the worktree has its
# own .venv. Ignoring it is harmless but noisy, so clear it.
unset VIRTUAL_ENV

DB_NAME="${CLONE_DB:-template_fastify_cutover_clone}"
PGHOST="${PGHOST:-127.0.0.1}"
PGPORT="${PGPORT:-5432}"
PGUSER="${PGUSER:-$(id -un)}"
FIXTURE_PASSWORD="${FIXTURE_PASSWORD:-cutover-fixture-password}"
SEED_ADMIN_EMAIL="${SEED_ADMIN_EMAIL:-cutover-admin@example.com}"
SEED_ADMIN_PASSWORD="${SEED_ADMIN_PASSWORD:-cutover-admin-password}"

APP_URL="postgresql://${PGUSER}@${PGHOST}:${PGPORT}/${DB_NAME}"
ASYNC_URL="postgresql+asyncpg://${PGUSER}@${PGHOST}:${PGPORT}/${DB_NAME}"

log() { printf '\n==> %s\n' "$*"; }
fail() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }

command -v psql >/dev/null || fail 'psql is required'
command -v dropdb >/dev/null || fail 'dropdb is required'
command -v createdb >/dev/null || fail 'createdb is required'
command -v pg_dump >/dev/null || fail 'pg_dump is required'
command -v uv >/dev/null || fail 'uv is required'
command -v pnpm >/dev/null || fail 'pnpm is required'

case "$PGHOST" in
  127.0.0.1|localhost|::1) ;;
  *) fail "PGHOST must be loopback for a local verification (got: $PGHOST)" ;;
esac
case "$DB_NAME" in
  template_fastify_*) ;;
  *) fail "Refusing to touch database '$DB_NAME'; its name must start with template_fastify_" ;;
esac

for env_file in .env .env.local .env.production.local; do
  if [ -e "$env_file" ]; then
    fail "Refusing to run: $env_file exists in the worktree. Run from a clean worktree so no ignored credentials are loaded."
  fi
done

WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/template-fastify-clone.XXXXXX")"
cleanup() { rm -rf "$WORK_DIR"; }
trap cleanup EXIT

log "Creating fresh local database $DB_NAME at $PGHOST:$PGPORT"
dropdb --if-exists --host="$PGHOST" --port="$PGPORT" --username="$PGUSER" "$DB_NAME"
createdb --host="$PGHOST" --port="$PGPORT" --username="$PGUSER" "$DB_NAME"

log 'Applying the original FastAPI/Alembic schema'
DATABASE_URL="$ASYNC_URL" uv run alembic upgrade head
psql "$APP_URL" -v ON_ERROR_STOP=1 -Atc \
  "SELECT 'application tables: ' || count(*) FROM pg_tables WHERE schemaname = 'public'"

log 'Inserting representative synthetic pre-existing data'
PASSWORD_HASH="$(pnpm exec tsx scripts/verify-cutover/hash-password.ts "$FIXTURE_PASSWORD")"
psql "$APP_URL" -v ON_ERROR_STOP=1 -v password_hash="$PASSWORD_HASH" \
  -f scripts/verify-cutover/seed-pre-existing.sql

psql "$APP_URL" -v ON_ERROR_STOP=1 -Atc \
  "SELECT 'fixture counts: users=' || (SELECT count(*) FROM users) ||
          ' roles=' || (SELECT count(*) FROM roles) ||
          ' user_roles=' || (SELECT count(*) FROM user_roles) ||
          ' tasks=' || (SELECT count(*) FROM tasks) ||
          ' sessions=' || (SELECT count(*) FROM sessions)"

log 'Snapshotting the pre-cutover schema and fixture rows'
pnpm exec tsx scripts/verify-cutover/verify-clone.ts snapshot \
  --url "$APP_URL" --out "$WORK_DIR/before.json"
pg_dump "$APP_URL" --schema-only --no-owner --no-privileges --schema=public \
  | grep -vE '^\\(un)?restrict ' > "$WORK_DIR/public-before.sql"

log 'Running Fastify db:baseline (stamps the introspected baseline, no DDL)'
DATABASE_URL="$APP_URL" pnpm db:baseline

log 'Running Fastify db:migrate (must be a no-op after the baseline stamp)'
DATABASE_URL="$APP_URL" pnpm db:migrate
pnpm exec tsx scripts/verify-cutover/verify-clone.ts ledger --url "$APP_URL" --expect 1

log 'Comparing the public schema before and after baseline + migrate'
pg_dump "$APP_URL" --schema-only --no-owner --no-privileges --schema=public \
  | grep -vE '^\\(un)?restrict ' > "$WORK_DIR/public-after.sql"
if ! diff -u "$WORK_DIR/public-before.sql" "$WORK_DIR/public-after.sql"; then
  fail 'The public schema changed; baseline/migrate must not run DDL on a clone.'
fi
printf 'Public schema is byte-for-byte unchanged.\n'

log 'Running Fastify db:seed (System Roles + optional first Administrator)'
DATABASE_URL="$APP_URL" \
  ADMIN_NAME='Cutover Admin' \
  ADMIN_EMAIL="$SEED_ADMIN_EMAIL" \
  ADMIN_PASSWORD="$SEED_ADMIN_PASSWORD" \
  pnpm db:seed

pnpm exec tsx scripts/verify-cutover/verify-clone.ts survival \
  --url "$APP_URL" --before "$WORK_DIR/before.json" \
  --seeded-admin-email "$SEED_ADMIN_EMAIL"

log 'Snapshotting after the first seed'
pnpm exec tsx scripts/verify-cutover/verify-clone.ts snapshot \
  --url "$APP_URL" --out "$WORK_DIR/seed1.json"

log 'Running db:seed a second time to prove idempotency'
DATABASE_URL="$APP_URL" \
  ADMIN_NAME='Cutover Admin' \
  ADMIN_EMAIL="$SEED_ADMIN_EMAIL" \
  ADMIN_PASSWORD="$SEED_ADMIN_PASSWORD" \
  pnpm db:seed
pnpm exec tsx scripts/verify-cutover/verify-clone.ts idempotent \
  --url "$APP_URL" --before "$WORK_DIR/seed1.json"

log 'Clone verification passed'
printf 'Database: %s\n' "$APP_URL"
printf 'Checks: Alembic schema applied, synthetic rows inserted, no public DDL drift, '
printf 'fixture rows survived, seeded Administrator present, seed idempotent.\n'
