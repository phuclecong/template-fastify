# Template Fastify

[Understanding this repository](./docs/understanding-this-repository/README.md)

A contract-first dashboard API implemented in TypeScript with **Fastify 5** and
**Drizzle ORM** over PostgreSQL. The handwritten OpenAPI contract in
[docs/openapi.yaml](docs/openapi.yaml) is the single source of truth for API
consumers; every contract path, method, `operationId`, status code, response
header, and SSE frame is preserved under `/api/v1`.

- **Port:** `8000` by default (`PORT`).
- **API base:** `/api/v1` by default (`API_PREFIX`).
- **Generated developer docs:** `/docs` and `/docs/json` (generated from route
  schemas; the checked-in contract remains authoritative).
- **Operational endpoints:** `GET /api/v1/health` (liveness) and
  `GET /api/v1/ready` (database readiness) are outside the contract, as is the
  top-level `GET /metrics`. Keep readiness and metrics internal; `/health` is
  safe to expose to a load balancer.

## Features

- **Auth** — registration, email/password login, Google sign-in with server-side
  ID-token verification, stateful rotating refresh-token sessions, logout,
  password change, and emailed password reset.
- **Users** — self-service profile read/update, a paginated directory,
  Administrator-managed Role sets, and soft delete.
- **Roles** — a configurable catalogue with two protected System Roles
  (Administrator, Member), filtering/sorting/pagination, and Administrator-only
  bulk edit/delete.
- **Tasks** — a shared board with ownership rules, a `todo → in-progress → done`
  status machine (plus `blocked`), filtering/sorting/pagination, bulk update, and
  CSV import/export.
- **Dashboard** — workspace-wide task totals, distributions, and busiest
  assignees.
- **Cross-cutting** — RFC 9457 problem details with stable error codes,
  in-process auth rate limiting, an in-process SSE invalidation stream, soft
  delete, audit columns, structured logs, Prometheus metrics, and OTLP traces.

Domain vocabulary lives in [GLOSSARY.md](GLOSSARY.md), behavior in
[docs/feature/spec.md](docs/feature/spec.md), and decisions in
[docs/adr/](docs/adr/).

## Requirements

- **Node.js 24+** (`engines: >=24`; the container image uses `node:24-bookworm-slim`).
- **pnpm 11.10.0** (`corepack enable` uses the version pinned in `package.json`).
- **PostgreSQL** for development, tests, and production. There is no SQLite path.

## Setup

```bash
corepack enable
pnpm install
cp .env.example .env # adjust DATABASE_URL and secrets
docker compose up -d db # local PostgreSQL on :5432
```

Run the development server with watch mode:

```bash
pnpm dev
```

Before listening, the entrypoint applies pending migrations and the idempotent
seed (the two System Roles and, when `ADMIN_EMAIL`/`ADMIN_PASSWORD` are set, the
first Administrator) under a PostgreSQL advisory lock. A fresh database is
therefore ready after the first start. To run those jobs manually instead, use
`pnpm db:migrate` and `pnpm db:seed`, or set `STARTUP_MIGRATIONS_ENABLED=false`.

The server listens on `http://0.0.0.0:8000` and serves the API at
`http://localhost:8000/api/v1`. Check liveness at
`GET /api/v1/health`; open `http://localhost:8000/docs` for the generated
Swagger UI.

### Build and run the compiled service

```bash
pnpm build
pnpm start # node dist/server.js
```

The compiled server also migrates and seeds on startup (under the advisory
lock) before it accepts traffic. Set `STARTUP_MIGRATIONS_ENABLED=false` when an
orchestrator runs those jobs out of band.

## Scripts

| Script                              | Purpose                                                    |
| ----------------------------------- | ---------------------------------------------------------- |
| `pnpm dev`                          | Run `src/server.ts` with watch mode                        |
| `pnpm build`                        | Compile TypeScript to `dist/`                              |
| `pnpm start`                        | Run the compiled server                                    |
| `pnpm test`                         | Run the full Vitest suite                                  |
| `pnpm typecheck`                    | `tsc --noEmit`                                             |
| `pnpm lint`                         | ESLint                                                     |
| `pnpm format` / `pnpm format:check` | Prettier                                                   |
| `pnpm db:generate`                  | Generate a Drizzle migration from the schema               |
| `pnpm db:migrate`                   | Apply pending Drizzle migrations                           |
| `pnpm db:baseline`                  | Stamp the baseline migration for an existing database      |
| `pnpm db:seed`                      | Idempotently seed System Roles and the first Administrator |
| `pnpm openapi:types`                | Regenerate `src/contract/openapi.ts` from the contract     |

