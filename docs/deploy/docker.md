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

| Variable                         | Production guidance                                            |
| -------------------------------- | -------------------------------------------------------------- |
| `NODE_ENV`                       | `production`                                                   |
| `HOST` / `PORT`                  | `0.0.0.0` / `8000` (the container's exposed port)              |
| `API_PREFIX`                     | Keep `/api/v1` for contract compatibility                      |
| `DATABASE_URL`                   | The production PostgreSQL URL                                  |
| `JWT_SECRET`                     | `openssl rand -hex 32`; never ship the development placeholder |
| `CORS_ORIGINS`                   | JSON array of the Host and Remote browser origins              |
| `FRONTEND_BASE_URL`              | Frontend origin used in reset links                            |
| `PROBLEMS_BASE_URL`              | Public base URI for RFC 9457 problem `type` values             |
| `ADMIN_EMAIL` / `ADMIN_PASSWORD` | Set both or neither; used by the seed                          |
| `DOCS_ENABLED`                   | `true` only if `/docs` should be publicly reachable            |
| `METRICS_ENABLED`                | `true` only when a scraper reaches `/metrics` internally       |
| `OTEL_EXPORTER_OTLP_ENDPOINT`    | OTLP/HTTP collector URL; unset disables tracing                |

`ADMIN_EMAIL` without `ADMIN_PASSWORD` (or the reverse) aborts the seed.
Without `SMTP_HOST`, the service still starts and `POST
/api/v1/auth/forgot-password` still answers `202`, but no reset email is
delivered and one startup warning is logged.

## 3. Build the image

```bash
docker build -t template-fastify:$(git rev-parse --short HEAD) .
```

Tag every deploy; keep the previous tag for rollback.

## 4. Apply migrations and seed

The server does **not** migrate or seed on startup. Run the one-off jobs
against the target database before starting the new image:

```bash
docker run --rm --env-file .env template-fastify:latest node dist/db/migrate.js
docker run --rm --env-file .env template-fastify:latest node dist/db/seed.js
```

Both jobs are idempotent and safe to re-run. For a database whose tables already
match the baseline (for example a cloned Supabase database), stamp the baseline
instead of running its DDL:

```bash
docker run --rm --env-file .env template-fastify:latest node dist/db/baseline.js
```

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
curl -fsS http://127.0.0.1:8000/ready            # {"status":"ok","database":"up"}
```

## Docker Compose

For local development or a small single-host deployment:

```bash
docker compose up -d db
docker compose run --rm app node dist/db/migrate.js
docker compose run --rm app node dist/db/seed.js
docker compose up -d --build app
```

`docker-compose.yml` starts PostgreSQL (`db`) and the app (`app`) with sensible
defaults. The app is published on `APP_PORT` (default `8000`); PostgreSQL is
published on `POSTGRES_PORT` (default `5432`). Override credentials with
`POSTGRES_USER`, `POSTGRES_PASSWORD`, and `POSTGRES_DB`.

### Observability profile

```bash
OTEL_EXPORTER_OTLP_ENDPOINT=http://otel-collector:4318 \
  docker compose --profile observability up --build
```

The profile adds an OTel Collector, Prometheus, Tempo, and Grafana. Grafana is
at `:3000`, Prometheus at `:9090`, Tempo at `:3200`. The collector configuration
is in [observability/otel-collector-config.yaml](../../observability/otel-collector-config.yaml).
`/metrics` and `/ready` are operational endpoints outside `docs/openapi.yaml`;
keep them on the internal network behind the reverse proxy.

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

1. Tag and build the new image.
2. Run `dist/db/migrate.js` from the new image (migrations are additive for the
   frozen contract).
3. Deploy the new tag; keep the previous tag running until health and readiness
   pass.
4. Roll back by starting the previous image tag. Do not reverse a migration
   unless the rollback plan explicitly includes it.

## Scaling limits

Phase 1 is intentionally a single replica:

- SSE events are published through an in-process bus, so another replica cannot
  notify streams it does not own.
- Auth rate limiting is an in-process sliding window and resets with the
  process.

Before scaling out, add a shared pub/sub broker for SSE and a shared rate-limit
store, and make the reverse proxy load-balance SSE connections consistently.
