# 0002 · Boot and the request lifecycle

> **Lesson 2 of 7** · about 12 minutes · [Course index](../README.md)

**You will learn:** the exact order in which the process starts, what `buildApp()`
wires together, and how `GET /api/v1/users/me` travels from URL to JSON.

**Primary source:** [Fastify 5 — Lifecycle](https://fastify.dev/docs/latest/Reference/Lifecycle/),
then [`src/server.ts`](../../../src/server.ts) and
[`src/app.ts`](../../../src/app.ts).

---

## Part 1 — Process start

Open [`src/server.ts`](../../../src/server.ts) and read it top to bottom. It is
only 66 lines, and the order is deliberate.

| Step | Code                               | Why it is here                                                                                                |
| ---- | ---------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| 1    | `import 'dotenv/config'` (`:1`)    | Load `.env` before anything reads `process.env`                                                               |
| 2    | `loadConfig()` (`:7`)              | Zod-validate every env var; a bad value aborts the process                                                    |
| 3    | `startTracing(config)` (`:11`)     | Must run **before** `app.ts` is imported, so OpenTelemetry can patch Fastify, `pg`, and `undici` as they load |
| 4    | `await import('./app.js')` (`:12`) | Dynamic import for the reason above                                                                           |
| 5    | `buildApp({ config })` (`:13`)     | Construct the app; do not listen                                                                              |
| 6    | `runStartupTasks()` (`:17-34`)     | Under an advisory lock: migrate, then seed                                                                    |
| 7    | Signal handlers (`:39-54`)         | Close the app and tracing on `SIGTERM`/`SIGINT`                                                               |
| 8    | `app.listen()` (`:56`)             | Only now does the service accept traffic                                                                      |

Two details are easy to miss:

- **Startup jobs do not live in `buildApp()`.** Tests call `buildApp()` against
  their own schema and must control migrations themselves. The entrypoint owns
  the migrate-and-seed decision.
- **A startup failure closes everything.** `runStartupTasks()` errors are logged,
  the app is closed, tracing is shut down, and the process exits non-zero — it
  never listens on a half-initialized database.

`runStartupTasks()` is in [`src/db/startup.ts`](../../../src/db/startup.ts). It
takes PostgreSQL advisory lock `72_616_471` on a dedicated connection, applies
pending migrations, runs the idempotent seed, and releases the lock in `finally`.
This is what makes concurrent container starts safe.

## Part 2 — Building the app

`buildApp()` at [`src/app.ts:139`](../../../src/app.ts) is the composition root.

### The Fastify instance

```ts
const app = Fastify({
  logger: …,
  genReqId: (request) => {
    const header = request.headers['x-request-id'];
    return typeof header === 'string' && header.length > 0 ? header : randomUUID();
  },
  bodyLimit: 5 * 1024 * 1024,
}).withTypeProvider<ZodTypeProvider>();
```

- **Request id:** an inbound `x-request-id` is reused; otherwise a UUID is
  generated. The id is returned on every response and appears in logs.
- **Body limit:** 5 MB at the edge. The CSV import route narrows this further
  in its own scope.
- **Zod type provider:** makes route schemas type-safe and drives the
  validator/serializer compilers installed on the next lines.

### Decorations and shared state

`app.decorate('config', config)`, `app.decorate('db', db)`, and
`app.decorate('googleVerifier', …)` (`:161-164`) put the three things every
module needs onto the app. `db` is created by
[`createDbClient()`](../../../src/db/client.ts) — a lazy `pg` pool plus the
Drizzle client. "Lazy" means constructing it does not require PostgreSQL to be
reachable, which keeps `/health` independent of a database outage.

### Route capture for contract tests

`app.addHook('onRoute', …)` (`:169-188`) records every route's method, URL, and
`operationId` into a `WeakMap`. This is not for production behavior; it lets the
contract coverage test compare Fastify's real route table with
`docs/openapi.yaml` without parsing `printRoutes()` text.

### The wiring order

Plugins (`:194-204`), then modules (`:206-213`):

```ts
requestId → cors → swagger → errorHandler → jwt → mailer
→ rateLimit → authRateLimit → authGuards → metrics → tracing
```

Then:

```ts
health(prefix: apiPrefix)
auth(prefix: apiPrefix/auth)
users, roles, tasks, dashboard
events(prefix: apiPrefix)
password(prefix: apiPrefix)
```

Why this order:

- The **error handler** is registered early, before any route exists, so every
  route shares one handler from its first request.
- **JWT** is registered before **auth guards**, because the guards call
  `app.jwt.verify`.
- **Guards** are registered before the modules that use
  `preHandler: app.requireAuth`.
- Most of these plugins are wrapped in `fastify-plugin` (`fp`), which breaks
  encapsulation and makes their decorations available to the whole app.
  Feature modules are plain async plugins, so they stay encapsulated. Lesson 3
  explores that distinction.

Notice what `buildApp()` does **not** do: `ready()`, `listen()`, migrations, or
seeding. Tests rely on that.

## Part 3 — One request, end to end

Trace `GET /api/v1/users/me`.

```
HTTP request
  │
  ├─ 1. genReqId                reuse x-request-id or generate UUID
  │
  ├─ 2. onRequest hooks         CORS runs here; metrics start timing if enabled
  │
  ├─ 3. routing                 /api/v1/users/me → users module
  │
  ├─ 4. validation              querystring/params schemas (none needed here)
  │
  ├─ 5. preHandler              app.requireAuth
  │       ├─ parse "Bearer <jwt>"
  │       ├─ verify signature and expiry
  │       ├─ load the live User from PostgreSQL
  │       └─ check token pv == User.passwordVersion
  │
  ├─ 6. handler                 return serializeUser(app.db, authenticatedUser(request))
  │       └─ serializer loads the User's Roles, sorts them,
  │          returns { id, name, email, roles, hasPassword, … }
  │
  ├─ 7. response serialization  userResponseSchema shapes the JSON
  │
  ├─ 8. onSend hooks            x-request-id header, CORS headers
  │
  └─ 9. onResponse hooks        metrics duration, log line
```

If any step throws, control jumps to the error handler in
[`src/plugins/error-handler.ts`](../../../src/plugins/error-handler.ts), which
emits an RFC 9457 problem detail with a stable `code`.

### Where the interesting failures come from

| Symptom                | Step   | Cause                                                        |
| ---------------------- | ------ | ------------------------------------------------------------ |
| `401 unauthorized`     | 5      | Missing/malformed/expired token, deleted User, or stale `pv` |
| `403 forbidden`        | 5      | `requireAdmin` found no Administrator Role link              |
| `422 validation_error` | 4      | The request schema rejected the input                        |
| `500 internal_error`   | 6 or 7 | An unhandled exception, or a response that failed its schema |

A `500` on serialization is deliberate: if a handler returns data that does not
match the response schema, the service fails loudly instead of leaking an
unexpected shape to clients.

## What to remember

- `server.ts` owns **process** concerns; `app.ts` owns **composition**.
- Tests build the app without listening; the entrypoint is the only place that
  migrates, seeds, and listens.
- Plugins are registered once, in an order that satisfies their dependencies.
- A request is a pipeline: id → CORS → validation → guard → handler →
  serialization → headers → metrics/logs.

---

**Primary source:** [Fastify Lifecycle](https://fastify.dev/docs/latest/Reference/Lifecycle/)
and [Fastify Plugins](https://fastify.dev/docs/latest/Reference/Plugins/).

**Previous:** [0001 · The shape of the service](0001-shape-of-the-service.md) ·
**Next:** [0003 · Anatomy of a module](0003-anatomy-of-a-module.md)

> **Ask your teacher.** Want a different route traced, or a hook demonstrated
> with a concrete request? Ask in chat.
