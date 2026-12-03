# Production cutover: FastAPI to Fastify

Operator checklist for the production cutover from the FastAPI implementation to
the Fastify service, including preflight, verification, rollback, and
post-deploy monitoring. This document complements
[cutover-runbook.md](./cutover-runbook.md), the local evidence in
[cutover-verification-report.md](./cutover-verification-report.md), and the
deployment details in [docker.md](./docker.md).

> **Scope of this ticket.** This checklist was written and rehearsed **locally
> only**. No production, Supabase, registry, DNS, or load-balancer system was
> contacted. Every step marked **[operator]** requires production credentials or
> access and was **NOT EXECUTED** while preparing this document. The local
> rollback rehearsal (`scripts/verify-cutover/rehearse-rollback.sh`) exercises
> the container swap mechanics against a local PostgreSQL database; it is a
> rehearsal, not a production rollback.

The database schema is unchanged by the port. On a database that already has the
FastAPI/Alembic tables, cutover stamps the introspected Drizzle baseline and runs
the idempotent seed. The FastAPI image can therefore be restarted against the
same database for rollback. Do not reverse migrations.

## 0. Inputs to record before touching anything

Export these in the operator shell (never commit them) and keep them in the
cutover ticket. `scripts/verify-cutover/preflight.sh` validates that they are
present and well formed without connecting to production.

| Variable                                          | Meaning                                                                             |
| ------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `FASTIFY_IMAGE`                                   | Registry/repository for the new image, e.g. `registry.example.com/template-fastify` |
| `FASTIFY_TAG`                                     | Immutable Fastify tag, e.g. the commit SHA                                          |
| `FASTIFY_DIGEST`                                  | `sha256:...` digest returned by the registry for that tag                           |
| `PREVIOUS_FASTAPI_IMAGE`                          | Registry/repository of the currently running FastAPI image                          |
| `PREVIOUS_FASTAPI_TAG`                            | The exact tag currently running, retained for rollback                              |
| `PREVIOUS_FASTAPI_DIGEST`                         | Digest currently running, retained for rollback                                     |
| `BACKUP_ARTIFACT`                                 | Backup file path, or the provider snapshot/backup reference                         |
| `BACKUP_SHA256`                                   | SHA-256 of the dump file, when the backup is a file                                 |
| `BACKUP_RESTORE_VERIFIED`                         | `true` once the backup has been restored into a scratch database                    |
| `DATABASE_URL`                                    | Production PostgreSQL URL (only used by operator commands, not preflight)           |
| `JWT_SECRET`                                      | Production secret, at least 32 characters, not the dev placeholder                  |
| `CORS_ORIGINS`                                    | JSON array or comma-separated Host/Remote browser origins                           |
| `FRONTEND_BASE_URL`                               | Frontend origin used in password-reset links                                        |
| `PROBLEMS_BASE_URL`                               | Public base URI for RFC 9457 problem `type` values                                  |
| `DOCS_ENABLED`                                    | `true` so `/docs` is reachable (the acceptance criteria require it)                 |
| `METRICS_ENABLED` / `OTEL_EXPORTER_OTLP_ENDPOINT` | At least one observability path for post-deploy monitoring                          |

## 1. Pre-cutover preflight

Run the offline input check first. It validates values and the Compose model and
never contacts production, never reads `.env`, and refuses non-loopback hosts for
its optional connectivity check.

```bash
export NODE_ENV=production
export DATABASE_URL='postgresql://...'          # recorded; not contacted by preflight
export JWT_SECRET='...'                         # >= 32 chars, not the dev placeholder
export CORS_ORIGINS='["https://app.example.com"]'
export FRONTEND_BASE_URL='https://app.example.com'
export PROBLEMS_BASE_URL='https://api.example.com/problems'
export DOCS_ENABLED=true

export FASTIFY_IMAGE='registry.example.com/template-fastify'
export FASTIFY_TAG='<commit-sha>'
export FASTIFY_DIGEST='sha256:<64-hex>'
export PREVIOUS_FASTAPI_IMAGE='registry.example.com/template-fastapi'
export PREVIOUS_FASTAPI_TAG='<currently-running-tag>'
export PREVIOUS_FASTAPI_DIGEST='sha256:<64-hex>'
export BACKUP_ARTIFACT='/secure/cutover/pre-cutover-<timestamp>.dump'
export BACKUP_SHA256='<64-hex>'
export BACKUP_RESTORE_VERIFIED=true

scripts/verify-cutover/preflight.sh
```