## Test, lint, and typecheck

Tests use a real PostgreSQL database and real migrations. One schema per Vitest
worker is created and dropped automatically.

```bash
TEST_DATABASE_URL=postgresql://localhost:5432/template_fastify_test pnpm test
pnpm typecheck
pnpm lint
```

The suite includes:

- domain integration tests under `tests/integration/`;
- contract operation coverage (`tests/contract/operations.test.ts`), which
  requires the unimplemented-operations allowlist to stay empty and checks every
  path, method, and `operationId`;
- contract success-response conformance
  (`tests/contract/success-responses.test.ts`), which drives all 30 contract
  operations through the HTTP boundary and validates each declared success
  response (JSON schema, CSV/SSE media types, and empty 202/204 bodies);
- generated-document coverage, which asserts `/docs/json` contains all 30
  contract paths with their `operationId`s.

## Environment variables

All values are validated by `src/config/index.ts` at startup; invalid values
abort the process. [.env.example](.env.example) is the complete annotated list.
The most important variables:

| Variable                                                   | Default                            | Purpose                                                                                     |
| ---------------------------------------------------------- | ---------------------------------- | ------------------------------------------------------------------------------------------- |
| `NODE_ENV`                                                 | `development`                      | `production` enables production log/sampling defaults                                       |
| `HOST`                                                     | `0.0.0.0`                          | Listen address                                                                              |
| `PORT`                                                     | `8000`                             | Listen port                                                                                 |
| `API_PREFIX`                                               | `/api/v1`                          | Prefix for every contract route                                                             |
| `LOG_LEVEL`                                                | `info`                             | pino level (`silent` disables logs)                                                         |
| `DATABASE_URL`                                             | local Compose URL                  | PostgreSQL connection string                                                                |
| `DB_POOL_MAX`                                              | `10`                               | Maximum PostgreSQL pool size                                                                |
| `DB_SCHEMA`                                                | unset                              | Optional schema for all queries/migrations (tests set it)                                   |
| `CORS_ORIGINS`                                             | local Vite origins                 | JSON array or comma-separated browser origins                                               |
| `JWT_SECRET`                                               | dev placeholder                    | HMAC secret for access tokens — set in production                                           |
| `ACCESS_TOKEN_EXPIRE_MINUTES`                              | `15`                               | Access-token lifetime                                                                       |
| `REFRESH_TOKEN_EXPIRE_DAYS`                                | `30`                               | Refresh-session lifetime                                                                    |
| `GOOGLE_CLIENT_ID`                                         | unset                              | Public OAuth client ID for Google sign-in; unset makes `/auth/google` a configuration error |
| `GOOGLE_JWKS_URL`                                          | Google JWKS                        | Certificate endpoint used to verify ID-token signatures                                     |
| `GOOGLE_CLOCK_SKEW_SECONDS`                                | `60`                               | Tolerated clock skew for `exp`/`iat`                                                        |
| `PASSWORD_RESET_TOKEN_EXPIRE_MINUTES`                      | `30`                               | Reset-token lifetime                                                                        |
| `FRONTEND_BASE_URL`                                        | `http://localhost:5173`            | Base URL used to build the emailed reset link                                               |
| `PROBLEMS_BASE_URL`                                        | `https://api.example.com/problems` | Base URI for RFC 9457 problem `type` values                                                 |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_USERNAME`, `SMTP_PASSWORD` | unset / `587`                      | SMTP delivery for reset emails                                                              |
| `SMTP_STARTTLS`, `SMTP_USE_TLS`                            | `true` / `false`                   | STARTTLS (587) or implicit TLS (465)                                                        |
| `MAIL_FROM`                                                | `no-reply@example.com`             | From address for reset emails                                                               |
| `AUTH_RATE_LIMIT_MAX_ATTEMPTS`                             | `5`                                | Per-IP, per-endpoint attempts on auth routes                                                |
| `AUTH_RATE_LIMIT_WINDOW_SECONDS`                           | `60`                               | Sliding window for the auth rate limiter                                                    |
| `ADMIN_NAME`, `ADMIN_EMAIL`, `ADMIN_PASSWORD`              | `Admin` / unset                    | Seed the first Administrator; set email and password together                               |
| `STARTUP_MIGRATIONS_ENABLED`                               | `true`                             | Migrate and seed under an advisory lock before the entrypoint listens                       |
| `DOCS_ENABLED`                                             | `true`                             | Serve `/docs` and `/docs/json`                                                              |
| `METRICS_ENABLED`                                          | `false`                            | Serve the internal `/metrics` endpoint                                                      |
| `OTEL_EXPORTER_OTLP_ENDPOINT`                              | unset                              | OTLP/HTTP trace export endpoint; unset disables tracing                                     |
| `OTEL_TRACES_SAMPLER_ARG`                                  | unset                              | Root trace sampling ratio (e.g. `0.1`)                                                      |

Without `SMTP_HOST`, development logs the reset link and production answers
`202` while dropping the message (a single startup warning is logged), so the
endpoint never writes a reset token to production logs.

## Database and migrations

The Drizzle schema is an exact mirror of the final legacy schema and is applied
as a single baseline migration, `src/db/migrations/0000_baseline.sql`. The
previous migration history is intentionally not ported.

```bash
pnpm db:migrate  # apply pending migrations
pnpm db:seed     # idempotent System Roles + first Administrator
pnpm db:generate # create a new migration after editing src/db/schema
```

To adopt an existing database whose tables already match the baseline (for
example a Supabase clone), stamp the baseline without running its DDL:

```bash
DATABASE_URL=postgresql://... pnpm db:baseline
```

`db:baseline` refuses to run unless every application table is already present,
so it cannot half-initialize an empty database.

## Docker and deployment

Build and run the production image:

```bash
docker build -t template-fastify .
```

Start the service; the entrypoint migrates and seeds under the advisory lock
before it listens:

```bash
docker run -p 8000:8000 --env-file .env template-fastify
```

For local development, Docker Compose starts PostgreSQL, waits for it to be
healthy, and the app initializes itself:

```bash
docker compose up -d --build
```

To run the jobs explicitly instead, set `STARTUP_MIGRATIONS_ENABLED=false` and
use `node dist/db/migrate.js` / `node dist/db/seed.js` as one-off commands.

The image is built with `pnpm deploy` (production dependencies only), runs as
the unprivileged `node` user, uses `tini` as PID 1, and healthchecks
`GET /api/v1/health`.

Deployment guidance — reverse-proxy SSE settings, migrations, rollback, and the
single-replica constraints — is in [docs/deploy/docker.md](docs/deploy/docker.md).

### Observability profile

The service emits structured pino logs (with `Authorization`, cookies,
`access_token`, passwords, and reset tokens redacted), Prometheus metrics at
`/metrics` when `METRICS_ENABLED=true`, and OpenTelemetry traces over OTLP when
`OTEL_EXPORTER_OTLP_ENDPOINT` is set. `GET /api/v1/ready` checks database
connectivity. The readiness and metrics endpoints are operational and outside
the frozen contract.

A Compose profile adds an OTel Collector, Prometheus, Tempo, and Grafana.
Prometheus needs the internal metrics endpoint, so enable it explicitly (the
default is off):

```bash
METRICS_ENABLED=true docker compose --profile observability up --build
# Grafana:    http://localhost:3000
# Prometheus: http://localhost:9090
# Tempo:      http://localhost:3200
```

Phase 1 is a single replica: SSE fan-out and auth rate limiting are in-process.
Use one replica, or add a shared broker and shared rate-limit store before
scaling out. See ADR-0014 for the observability decisions.

## Contract and documentation

The handwritten contract is authoritative; the generated Swagger document is a
developer convenience and is deliberately not diffed against it.

- [Migration plan: FastAPI → Fastify + Drizzle](docs/feature/migration-fastify.md)
- [ADR-0011: Port behind the frozen contract](docs/adr/0011-fastify-drizzle-port-with-frozen-contract.md)
- [ADR-0012: Contract-first conformance without document equality](docs/adr/0012-contract-first-conformance-without-spec-equality.md)
- [ADR-0013: Direct API BFF for the micro-frontend](docs/adr/0013-direct-api-bff-for-micro-frontend.md)
- [ADR-0014: Observability baseline](docs/adr/0014-observability-baseline.md)
- [Deployment: Docker](docs/deploy/docker.md)
- [Rollback and cutover runbook](docs/deploy/rollback.md)
- [Domain glossary](GLOSSARY.md)
