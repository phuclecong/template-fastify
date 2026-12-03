# Codebase glossary

Codebase vocabulary used in these lessons. Product-domain terms (User, Role,
Task, Session, Reset token) are defined once in the repository root
[`GLOSSARY.md`](../../../GLOSSARY.md); this page only covers the technical
vocabulary needed to read the code.

## Structure

**Composition root**:
The one place that constructs the application and wires its parts together —
here, `buildApp()` in `src/app.ts`.
_Avoid_: entrypoint (that is `src/server.ts`)

**Fastify plugin**:
An async function registered with `app.register()` that receives its own scope
and may add routes, hooks, and decorations.
_Avoid_: middleware, module

**Encapsulated scope**:
A child Fastify context created by a normal `app.register()` call. Decorations
and hooks added inside it do not leak to siblings or the parent.
_Avoid_: sandbox, namespace

**`fastify-plugin` (`fp`)**:
A wrapper that deliberately breaks encapsulation so a plugin's decorations and
hooks apply to the parent context. Used here for cross-cutting plugins and
shared guards, not for feature modules.
_Avoid_: plugin helper

**Decoration**:
A value attached to the Fastify instance (`app.decorate('db', …)`) or to a
request (`app.decorateRequest('authUser', null)`).
_Avoid_: injection, global

**Hook**:
A named point in Fastify's request lifecycle (`onRequest`, `preHandler`,
`onSend`, `onResponse`, `onRoute`, `onClose`).
_Avoid_: middleware, event listener

**`preHandler`**:
The hook that runs after validation and before the route handler. This repo
uses it for authentication and authorization guards.
_Avoid_: middleware, filter

**Type provider**:
The adapter that teaches Fastify to use Zod schemas for request validation and
response serialization (`fastify-type-provider-zod`).
_Avoid_: validator

**Route schema**:
The `schema` object on a route (`body`, `querystring`, `params`, `response`).
It drives both runtime validation and generated docs.
_Avoid_: DTO, model

**`operationId`**:
The stable name the contract gives each operation, mirrored into route
`config.operationId` and used as the join key across contract, route table,
Swagger, and tests.
_Avoid_: route name, handler name

**Hand-parsed route**:
A route registered in its own encapsulated scope with a custom JSON body parser
and no body schema, so it can reproduce the reference implementation's exact
`400`/`422` semantics instead of Fastify defaults.
_Avoid_: raw route, custom route

## Contract and testing

**Frozen contract**:
`docs/openapi.yaml`, the hand-authored API agreement that consumers depend on.
It may change additively, but not silently.
_Avoid_: spec file, generated schema

**Conformance**:
Behavioral proof that the running service matches the contract: operation
coverage, `operationId` equality, and validation of actual success responses.
_Avoid_: spec equality, diff

**Contract operation**:
One method + path + `operationId` triple in the contract. There are exactly 30.
_Avoid_: endpoint (an endpoint is the implementation side)

**Per-worker schema**:
An isolated PostgreSQL schema (`test_w<pid>_<worker>`) created for each Vitest
worker; migrations run into it and rows are truncated between tests.
_Avoid_: test database (the database is shared; the schema is not)

## Data

**Live row**:
A row whose `deleted_at` is `NULL`. Every list, lookup, count, and aggregate
that serves the API restricts itself to live rows.
_Avoid_: active row (Role status has its own meaning)

**Soft delete**:
Removing a row from API visibility by setting `deleted_at` (and `deleted_by`)
rather than issuing `DELETE`. The row stays in storage and is immutable through
the API.
_Avoid_: archive, remove

**Audit pair**:
The `updated_at` + `updated_by` columns, always written together. Creation adds
`created_at` + `created_by`; deletion adds `deleted_at` + `deleted_by`.
_Avoid_: timestamps, metadata

**Audit actor**:
The User id recorded in an audit column. It may be `NULL` for system-created or
legacy rows and is distinct from a Task's Assignee.
_Avoid_: author, owner

**Serializer**:
A `lib/` function that turns a database row (plus related rows) into the exact
response shape the contract declares, hiding internals such as
`hashed_password`.
_Avoid_: mapper, presenter

**Baseline migration**:
The single checked-in migration that creates the final schema, replacing the
legacy project's migration history.
_Avoid_: initial migration

**Advisory lock**:
A PostgreSQL session-level lock used by `runStartupTasks()` so concurrent
containers cannot migrate or seed at the same time.
_Avoid_: mutex, distributed lock

## Authentication

**Access token**:
A short-lived HS256 JWT carrying `sub` (User id), `sid` (Session id), and `pv`
(password version). It authenticates a request but is not trusted for Roles or
current state.
_Avoid_: bearer token, auth token

**Refresh token**:
An opaque 32-byte random string, stored only as a SHA-256 hash, exchanged for a
new access token. It is the long-lived credential.
_Avoid_: renewal token

**Refresh rotation**:
Replacing the refresh token on every successful refresh. The previous hash is
kept so reuse can be detected.
_Avoid_: token refresh

**Reuse detection**:
If a client presents the previous (already rotated) refresh token, the whole
Session is revoked.
_Avoid_: replay protection

**Password version (`pv`)**:
An integer on the User and in the access token. A Password reset increments it,
which makes every earlier access token fail the guard's version check.
_Avoid_: token version, generation

**Reset token**:
A single-use, expiring opaque string delivered by email and stored only as a
hash. It authorizes exactly one Password reset.
_Avoid_: recovery code, OTP

**Guard**:
A `preHandler` that resolves the caller (`requireAuth`) or also checks the
Administrator System Role (`requireAdmin`).
_Avoid_: middleware, policy

## Operations

**Liveness**:
`GET /api/v1/health` — the process is up. Independent of the database.
_Avoid_: health check (ambiguous with readiness)

**Readiness**:
`GET /api/v1/ready` — the process can reach PostgreSQL. Returns `503` when not.
_Avoid_: health check

**SSE channel**:
The named stream an events subscriber listens to. Phase 1 supports only
`resources/tasks`, and fan-out is in-process.
_Avoid_: websocket, event bus
