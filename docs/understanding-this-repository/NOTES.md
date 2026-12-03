# Teaching notes

## Learner preferences

- **No quizzes, no questions, no exercises that require an answer.** The learner
  asked for straight teaching. Use "follow along" reading instructions and
  "what to notice" observations instead.
- Lessons are saved in `docs/understanding-this-repository/lessons/`.
- Keep every lesson short enough to finish in one sitting (roughly 8–15
  minutes of reading).
- Prefer exact code references (`src/app.ts:139`) and links over long quoted
  code blocks. Quote only the lines that carry the idea.
- Assume a junior developer: explain _why_ a pattern exists before _how_ it is
  implemented.

## Course shape

The course is a guided tour in dependency order, using one running example
(`GET /api/v1/users/me`) wherever possible:

1. Shape of the service and where code lives.
2. Boot sequence and request lifecycle.
3. Anatomy of a module (reading and adding a route).
4. Data layer: schema, soft delete, audit, transactions.
5. Authentication: access tokens, sessions, guards, password lifecycle.
6. The frozen contract and the tests that enforce it.
7. Operations: config, logs, metrics, tracing, health, deployment constraints.

## Working conventions

- Domain language comes from the repository root `GLOSSARY.md`. This workspace's
  [glossary](reference/glossary.md) covers _codebase_ vocabulary only.
- Decisions are cited from `docs/adr/`; behavior from `docs/feature/spec.md`.
- When a new session starts, read the latest files in `learning-records/` (none
  yet) before choosing what to teach next.
- Do not commit or push; the user reviews generated commit messages first.
