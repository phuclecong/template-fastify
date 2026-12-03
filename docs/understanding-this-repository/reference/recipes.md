# Recipes

Short, repeatable procedures for working in this repository. Copy the commands;
follow the links when you need the reasoning.

## Run it locally

```bash
corepack enable
pnpm install
cp .env.example .env
docker compose up -d db
pnpm dev
```

- API: `http://localhost:8000/api/v1`
- Generated docs: `http://localhost:8000/docs`
- Liveness: `GET /api/v1/health`
- Readiness: `GET /api/v1/ready`

The entrypoint migrates and seeds under a PostgreSQL advisory lock before it
listens. Set `STARTUP_MIGRATIONS_ENABLED=false` to manage those jobs yourself.

## Run checks

```bash
pnpm typecheck
pnpm lint
pnpm format:check
TEST_DATABASE_URL=postgresql://localhost:5432/template_fastify_test pnpm test
```

One test file:

```bash
TEST_DATABASE_URL=postgresql://localhost:5432/template_fastify_test \
  pnpm exec vitest run tests/integration/users-profile.test.ts
```

Tests use a real PostgreSQL database. Each Vitest worker gets its own schema,
runs the real migrations, and truncates tables between tests.

## Trace a route end to end

1. Find the operation in the contract:

   ```bash
   rg -n "operationId:" docs/openapi.yaml
   ```

2. Find its implementation by the same `operationId`:

   ```bash
   rg -n "operationId: 'getCurrentUser'" src
   ```

3. Open the module route. Note its `schema` (validation + response shape),
   `preHandler` (guard), and handler body.
4. Follow the handler into `src/lib/*` serializers and `src/db/schema/*` tables.
5. If the response is surprising, check the Zod response schema first; response
   serialization can drop or reshape fields.
6. If an error is surprising, open `src/plugins/error-handler.ts` and the module
   that threw.

## Add an endpoint (checklist)

1. **Contract first.** Add the path/method, `operationId`, request schema,
   success response, and error responses to `docs/openapi.yaml`. Keep the change
   additive unless a breaking change is an explicit product decision.
2. **Regenerate contract types.** `pnpm openapi:types` updates
   `src/contract/openapi.ts`.
3. **Define the Zod schemas** for any request parts Fastify validates and for
   the response. Put shared response shapes in `src/lib/*-serializer.ts`.
4. **Register the route** in the owning module:

   ```ts
   app.get(
     '/:id',
     {
       schema: {
         tags: ['things'],
         summary: 'Get a thing',
         params: thingIdParamsSchema,
         response: { 200: thingResponseSchema },
       },
       config: { operationId: 'getThing' },
       preHandler: app.requireAuth,
     },
     async (request) => {
       const row = await findLiveThing(app, request.params.id);
       if (row === undefined) {
         throw new ProblemDetailError(404, ERROR_CODES.notFound, 'No thing exists with this id.');
       }
       return serializeThing(row);
     },
   );
   ```

5. **Enforce rules in the handler**, not in the schema, when the rule needs the
   database (ownership, last Administrator, role status). Throw
   `ProblemDetailError` with the right code and status.
6. **Add tests**: an integration test in `tests/integration/`, plus a case in
   `tests/contract/success-responses.test.ts` for a new contract operation.
7. **Run** `pnpm typecheck && pnpm lint && pnpm test`. The coverage test fails if
   the contract and route table disagree.

## Decide between 422 and 400

- **422 `validation_error`** — the shape is wrong: missing field, wrong type,
  failed enum/format, malformed JSON on a schema-validated route. Produced by
  the route schema and the global error handler.
- **400 `invalid_request` / `validation_error`** — the shape is fine but the
  meaning is invalid: unknown Role id, empty Role set, invalid status
  transition, unknown assignee, bad sort field. Produced by handler code.
- **409 `conflict` / other 409 codes** — a uniqueness or last-Administrator
  rule.
- Hand-parsed routes deliberately choose their own 400/422 mapping; see the
  module comments before changing one.

## Decode a failing response

| Response                                   | First place to look                                          |
| ------------------------------------------ | ------------------------------------------------------------ |
| `422 validation_error`                     | The route's request `schema`; the `detail` names the field   |
| `400 invalid_request`                      | A hand-parsed scope's JSON parser (`src/lib/json-body.ts`)   |
| `400 validation_error`                     | Handler invariants in the owning module                      |
| `401 unauthorized` / `invalid_credentials` | `src/lib/auth-guards.ts`, token expiry, `pv`, deleted User   |
| `403 forbidden`                            | `requireAdmin` or task ownership (`ensureAssigneeOrAdmin`)   |
| `404 not_found`                            | The lookup filtered on `isNull(deletedAt)` and found nothing |
| `409`                                      | Unique-email/Google-linking rules, or last-Administrator     |
| `429 too_many_requests`                    | In-memory auth rate limiter; reset between tests             |
| `500 internal_error`                       | An unhandled error; check structured logs and `onError`      |

## Work with the database

```bash
pnpm db:generate   # create a migration after editing src/db/schema
pnpm db:migrate    # apply pending migrations
pnpm db:seed       # idempotent System Roles + optional first Administrator
pnpm db:baseline   # stamp the baseline on an already-matching database
```

The schema is an exact mirror of the legacy database and is applied as one
baseline migration. The previous migration history is intentionally absent.

## Authentication in eight steps

1. **Register** (`POST /auth/register`): normalize email, hash the password,
   create the User plus `rol_member`, create a Session, return tokens.
2. **Login**: verify password, create a Session, return tokens.
3. **Access token**: JWT `{ sub, sid, pv }`, 15 minutes by default.
4. **Refresh**: look up the Session by current _or previous_ token hash. Expired
   or revoked → `401`. Previous hash → revoke the Session. Otherwise rotate.
5. **Authenticated request**: `requireAuth` verifies the JWT, loads the live
   User, and checks `pv`.
6. **Administrator request**: `requireAdmin` does step 5, then queries the
   `user_roles` link for `rol_admin`.
7. **Logout**: revoke the Session by `sid`; the access token expires naturally.
8. **Reset**: consume the hashed Reset token, set the password, bump `pv`, revoke
   all Sessions.

## Useful greps

```bash
rg -n "operationId:" docs/openapi.yaml               # contract surface
rg -n "config: \{ operationId" src/modules           # implemented operations
rg -n "preHandler: .*require(Admin|Auth)" src/modules # guarded routes
rg -n "isNull\(.*deletedAt\)" src                     # live-row filters
rg -n "ProblemDetailError" src/modules                # semantic failures
rg -n "db.orm.transaction" src/modules                # multi-write invariants
rg -n "handParsed|addHandParsedJsonBodyParser" src    # custom-parser scopes
```

## Read in this order when lost

1. `README.md` — what the service does and how to run it.
2. `GLOSSARY.md` — what the words mean.
3. `docs/feature/spec.md` — what each feature promises.
4. `src/modules/<feature>/index.ts` — how it is implemented.
5. `docs/adr/` — why it is implemented that way.

See also: [architecture map](architecture-map.md) ·
[invariants](invariants.md) · [course index](../README.md)
