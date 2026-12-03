#!/usr/bin/env bash
#
# Golden request comparison: FastAPI (reference) vs Fastify (port).
#
# Builds two equivalent local PostgreSQL databases from the ORIGINAL Alembic
# schema and the same synthetic fixture, then drives an identical request
# sequence against a locally started FastAPI and Fastify. Dynamic values (UUIDs,
# role ids, JWTs, refresh tokens, server "now" timestamps) are normalized before
# comparison; every remaining difference is written to the committed report.
#
# No Supabase, remote database, deployment, or production data is used.
#
# Usage:
#   scripts/verify-cutover/golden-requests.sh
#
# Overridable environment:
#   FASTAPI_DB=template_fastify_golden_fastapi
#   FASTIFY_DB=template_fastify_golden_fastify
#   FASTAPI_PORT=8100 FASTIFY_PORT=8101
#   PGHOST=127.0.0.1 PGPORT=5432 PGUSER=$(id -un)
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"
unset VIRTUAL_ENV

FASTAPI_DB="${FASTAPI_DB:-template_fastify_golden_fastapi}"
FASTIFY_DB="${FASTIFY_DB:-template_fastify_golden_fastify}"
FASTAPI_PORT="${FASTAPI_PORT:-8100}"
FASTIFY_PORT="${FASTIFY_PORT:-8101}"
PGHOST="${PGHOST:-127.0.0.1}"
PGPORT="${PGPORT:-5432}"
PGUSER="${PGUSER:-$(id -un)}"
FIXTURE_PASSWORD="${FIXTURE_PASSWORD:-cutover-fixture-password}"
JWT_SECRET="${GOLDEN_JWT_SECRET:-golden-verification-secret-not-for-production}"
PROBLEMS_BASE_URL="${GOLDEN_PROBLEMS_BASE_URL:-http://problems.test/problems}"
CORS_ORIGINS="${GOLDEN_CORS_ORIGINS:-[\"http://localhost:5173\",\"http://127.0.0.1:5173\"]}"
REPORT_PATH="${GOLDEN_REPORT:-docs/deploy/cutover-golden-report.json}"

base_url() { printf 'postgresql://%s@%s:%s/%s' "$PGUSER" "$PGHOST" "$PGPORT" "$1"; }
async_url() { printf 'postgresql+asyncpg://%s@%s:%s/%s' "$PGUSER" "$PGHOST" "$PGPORT" "$1"; }

log() { printf '\n==> %s\n' "$*"; }
fail() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }

for tool in psql dropdb createdb uv pnpm curl; do
  command -v "$tool" >/dev/null || fail "$tool is required"
done

case "$PGHOST" in
  127.0.0.1|localhost|::1) ;;
  *) fail "PGHOST must be loopback for a local verification (got: $PGHOST)" ;;
esac
for db in "$FASTAPI_DB" "$FASTIFY_DB"; do
  case "$db" in
    template_fastify_*) ;;
    *) fail "Refusing to touch database '$db'; its name must start with template_fastify_" ;;
  esac
done
for env_file in .env .env.local .env.production.local; do
  if [ -e "$env_file" ]; then
    fail "Refusing to run: $env_file exists in the worktree. Run from a clean worktree so no ignored credentials are loaded."
  fi
done

WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/template-fastify-golden.XXXXXX")"
FASTAPI_PID=''
FASTIFY_PID=''
cleanup() {
  if [ -n "$FASTIFY_PID" ]; then kill "$FASTIFY_PID" 2>/dev/null || true; fi
  if [ -n "$FASTAPI_PID" ]; then kill "$FASTAPI_PID" 2>/dev/null || true; fi
  wait 2>/dev/null || true
  rm -rf "$WORK_DIR"
}
trap cleanup EXIT

prepare_database() {
  local db="$1"
  log "Preparing $db with the original Alembic schema and synthetic fixture"
  dropdb --if-exists --host="$PGHOST" --port="$PGPORT" --username="$PGUSER" "$db"
  createdb --host="$PGHOST" --port="$PGPORT" --username="$PGUSER" "$db"
  DATABASE_URL="$(async_url "$db")" uv run alembic upgrade head >/dev/null
  PASSWORD_HASH="$(pnpm exec tsx scripts/verify-cutover/hash-password.ts "$FIXTURE_PASSWORD")"
  psql "$(base_url "$db")" -v ON_ERROR_STOP=1 -v password_hash="$PASSWORD_HASH" \
    -f scripts/verify-cutover/seed-pre-existing.sql >/dev/null
}

