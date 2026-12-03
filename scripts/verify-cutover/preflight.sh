#!/usr/bin/env bash
#
# Offline pre-cutover preflight for the FastAPI -> Fastify cutover.
#
# This script validates the INPUTS recorded before cutover and never contacts
# production:
#
#   * required environment variables are present and well formed;
#   * the new Fastify image tag and digest are recorded;
#   * the previous FastAPI image/tag is recorded for rollback;
#   * a backup artifact is referenced (file or provider snapshot) and the
#     restore test is attested;
#   * the Docker Compose model is valid;
#   * optional --check-db connects only to a LOOPBACK PostgreSQL host.
#
# It does NOT read .env files, does not source them, and passes
# `--env-file /dev/null` to Compose so an ignored .env cannot be loaded. Export
# the values in your shell (or use your platform's secret injection).
#
# It does NOT prove production readiness and does NOT deploy anything. Steps
# that need the production platform remain operator-only; see
# docs/deploy/production-cutover.md.
#
# Usage:
#   scripts/verify-cutover/preflight.sh [--check-db]
#
# Required exported variables:
#   NODE_ENV=production
#   DATABASE_URL
#   JWT_SECRET                     >= 32 chars, not the dev placeholder
#   CORS_ORIGINS                   JSON array or comma-separated http(s) URLs
#   FRONTEND_BASE_URL              absolute http(s) URL
#   PROBLEMS_BASE_URL              absolute http(s) URL
#   FASTIFY_IMAGE
#   FASTIFY_TAG (or NEW_FASTIFY_TAG)
#   FASTIFY_DIGEST (or NEW_FASTIFY_DIGEST)   sha256:<64 hex>
#   PREVIOUS_FASTAPI_IMAGE
#   PREVIOUS_FASTAPI_TAG
#   BACKUP_ARTIFACT                file path or provider snapshot reference
#   BACKUP_RESTORE_VERIFIED=true   set only after a restore test succeeded
#
# Optional:
#   BACKUP_SHA256                  64 hex chars
#   PREVIOUS_FASTAPI_DIGEST        recommended
#   DOCS_ENABLED                   defaults to true; false is rejected unless
#                                   ALLOW_DOCS_DISABLED=true
#   METRICS_ENABLED / OTEL_EXPORTER_OTLP_ENDPOINT   at least one recommended
#
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"

CHECK_DB=0
for arg in "$@"; do
  case "$arg" in
    --check-db)
      CHECK_DB=1
      ;;
    -h | --help)
      sed -n '2,60p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *)
      printf 'Unknown argument: %s (try --help)\n' "$arg" >&2
      exit 2
      ;;
  esac
done

WARNINGS=0

log() { printf '\n==> %s\n' "$*"; }
ok() { printf '  [ok] %s\n' "$*"; }
warn() {
  printf '  [warn] %s\n' "$*"
  WARNINGS=$((WARNINGS + 1))
}
fail() {
  printf '  [FAIL] %s\n' "$*" >&2
  exit 1
}

require_env() {
  local name="$1"
  local value="${!name:-}"
  if [ -z "$value" ]; then
    fail "$name is required. Export it in the shell; this script does not read .env files."
  fi
  ok "$name is set"
}

require_url() {
  local name="$1"
  local value="${!name:-}"
  node -e '
    const value = process.argv[1];
    let url;
    try {
      url = new URL(value);
    } catch {
      process.exit(1);
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") process.exit(2);
  ' "$value" >/dev/null 2>&1 || fail "$name must be an absolute http(s) URL (got: $value)"
  ok "$name is a valid http(s) URL"
}

require_database_url() {
  node -e '
    const value = process.argv[1];
    let url;
    try {
      url = new URL(value);
    } catch {
      process.exit(1);
    }
    if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") process.exit(2);
    if (url.hostname === "") process.exit(3);
  ' "$DATABASE_URL" >/dev/null 2>&1 ||
    fail "DATABASE_URL must be a postgresql:// URL with a host (it is not contacted by this script)"
  ok 'DATABASE_URL is a valid postgresql:// URL (not contacted)'
}

log 'Checking required runtime environment'
require_env NODE_ENV
[ "$NODE_ENV" = 'production' ] || fail "NODE_ENV must be production (got: $NODE_ENV)"
ok 'NODE_ENV is production'

require_env DATABASE_URL
require_database_url

if [ -n "${API_PREFIX:-}" ] && [ "$API_PREFIX" != '/api/v1' ]; then
  fail "API_PREFIX must remain /api/v1 for contract compatibility (got: $API_PREFIX)"
fi
ok 'API_PREFIX is /api/v1 (default or explicit)'

require_env JWT_SECRET
case "$JWT_SECRET" in
  *change-me* | *changeme* | *dev-only* | *'replace-me'*)
    fail 'JWT_SECRET still looks like a development placeholder'
    ;;