The optional loopback-only database check proves the recorded URL and
credentials work on a local/staging copy. It must not be pointed at production:

```bash
DATABASE_URL='postgresql://localhost:5432/template_fastify_preflight' \
  scripts/verify-cutover/preflight.sh --check-db
```

### 1.1 Database backup verified and restorable — **[operator] NOT EXECUTED**

- [ ] Pause writes or schedule a maintenance window before the dump.
- [ ] Take a consistent backup with `pg_dump --format=custom` or the provider's
      snapshot facility. Record the method and timestamp.
- [ ] Compute and record the checksum.
- [ ] Restore the backup into a scratch database and compare row counts for
      `users`, `roles`, `user_roles`, `tasks`, and `sessions`.
- [ ] Do not proceed if the restore fails or the counts are implausible.

```bash
# [operator] Consistent custom-format dump.
pg_dump "$DATABASE_URL" \
  --format=custom \
  --no-owner \
  --file="pre-cutover-$(date -u +%Y%m%dT%H%M%SZ).dump"
sha256sum pre-cutover-*.dump | tee pre-cutover.sha256

# [operator] Restore test into a scratch database.
createdb "$RESTORE_TEST_DB"
pg_restore --no-owner --dbname="$RESTORE_TEST_DB" pre-cutover-*.dump
psql "$RESTORE_TEST_DB" -Atc \
  "select (select count(*) from users) || ',' || (select count(*) from tasks);"

# Set only after the restore succeeds:
export BACKUP_RESTORE_VERIFIED=true
```

If the provider's pooler rejects `pg_dump`, use the provider's snapshot/backup
facility or the direct database connection string and record which method was
used.

### 1.2 Image tag and digest recorded — **[operator] NOT EXECUTED**

- [ ] Build from the integration commit, push an immutable tag, and record the
      digest the registry returns.
- [ ] Deploy by digest (or by an immutable tag, never `latest`).

```bash
# [operator / CI]
docker build -t "$FASTIFY_IMAGE:$FASTIFY_TAG" .
docker push "$FASTIFY_IMAGE:$FASTIFY_TAG"
docker inspect --format='{{index .RepoDigests 0}}' "$FASTIFY_IMAGE:$FASTIFY_TAG"

export FASTIFY_DIGEST="sha256:<digest-from-the-registry>"
```

### 1.3 Last FastAPI image tag retained — **[operator] NOT EXECUTED**

- [ ] Record the image, tag, and digest currently serving production.
- [ ] Confirm the tag still exists in the registry and can be pulled by the
      deployment host.
- [ ] Do not delete the FastAPI image or its Python sources until the
      verification window closes.

```bash
# [operator] Read this from the running deployment, not from memory.
docker inspect --format='{{.Config.Image}}' <running-fastapi-container>
# Record the tag and digest; keep them pullable for rollback.
```

### 1.4 Environment and secrets reviewed — **[operator] NOT EXECUTED**

- [ ] `NODE_ENV=production`, `API_PREFIX=/api/v1`, `HOST=0.0.0.0`, `PORT=8000`.
- [ ] `DATABASE_URL` uses the production database and required TLS/pooler
      parameters; URL-encoded password if needed.
- [ ] `JWT_SECRET` is a real secret (`openssl rand -hex 32`), not the development
      placeholder. Rotating it invalidates existing sessions.
- [ ] `CORS_ORIGINS` lists exactly the Host and Remote origins; no wildcard.
- [ ] `FRONTEND_BASE_URL` and `PROBLEMS_BASE_URL` are the public production
      origins.
