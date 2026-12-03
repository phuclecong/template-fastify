# Migration plan: FastAPI → Fastify + Drizzle

This plan executes the decisions in ADR-0011 through ADR-0014. It is the local
working plan; it can be published as a GitHub issue through the repo's issue
tracker once the phase boundaries are agreed. Nothing here changes
`docs/openapi.yaml`: the contract is frozen, and contract-conformance tests gate
every phase.

## Settled decisions

| Area             | Decision                                                                                     |
| ---------------- | -------------------------------------------------------------------------------------------- |
| Deliverable      | In-place TypeScript Fastify 5 service; Python deleted after parity.                          |
| Topology         | One deployable, modular monolith (`auth`, `users`, `roles`, `tasks`, `dashboard`, `events`). |
| Runtime          | TypeScript strict, ESM, Node 24 LTS, pnpm, single package.                                   |
| Database         | PostgreSQL everywhere: Docker Compose for dev, dedicated database for tests.                 |
| ORM / migrations | Drizzle ORM + `drizzle-kit`; introspected baseline; no Alembic history port.                 |
| Data             | Preserve the existing Supabase data in place; schema is an exact mirror.                     |
| Contract         | `docs/openapi.yaml` frozen; additive changes only; contract-first conformance.               |
| Validation       | Zod v4 route schemas; `drizzle-zod` only for internal persistence-shaped inputs.             |
| Auth             | JWT access + stateful rotating refresh sessions; Argon2id; bearer tokens, no cookies.        |
| BFF              | The API is the BFF; Host and Remotes call it directly; no new endpoints.                     |
| Docs             | Dynamic `@fastify/swagger` from Zod at `/docs`; contract is the CI authority.                |
| Deployment       | Docker on a long-running host; single replica for phase 1.                                   |
| Observability    | pino + Prometheus + OpenTelemetry; internal `/metrics` and `GET /api/v1/ready`.              |
| Cutover          | Big-bang after parity, with a database clone and a rollback image tag.                       |
| Tooling          | ESLint 9 + Prettier, Vitest, `pg` + `drizzle-orm/node-postgres`, port 8000.                  |

## Target layout

```text
src/
  server.ts                 # entrypoint: config, advisory-locked migrate/seed, listen
  app.ts                    # buildApp() factory used by tests and server
  config/                   # Zod-validated environment
  db/
    client.ts               # pg Pool + drizzle
    schema/                 # users, sessions, roles, user_roles, tasks, password_reset_tokens
    migrations/             # drizzle SQL + meta
    baseline.ts             # mark the introspected baseline applied without DDL
    seed.ts                 # idempotent System Roles + first Administrator
  plugins/                  # cors, jwt, rate-limit, swagger, error-handler, request-id, metrics, tracing
  modules/
    auth/                   # register, login, google, refresh, logout, forgot/reset
    users/                  # me, list, delete, role-set replacement
    roles/                  # CRUD, bulk update, bulk delete
    tasks/                  # CRUD, list, bulk, import, export
    dashboard/              # summary aggregates
    events/                 # in-process SSE bus
    password/               # change password
    health/                 # health, ready
  lib/                      # audit, time, csv, google, mailer, security, text, errors
tests/
  integration/              # domain-organized behavior tests
  contract/                 # operation coverage + response conformance
  support/                  # app factory, database, fixtures, auth helpers
```

## Phases and gates

Each phase ends with: `pnpm typecheck`, `pnpm lint`, the phase's integration
tests, and the contract suite. The contract coverage test starts with a
shrinking allowlist of unimplemented operations; the allowlist must be empty in
phase 6.

### Phase 0 — Foundations

- Scaffold the package, TS config, ESLint/Prettier, Vitest, Docker Compose
  (`app` + `db`, optional `observability` profile), and `.env.example`.
- `buildApp()` factory, Zod config, pino, request ids, CORS, JWT plugin, global
  error handler mapping Zod issues to the RFC 9457 envelope (`422
validation_error`), and body size limits.
- Drizzle client, introspected schema, `db:baseline`, `db:migrate`, `db:seed`
  scripts, and an entrypoint that acquires a fixed PostgreSQL advisory lock,
  runs migrations and the idempotent seed before `listen()`, then releases the
  lock. `STARTUP_MIGRATIONS_ENABLED` (default `true`) opts out; `buildApp()`
  never runs the startup routine.
