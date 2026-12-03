# Understanding this repository

A short course for joining the Template Fastify, just careful explanations, exact file references, and reference sheets to keep.

## How to use this course

Read the lessons in order. Each one takes roughly 10 minutes and ends with the
primary source to read next. Keep the [architecture map](reference/architecture-map.md)
and [invariants cheat sheet](reference/invariants.md) open in a second tab.

| #   | Lesson                                                                             | What it answers                                                     |
| --- | ---------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| 1   | [The shape of the service](lessons/0001-shape-of-the-service.md)                   | What is this, and where does each kind of code live?                |
| 2   | [Boot and the request lifecycle](lessons/0002-boot-and-request-lifecycle.md)       | How does a process start, and how does a request become a response? |
| 3   | [Anatomy of a module](lessons/0003-anatomy-of-a-module.md)                         | How do I read — and safely add — a route?                           |
| 4   | [Data, soft delete, and audit](lessons/0004-data-soft-delete-and-audit.md)         | How are rows stored, hidden, attributed, and kept consistent?       |
| 5   | [Authentication and sessions](lessons/0005-authentication-and-sessions.md)         | How does a request become "this User", and what revokes access?     |
| 6   | [The frozen contract and its tests](lessons/0006-the-frozen-contract-and-tests.md) | What stops the implementation drifting from the API agreement?      |
| 7   | [Operating the service](lessons/0007-operating-the-service.md)                     | What happens in production, and what are its current limits?        |

## Reference shelf

- [Architecture map](reference/architecture-map.md) — layers, modules, lifecycle,
  "where do I change X?"
- [Codebase glossary](reference/glossary.md) — technical vocabulary used here.
- [Invariants cheat sheet](reference/invariants.md) — every promise, where it is
  enforced, what failure it produces.
- [Recipes](reference/recipes.md) — commands, trace-a-route, add-an-endpoint,
  decode-a-failure.
- [Resources](RESOURCES.md) — the trusted external and internal sources.
- [Mission](MISSION.md) — why this course exists.

## The three documents to trust

1. **The contract** — `docs/openapi.yaml` defines the HTTP agreement.
2. **The domain glossary** — `GLOSSARY.md` defines the product words.
3. **The decision records** — `docs/adr/` explain why the code looks this way.

When code and memory disagree, read those three first.

> **Ask your teacher.** Anything unclear can be expanded in chat: a different
> request traced end to end, a file walked through line by line, or a concept
> explained with a smaller example.