- [ ] `ADMIN_EMAIL` and `ADMIN_PASSWORD` are set together or both unset.
- [ ] `SMTP_*` and `MAIL_FROM` are configured if password reset must deliver;
      without SMTP the endpoint still answers `202` but no mail is sent.
- [ ] `GOOGLE_CLIENT_ID` is set if Google sign-in is offered.
- [ ] `DOCS_ENABLED=true` for the `/docs` acceptance check.
- [ ] `METRICS_ENABLED=true` when Prometheus scrapes internally, and/or
      `OTEL_EXPORTER_OTLP_ENDPOINT` is set for traces.
- [ ] The production environment file is stored in the platform's secret store,
      not in the repository.

### 1.5 Database connectivity under the entrypoint — **[operator] NOT EXECUTED**

The current image's entrypoint (`src/server.ts` → `dist/server.js`) starts the
HTTP server directly. It does **not** run migrations, seed, or an advisory lock
on startup; the migration/baseline/seed jobs are one-off commands. Confirm the
one-off jobs can reach and authenticate to the production database with the same
environment the container will use:

```bash
# [operator] Job connectivity check. These jobs are idempotent.
docker run --rm --env-file /secure/cutover/production.env \
  "$FASTIFY_IMAGE:$FASTIFY_TAG" node dist/db/baseline.js
docker run --rm --env-file /secure/cutover/production.env \
  "$FASTIFY_IMAGE:$FASTIFY_TAG" node dist/db/migrate.js
```

- [ ] The jobs connect without TLS/authentication errors.
- [ ] If your platform wraps container startup in an advisory lock, confirm the
      lock key is database-scoped and that the locked process can connect before
      the first request.
- [ ] Confirm the server itself does not mutate the schema at startup.

### 1.6 Parity gates green

- [ ] Ported Vitest suite and contract conformance pass against the clone.
- [ ] Golden FastAPI vs Fastify comparison has zero unexplained differences.
- [ ] `docs/openapi.yaml` is unchanged.
- [ ] `pnpm run typecheck` and `pnpm run lint` pass.

Local evidence and reproduction commands are in
[cutover-verification-report.md](./cutover-verification-report.md).

### 1.7 SSE and rate-limit single-replica caveat

- [ ] Phase 1 runs exactly **one** Fastify replica.
- [ ] SSE fan-out is in process; another replica cannot notify streams it does
      not own.
- [ ] Auth rate limiting is an in-process sliding window and resets on restart.
- [ ] The reverse proxy disables response buffering and compression for
      `text/event-stream`, allows reads longer than the 15-second keepalive, and
      forwards the original `Origin`.
- [ ] Do not scale out until a shared pub/sub broker and rate-limit store exist.

## 2. Cutover steps — **[operator] NOT EXECUTED**

1. Announce the maintenance window and pause writes.
2. Confirm the section 1 preflight passed, the backup is verified, and the
   previous FastAPI image is pullable.
3. Run the one-off database jobs from the new image (idempotent):

   ```bash
   docker run --rm --env-file /secure/cutover/production.env \
     "$FASTIFY_IMAGE:$FASTIFY_TAG" node dist/db/baseline.js
   docker run --rm --env-file /secure/cutover/production.env \
     "$FASTIFY_IMAGE:$FASTIFY_TAG" node dist/db/migrate.js
   docker run --rm --env-file /secure/cutover/production.env \
     "$FASTIFY_IMAGE:$FASTIFY_TAG" node dist/db/seed.js
   ```

4. Verify the database state before starting the new container:

   ```sql
   -- Exactly one baseline row is expected today.
   SELECT count(*) FROM drizzle.__drizzle_migrations;

   -- Both System Roles must exist.
   SELECT id, title, status FROM roles
   WHERE id IN ('rol_admin', 'rol_member') ORDER BY id;
   ```

   If `db:baseline` reports missing application tables, stop: the target is a
   fresh database. Treat that as a new installation and run `db:migrate`, not a
   cutover.

5. Remove the FastAPI container from the load balancer or stop it, keeping the
   image and tag available.
