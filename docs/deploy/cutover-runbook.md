# Cutover and rollback runbook: FastAPI to Fastify

This runbook covers the production cutover from the FastAPI implementation to
the Fastify service, and the path back. It complements
[docker.md](./docker.md) and the local evidence in
[cutover-verification-report.md](./cutover-verification-report.md).

The database schema is unchanged by the port. The only database work at cutover
is stamping the introspected baseline and running the idempotent seed, so the
FastAPI image can be restarted against the same database for rollback.

> **Operator-only steps.** Anything marked **[operator]** needs credentials,
> network access, or the production platform. Those steps were **not** executed
> during the local verification in this repository. See
> [What was and was not verified](#what-was-and-was-not-verified).

## 1. Preconditions

- [ ] Parity gates are green on the verification branch: ported Vitest suite,
      contract conformance, and the golden request comparison.
- [ ] `docs/openapi.yaml` is unchanged.
- [ ] The current FastAPI deployment's image tag and digest are recorded.
- [ ] A maintenance window is agreed; writes are paused for the migration and
      container swap.
- [ ] The production database is reachable for backup and restore tests.
- [ ] `NODE_ENV=production`, `DATABASE_URL`, `JWT_SECRET`, `CORS_ORIGINS`,
      `FRONTEND_BASE_URL`, `PROBLEMS_BASE_URL`, and the observability variables
      are available in the production environment file.

Record the rollback image before changing anything:

```bash
# [operator] The image currently running the FastAPI service.
export FASTAPI_IMAGE=registry.example.com/template-fastapi
export PREVIOUS_FASTAPI_TAG='<record-the-current-tag>'
export PREVIOUS_FASTAPI_DIGEST='<record-the-current-digest>'

export FASTIFY_IMAGE=registry.example.com/template-fastify
export NEW_FASTIFY_TAG="$(git rev-parse --short HEAD)"
```

## 2. Database backup

**[operator]** Take a consistent backup before any migration job runs.

```bash
# Custom-format backup; preserves ownership/ACL options if needed.
pg_dump "$DATABASE_URL" \
  --format=custom \
  --no-owner \
  --file="pre-cutover-$(date -u +%Y%m%dT%H%M%SZ).dump"

sha256sum pre-cutover-*.dump | tee pre-cutover.sha256
```

If the provider's pooler rejects `pg_dump` (transaction pooling is not a dump
connection), use the provider's snapshot/backup facility or the direct database
connection string. Record which method was used.

Restore-test the backup before cutover:

```bash
# [operator] Restore into a scratch database and compare row counts.
createdb "$RESTORE_TEST_DB"
pg_restore --no-owner --dbname="$RESTORE_TEST_DB" pre-cutover-*.dump
psql "$RESTORE_TEST_DB" -c "select count(*) from users;"
psql "$RESTORE_TEST_DB" -c "select count(*) from tasks;"
```

Do not proceed if the restore fails or the counts are implausible.

## 3. Build and record the Fastify image

**[operator / CI]** Build from this commit and push an immutable tag. Prefer the
digest for deployment.

```bash
docker build -t "$FASTIFY_IMAGE:$NEW_FASTIFY_TAG" .
docker push "$FASTIFY_IMAGE:$NEW_FASTIFY_TAG"
docker inspect --format='{{index .RepoDigests 0}}' "$FASTIFY_IMAGE:$NEW_FASTIFY_TAG"
```

## 4. Apply the database baseline and seed

**[operator]** Run these one-off jobs before starting the new container. They
are safe to re-run. The server itself does not migrate or seed on startup.

```bash
# Stamp the introspected baseline WITHOUT running its DDL. The database already
# has the FastAPI/Alembic tables, so this only records the baseline.
docker run --rm --env-file .env "$FASTIFY_IMAGE:$NEW_FASTIFY_TAG" \
  node dist/db/baseline.js

# Apply any later incremental migrations. Today the baseline is the only
# migration, so this is a no-op; keep it for future releases.
docker run --rm --env-file .env "$FASTIFY_IMAGE:$NEW_FASTIFY_TAG" \
  node dist/db/migrate.js

# Idempotent System Roles and optional first Administrator.
docker run --rm --env-file .env "$FASTIFY_IMAGE:$NEW_FASTIFY_TAG" \
  node dist/db/seed.js
```

Verification SQL:

```sql
-- Exactly one baseline row is expected today.
SELECT count(*) FROM drizzle.__drizzle_migrations;

-- Both System Roles must exist.
SELECT id, title, status FROM roles
WHERE id IN ('rol_admin', 'rol_member') ORDER BY id;
```

If `db:baseline` reports missing application tables, stop: the target is a fresh
database. Run `db:migrate` instead and treat this as a new installation, not a
cutover.

## 5. Deploy Fastify

**[operator]** Stop the FastAPI container (or remove it from the load balancer),
then start the Fastify image. Keep the FastAPI image and tag available.

```bash
docker run -d \
  --name template-fastify \
  --restart unless-stopped \
  -p 8000:8000 \
  --env-file .env \
  "$FASTIFY_IMAGE:$NEW_FASTIFY_TAG"
```

Health and readiness:

