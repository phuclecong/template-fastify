# 0006 · The frozen contract and its tests

> **Lesson 6 of 7** · about 12 minutes · [Course index](../README.md)

**You will learn:** why the handwritten contract is authoritative, how
`operationId` joins the pieces, and which tests will fail when implementation
and agreement drift apart.

**Primary source:** [ADR-0012](../../adr/0012-contract-first-conformance-without-spec-equality.md)
and the [OpenAPI 3.0 specification](https://spec.openapis.org/oas/v3.0.3).
Then read [`tests/support/contract.ts`](../../../tests/support/contract.ts).

---

## Three representations of one API

| Representation       | File                      | Role                                                |
| -------------------- | ------------------------- | --------------------------------------------------- |
| Handwritten contract | `docs/openapi.yaml`       | **Authority.** What consumers are promised          |
| Compiled types       | `src/contract/openapi.ts` | Generated from the contract by `pnpm openapi:types` |
| Route schemas        | `src/modules/*`           | Runtime validation and response serialization       |

Fastify can also generate an OpenAPI document from route schemas, served at
`/docs` and `/docs/json` when `DOCS_ENABLED` is true. That document is a
**developer convenience**. The repo deliberately does not diff it against
`docs/openapi.yaml`, because generated schemas carry implementation details the
handwritten contract does not, producing noise without proving behavior
([ADR-0012](../../adr/0012-contract-first-conformance-without-spec-equality.md)).

Conformance is proved behaviorally instead.

## `operationId` is the thread

Every contract operation has an `operationId`:

```yaml
/users/me:
  get:
    operationId: getCurrentUser
```

The same string appears in the route:

```ts
config: {
  operationId: 'getCurrentUser';
}
```

and is captured by the `onRoute` hook in
[`src/app.ts:169-188`](../../../src/app.ts), which also mirrors it into the
route schema so Swagger can show it. That single string links contract, route
table, generated docs, and tests.

## Test 1 — operation coverage

[`tests/contract/operations.test.ts`](../../../tests/contract/operations.test.ts)
proves the route table and the contract describe the same surface:

- the unimplemented-operations allowlist is **empty**;
- the contract contains exactly **30** operations;
- every allowlist entry names a real contract operation;
- every contract operation is registered in Fastify;
- no implemented operation remains in the allowlist;
- every registered contract route uses the contract's `operationId`.

The test reads Fastify's real route table through `getRegisteredRoutes()`, not
`printRoutes()` text. It normalizes Fastify's `:id` syntax to the contract's
`{id}` before comparing.

If you add a contract operation without a route, this test fails. A route with
no contract operation is invisible to both contract suites — which is exactly
why only genuinely operational routes (`/health`, `/ready`, `/metrics`) are
allowed outside the contract. Everything else must be added to the contract
first.

## Test 2 — success response conformance

[`tests/contract/success-responses.test.ts`](../../../tests/contract/success-responses.test.ts)
has one case per contract operation (30 cases). It:

1. asserts the case list and the contract operation list are exactly equal;
2. drives each operation through the real HTTP boundary with `app.inject()`
   (and a real socket for SSE);
3. validates the response with `assertContractSuccess()` from
   [`tests/support/contract.ts`](../../../tests/support/contract.ts).

`assertContractSuccess()` enforces:

| Declared success    | What is checked                                                              |
| ------------------- | ---------------------------------------------------------------------------- |
| `application/json`  | Status matches; body parses; body validates against the contract JSON schema |
| `text/csv`          | Status and `text/csv` content type; non-empty body                           |
| `text/event-stream` | Status and `text/event-stream` content type                                  |
| No body (202/204)   | Status matches and body is exactly empty                                     |

This is the test that catches a renamed field, a missing `x-total-count`, a
wrong status, or a response that quietly gained an internal column. The
serializers exist to satisfy it.

## Test 3 — integration behavior

The domain rules live in `tests/integration/`. They are not mocked:

- a real Fastify app is built with `buildApp()`;
- a real PostgreSQL schema is created per Vitest worker;
- the real migrations run into that schema;
- tables are truncated between tests;
- requests go through `app.inject()`, which exercises the full lifecycle
  without opening a network port.

The harness is [`tests/support/app.ts`](../../../tests/support/app.ts). A test
file declares:

```ts
const getApp = useTestApp({ seedRoles: true });
```

`seedRoles` re-seeds the two System Roles after each truncate, which
registration and profile tests need. Helpers in `tests/support/` cover auth
tokens, reset-mail capture, request shorthands, and the contract validator.

There is also at least one pure unit test
([`tests/unit/google-verifier.test.ts`](../../../tests/unit/google-verifier.test.ts))
for logic that does not need the app.

## The three commands that matter before a PR

```bash
pnpm typecheck
pnpm lint
TEST_DATABASE_URL=postgresql://localhost:5432/template_fastify_test pnpm test
```

`pnpm test` runs the full Vitest suite, including both contract suites. A
contract failure is not a flaky test to rerun; it is the repository telling you
the API agreement and the implementation disagree.

## Changing the contract safely

The port was allowed to make **additive** changes only; breaking changes are a
separate, deliberate frontend-visible decision
([ADR-0012](../../adr/0012-contract-first-conformance-without-spec-equality.md)).
When you do change it:

1. Edit `docs/openapi.yaml` first.
2. Run `pnpm openapi:types` to refresh compile-time types.
3. Update or add the route schema and handler.
4. Add the conformance case in `success-responses.test.ts`.
5. Run the suite. Coverage, operation IDs, and response validation must all
   pass together.

## Why this is strict

A template is copied. If the API drifts silently, every downstream project
inherits a contract that lies. The tests are shaped to make drift loud at the
moment it is introduced, not in a consumer's integration environment.

---

**Primary source:** [ADR-0012](../../adr/0012-contract-first-conformance-without-spec-equality.md)
and [OpenAPI 3.0 — Operation Object](https://spec.openapis.org/oas/v3.0.3#operation-object).

**Previous:** [0005 · Authentication and sessions](0005-authentication-and-sessions.md) ·
**Next:** [0007 · Operating the service](0007-operating-the-service.md)

> **Ask your teacher.** Ask me to add a fictional contract operation end to end
> as a worked example, and I will show every file it touches.