6. Start the Fastify image:

   ```bash
   docker run -d \
     --name template-fastify \
     --restart unless-stopped \
     -p 8000:8000 \
     --env-file /secure/cutover/production.env \
     "$FASTIFY_IMAGE:$FASTIFY_TAG"
   ```

7. Confirm the container is healthy before restoring traffic:

   ```bash
   curl -fsS http://127.0.0.1:8000/api/v1/health
   curl -fsS http://127.0.0.1:8000/api/v1/ready
   ```

8. Restore traffic at the load balancer / DNS and resume writes.

## 3. Post-cutover verification — **[operator + QA] NOT EXECUTED**

Run these against the deployed service and the Host. Record the results in the
cutover ticket.

### 3.1 Operational endpoints

- [ ] `GET /api/v1/health` returns `200 {"status":"ok"}`.
- [ ] `GET /api/v1/ready` returns `200 {"status":"ok","database":"up"}` (the
      readiness route is under `API_PREFIX`, so it is not the bare `/ready`).
- [ ] `GET /docs` returns the Swagger UI when `DOCS_ENABLED=true` (and
      `/docs/json` returns the generated document).
- [ ] `GET /metrics` is reachable from the internal scraper only.

`/health`, `/ready`, and `/metrics` are operational routes outside the frozen
contract. `/health` and `/ready` are served under the configured `API_PREFIX`
(`/api/v1/health`, `/api/v1/ready`); `/docs` and `/metrics` are at the root.
Keep `/ready` and `/metrics` on the internal network.

### 3.2 Contract smoke

- [ ] `POST /api/v1/auth/login` returns `200` with `accessToken`,
      `refreshToken`, and `user`.
- [ ] `GET /api/v1/users/me` with the bearer token returns the same User.
- [ ] `GET /api/v1/tasks` returns pre-existing rows and `x-total-count`.
- [ ] `GET /api/v1/roles`, `GET /api/v1/users`, and
      `GET /api/v1/dashboard/summary` return the expected data.
- [ ] An unauthenticated request returns `401` with
      `type/title/status/detail/code/message` and code `unauthorized`.
- [ ] A CORS preflight from the Host origin succeeds and exposes
      `X-Total-Count` and `Content-Disposition`.
- [ ] `GET /api/v1/tasks/export` returns `text/csv`, attachment `tasks.csv`, the
      seven-column header, CRLF rows, and no `x-total-count`.
- [ ] `GET /api/v1/events?channel=resources%2Ftasks&access_token=...` returns
      `text/event-stream`, starts with `: connected`, and carries
      `Access-Control-Allow-Origin` for the Host origin.

### 3.3 Frontend in real-backend mode

- [ ] Load the Host with `VITE_API_URL` pointing at the Fastify base URL.
- [ ] Sign in with password auth; refresh the session.
- [ ] Open Dashboard, Tasks, Roles, and Users; make one mutation.
- [ ] Confirm the Dashboard KPI updates from the Live SSE event without a
      reload.

### 3.4 Rollback gate

- [ ] The previous FastAPI tag is still available and has been exercised (or
      rehearsed locally) before the verification window closes.

## 4. Rollback procedure — **[operator] NOT EXECUTED**

Roll back if health/readiness fails, the contract smoke fails in a
customer-impacting way, the frontend cannot authenticate or load data, or SSE
does not recover within the agreed window. Keep the Fastify container stopped
until the cause is understood.

1. Stop and remove the Fastify container:

   ```bash
   docker stop template-fastify
   docker rm template-fastify
   ```

2. Start the previous FastAPI image, tag, and digest:

   ```bash
   docker run -d \
     --name template-fastapi \
     --restart unless-stopped \
     -p 8000:8000 \
     --env-file /secure/cutover/production.env \
     "$PREVIOUS_FASTAPI_IMAGE:$PREVIOUS_FASTAPI_TAG"
   ```

   If the registry resolves by digest in your platform, use
   `"$PREVIOUS_FASTAPI_IMAGE@$PREVIOUS_FASTAPI_DIGEST"`.

