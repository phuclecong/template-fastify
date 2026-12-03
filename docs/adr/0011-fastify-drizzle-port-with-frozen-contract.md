# Port the API to Fastify + Drizzle behind the frozen contract

**Status**: accepted

The reference implementation is FastAPI + SQLAlchemy + Alembic. The template's
destination is a Node microservice, so the API is reimplemented in place as a
single deployable TypeScript Fastify 5 service with Drizzle ORM over
PostgreSQL. `docs/openapi.yaml` is frozen: the port preserves every path,
`operationId`, payload, status code, response header, SSE frame, and RFC 9457
error code. The Python implementation stays runnable until parity is proven and
is then deleted; git history keeps it as the reference.

## Considered Options

- **Side-by-side implementations**: keeping both in the working tree doubles
  maintenance and obscures which one is authoritative after parity. Rejected;
  git history is the reference.
- **A new repository**: loses the existing docs, ADRs, contract, and issue
  history. Rejected; the repo is already named `template-fastify`.
- **Split microservices** (auth / users / tasks): the domain shares one
  database and transactional invariants (last-Administrator guard, atomic
  Role-set replacement, one-transaction CSV import). Splitting buys distributed
  transactions for no scale need. Rejected; module seams keep a future split
  possible.
- **Keeping FastAPI**: would not deliver the Node template.

## Consequences

- One deployable, one PostgreSQL dialect everywhere (dev, test, production);
  SQLite is dropped.
- The Drizzle schema is an exact mirror of the existing tables, produced by
  introspection and baselined against the live database; the Alembic history is
  not ported.
- Cutover is big-bang with a database clone and a rollback image tag, not a
  strangler or shadow deployment.
- Single replica for phase 1: SSE and auth rate limiting are in-process.
- The Python tests define the behavior to port; file structure may change, but
  every existing test case must have a surviving equivalent.
