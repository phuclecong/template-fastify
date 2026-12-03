# Rollback and cutover runbook

This runbook covers a production release of the Fastify service: taking a
recoverable backup, promoting a new image, rolling back to the previous image,
and verifying the rollback. It assumes the deployment described in
[docker.md](docker.md): one PostgreSQL database, one application container, and
a reverse proxy in front of it.

Keep every command environment-specific (`DATABASE_URL`, `--env-file`, network
and volume names). Never run a restore against a database that is still serving
traffic.

## 1. Release identifiers

Before promoting an image, record both the human tag and the immutable digest.
The digest is what rollback pins; tags can be moved.

```bash
docker build -t template-fastify:<release> .
docker image inspect template-fastify:<release> --format '{{index .RepoDigests 0}}'
docker tag template-fastify:<release> template-fastify:previous   # from the running release
```

Record in the release ticket:

| Item                       | Example                                              |
| -------------------------- | ---------------------------------------------------- |
| New release tag and digest | `template-fastify:2026-12-03`, `sha256:…`            |
| Previous tag and digest    | `template-fastify:2026-11-26`, `sha256:…`            |
| Database backup file       | `template_fastify-2026-12-03.dump`                   |
| Backup start/finish times  | UTC timestamps                                       |
| Verification window end    | UTC timestamp after which the previous tag is pruned |

Do not remove the previous image until the verification window has closed.

## 2. Back up production

Take a logical backup with `pg_dump` in custom format. It preserves schema,
data, ownership-independent objects, and can be selectively restored.

```bash
export DATABASE_URL='postgresql://user:password@host:5432/template_fastify'
pg_dump "$DATABASE_URL" \
  --format=custom \
  --no-owner \
  --file="template_fastify-$(date -u +%Y%m%dT%H%M%SZ).dump"
```

Verify the dump is readable and restorable **before** deploying. Restore it
into a scratch database, never production:

```bash
createdb template_fastify_restore_check
pg_restore --no-owner --dbname template_fastify_restore_check template_fastify-*.dump
psql template_fastify_restore_check -c "SELECT count(*) FROM users;"
dropdb template_fastify_restore_check
```

If your provider offers point-in-time recovery, confirm the recovery window
covers the deploy before proceeding.

## 3. Deploy a new release

```bash
docker pull registry.example.com/template-fastify:<new-tag>
docker run -d \
  --name template-fastify-new \
  --restart unless-stopped \
  -p 8001:8000 \
  --env-file /etc/template-fastify/production.env \
  registry.example.com/template-fastify:<new-tag>
```

The entrypoint applies pending migrations and the idempotent seed under the
PostgreSQL advisory lock before it listens. Watch the logs for:

```text
startup: acquired advisory lock
startup: migrations applied
startup: seed complete
server listening
```

If startup fails it exits non-zero, having released the lock; the previous
container keeps serving on the old port.

Verify the new container on the staging port before switching the proxy:

```bash
curl -fsS http://127.0.0.1:8001/api/v1/health   # {"status":"ok"}
curl -fsS http://127.0.0.1:8001/api/v1/ready    # {"status":"ok","database":"up"}
curl -fsS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8001/docs
```

Promote it by stopping the old container and recreating it with the new image
on the production port, or by switching the reverse proxy upstream. Keep the
old container stopped but not removed until verification completes.

## 4. Roll back

Roll back when health/readiness fails, the error rate or latency regresses, or
a contract-visible defect is found.

### 4.1 Application-only rollback (preferred)

This is correct when the schema change is additive (the frozen-contract
migrations are) and the previous image can read the new schema.

```bash
# Stop the failing release but keep it for post-mortem.
docker stop template-fastify
docker rename template-fastify template-fastify-failed

# Start the previous image by tag, or by digest for an exact pin.
docker run -d \
  --name template-fastify \
  --restart unless-stopped \
  -p 8000:8000 \
  --env-file /etc/template-fastify/production.env \
  registry.example.com/template-fastify:<previous-tag>

# Equivalent digest pin:
# registry.example.com/template-fastify@sha256:<previous-digest>
```

### 4.2 Database restore rollback

Use this only when the new release wrote incompatible data or the schema change
is not backward compatible. Stop the application first so no writes are lost.

```bash
docker stop template-fastify

# Recreate an empty database (or use a provider restore/point-in-time flow).
dropdb --if-exists template_fastify
createdb template_fastify

pg_restore \
  --no-owner \
  --dbname 'postgresql://user:password@host:5432/template_fastify' \
  template_fastify-<timestamp>.dump

docker run -d \
  --name template-fastify \
  --restart unless-stopped \
  -p 8000:8000 \
  --env-file /etc/template-fastify/production.env \
  registry.example.com/template-fastify:<previous-tag>
```

Every user/session/task written after the backup is lost. Announce this
explicitly; it is the last resort.

## 5. Post-rollback verification

Run these against the public origin once the previous image is serving:

```bash
BASE=https://api.example.com
curl -fsS "$BASE/api/v1/health"   # {"status":"ok"}
curl -fsS "$BASE/api/v1/ready"    # {"status":"ok","database":"up"}
curl -fsS -o /dev/null -w 'docs:%{http_code}\n' "$BASE/docs"
```

Then check, in order:

1. `GET /api/v1/ready` returns 200 (the pool reconnects after a restore).
2. Log in with a known account and read `GET /api/v1/users/me`.
3. Load the Host and each Remote in a browser; confirm the dashboard and task
   list render and a task mutation round-trips.
4. Open the SSE stream and confirm a task mutation produces an invalidation
   event (`GET /api/v1/events?channel=resources%2Ftasks&access_token=...`).
5. Compare `x-request-id` in the response with the structured log line.
6. If `METRICS_ENABLED=true`, scrape `/metrics` and confirm HTTP, database
   pool, SSE, and rate-limit series are present.

Record the result of each check and the commit/tag now running.

## 6. Monitoring during the verification window

Keep the release under observation for at least the agreed window (for example
30 minutes) before pruning the previous image:

- **Errors**: structured logs (`level >= error`), 5xx rate, and the
  `http_request_errors_total` metric.
- **Latency**: `http_request_duration_seconds` p95/p99 versus the previous
  release.
- **Database**: pool saturation (`db_pool_connections{state="waiting"}`),
  connection errors, and migration/startup log lines.
- **Streams and limits**: `sse_active_connections` and
  `rate_limit_rejections_total`.
- **Readiness**: alerts on `GET /api/v1/ready` returning 503.

After the window passes, delete the stopped failed container, prune the old
image tag, and close the release ticket with the verification evidence.
