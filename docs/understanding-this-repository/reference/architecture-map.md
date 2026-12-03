# Architecture map

A one-page map of how this service is put together. Read this before a lesson if
you need the big picture, or after one if you need to relocate something.

## One paragraph

This is a single-tenant dashboard API: one PostgreSQL database, one deployable
Node process, and one handwritten OpenAPI contract in `docs/openapi.yaml`. The
process is a Fastify 5 application whose feature modules validate requests with
Zod, enforce domain rules in TypeScript, read and write through Drizzle ORM, and
serialize contract-shaped responses. Cross-cutting behavior (authentication,
errors, rate limiting, logging, metrics, tracing, CORS, docs) lives in Fastify
plugins registered once in `src/app.ts`.

## Layers

```
┌────────────────────────────────────────────────────────────────────┐
│ Entrypoint      src/server.ts          config → tracing → app →    │
│                                        migrate/seed → listen       │
├────────────────────────────────────────────────────────────────────┤
│ HTTP edge       src/app.ts             Fastify instance, plugins,  │
│                 src/plugins/*          module registration, hooks  │
├────────────────────────────────────────────────────────────────────┤
│ Features        src/modules/*          routes + domain rules       │
├────────────────────────────────────────────────────────────────────┤
│ Shared rules    src/lib/*              guards, errors, audit,      │
│                                        serializers, tokens, CSV    │
├────────────────────────────────────────────────────────────────────┤
│ Persistence     src/db/*               Drizzle schema, pool,       │
│                                        migrations, seed            │
├────────────────────────────────────────────────────────────────────┤
│ Operations      src/observability/*    pino options, Prometheus,   │
│                                        OpenTelemetry               │
└────────────────────────────────────────────────────────────────────┘
```

Dependency direction is downward: modules import from `lib/` and `db/`; `lib/`
does not import modules; nothing below the HTTP edge imports `app.ts` at
runtime. `app.ts` is the composition root that wires everything together.

## Directory map

| Path                     | What lives there                                                                                           | Reach for it when…                         |
| ------------------------ | ---------------------------------------------------------------------------------------------------------- | ------------------------------------------ |
| `src/server.ts`          | Process entrypoint: env, tracing, app build, startup jobs, signals, listen                                 | You need to know startup order             |
| `src/app.ts`             | Composition root: Fastify setup, plugins, module registration, route capture                               | You add a plugin/module or trace a request |
| `src/config/index.ts`    | Zod-validated environment configuration                                                                    | You add or debug an env var                |
| `src/plugins/`           | Cross-cutting Fastify plugins (CORS, JWT, errors, rate limits, docs, metrics, tracing, request id, mailer) | Behavior applies to every route            |
| `src/modules/<feature>/` | Route definitions and feature rules                                                                        | You change product behavior                |
| `src/lib/`               | Reusable domain helpers: guards, errors, audit stamps, serializers, opaque tokens, CSV, password hashing   | A rule is shared by more than one module   |
| `src/db/schema/`         | Drizzle table definitions, one file per table                                                              | You change persistence shape               |
| `src/db/client.ts`       | Lazy `pg` pool + Drizzle client                                                                            | You change connection behavior             |
| `src/db/migrations/`     | Baseline SQL and Drizzle metadata                                                                          | You inspect the actual schema              |
| `src/db/startup.ts`      | Advisory-locked migrate + seed used before listening                                                       | You change deploy/startup behavior         |
| `src/observability/`     | Pino redaction, Prometheus metrics, OTel setup                                                             | You change logs, metrics, traces           |
| `docs/openapi.yaml`      | Frozen contract                                                                                            | You change the API surface                 |
| `tests/contract/`        | Coverage + success-response conformance                                                                    | You add or change an operation             |
| `tests/integration/`     | Behavior against a real PostgreSQL schema                                                                  | You verify domain behavior                 |
| `tests/support/`         | App harness, request helpers, contract validators, DB helpers                                              | You write a test                           |

## Modules and their contract surface

Prefixes are relative to `API_PREFIX` (default `/api/v1`).

