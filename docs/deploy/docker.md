# Deploying the Fastify service with Docker

The service ships as a single container that listens on port `8000` and serves
the frozen contract under `/api/v1`. It needs one PostgreSQL database and no
other backing services for phase 1. SSE fan-out and auth rate limiting are
in-process, so run a single replica.

The image is built from [Dockerfile](../../Dockerfile): a multi-stage
`node:24-bookworm-slim` build, production dependencies only, the unprivileged
`node` user, `tini` as PID 1, and a healthcheck against `GET /api/v1/health`.

## 1. Provision PostgreSQL

Create a database and a role that can create tables in its schema. Construct a
standard `postgresql://` URL:

```text
postgresql://user:password@host:5432/template_fastify
```

URL-encode special characters in the password. TLS is controlled by the URL
(`sslmode=require` or the provider's equivalent); the `pg` driver uses unnamed
prepared statements, which is compatible with common poolers.

## 2. Configure the environment

Copy [.env.example](../../.env.example) and set at least:

| Variable                         | Production guidance                                              |
| -------------------------------- | ---------------------------------------------------------------- |
| `NODE_ENV`                       | `production`                                                     |
| `HOST` / `PORT`                  | `0.0.0.0` / `8000` (the container's exposed port)                |
| `API_PREFIX`                     | Keep `/api/v1` for contract compatibility                        |
| `DATABASE_URL`                   | The production PostgreSQL URL                                    |
| `JWT_SECRET`                     | `openssl rand -hex 32`; never ship the development placeholder   |
| `CORS_ORIGINS`                   | JSON array of the Host and Remote browser origins                |
| `FRONTEND_BASE_URL`              | Frontend origin used in reset links                              |
| `PROBLEMS_BASE_URL`              | Public base URI for RFC 9457 problem `type` values               |
| `ADMIN_EMAIL` / `ADMIN_PASSWORD` | Set both or neither; used by the seed                            |
| `STARTUP_MIGRATIONS_ENABLED`     | `true` (default); migrate and seed before listening              |
| `DOCS_ENABLED`                   | `true` only if `/docs` should be publicly reachable              |
| `METRICS_ENABLED`                | `false` (default); `true` only when a scraper reaches `/metrics` |
| `OTEL_EXPORTER_OTLP_ENDPOINT`    | OTLP/HTTP collector URL; unset disables tracing                  |

`ADMIN_EMAIL` without `ADMIN_PASSWORD` (or the reverse) aborts the seed.
Without `SMTP_HOST`, the service still starts and `POST
/api/v1/auth/forgot-password` still answers `202`, but no reset email is
delivered and one startup warning is logged.

## 3. Build the image

```bash
docker build -t template-fastify:$(git rev-parse --short HEAD) .
```

Tag every deploy; keep the previous tag for rollback.

## 4. Migrations and seed

The entrypoint applies pending migrations and the idempotent seed (System Roles
plus the optional first Administrator) **before `listen()`**, under a fixed
PostgreSQL advisory lock. This is safe on a fresh database (the baseline
migration creates every table), on an already-migrated database (both steps are
no-ops), and with several containers starting at once (the lock serializes
them). A failure exits non-zero after releasing the lock and closing the pool.

The toggle is `STARTUP_MIGRATIONS_ENABLED` (default `true`). Disable it only
when an orchestrator runs the jobs out of band:

```bash
docker run --rm --env-file .env template-fastify:latest node dist/db/migrate.js
docker run --rm --env-file .env template-fastify:latest node dist/db/seed.js
```

For a database whose tables already match the baseline (for example a clone),
stamp the baseline instead of running its DDL with `node dist/db/baseline.js`.

## 5. Run the service

```bash
docker run -d \
  --name template-fastify \
  --restart unless-stopped \
  -p 8000:8000 \
  --env-file .env \
  template-fastify:latest
```

Verify:

```bash
curl -fsS http://127.0.0.1:8000/api/v1/health   # {"status":"ok"}
curl -fsS http://127.0.0.1:8000/api/v1/ready    # {"status":"ok","database":"up"}
```

`GET /api/v1/health` is liveness only; `GET /api/v1/ready` also checks the
database. Neither is part of the frozen contract. `GET /metrics` is top-level
and off by default.

## Docker Compose

For local development or a small single-host deployment:

```bash
docker compose up -d --build
```

Compose waits for PostgreSQL to be healthy; the app then migrates and seeds
itself under the advisory lock before serving traffic.

`docker-compose.yml` starts PostgreSQL (`db`) and the app (`app`) with sensible
defaults. The app is published on `APP_PORT` (default `8000`); PostgreSQL is
published on `POSTGRES_PORT` (default `5432`). Override credentials with
`POSTGRES_USER`, `POSTGRES_PASSWORD`, and `POSTGRES_DB`.

### Observability profile

```bash
METRICS_ENABLED=true OTEL_EXPORTER_OTLP_ENDPOINT=http://otel-collector:4318 \
  docker compose --profile observability up --build
```

The profile adds an OTel Collector, Prometheus, Tempo, and Grafana. Grafana is
at `:3000`, Prometheus at `:9090`, Tempo at `:3200`. The collector configuration
is in [observability/otel-collector-config.yaml](../../observability/otel-collector-config.yaml).
`/metrics` is off by default, so set `METRICS_ENABLED=true` for Prometheus to
scrape it. `/metrics` and `/api/v1/ready` are operational endpoints outside
`docs/openapi.yaml`; keep them on the internal network behind the reverse proxy.

## Reverse proxy and SSE

`GET /api/v1/events?channel=resources%2Ftasks&access_token=...` is a long-lived
`text/event-stream`. The access token travels in the query string because
`EventSource` cannot set headers; request logging redacts it.

Configure the proxy to:

- disable response buffering (`proxy_buffering off` in nginx; `X-Accel-Buffering:
no` is already sent);
- disable compression for `text/event-stream`;
- allow read timeouts longer than the 15-second keepalive interval;
- forward the original `Origin` so the CORS configuration applies.

The service also sends `Cache-Control: no-cache` and `X-Accel-Buffering: no`.

## Upgrade and rollback

1. Tag and build the new image, and record both the tag and image digest.
2. Deploy the new tag; startup applies migrations under the advisory lock
   (migrations are additive for the frozen contract). Keep the previous tag and
   digest available.
3. Wait for `/api/v1/health` and `/api/v1/ready` to pass before discarding the
   previous release.
4. Roll back by starting the previous image tag/digest. Do not reverse a
   migration unless the rollback plan explicitly includes it.

The full backup, rollback, and post-rollback verification procedure is in
[rollback.md](rollback.md).

## Scaling limits

Phase 1 is intentionally a single replica:

- SSE events are published through an in-process bus, so another replica cannot
  notify streams it does not own.
- Auth rate limiting is an in-process sliding window and resets with the
  process.

Before scaling out, add a shared pub/sub broker for SSE and a shared rate-limit
store, and make the reverse proxy load-balance SSE connections consistently.