- Contract harness: parse `docs/openapi.yaml`, `openapi-typescript` types,
  operation-coverage test with allowlist, `openapi-response-validator` helper.
- `GET /api/v1/health` and `GET /api/v1/ready`. Both are operational routes
  outside the frozen contract; `/health` is liveness only.
- **Gate**: infrastructure tests pass; the coverage allowlist lists all 30
  contract operations; a seeded admin can be created and read directly from the
  DB.

### Phase 1 — Auth, sessions, profile, password

- Models and schemas for Users, Sessions, Password reset tokens, Roles,
  `user_roles`.
- `POST /auth/register`, `/auth/login`, `/auth/google`, `/auth/refresh`,
  `/auth/logout`, `/auth/forgot-password`, `/auth/reset-password`.
- JWT access tokens carrying the session id, refresh-token rotation with reuse
  detection, password-version invalidation, Argon2id hashing, Google ID-token
  verification, SMTP delivery with the dev/prod fallback behavior.
- `GET/PATCH /users/me`, `PUT /password`.
- Idempotent seeding of System Roles and the first Administrator.
- **Gate**: ported `auth`, `password`, and profile tests; contract responses for
  the implemented operations; allowlist shrinks accordingly.

### Phase 2 — Users, Roles, authorization

- `GET /users`, `DELETE /users/{id}`, `PUT /users/{id}/roles`, last-Administrator
  guard, self-delete guard, session revocation and task unassignment on delete.
- Roles CRUD, list/read filters and sorting, System Role protection, bulk update
  and bulk delete with per-id failures.
- Authorization helpers (authenticated, Administrator, task ownership) and
  soft-delete-aware queries.
- **Gate**: ported `users`, `user_roles`, `roles` tests; contract responses.

### Phase 3 — Tasks, dashboard, SSE

- Task create/read/update/delete, PATCH null semantics, status machine,
  `previousStatus`, ownership rules, audit fields.
- Task list: `q`, repeated status/priority/assignee filters, due-date bounds,
  `_start`/`_end`, `_sort`/`_order` with enum order and id tie-break,
  `x-total-count`.
- Bulk update with per-id failures.
- Dashboard summary: totals, open/overdue/completion rate, zero-filled
  distributions, busiest assignees plus Unassigned.
- SSE `/events`: `channel`, `access_token` query, `text/event-stream`, keepalive
  comments, in-process bus; `live` invalidation events on task mutations.
- **Gate**: ported `tasks`, `task_list`, `task_mutation`, `task_bulk`,
  `task_audit`, `dashboard`, `events` tests; contract responses.

### Phase 4 — CSV import and export

- `GET /tasks/export`: same filters/sort as the list, all matching live rows,
  streamed CSV, exact headers, RFC 4180 quoting, CRLF, no BOM, header-only when
  empty.
- `POST /tasks/import`: parsed rows, dry run/apply sharing one classification,
  stable reason tokens, empty-vs-absent cell semantics, status bypass with
  `previousStatus` derivation, 5 MB / 5,000-row limits, one transaction, audit
  and live events after commit.
- **Gate**: ported `task_import`, `task_export` tests including the round trip;
  contract responses; export headers and streaming assertions.

### Phase 5 — Observability and production hardening

- pino redaction (Authorization/Cookie, `access_token`, passwords, reset
  tokens); Prometheus metrics (HTTP, DB pool, SSE, rate limits); OTel tracing
  with OTLP export; `GET /api/v1/ready`.
- Auth rate limiting parity on login/register/refresh/reset; `@fastify/helmet`
  and compression disabled for SSE.
- Generated Swagger UI at `/docs` (env-gated in production); `/docs/json`.
- Multi-stage `node:24-bookworm-slim` image, `pnpm deploy`, non-root, `tini`,
  healthcheck, graceful shutdown.
- **Gate**: container smoke test (health, ready, metrics, docs), full suite,
  observability profile starts.

### Phase 6 — Cutover and cleanup

- Clone the Supabase database; run `db:baseline`, `db:migrate`, `db:seed`
  against the clone; verify no schema drift.
- Run the full ported suite and contract conformance against the clone; run the
  Host in real-backend mode (`VITE_API_URL=http://127.0.0.1:8000/api/v1`) and
  exercise the Playwright smoke/e2e paths, including live Dashboard updates.
