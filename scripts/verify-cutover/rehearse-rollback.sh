#!/usr/bin/env bash
#
# LOCAL ROLLBACK REHEARSAL ONLY.
#
# This script exercises the container-swap mechanics of the FastAPI -> Fastify
# cutover against a throwaway local PostgreSQL container. It does NOT touch
# production, Supabase, a registry, DNS, or a load balancer.
#
# What it does:
#
#   1. builds the current Fastify image and tags it `current`;
#   2. tags a `previous` stand-in. No FastAPI image exists locally, so the
#      stand-in is the same image bits under a second tag: this rehearses the
#      command sequence, not a binary rollback;
#   3. starts a local PostgreSQL container and applies the Drizzle migrations;
#   4. starts `current`, waits for /api/v1/health and /api/v1/ready, and probes
#      /docs and /metrics;
#   5. stops `current`, starts `previous`, and probes the same endpoints;
#   6. removes the containers and network.
#
# The real production rollback must start the retained FastAPI image recorded
# in docs/deploy/production-cutover.md, not this stand-in.
#
# Usage:
#   scripts/verify-cutover/rehearse-rollback.sh
#
# Overridable environment (all optional):
#   REHEARSAL_IMAGE          default template-fastify-rehearsal
#   CURRENT_TAG              default current
#   PREVIOUS_TAG             default previous-standin
#   REHEARSAL_APP_PORT       default 58080 (bound to 127.0.0.1 only)
#   REHEARSAL_POSTGRES_IMAGE default postgres:18-bookworm
#
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"

IMAGE="${REHEARSAL_IMAGE:-template-fastify-rehearsal}"
CURRENT_TAG="${CURRENT_TAG:-current}"
PREVIOUS_TAG="${PREVIOUS_TAG:-previous-standin}"
APP_PORT="${REHEARSAL_APP_PORT:-58080}"
PG_IMAGE="${REHEARSAL_POSTGRES_IMAGE:-postgres:18-bookworm}"

RUN_ID="$(date -u +%Y%m%dT%H%M%SZ)-$$"
NET="t21-rehearsal-net-$RUN_ID"
DB_CONTAINER="t21-rehearsal-db-$RUN_ID"
APP_CONTAINER="t21-rehearsal-app-$RUN_ID"

DB_NAME='template_fastify_rollback_rehearsal'
DB_USER='rehearsal'
DB_PASSWORD='rehearsal-local-only'
DATABASE_URL="postgresql://${DB_USER}:${DB_PASSWORD}@${DB_CONTAINER}:5432/${DB_NAME}"
BASE_URL="http://127.0.0.1:${APP_PORT}"

log() { printf '\n==> %s\n' "$*"; }
ok() { printf '  [ok] %s\n' "$*"; }
fail() {
  printf '  [FAIL] %s\n' "$*" >&2
  exit 1
}

cleanup() {
  docker rm -f "$APP_CONTAINER" >/dev/null 2>&1 || true
  docker rm -f "$DB_CONTAINER" >/dev/null 2>&1 || true
  docker network rm "$NET" >/dev/null 2>&1 || true
}
trap cleanup EXIT INT TERM

case "$APP_PORT" in
  '' | *[!0-9]*) fail "REHEARSAL_APP_PORT must be a number (got: $APP_PORT)" ;;
esac
if [ "$APP_PORT" -lt 1024 ] || [ "$APP_PORT" -gt 65535 ]; then
  fail "REHEARSAL_APP_PORT must be between 1024 and 65535 (got: $APP_PORT)"
fi

command -v docker >/dev/null 2>&1 || fail 'docker is required'
command -v curl >/dev/null 2>&1 || fail 'curl is required'
docker info >/dev/null 2>&1 || fail 'the Docker daemon is not reachable'

if command -v lsof >/dev/null 2>&1 &&
  lsof -nP -iTCP:"$APP_PORT" -sTCP:LISTEN >/dev/null 2>&1; then
  fail "127.0.0.1:$APP_PORT is already in use; set REHEARSAL_APP_PORT to a free port"
fi

printf 'LOCAL ROLLBACK REHEARSAL ONLY — no production, Supabase, registry, DNS, or proxy access.\n'
printf 'The previous tag is a stand-in for the retained FastAPI image.\n'

setup_network_and_db() {
  log 'Creating the throwaway network and PostgreSQL container'
  docker network create "$NET" >/dev/null

  if ! docker image inspect "$PG_IMAGE" >/dev/null 2>&1; then
    printf '  Pulling %s (public image, not production)\n' "$PG_IMAGE"
    docker pull "$PG_IMAGE" >/dev/null
  fi

  docker run -d \
    --name "$DB_CONTAINER" \
    --network "$NET" \
    --label 'template-fastify.role=rollback-rehearsal' \
    -e "POSTGRES_DB=$DB_NAME" \
    -e "POSTGRES_USER=$DB_USER" \
    -e "POSTGRES_PASSWORD=$DB_PASSWORD" \
    "$PG_IMAGE" >/dev/null

  local attempt
  for attempt in $(seq 1 60); do
    if docker exec "$DB_CONTAINER" pg_isready -U "$DB_USER" -d "$DB_NAME" >/dev/null 2>&1; then
      ok 'PostgreSQL is ready'
      return 0
    fi
    sleep 1
  done
  docker logs "$DB_CONTAINER" >&2 || true
  fail 'PostgreSQL did not become ready'
}

