# 0001 · The shape of the service

> **Lesson 1 of 7** · about 10 minutes · [Course index](../README.md)

**You will learn:** what this repository is, the six layers of the codebase,
and how to find the file responsible for any behavior.

**Primary source:** [`README.md`](../../../README.md) (Features + Contract and
documentation), then
[ADR-0011](../../adr/0011-fastify-drizzle-port-with-frozen-contract.md).

---

## What the service is

The Template Dashboard API is a **single-tenant authenticated dashboard**. One
user pool, one shared task board, a configurable Role system with two protected
System Roles, and the usual account machinery around it.

It is one deployable Node process:

- **Fastify 5** for HTTP,
- **Drizzle ORM** over **PostgreSQL** for persistence,
- **Zod** for request validation and response serialization,
- TypeScript throughout, ESM, Node 24+.

The unusual part is the ordering: the **HTTP contract came first**, and the
implementation was ported behind it. `docs/openapi.yaml` is a handwritten
30-operation specification. Every path, method, `operationId`, status code,
response header, and SSE frame must keep matching it. See
[ADR-0011](../../adr/0011-fastify-drizzle-port-with-frozen-contract.md) and
[ADR-0012](../../adr/0012-contract-first-conformance-without-spec-equality.md).

So there are two "products" in the repo:

1. the **behavior** the contract promises to API consumers;
2. the **implementation** that delivers it.

Most of the repo's discipline exists to keep those two from drifting apart.

## Six layers

Read the tree from the outside in:

```
src/server.ts          process: env, tracing, app, startup jobs, listen
src/app.ts             composition: Fastify instance, plugins, modules
src/plugins/*          cross-cutting HTTP edge
src/modules/*          features and their rules
src/lib/*              shared domain helpers
src/db/*               Drizzle schema, pool, migrations, seed
src/observability/*    logs, metrics, traces
```

The dependency direction is downward. A module may import from `lib/` and
`db/`. `lib/` and `db/` do not import feature modules. Plugins configure the
HTTP edge; they do not contain product rules.

| Layer       | Owns                                                                      | Does not own       |
| ----------- | ------------------------------------------------------------------------- | ------------------ |
| `server.ts` | Process lifecycle                                                         | Request handling   |
| `app.ts`    | Wiring and plugin order                                                   | Feature behavior   |
| `plugins/`  | Auth guards, errors, CORS, rate limits, docs, metrics, traces, request id | Business rules     |
| `modules/`  | Routes, validation shape, domain rules, transactions                      | Global HTTP config |
| `lib/`      | Reusable rules: audit stamps, serializers, tokens, passwords, CSV         | Route registration |
| `db/`       | Tables, indexes, migrations, connection, seed                             | HTTP concerns      |

## The eight route modules

Every module is registered in `src/app.ts:206-213` with a URL prefix:

| Module      | URL prefix          | What it owns                                    |
| ----------- | ------------------- | ----------------------------------------------- |
| `health`    | `/api/v1`           | `/health`, `/ready` (outside the contract)      |
| `auth`      | `/api/v1/auth`      | Register, login, refresh, logout, Google, reset |
| `users`     | `/api/v1/users`     | Profile, directory, Role set, delete            |
| `roles`     | `/api/v1/roles`     | Role catalogue, bulk edit/delete                |
| `tasks`     | `/api/v1/tasks`     | Task board, bulk, CSV import/export             |
| `dashboard` | `/api/v1/dashboard` | Workspace summary                               |
| `events`    | `/api/v1/events`    | SSE invalidation stream                         |
| `password`  | `/api/v1/password`  | Authenticated password change                   |

The [architecture map](../reference/architecture-map.md) lists the contract
operations each one implements.

## What to notice on a first read

Open these five things; you do not need to understand them yet:

1. [`README.md`](../../../README.md) — the feature list and the warning that
   generated docs are _not_ the authority.
2. [`GLOSSARY.md`](../../../GLOSSARY.md) — the domain words. Notice how precise
   "Deleted", "Role set", and "Audit actor" are. That precision is load-bearing.
3. [`src/app.ts`](../../../src/app.ts) — every plugin and module in one screen.
4. [`docs/openapi.yaml`](../../openapi.yaml) — search for `operationId:`. Those
   names are the thread that ties the contract, the implementation, and the
   tests together.
5. [`tests/contract/`](../../../tests/contract/) — the tests that refuse to let
   the API drift.

## Three design choices that will look odd at first

- **Generated Swagger docs are not authoritative.** Fastify can generate an
  OpenAPI document from route schemas, but the repo deliberately does not diff
  it against the handwritten contract. Equality would create noise; behavioral
  conformance is the real gate.
- **Some routes are hand-parsed.** A few endpoints replace Fastify's JSON parser
  to reproduce the reference implementation's exact `400`/`422` distinctions.
  Lesson 3 explains when and why.
- **User, Role, and Task deletes are soft.** A `deleted_at` stamp hides a row,
  frees its unique identifiers, and keeps audit history. Credential rows follow
  their own lifecycle instead. Lesson 4 covers the consequences.

## The mental model to keep

A request succeeds only when four things agree:

1. the **request** matches the route's Zod schema;
2. the **caller** passes the route's guard;
3. the **domain rules** in the handler hold;
4. the **response** matches the declared response schema.

Each later lesson is about one of those lines.

---

**Primary source:** [`README.md`](../../../README.md) sections "Features" and
"Contract and documentation", plus
[ADR-0011](../../adr/0011-fastify-drizzle-port-with-frozen-contract.md).

**Next:** [0002 · Boot and the request lifecycle](0002-boot-and-request-lifecycle.md)

> **Ask your teacher.** If any sentence here feels like a jump, ask in chat —
> I can slow down on that exact point or show it in the code.