- Compare a golden request set (status, headers, body) between the FastAPI and
  Fastify implementations for critical endpoints.
- Back up production, deploy the Fastify image, keep the previous Fastify image
  tag and digest for rollback, verify `/api/v1/health`, `/api/v1/ready`, `/docs`,
  and the frontend. See `docs/deploy/rollback.md`.
- After the verification window, delete the Python implementation and update
  README, deployment docs, and the issue-tracker repository name in
  `AGENTS.md`.
- **Gate**: empty contract allowlist; all ported tests green against the clone;
  frontend works unchanged; rollback path exercised.

Known external limitation: the frontend's Playwright live specs fetch a relative
URL, so they run only through the frontend's own dev proxy, not against a
separate API origin. That is a frontend test-harness constraint, not API
behavior; live board verification is done through the Host or manually.

## Contract conformance strategy

1. `tests/contract/operations.test.ts` parses `docs/openapi.yaml` and compares
   every path/method/`operationId` with Fastify's route table. A checked-in
   allowlist records operations not yet ported; each phase shrinks it, and phase
   6 requires it to be empty.
2. `tests/contract/responses.test.ts` drives the app through `app.inject()` and
   validates each response body against the contract schema using
   `openapi-response-validator` (spec dereferenced with
   `@apidevtools/swagger-parser`). Header assertions are explicit:
   `x-total-count`, CSV `Content-Type`/`Content-Disposition`, no
   `x-total-count` on export, and `text/event-stream` for SSE.
3. `openapi-typescript` generates a contract type module; handlers and Zod
   schemas are type-checked against it.
4. Generated Swagger docs are not diffed against the contract. They are a
   developer view; behavior is the gate.

## Test port checklist

Every existing case must map to a surviving test; file names may change.

| New domain      | Existing files                                                                                                        |
| --------------- | --------------------------------------------------------------------------------------------------------------------- |
| `auth`          | `test_auth_register`, `test_auth_session`, `test_google_auth`, `test_password_reset`, `test_password`                 |
| `users`         | `test_users`, `test_user_roles`                                                                                       |
| `roles`         | `test_role_reads`, `test_role_writes`, `test_role_bulk`, `test_role_soft_delete`                                      |
| `tasks`         | `test_tasks`, `test_task_list`, `test_task_mutation`, `test_task_bulk`, `test_task_audit`                             |
| `import/export` | `test_task_import`, `test_task_export`                                                                                |
| `dashboard`     | `test_dashboard`                                                                                                      |
| `events`        | `test_events`                                                                                                         |
| `cross-cutting` | `test_smoke`, `test_errors`, `test_cors`, `test_rate_limit`, `test_seed`, `test_migrations`, `test_contract_coverage` |

## Risks and mitigations

- **Supabase pooler and prepared statements.** Use `pg` (unnamed statements)
  and test against the pooler clone. If the pooler rejects anything, switch to
  `postgres.js` with `prepare: false`.
- **Baseline stamping.** `drizzle-kit` has no `stamp` command; the `db:baseline`
  script inserts the first migration hash into `__drizzle_migrations` without
  executing its DDL. Verify against the clone before touching production.
- **SSE through proxies.** Send `Cache-Control: no-cache` and
  `X-Accel-Buffering: no`, keep 15 s keepalive comments, and never compress
  `text/event-stream`.
- **Argon2 native module.** Use Debian slim, not Alpine, for prebuilt
  `@node-rs/argon2` binaries.
- **Strict due-date parsing.** Reject date-only values with a strict ISO-instant
  parser; normalize offsets to UTC, matching the current contract.
- **422 vs 400.** Fastify defaults schema errors to 400; override with
  `schemaErrorFormatter`/`setErrorHandler` to preserve the contract.
- **Single replica.** In-memory SSE and rate limiting are phase-1 behavior;
  document the Postgres `LISTEN`/`NOTIFY` + shared-store upgrade path.

## Non-goals

- New product features, `/api/v2`, or contract-breaking changes.
- Splitting into separately deployed services.
- Redis, job queues, Sentry, frontend telemetry ingestion, runtime
  micro-frontend config, or a composition BFF endpoint.
- Porting Alembic history or supporting SQLite.
- Multi-replica shared state in phase 1.
