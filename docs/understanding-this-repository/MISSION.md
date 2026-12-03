# Mission: Understand this repository well enough to change it safely

## Why

A junior developer is joining a codebase they did not write. They need to become
productive without breaking the one thing the project treats as sacred: the
handwritten OpenAPI contract in `docs/openapi.yaml`. Reading files is not enough;
they need a mental model that lets them trace behavior, make a change, and know
which test will catch them if they get it wrong.

## Success looks like

- Trace any request from URL to SQL query and back to the response body.
- Add or modify an endpoint by following the repository's own patterns, updating
  the contract and conformance tests in the same change.
- Explain the data invariants (soft delete, audit pairs, Role sets, last
  Administrator, task ownership, session rotation) and where each is enforced.
- Run the app, migrations, and test suite locally, and read a failure well
  enough to know which layer is wrong.
- Find the decision behind a design choice in `docs/adr/` instead of guessing.

## Constraints

- Junior level: assume comfort with TypeScript and HTTP, but not with Fastify
  internals, Drizzle, or this domain.
- Lessons must be short and self-contained; each one fits in a single sitting.
- No quizzes or practice questions. The learner wants clear explanations,
  walkthroughs, and reference material they can reread.
- The repository itself is the primary text. Lessons point at exact files and
  lines rather than restating them at length.

## Out of scope

- Deep Fastify plugin internals beyond what this repository uses.
- Drizzle or PostgreSQL performance tuning.
- Frontend / micro-frontend implementation.
- Production infrastructure beyond understanding the operational posture.