3. Restore traffic at the load balancer / DNS to the FastAPI service.
4. Verify the rollback:

   ```bash
   curl -fsS http://127.0.0.1:8000/api/v1/health
   curl -fsS http://127.0.0.1:8000/api/v1/ready
   ```

   Then repeat the login, `GET /users/me`, task list, and Dashboard calls from
   section 3. Confirm the Host loads and a mutation round-trips.

5. Keep the Fastify container stopped and preserve its logs.

### Restore the database only if needed

The baseline adds only the `drizzle` migration ledger and idempotent seed rows,
which FastAPI ignores. A container swap is normally sufficient. Restore the
pre-cutover backup only if a future Fastify release introduces a real schema
change that is incompatible with FastAPI, or if data integrity is in doubt:

```bash
# [operator] Stop writers first. This replaces application data with the backup.
docker stop template-fastify template-fastapi
pg_restore --clean --if-exists --no-owner \
  --dbname="$DATABASE_URL" pre-cutover-<timestamp>.dump
# Start the previous FastAPI image and re-run the verification above.
```

Do not reverse migrations. Record whether data was restored and the exact backup
used.

### Local rollback rehearsal — executed

`scripts/verify-cutover/rehearse-rollback.sh` builds the current image, tags a
previous stand-in tag, starts the current image against a local PostgreSQL
container, verifies `/health`, `/ready`, `/docs`, and `/metrics`, swaps to the
previous tag, verifies the same endpoints, and tears the containers down. It is
a **rehearsal only**: the "previous" tag points at the same local image because
the FastAPI image is not available locally, and no production system is touched.

```bash
scripts/verify-cutover/rehearse-rollback.sh
```

## 5. Post-deploy monitoring — **[operator] NOT EXECUTED**

Watch for at least one business day, and keep the checks in the on-call
dashboard.

| Signal        | Source                               | What to watch                                                          |
| ------------- | ------------------------------------ | ---------------------------------------------------------------------- |
| Errors        | Prometheus HTTP counters, logs       | 5xx rate per route; new error codes; readiness 503s                    |
| Latency       | Prometheus histograms                | p95/p99 per route, especially login, refresh, tasks list, export       |
| SSE stream    | Prometheus SSE gauges, proxy logs    | Connection count, reconnect/churn, keepalive gaps, buffering errors    |
| Database pool | Prometheus pool gauges, `/ready`     | Saturation against `DB_POOL_MAX`, connection errors, latency           |
| Rate limits   | Prometheus rate-limit counters, logs | 429s on auth routes; unexpected spikes suggest abuse or a regression   |
| Traces        | OTLP collector / Grafana Tempo       | Error spans for PostgreSQL and outbound SMTP/Google calls              |
| Logs          | Structured JSON logs                 | Container restarts; redaction of tokens, passwords, and `access_token` |
| Containers    | Docker/platform health               | Restarts, unhealthy healthcheck, OOM                                   |

- [ ] Prometheus scrapes `/metrics` and the expected series are present.
- [ ] Traces reach the OTLP collector.
- [ ] Logs are structured JSON and redacted (no Authorization/Cookie headers,
      passwords, refresh tokens, reset tokens, or `access_token` query values).
- [ ] Alerts exist for 5xx rate, p99 latency, readiness failure, and SSE churn.
- [ ] Confirm only one Fastify replica is running.

## 6. Acceptance criteria status

| Issue #21 criterion                                                              | Local status                                                                | Production status           |
| -------------------------------------------------------------------------------- | --------------------------------------------------------------------------- | --------------------------- |
| Production database backed up; Fastify image deployed; last FastAPI tag retained | Container swap rehearsed locally; backup/restore and deploy need production | **[operator] NOT EXECUTED** |
| `/health`, `/ready`, `/docs`, and the frontend work in production                | Local container probes passed; Host real-backend smoke passed in #20        | **[operator] NOT EXECUTED** |
| Rollback exercised or rehearsed                                                  | Rehearsed locally with `rehearse-rollback.sh` (stand-in previous tag)       | **[operator] NOT EXECUTED** |
| Post-deploy monitoring covers errors, latency, and the SSE stream                | Monitoring plan and endpoints documented                                    | **[operator] NOT EXECUTED** |
