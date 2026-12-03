# 0007 · Operating the service

> **Lesson 7 of 7** · about 12 minutes · [Course index](../README.md)

**You will learn:** how configuration, logs, metrics, traces, health checks, and
startup behave in production, and which limits are deliberate for phase 1.

**Primary source:** [ADR-0014](../../adr/0014-observability-baseline.md) and
[`docs/deploy/docker.md`](../../deploy/docker.md).

---

## Configuration: fail fast

[`src/config/index.ts`](../../../src/config/index.ts) parses the entire
environment with Zod at startup. A missing or malformed value aborts the
process with a readable list of issues. There is no "guess a default and keep
going" path.

The defaults are development-friendly. Production must override at least:

- `NODE_ENV=production`
- `DATABASE_URL`
- `JWT_SECRET` (never the dev placeholder)
- `CORS_ORIGINS`
- `PROBLEMS_BASE_URL`

It should also set `FRONTEND_BASE_URL` for reset links and, if the seed should
create the first Administrator, `ADMIN_EMAIL` + `ADMIN_PASSWORD` (both or
neither).

`.env.example` is the annotated full list. `/docs` is public unless
`DOCS_ENABLED=false`; `/metrics` is off unless `METRICS_ENABLED=true`.

## Logs: structured, correlated, redacted

The app uses pino with:

- **request ids** — inbound `x-request-id` or a generated UUID, returned on
  every response and present in logs;
- **secret redaction** — `Authorization`, cookies, passwords, refresh/reset
  tokens, `access_token`, and similar fields are replaced with `[REDACTED]`;
- **URL sanitization** — a custom `req` serializer rewrites secret query
  parameters, because pino path redaction cannot censor a substring of the URL;
- **pretty output only in development**; JSON in production; silent in tests.

See [`src/observability/logging.ts`](../../../src/observability/logging.ts) and
[`buildLoggerOptions()`](../../../src/app.ts).

The SSE endpoint puts the access token in the query string, so URL sanitization
is not cosmetic; it is the reason that token never reaches the logs.

## Metrics: opt-in and low-cardinality

`AppMetrics` ([`src/observability/metrics.ts`](../../../src/observability/metrics.ts))
records request duration by **method, registered route pattern, and status**, plus
domain metrics such as SSE connections, rate-limit rejections, and pool
saturation. It deliberately uses the route pattern (`/api/v1/tasks/:id`), never
the raw URL, to avoid unbounded label cardinality and identifier leaks.

`GET /metrics` exists only when `METRICS_ENABLED=true`. It is top-level,
outside `/api/v1`, and outside the frozen contract. Treat it and `/ready` as
internal-network endpoints.

The Compose `observability` profile adds Prometheus, Grafana, Tempo, and an OTel
Collector. Prometheus needs `METRICS_ENABLED=true`.

## Tracing: start before the app loads

`startTracing()` runs in [`src/server.ts:11`](../../../src/server.ts) **before**
`app.ts` is imported. This ordering lets auto-instrumentation patch Fastify,
`pg`, and `undici` while those modules load.

- No `OTEL_EXPORTER_OTLP_ENDPOINT` → tracing is disabled.
- With an endpoint → traces export over OTLP/HTTP.
- Sampling defaults to full in development/test and 10% in production; override
  with `OTEL_TRACES_SAMPLER_ARG`.
- The tracing plugin only reports state; it never starts a second tracer. If you
  build the app directly (as tests do) with an endpoint configured, it logs a
  warning instead of silently tracing nothing.

## Health vs readiness

| Endpoint             | Meaning                           | Depends on DB? | Contract? |
| -------------------- | --------------------------------- | -------------- | --------- |
| `GET /api/v1/health` | Process is alive                  | No             | No        |
| `GET /api/v1/ready`  | Can reach PostgreSQL (`SELECT 1`) | Yes            | No        |
| `GET /metrics`       | Prometheus scrape                 | No             | No        |

Use `/health` for load-balancer liveness and `/ready` for readiness. A database
outage should stop traffic to an instance without making the orchestrator kill
the process.

## Startup: migrate, seed, then listen

The entrypoint runs migrations and the idempotent seed **before** `listen()`,
under PostgreSQL advisory lock `72_616_471`
([`src/db/startup.ts`](../../../src/db/startup.ts)). This is safe on:

- a fresh database (the baseline creates everything);
- an already-migrated database (migrations are a no-op; seed is idempotent);
- several containers starting at once (the lock serializes them).

If startup fails, the process closes the app and pool, shuts down tracing, and
exits non-zero. It never serves on a half-initialized database. Set
`STARTUP_MIGRATIONS_ENABLED=false` only when an orchestrator runs
`dist/db/migrate.js` and `dist/db/seed.js` out of band.

## The single-replica constraint

Phase 1 assumes **one replica**. Two features are in-process:

- **SSE fan-out** — [`src/modules/events/bus.ts`](../../../src/modules/events/bus.ts)
  publishes to subscribers in this process. A second replica would not know
  about the first replica's subscribers.
- **Auth rate limiting** — [`src/plugins/auth-rate-limit.ts`](../../../src/plugins/auth-rate-limit.ts)
  keeps a sliding window in memory. A second replica would give attackers a
  second budget.

Scaling out requires shared infrastructure (a broker for SSE, a shared store for
rate limits) before it is correct. This is a product/infra change, not a
configuration tweak.

## Deployment shape

The Docker image:

- multi-stage `node:24-bookworm-slim` build, production dependencies only
  (`pnpm deploy`);
- runs as the unprivileged `node` user;
- uses `tini` as PID 1;
- healthchecks `GET /api/v1/health`.

The reverse proxy must **not buffer or compress** the SSE stream
(`proxy_buffering off`; `X-Accel-Buffering: no` is already sent). Rollback is
by previous image tag; migrations are additive and the runbook lives in
[`docs/deploy/rollback.md`](../../deploy/rollback.md).

## What breaks when assumptions change

| Change                                                     | What breaks                                | Why                              |
| ---------------------------------------------------------- | ------------------------------------------ | -------------------------------- |
| More than one replica                                      | SSE fan-out, rate limiting                 | Both are per-process             |
| Proxy buffers SSE                                          | Clients hang / miss events                 | Long-lived stream must flush     |
| `JWT_SECRET` rotated carelessly                            | Every access token invalid                 | Tokens are symmetric-signed      |
| `STARTUP_MIGRATIONS_ENABLED=false` with no out-of-band job | Schema drift / crashes                     | Nothing applies migrations       |
| `/ready` exposed publicly                                  | Information leak                           | It reveals database reachability |
| `/metrics` exposed publicly                                | Information leak                           | Operational detail is internal   |
| SMTP unset in production                                   | Reset emails dropped (one startup warning) | Deliberate: no token in logs     |

## The operational mental model

- **Config** is validated once and treated as immutable.
- **Logs** are JSON, correlated by request id, and redacted by default.
- **Metrics** are opt-in, cardinality-safe, and internal.
- **Traces** are initialized before the app loads.
- **Health** is cheap; **readiness** is truthful.
- **Startup** is idempotent and serialized; **failure** is fatal.
- **One replica** is a correctness constraint, not a cost preference.

---

**Primary source:** [ADR-0014](../../adr/0014-observability-baseline.md) and
[`docs/deploy/docker.md`](../../deploy/docker.md);

**Previous:** [0006 · The frozen contract and its tests](0006-the-frozen-contract-and-tests.md) ·
**Course index** → [back to the start](../README.md)

> **Ask your teacher.** If you want, I can walk through a production failure
> scenario (database down, proxy buffering, second replica) and trace exactly
> which signal reveals it.