esac
if [ "${#JWT_SECRET}" -lt 32 ]; then
  fail 'JWT_SECRET must be at least 32 characters'
fi
ok 'JWT_SECRET is not a placeholder and is long enough'

require_env CORS_ORIGINS
node -e '
  const raw = process.argv[1];
  let origins;
  try {
    origins = raw.trim().startsWith("[")
      ? JSON.parse(raw)
      : raw.split(",").map((value) => value.trim()).filter(Boolean);
  } catch {
    process.exit(1);
  }
  if (!Array.isArray(origins) || origins.length === 0) process.exit(2);
  for (const origin of origins) {
    let url;
    try {
      url = new URL(origin);
    } catch {
      process.exit(3);
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") process.exit(4);
    if (url.origin === "*") process.exit(5);
  }
' "$CORS_ORIGINS" >/dev/null 2>&1 ||
  fail 'CORS_ORIGINS must be a non-empty JSON array or comma-separated list of http(s) origins (no wildcard)'
ok 'CORS_ORIGINS is a valid origin list'

require_env FRONTEND_BASE_URL
require_url FRONTEND_BASE_URL
require_env PROBLEMS_BASE_URL
require_url PROBLEMS_BASE_URL

case "${DOCS_ENABLED:-true}" in
  true) ok '/docs will be enabled (DOCS_ENABLED=true)' ;;
  false)
    if [ "${ALLOW_DOCS_DISABLED:-false}" = 'true' ]; then
      warn '/docs is disabled (DOCS_ENABLED=false); the /docs acceptance check cannot pass'
    else
      fail 'DOCS_ENABLED=false breaks the /docs acceptance check. Set DOCS_ENABLED=true or ALLOW_DOCS_DISABLED=true to acknowledge.'
    fi
    ;;
  *) fail "DOCS_ENABLED must be true or false (got: ${DOCS_ENABLED:-})" ;;
esac

if [ "${METRICS_ENABLED:-false}" != 'true' ] && [ -z "${OTEL_EXPORTER_OTLP_ENDPOINT:-}" ]; then
  warn 'Neither METRICS_ENABLED=true nor OTEL_EXPORTER_OTLP_ENDPOINT is set; post-deploy monitoring will rely on logs and /ready only'
else
  ok 'At least one observability path (metrics or OTLP traces) is configured'
fi

log 'Checking recorded image and rollback metadata'
require_env FASTIFY_IMAGE

FASTIFY_TAG_VALUE="${FASTIFY_TAG:-${NEW_FASTIFY_TAG:-}}"
if [ -z "$FASTIFY_TAG_VALUE" ]; then
  fail 'FASTIFY_TAG (or NEW_FASTIFY_TAG) is required: record the immutable tag being deployed'
fi
case "$FASTIFY_TAG_VALUE" in
  latest | '') fail 'The Fastify tag must be immutable; latest is not allowed' ;;
esac
ok "Fastify tag recorded: $FASTIFY_TAG_VALUE"

FASTIFY_DIGEST_VALUE="${FASTIFY_DIGEST:-${NEW_FASTIFY_DIGEST:-}}"
if [ -z "$FASTIFY_DIGEST_VALUE" ]; then
  fail 'FASTIFY_DIGEST (or NEW_FASTIFY_DIGEST) is required: record the registry digest'
fi
printf '%s' "$FASTIFY_DIGEST_VALUE" |
  grep -Eq '^(sha256:[0-9a-fA-F]{64}|[^@[:space:]]+@sha256:[0-9a-fA-F]{64})$' ||
  fail "FASTIFY_DIGEST must be sha256:<64 hex> or <repository>@sha256:<64 hex> (got: $FASTIFY_DIGEST_VALUE)"
ok "Fastify digest recorded: $FASTIFY_DIGEST_VALUE"

