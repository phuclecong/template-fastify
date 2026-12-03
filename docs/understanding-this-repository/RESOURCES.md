# Repository Understanding Resources

## Knowledge

### Inside this repository (highest trust — the code is the source of truth)

- [`README.md`](../../README.md)
  The operational summary: features, setup, scripts, environment variables,
  testing, Docker, and observability. Use for: "how do I run this?"
- [`GLOSSARY.md`](../../GLOSSARY.md)
  The domain vocabulary (User, Role, Task, Session, Reset token). Use for: any
  product term. Lessons in this workspace defer to it.
- [`docs/feature/spec.md`](../feature/spec.md)
  User stories and behavioral detail for every feature. Use for: "what should
  this endpoint do in edge case X?"
- [`docs/openapi.yaml`](../openapi.yaml)
  The frozen HTTP contract: paths, methods, `operationId`s, schemas, status
  codes, headers, and media types. Use for: the exact API surface.
- [`docs/adr/`](../adr/)
  Fourteen decision records. Most important for newcomers:
  [ADR-0011](../adr/0011-fastify-drizzle-port-with-frozen-contract.md) (why
  Fastify + Drizzle, why the contract is frozen),
  [ADR-0012](../adr/0012-contract-first-conformance-without-spec-equality.md)
  (how conformance is tested without diffing generated docs), and
  [ADR-0014](../adr/0014-observability-baseline.md) (logs, metrics, traces).
- [`docs/deploy/docker.md`](../deploy/docker.md)
  Deployment posture, reverse-proxy settings for SSE, and migration/rollback
  practice. Use for: "what changes in production?"
- [`docs/feature/migration-fastify.md`](../feature/migration-fastify.md)
  How the FastAPI reference was ported and what parity meant.

### External primary documentation

- [Fastify 5 — Documentation](https://fastify.dev/docs/latest/)
  Use for: the request lifecycle, hooks, encapsulation, decorators, and
  `inject()`. The "Lifecycle" and "Plugins" pages are the two that matter here.
- [Fastify — Encapsulation and `fastify-plugin`](https://fastify.dev/docs/latest/Reference/Plugins/#handle-the-scope)
  Explains why this repo wraps cross-cutting plugins in `fp()` but leaves
  feature modules encapsulated.
- [fastify-type-provider-zod](https://github.com/turkerdev/fastify-type-provider-zod)
  Use for: how Zod route schemas become validators and serializers, and why the
  repo maps validation failures to `422`.
- [Drizzle ORM — Overview](https://orm.drizzle.team/docs/overview)
  Use for: schema definitions, queries, transactions, and relations. The
  PostgreSQL column and index docs are the most relevant.
- [PostgreSQL — Partial Indexes](https://www.postgresql.org/docs/current/indexes-partial.html)
  Use for: understanding `... WHERE deleted_at IS NULL` unique indexes that make
  soft-deleted emails and Role titles reusable.
- [PostgreSQL — Advisory Locks](https://www.postgresql.org/docs/current/explicit-locking.html#ADVISORY-LOCKS)
  Use for: startup migration serialization across concurrent containers.
- [OpenAPI Specification 3.0](https://spec.openapis.org/oas/v3.0.3)
  Use for: the meaning of `operationId`, response `content`, and servers.
- [RFC 9457 — Problem Details for HTTP APIs](https://www.rfc-editor.org/rfc/rfc9457)
  Use for: the error envelope (`type`, `title`, `status`, `detail`) plus this
  repo's added stable `code` field.
- [OWASP — JSON Web Token Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/JSON_Web_Token_for_Java_Cheat_Sheet.html)
  Use for: the security reasoning behind short-lived access tokens, refresh
  rotation, and not trusting token contents blindly. Language-specific details
  differ; the principles transfer.

## Wisdom (Communities)

- [Fastify GitHub Discussions](https://github.com/fastify/fastify/discussions)
  High-signal place for lifecycle/plugin questions. Use for: design review of a
  plugin boundary or an unfamiliar hook interaction.
- [Drizzle ORM Discord](https://drizzle.team/chat)
  Active maintainer presence. Use for: schema/query questions that the docs do
  not settle.

The learner has not asked to join a community; treat these as optional.

## Gaps

- No single external source explains _this_ repository's contract-first testing
  strategy. ADR-0012 and `tests/support/contract.ts` are the authority.
- Fastify's typed-provider ecosystem changes quickly; pin advice to the versions
  in `package.json` (`fastify` 5, `fastify-type-provider-zod` 7).