run_migrations() {
  log 'Applying Drizzle migrations from the current image'
  docker run --rm \
    --network "$NET" \
    --label 'template-fastify.role=rollback-rehearsal' \
    -e NODE_ENV=production \
    -e "DATABASE_URL=$DATABASE_URL" \
    "$IMAGE:$CURRENT_TAG" node dist/db/migrate.js
  ok 'Migrations applied'
}

start_app() {
  local tag="$1"
  docker run -d \
    --name "$APP_CONTAINER" \
    --network "$NET" \
    --label 'template-fastify.role=rollback-rehearsal' \
    -p "127.0.0.1:${APP_PORT}:8000" \
    -e NODE_ENV=production \
    -e HOST=0.0.0.0 \
    -e PORT=8000 \
    -e API_PREFIX=/api/v1 \
    -e LOG_LEVEL=info \
    -e PASSWORD_RESET_TOKEN_EXPIRE_MINUTES=30 \
    -e "DATABASE_URL=$DATABASE_URL" \
    -e JWT_SECRET=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef \
    -e CORS_ORIGINS='["http://localhost:5173"]' \
    -e FRONTEND_BASE_URL=http://localhost:5173 \
    -e PROBLEMS_BASE_URL=https://api.example.com/problems \
    -e DOCS_ENABLED=true \
    -e METRICS_ENABLED=true \
    "$IMAGE:$tag" >/dev/null
  ok "Started $IMAGE:$tag on 127.0.0.1:$APP_PORT"
}

wait_for_http() {
  local url="$1"
  local label="$2"
  local attempt
  for attempt in $(seq 1 60); do
    if curl -fsS --max-time 2 "$url" >/dev/null 2>&1; then
      ok "$label responds"
      return 0
    fi
    if ! docker inspect --format '{{.State.Running}}' "$APP_CONTAINER" 2>/dev/null | grep -q true; then
      printf '  Container exited while waiting for %s\n' "$label" >&2
      docker logs "$APP_CONTAINER" >&2 || true
      fail "$label did not become healthy"
    fi
    sleep 1
  done
  printf '  Last container logs:\n' >&2
  docker logs "$APP_CONTAINER" >&2 || true
  fail "$label did not become healthy"
}

verify_endpoints() {
  local tag="$1"
  log "Verifying health surface for $tag"
  wait_for_http "$BASE_URL/api/v1/health" '/api/v1/health'

  local body
  body="$(curl -fsS --max-time 5 "$BASE_URL/api/v1/health")"
  printf '%s' "$body" | grep -q '"status":"ok"' ||
    fail "/api/v1/health returned unexpected body: $body"
  ok '/api/v1/health body is {"status":"ok"}'

  body="$(curl -fsS --max-time 5 "$BASE_URL/api/v1/ready")" ||
    fail '/api/v1/ready returned a non-2xx response'
  printf '%s' "$body" | grep -q '"database":"up"' ||
    fail "/api/v1/ready did not report the database as up: $body"
  printf '%s' "$body" | grep -q '"status":"ok"' ||
    fail "/api/v1/ready did not report status ok: $body"
  ok '/api/v1/ready reports database up'

  local code
  code="$(curl -sS --max-time 5 -o /dev/null -w '%{http_code}' "$BASE_URL/docs")"
  [ "$code" = '200' ] || fail "/docs returned HTTP $code"
  ok '/docs returns 200'

  code="$(curl -sS --max-time 5 -o /dev/null -w '%{http_code}' "$BASE_URL/metrics")"
  [ "$code" = '200' ] || fail "/metrics returned HTTP $code"
  ok '/metrics returns 200'
}

stop_app() {
  log 'Stopping the current container'
  docker stop "$APP_CONTAINER" >/dev/null
  docker rm "$APP_CONTAINER" >/dev/null
  ok 'Current container stopped and removed'
}

log "Building the current image $IMAGE:$CURRENT_TAG"
docker build --tag "$IMAGE:$CURRENT_TAG" "$ROOT"

log "Tagging the previous stand-in $IMAGE:$PREVIOUS_TAG"
docker tag "$IMAGE:$CURRENT_TAG" "$IMAGE:$PREVIOUS_TAG"
ok 'Previous stand-in tag created from the same local image bits'

setup_network_and_db
run_migrations

start_app "$CURRENT_TAG"
verify_endpoints "$CURRENT_TAG"

stop_app

start_app "$PREVIOUS_TAG"
verify_endpoints "$PREVIOUS_TAG"

log 'Rollback rehearsal passed'
printf 'Rehearsed: build current -> verify -> stop -> start previous -> verify -> teardown.\n'
printf 'Containers and the throwaway network were removed; rehearsal images were kept for reuse.\n'
printf 'REHEARSAL ONLY: %s:%s is a stand-in, not the retained FastAPI image.\n' "$IMAGE" "$PREVIOUS_TAG"
printf 'No production, Supabase, registry, DNS, or proxy system was contacted.\n'