```bash
curl -fsS http://127.0.0.1:8000/api/v1/health   # {"status":"ok"}
curl -fsS http://127.0.0.1:8000/ready           # {"status":"ok","database":"up"}
```

`/health` and `/ready` are outside the frozen contract. `/metrics` and `/ready`
should stay on the internal network.

## 6. Cutover verification

**[operator + QA]** Run these against the deployed Fastify service and the Host.

1. Contract smoke:
   - `POST /api/v1/auth/login` returns `200` with `accessToken`, `refreshToken`,
     and `user`.
   - `GET /api/v1/users/me` with the bearer token returns the same User.
   - `GET /api/v1/tasks` returns the pre-existing rows and `x-total-count`.
   - `GET /api/v1/roles`, `GET /api/v1/users`, and
     `GET /api/v1/dashboard/summary` return the expected data.
2. Error envelope: a request without a token returns `401` with
   `type/title/status/detail/code/message` and code `unauthorized`.
3. CORS: preflight from the Host origin succeeds and the response exposes
   `X-Total-Count` and `Content-Disposition`.
4. SSE: open
   `GET /api/v1/events?channel=resources%2Ftasks&access_token=...`; the first
   frame is `: connected`, the response is `text/event-stream`, and it carries
   `Access-Control-Allow-Origin` for the Host origin.
5. CSV: `GET /api/v1/tasks/export` returns `text/csv`, attachment
   `tasks.csv`, the seven-column header, CRLF rows, and no `x-total-count`.
6. Frontend: load the Host with `VITE_API_URL` pointing at Fastify, sign in,
   open Dashboard, Tasks, Roles, and Users, and make one mutation. Confirm the
   Dashboard KPI updates from the Live event without a reload.
7. Observability: `/ready` is healthy, Prometheus scrapes `/metrics`, traces
   reach the OTLP collector, and logs are structured JSON with redaction.

## 7. Rollback

The baseline does not change the schema, so rollback is a container swap.

1. **[operator]** Stop the Fastify container:
   ```bash
   docker stop template-fastify
   docker rm template-fastify
   ```
2. **[operator]** Start the previous FastAPI image and tag/digest:
   ```bash
   docker run -d \
     --name template-fastapi \
     --restart unless-stopped \
     -p 8000:8000 \
     --env-file .env \
     "$FASTAPI_IMAGE:$PREVIOUS_FASTAPI_TAG"
   ```
3. **[operator]** Restore traffic at the load balancer / DNS to the previous
   container or service.
4. Verify the same login, `GET /users/me`, task list, and Dashboard calls used
   in section 6. Confirm the Host loads and a mutation round-trips.
5. Keep Fastify stopped until the cause is understood.

**Do not reverse migrations.** Today's cutover changes no application DDL; the
only database additions are the `drizzle` migration ledger and the idempotent
seed rows, both of which the FastAPI service ignores. If a future Fastify
release introduces a real migration, rollback requires either a compatible down
migration or a restore of the pre-cutover backup from section 2.

Rollback is complete when the FastAPI service passes its health checks, login
works, and the Host reads and writes the same data.

## 8. Post-deploy monitoring

Watch for at least one business day:

- HTTP 5xx rate and p95/p99 latency per route.
- `POST /auth/login`, `/auth/refresh`, and `/auth/register` latency and 401/409
  rates; auth rate-limit 429s.
- Database pool saturation (`DB_POOL_MAX`) and connection errors.
- SSE connection count and reconnects; a proxy buffering or timeout regression
  shows up as churn.
- `/ready` database status and container restarts.
- Trace error spans for PostgreSQL and outbound SMTP/Google calls.
- Log redaction: no Authorization/Cookie headers, passwords, refresh tokens,
  reset tokens, or `access_token` query values.

Phase 1 is a single replica. In-process SSE fan-out and rate limiting reset on
restart and do not span replicas; do not scale out without a shared pub/sub and
rate-limit store.

## What was and was not verified

### Verified locally on this ticket

- Original Alembic schema applied to a fresh local PostgreSQL database, then
  `db:baseline` (no DDL), `db:migrate` (no-op), and `db:seed` (idempotent)
  against it. Public schema byte-for-byte unchanged; fixture rows and table
  OIDs survived.
- FastAPI vs Fastify golden requests: 67 steps, 0 unexplained differences.
- Full ported Vitest suite and contract conformance: 569 tests passed.
- `pnpm typecheck` and `pnpm lint`.
- Host in real-backend mode (`VITE_API_URL=http://127.0.0.1:8000/api/v1`):
  password auth flow, four non-live Dashboard specs, and a standalone live
  update probe (Live SSE, POST 201, KPI increment).

### Requires production credentials/access and was NOT executed

- Cloning or reading Supabase, and any remote database connection.
- Production backup, restore test, and any production data access.
- Image build/push/pull in a registry and digest recording.
- Starting or stopping production containers, DNS or load-balancer changes.
- Production SMTP delivery and real Google ID-token verification.
- Production OTLP/Prometheus/Grafana scraping and alerting.
- Multi-browser and real-user traffic validation.

See [cutover-verification-report.md](./cutover-verification-report.md) for the
commands and exact local results.