| Module      | Prefix       | Contract operations                                                                                               | Who may call                                |
| ----------- | ------------ | ----------------------------------------------------------------------------------------------------------------- | ------------------------------------------- |
| `auth`      | `/auth`      | `register`, `login`, `refresh`, `logout`, `forgotPassword`, `resetPassword`, `googleLogin`                        | Public (logout needs a token); rate-limited |
| `users`     | `/users`     | `getCurrentUser`, `updateCurrentUser`, `listUsers`, `updateUserRoles`, `deleteUser`                               | `requireAuth`; last two `requireAdmin`      |
| `roles`     | `/roles`     | `listRoles`, `getRole`, `createRole`, `updateRole`, `deleteRole`, `bulkUpdateRoles`, `bulkDeleteRoles`            | Reads `requireAuth`; writes `requireAdmin`  |
| `tasks`     | `/tasks`     | `listTasks`, `getTask`, `createTask`, `updateTask`, `deleteTask`, `bulkUpdateTasks`, `exportTasks`, `importTasks` | `requireAuth`; import is `requireAdmin`     |
| `dashboard` | `/dashboard` | `getDashboardSummary`                                                                                             | `requireAuth`                               |
| `events`    | `/events`    | `streamEvents`                                                                                                    | Access token in query string                |
| `password`  | `/password`  | `updatePassword`                                                                                                  | `requireAuth`                               |
| `health`    | `/health`    | none (operational)                                                                                                | Public                                      |
| `health`    | `/ready`     | none (operational)                                                                                                | Public                                      |

That is 30 contract operations. `health`, `ready`, `/metrics`, and `/docs` are
deliberately outside the contract.

## Boot sequence

`src/server.ts`:

1. Load `.env` via `dotenv/config`.
2. `loadConfig()` validates every environment variable; failure aborts.
3. `startTracing(config)` runs **before** importing `app.ts`, so OTel can patch
   Fastify, `pg`, and `undici` while they load.
4. `buildApp({ config })` constructs the Fastify app and registers plugins and
   modules. It does **not** listen, ready, migrate, or seed.
5. If `STARTUP_MIGRATIONS_ENABLED`, `runStartupTasks()` takes a PostgreSQL
   advisory lock, applies migrations, and runs the idempotent seed.
6. Install `SIGTERM` / `SIGINT` handlers that close the app and tracing.
7. `app.listen(...)`.

Tests skip steps 3–7 and call `buildApp()` themselves against a per-worker
schema.

## Request lifecycle in this repo

For `GET /api/v1/users/me`:

```
socket
  │
  ├─ Fastify assigns request id (inbound x-request-id or UUID)
  │
  ├─ onRequest hooks        (metrics timing, when enabled)
  ├─ body parsing           (Zod-validated routes use Fastify's JSON parser)
  ├─ validation             (Zod route schema; failures → 422 via error handler)
  ├─ preHandler             (requireAuth: verify JWT, load live User, check pv)
  ├─ handler                (serializeUser → contract-shaped object)
  ├─ response serialization (Zod response schema)
  ├─ onSend hooks           (x-request-id header, CORS headers)
  └─ onResponse hooks       (metrics duration)
```

Errors at any point flow to the single error handler in
`src/plugins/error-handler.ts`, which emits an RFC 9457 problem detail.

## Where do I change…?

| Task                              | Start here                                                                                  |
| --------------------------------- | ------------------------------------------------------------------------------------------- |
| Add an endpoint                   | `docs/openapi.yaml` → matching `src/modules/*` → `tests/contract/success-responses.test.ts` |
| Change an error message/status    | `src/lib/errors.ts` + the module that throws it                                             |
| Add a table or column             | `src/db/schema/` → `pnpm db:generate` → review SQL                                          |
| Change a domain rule              | The owning module, then its integration test                                                |
| Change authentication             | `src/lib/auth-guards.ts`, `src/lib/auth-tokens.ts`, `src/modules/auth/`                     |
| Change the API surface            | Contract first; this repo treats it as frozen/additive                                      |
| Add a cross-cutting HTTP behavior | A plugin in `src/plugins/`, registered in `src/app.ts`                                      |
| Change startup behavior           | `src/server.ts` and `src/db/startup.ts`                                                     |
| Change logging/metrics/tracing    | `src/observability/` and the matching plugin                                                |

## Five rules that explain most of the code

1. **The contract is the agreement.** Route Zod schemas and tests mirror it;
   generated Swagger docs are only a convenience.
2. **Modules own behavior; plugins own edges.** A module never registers a
   global error handler; a plugin never contains feature rules.
3. **Every query sees only live rows.** `deleted_at IS NULL` is the default
   filter for Users, Roles, and Tasks.
4. **Writes that must agree happen in one transaction.** Role-set replacement,
   last-Administrator checks, user deletion, password reset, and import apply.
5. **The database is authoritative; the token is only a claim.** Each request
   reloads the User, so deletion, Role changes, and password-version bumps take
   effect immediately.

See also: [glossary](glossary.md) · [recipes](recipes.md) ·
[invariants](invariants.md) · [course index](../README.md)