wait_for_health() {
  local url="$1" name="$2" logfile="$3"
  for _ in $(seq 1 120); do
    if curl -fsS "$url/api/v1/health" >/dev/null 2>&1; then
      return 0
    fi
    if ! kill -0 "$( [ "$name" = fastapi ] && printf '%s' "$FASTAPI_PID" || printf '%s' "$FASTIFY_PID" )" 2>/dev/null; then
      printf '%s failed to start. Log:\n' "$name" >&2
      cat "$logfile" >&2 || true
      return 1
    fi
    sleep 0.5
  done
  printf '%s did not become healthy. Log:\n' "$name" >&2
  cat "$logfile" >&2 || true
  return 1
}

prepare_database "$FASTAPI_DB"
prepare_database "$FASTIFY_DB"

log 'Baselining and migrating the Fastify clone (no schema DDL)'
DATABASE_URL="$(base_url "$FASTIFY_DB")" pnpm db:baseline >/dev/null
DATABASE_URL="$(base_url "$FASTIFY_DB")" pnpm db:migrate >/dev/null
DATABASE_URL="$(base_url "$FASTIFY_DB")" pnpm db:seed >/dev/null

log "Starting FastAPI on 127.0.0.1:$FASTAPI_PORT"
env -u ADMIN_EMAIL -u ADMIN_PASSWORD -u SMTP_HOST \
  DATABASE_URL="$(async_url "$FASTAPI_DB")" \
  ENVIRONMENT=test \
  JWT_SECRET="$JWT_SECRET" \
  AUTH_RATE_LIMIT_MAX_ATTEMPTS=1000 \
  AUTH_RATE_LIMIT_WINDOW_SECONDS=60 \
  CORS_ORIGINS="$CORS_ORIGINS" \
  FRONTEND_BASE_URL=http://localhost:5173 \
  PROBLEMS_BASE_URL="$PROBLEMS_BASE_URL" \
  uv run uvicorn app.main:app --host 127.0.0.1 --port "$FASTAPI_PORT" --log-level warning \
  >"$WORK_DIR/fastapi.log" 2>&1 &
FASTAPI_PID=$!

log "Starting Fastify on 127.0.0.1:$FASTIFY_PORT"
env -u ADMIN_EMAIL -u ADMIN_PASSWORD -u SMTP_HOST \
  NODE_ENV=test LOG_LEVEL=silent HOST=127.0.0.1 PORT="$FASTIFY_PORT" \
  API_PREFIX=/api/v1 \
  DATABASE_URL="$(base_url "$FASTIFY_DB")" \
  JWT_SECRET="$JWT_SECRET" \
  AUTH_RATE_LIMIT_MAX_ATTEMPTS=1000 \
  AUTH_RATE_LIMIT_WINDOW_SECONDS=60 \
  CORS_ORIGINS="$CORS_ORIGINS" \
  FRONTEND_BASE_URL=http://localhost:5173 \
  PROBLEMS_BASE_URL="$PROBLEMS_BASE_URL" \
  DOCS_ENABLED=false METRICS_ENABLED=false \
  pnpm exec tsx src/server.ts >"$WORK_DIR/fastify.log" 2>&1 &
FASTIFY_PID=$!

wait_for_health "http://127.0.0.1:$FASTAPI_PORT" fastapi "$WORK_DIR/fastapi.log"
wait_for_health "http://127.0.0.1:$FASTIFY_PORT" fastify "$WORK_DIR/fastify.log"
log 'Both services are healthy'

log "Running the golden request comparison (report: $REPORT_PATH)"
pnpm exec tsx scripts/verify-cutover/golden-requests.ts \
  --fastapi "http://127.0.0.1:$FASTAPI_PORT/api/v1" \
  --fastify "http://127.0.0.1:$FASTIFY_PORT/api/v1" \
  --report "$REPORT_PATH"