require_env PREVIOUS_FASTAPI_IMAGE
require_env PREVIOUS_FASTAPI_TAG
case "$PREVIOUS_FASTAPI_TAG" in
  latest | '') fail 'PREVIOUS_FASTAPI_TAG must be the exact tag currently running, not latest' ;;
esac
ok "Previous FastAPI tag recorded for rollback: $PREVIOUS_FASTAPI_TAG"

if [ -z "${PREVIOUS_FASTAPI_DIGEST:-}" ]; then
  warn 'PREVIOUS_FASTAPI_DIGEST is not set; record the running digest so rollback can be pinned'
else
  printf '%s' "$PREVIOUS_FASTAPI_DIGEST" |
    grep -Eq '^(sha256:[0-9a-fA-F]{64}|[^@[:space:]]+@sha256:[0-9a-fA-F]{64})$' ||
    fail "PREVIOUS_FASTAPI_DIGEST must be sha256:<64 hex> or <repository>@sha256:<64 hex>"
  ok "Previous FastAPI digest recorded: $PREVIOUS_FASTAPI_DIGEST"
fi

log 'Checking backup artifact and restore attestation'
require_env BACKUP_ARTIFACT
case "$BACKUP_ARTIFACT" in
  *'://'* | s3:* | gs:* | az:* | snapshot:* | backup:*)
    ok "Backup reference recorded (provider artifact): $BACKUP_ARTIFACT"
    ;;
  *)
    if [ ! -s "$BACKUP_ARTIFACT" ]; then
      fail "Backup file is missing or empty: $BACKUP_ARTIFACT"
    fi
    ok "Backup file exists and is non-empty: $BACKUP_ARTIFACT"
    ;;
esac

if [ -n "${BACKUP_SHA256:-}" ]; then
  printf '%s' "$BACKUP_SHA256" | grep -Eq '^[0-9a-fA-F]{64}$' ||
    fail 'BACKUP_SHA256 must be 64 hexadecimal characters'
  ok 'Backup checksum recorded'
else
  warn 'BACKUP_SHA256 is not set; record a checksum when the backup is a file'
fi

case "${BACKUP_RESTORE_VERIFIED:-}" in
  true | TRUE | yes | YES | 1) ok 'Backup restore test is attested (BACKUP_RESTORE_VERIFIED)' ;;
  *)
    fail 'BACKUP_RESTORE_VERIFIED must be true. Restore the backup into a scratch database before cutover.'
    ;;
esac

log 'Validating the Docker Compose model (no .env read)'
if ! command -v docker >/dev/null 2>&1; then
  fail 'The docker CLI is required to validate the Compose model'
fi
if ! docker compose version >/dev/null 2>&1; then
  fail 'Docker Compose v2 (docker compose) is required'
fi
# `--env-file /dev/null` prevents Compose from loading a project .env file;
# values still come from the exported process environment. This does not start
# containers and does not contact a registry.
docker compose --env-file /dev/null config --quiet ||
  fail 'docker-compose.yml is invalid'
ok 'docker-compose.yml parses as a valid Compose model'

if [ -e .env ] || [ -e .env.local ] || [ -e .env.production.local ]; then
  printf '  [note] An ignored .env file exists in this worktree; it was NOT read.\n'
fi

if [ "$CHECK_DB" -eq 1 ]; then
  log 'Checking database connectivity (loopback only)'
  command -v psql >/dev/null 2>&1 || fail 'psql is required for --check-db'

  DB_HOST="$(node -e '
    try {
      console.log(new URL(process.argv[1]).hostname);
    } catch {
      process.exit(1);
    }
  ' "$DATABASE_URL")" || fail 'Could not parse DATABASE_URL'

  case "$DB_HOST" in
    127.0.0.1 | localhost | ::1)
      ok "DATABASE_URL host is loopback: $DB_HOST"
      ;;
    *)
      fail "Refusing --check-db against non-loopback host '$DB_HOST'. This preflight must not touch production."
      ;;
  esac

  psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -Atc 'SELECT 1' >/dev/null ||
    fail 'Loopback database connectivity check failed'
  ok 'Loopback database connection succeeded'
fi

printf '\nPreflight passed with %d warning(s).\n' "$WARNINGS"
printf 'This validates recorded inputs only; it does not prove production readiness, deploy anything,\n'
printf 'or contact production. Continue with docs/deploy/production-cutover.md.\n'
