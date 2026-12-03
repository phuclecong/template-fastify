# 0003 · Anatomy of a module

> **Lesson 3 of 7** · about 12 minutes · [Course index](../README.md)

**You will learn:** how a feature module is structured, what each part of a route
declaration does, why a few routes are hand-parsed, and the safe shape of a new
endpoint.

**Primary source:** [fastify-type-provider-zod](https://github.com/turkerdev/fastify-type-provider-zod),
then read [`src/modules/users/index.ts`](../../../src/modules/users/index.ts)
from top to bottom.

---

## A module is a Fastify plugin

Every feature module exports one async function:

```ts
export const usersModule: FastifyPluginAsyncZod = async (app) => {
  app.get('/me', { … }, async (request) => { … });
  app.get('', { … }, async (request, reply) => { … });
  app.delete('/:id', { … }, async (request, reply) => { … });
};
```

It receives the app (or a child scope) and registers routes. It is registered
with a prefix in [`src/app.ts:206-213`](../../../src/app.ts):

```ts
app.register(usersModule, { prefix: `${config.apiPrefix}/users` });
```

So `app.get('/me')` inside the module becomes `GET /api/v1/users/me` on the
wire. `app.get('')` becomes `GET /api/v1/users`.

Because `usersModule` is a **plain async plugin**, not wrapped in
`fastify-plugin`, everything it adds is encapsulated. That matters at the bottom
of the file: a nested plugin can install a custom JSON parser that affects only
its own routes.

## The three parts of a route

Read `getCurrentUser` at
[`src/modules/users/index.ts:286-300`](../../../src/modules/users/index.ts):

```ts
app.get(
  '/me',
  {
    schema: {
      tags: ['users'],
      summary: "Get the authenticated user's profile",
      response: { 200: userResponseSchema },
    },
    config: { operationId: 'getCurrentUser' },
    preHandler: app.requireAuth,
  },
  async (request) => {
    return serializeUser(app.db, authenticatedUser(request));
  },
);
```

### 1. `schema` — the HTTP shape

- `tags` and `summary` feed generated docs.
- `params`, `querystring`, and `body` feed **request validation**.
- `response` feeds **response serialization**.

Zod schemas are compiled by `fastify-type-provider-zod`, installed once in
[`src/app.ts:152-153`](../../../src/app.ts). A request-schema failure becomes
`422 validation_error` (not Fastify's default `400`) because the global error
handler maps it explicitly. A response that fails its schema becomes a `500`,
which is the point: bad output is a server bug.

The response schema is the contract in executable form. Handlers must return
exactly what it declares — no extra fields, no missing fields.

### 2. `config.operationId` — the join key

`operationId: 'getCurrentUser'` is the same string used in
`docs/openapi.yaml`. It ties together:

- the contract operation,
- the Fastify route (captured by the `onRoute` hook),
- the Swagger document at `/docs/json`,
- the contract coverage test.

An endpoint without a contract `operationId` is not a contract operation. Health
and readiness routes use `health`/`ready` for docs but are deliberately outside
the 30-operation contract.

### 3. `preHandler` — who may call it

`app.requireAuth` resolves the bearer token into `request.authUser` and
`request.authPayload`, or throws `401`. `app.requireAdmin` does the same and
then checks the Administrator System Role, or throws `403`. These guards are
decorations from [`src/lib/auth-guards.ts`](../../../src/lib/auth-guards.ts),
made app-wide by `fastify-plugin`.

Inside a handler, `authenticatedUser(request)` returns the User or throws `401`
if a route forgot its guard. That is a structural safety net.

## Handlers: return data, throw problems

A handler has three legitimate moves:

1. **Return** a value; Fastify serializes it through the response schema.
2. **Use `reply`** for a non-default status or a header, e.g.
   `reply.code(204).send()` or `reply.header('x-total-count', …)`.
3. **Throw `ProblemDetailError`** for any expected failure. The global error
   handler builds the RFC 9457 body.

Handlers do not build error JSON by hand. That is why every module imports the
same `ERROR_CODES` and `ProblemDetailError` from
[`src/lib/errors.ts`](../../../src/lib/errors.ts).

Handlers also do not return raw database rows. A **serializer** from `src/lib/`
projects the row into the contract shape. `serializeUser()` hides
`hashed_password` behind `hasPassword` and loads the Role summaries. Returning
the row directly would leak internals and break the response schema.

## Why some routes are hand-parsed

Most routes let Fastify parse JSON and Zod validate the body. Four route groups
replace or wrap that parsing with a hand-written step:

- `PATCH /users/me`
- `PUT /users/:id/roles`
- `POST /auth/google`
- `POST /tasks/import`

Their goal is to reproduce the reference implementation's error semantics,
where a malformed body and a semantically invalid body map to different
statuses than Fastify's defaults. The first three routes attach no body schema;
the import route still validates its parsed shape with Zod after the custom
parser runs. The common pattern is:

```ts
const handParsedRoutes: FastifyPluginAsyncZod = async (scope) => {
  addHandParsedJsonBodyParser(scope);

  scope.patch('/me', {
    schema: { … },                  // no `body` schema
    config: { operationId: 'updateCurrentUser' },
    preHandler: scope.requireAuth,
  }, async (request) => {
    const body = jsonObjectBody(request.body, { code: ERROR_CODES.validationError });
    const name = profileName(body); // manual, reference-compatible validation
    …
  });
};

app.register(handParsedRoutes); // encapsulated: affects only these routes
```

The custom parser turns malformed JSON into a sentinel instead of Fastify's
parse error, and `jsonObjectBody()` maps it to the contract's chosen response.
Because the nested scope is encapsulated, the normal routes in the same module
keep the default parser. See
[`src/lib/json-body.ts`](../../../src/lib/json-body.ts) and
[ADR-0012](../../adr/0012-contract-first-conformance-without-spec-equality.md).

The import route goes one step further: it uses `onRequest` for the
Administrator check (before reading the body) and `preParsing` to enforce a
5 MB / 5,000-row limit
([`src/modules/tasks/import.ts:441-455`](../../../src/modules/tasks/import.ts)).

## A safe pattern for reading any handler

Use this order; it matches almost every route in the repo:

1. **Who is calling?** `authenticatedUser(request)` after the guard.
2. **What did they name?** `request.params` / `request.query`.
3. **Does the resource exist and is it live?** A lookup filtered by
   `isNull(deletedAt)`; otherwise `404`.
4. **May they act on it?** Ownership or Administrator check; otherwise `403`.
5. **Is the requested change valid?** Domain checks; otherwise `400`.
6. **Write atomically** if more than one row must agree — use a transaction.
7. **Serialize** into the contract shape.
8. **Publish** side effects only after the write commits (e.g. task events).

If you can point to each of those steps in a handler, you can explain the
handler.

## Adding a route

The full checklist is in
[Recipes § Add an endpoint](../reference/recipes.md#add-an-endpoint-checklist).
The short version: **contract first**, regenerate types, add the Zod schemas,
register the route with its `operationId` and guard, enforce rules in the
handler, add an integration test and a conformance case, then run
`pnpm typecheck && pnpm lint && pnpm test`.

Do not add a route without a contract operation unless it is operational
(`/health`, `/ready`, `/metrics`). Neither contract suite governs an
un-contracted route, so it would ship with no API promise and no conformance
coverage — the rule exists precisely because the tests cannot catch that case.

---

**Primary source:** [fastify-type-provider-zod — README](https://github.com/turkerdev/fastify-type-provider-zod#readme)
and [Fastify Validation and Serialization](https://fastify.dev/docs/latest/Reference/Validation-and-Serialization/).

**Previous:** [0002 · Boot and the request lifecycle](0002-boot-and-request-lifecycle.md) ·
**Next:** [0004 · Data, soft delete, and audit](0004-data-soft-delete-and-audit.md)

> **Ask your teacher.** Pick any route and ask me to annotate it line by line;
> the users, roles, and tasks modules all reward a closer reading.
