# Cutover verification report (local)

> **Historical record.** The Python implementation and the cutover scripts were
> removed in [#22](https://github.com/phuclecong/template-fastify/issues/22).
> This report is retained only as evidence from the verification window; the
> commands and script paths below no longer exist in the working tree.

Ticket: [#20 Cutover verification](https://github.com/phuclecong/template-fastify/issues/20).
Scope: local-only, production-like verification. No Supabase, remote database,
deployment, or production data was read or contacted. `docs/openapi.yaml` was
not modified.

- Base: `26effa3` (`integration/fastify-port`)
- Branch: `ticket/20-cutover-verification`
- Date: 2026-12-03
- Local tooling: PostgreSQL 18.6 (Homebrew), Node 25.6.0, pnpm 11.10.0,
  Python 3.12.15, uv 0.13.5, Playwright 1.65.0 / Chromium 1254.

Raw golden output: [cutover-golden-report.json](./cutover-golden-report.json).

## Result summary

| Gate                                              | Result                                                                                          |
| ------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| Original Alembic schema on a fresh local database | Passed                                                                                          |
| Fastify `db:baseline` (stamp, no DDL)             | Passed; public schema byte-for-byte unchanged                                                   |
| Fastify `db:migrate` after the stamp              | Passed; no-op, one ledger row                                                                   |
| Fastify `db:seed`, run twice                      | Passed; System Roles present, first Administrator created once, seed idempotent                 |
| Golden FastAPI vs Fastify requests                | 67/67 steps match; 0 unexplained differences                                                    |
| Full Vitest suite + contract conformance          | 43 files / 571 tests passed                                                                     |
| `pnpm run typecheck`                              | Passed (exit 0)                                                                                 |
| `pnpm run lint`                                   | Passed (exit 0)                                                                                 |
| Host real-backend password auth                   | Passed (Playwright)                                                                             |
| Host real-backend Dashboard (non-live)            | 4/4 passed (Playwright)                                                                         |
| Host live Dashboard update                        | Passed via standalone probe; the checked-in spec is blocked by a relative fetch (details below) |

## 1. Local production-like clone

Script: `scripts/verify-cutover/clone.sh` (fixture:
`scripts/verify-cutover/seed-pre-existing.sql`, assertions:
`scripts/verify-cutover/verify-clone.ts`).

The script refuses to run against a non-loopback host or a database without the
`template_fastify_` prefix, and refuses to run if the worktree contains `.env`,
`.env.local`, or `.env.production.local`. It uses only `127.0.0.1`.

```bash
scripts/verify-cutover/clone.sh
```

Observed:

```text
Creating fresh local database template_fastify_cutover_clone at 127.0.0.1:5432
Applying the original FastAPI/Alembic schema
  ... 10 Alembic revisions applied (initial .. add_user_roles_join_table)
application tables: 7
Inserting representative synthetic pre-existing data
fixture counts: users=4 roles=5 user_roles=5 tasks=6 sessions=1
Running Fastify db:baseline (stamps the introspected baseline, no DDL)
Baseline recorded without running DDL.
Running Fastify db:migrate (must be a no-op after the baseline stamp)
Migrations applied.
Drizzle ledger records 1 baseline migration(s).
Comparing the public schema before and after baseline + migrate
Public schema is byte-for-byte unchanged.
Running Fastify db:seed (System Roles + optional first Administrator)
Seed complete: 0 system role(s), 1 administrator(s).
Seeded administrator cutover-admin@example.com exists with rol_admin.
Rows survived: users=4, roles=5, user_roles=5, sessions=1, tasks=6; table OIDs unchanged.
Running db:seed a second time to prove idempotency
Seed complete: 0 system role(s), 0 administrator(s).
Seed is idempotent; table counts unchanged
  (alembic_version=1, password_reset_tokens=0, roles=5, sessions=1,
   tasks=6, user_roles=6, users=5).
```

What this proves:

- The original FastAPI/Alembic schema is the starting point; no Fastify DDL ran.
- `db:baseline` records the baseline without creating tables; `db:migrate` does
  not replay it.
- Every pre-existing fixture row (including a Deleted User, a Deleted Role, a
  Deleted Task, and a Session) survived.
- Table OIDs and the `pg_dump --schema-only` public schema are unchanged, so
  nothing was dropped and recreated.
- The seed creates the Administrator once and is idempotent on a second run.

## 2. Golden FastAPI vs Fastify request comparison

Script: `scripts/verify-cutover/golden-requests.sh` (driver:
`scripts/verify-cutover/golden-requests.ts`).

Two equivalent local databases are built from the original Alembic schema and
the same synthetic fixture. FastAPI runs on `127.0.0.1:8100`; Fastify runs on
`127.0.0.1:8101`. The driver sends an identical sequence, keeps per-service ids
and tokens, normalizes generated UUIDs, custom Role ids, JWTs, refresh tokens,
and server-generated "now" timestamps, then compares status, relevant headers,
and body values. Fixture ids, fixture timestamps, emails, and array order are
compared exactly.

```bash
scripts/verify-cutover/golden-requests.sh
```

Observed:

```text
67/67 steps match exactly; 83 accepted difference(s), 0 unexplained.
Report: docs/deploy/cutover-golden-report.json
```

Coverage by domain:

| Domain                                                           | Steps          | Result                                            |
| ---------------------------------------------------------------- | -------------- | ------------------------------------------------- |
| CORS preflight                                                   | 1              | Match, with reviewed metadata differences         |
| Auth (login, register, refresh rotation, reuse, logout)          | 8              | Exact                                             |
| Users (profile, directory, role sets, delete)                    | 16             | Exact                                             |
| Roles (reads, writes, bulk, reuse, delete)                       | 12             | Exact                                             |
| Tasks (create, read, update, status machine, list, bulk, delete) | 24             | Exact                                             |
| CSV export and import preview/apply                              | included above | Exact (CSV bytes normalized for generated ids)    |
| Dashboard summary                                                | 1              | Exact                                             |
| Error envelopes                                                  | 5              | Stable fields exact; wording differences reviewed |
| **Total**                                                        | **67**         | **0 unexplained**                                 |

Critical behavior verified exactly on both services: register/login/refresh
rotation and stale-token reuse, logout, `/users/me` read and update, users
directory counts and `x-total-count`, Role-set replacement including
`last_administrator`/`empty_roles`/`duplicate_roles`/`unknown_role`, Role
System Role protection and bulk per-id failures, Task create/read/update and
the illegal-transition rejection, multi-valued Task filters, due-date
strictness, CSV export bytes, import preview/apply results, bulk updates,
Dashboard aggregates, soft-delete invisibility, and the RFC 9457
`type/title/status/detail/code/message` envelope.

### Differences found and disposition

1. **SSE cross-origin headers were missing (genuine bug, fixed).**
   `GET /api/v1/events` calls `reply.hijack()` and writes the socket itself, so
   `@fastify/cors`'s `onSend` hook never ran. The Host's cross-origin
   `EventSource` was blocked and the Dashboard showed Offline. The reference's
   `CORSMiddleware` adds the header to the streaming response. Fixed in
   `src/modules/events/index.ts`; regression coverage added in
   `tests/integration/events.test.ts`. Verified by the Host reaching "Live" and
   by the standalone live-update probe below.

2. **Malformed JSON returned `400 invalid_request` (genuine bug, fixed).**
   Fastify's default JSON parser reported `400 invalid_request`; the reference
   (Pydantic) and ADR-0012 use `422 validation_error`. Hand-parsed scopes
   (profile, Role sets, Google sign-in, import) keep their intentional
   `400`/`422` semantics. Fixed in `src/plugins/error-handler.ts`; the golden
   step `errors-malformed-json` now matches `status`, `code`, `title`, and
   `type`.

3. **CORS preflight metadata was aligned (configuration, not a contract
   change).** `src/plugins/cors.ts` now uses the reference's 600-second
   max-age, reflects the requested allow-headers (rather than a fixed list),
   and at the time also advertised `QUERY`; `QUERY` was later removed because
   the API uses no non-standard verbs.

4. **Accepted: Fastify exposes `X-Total-Count`, `Content-Disposition`, and
   `X-Request-Id` cross-origin; FastAPI exposed none.** This is additive and
   required by the Host to read table counts and downloads when the API is a
   different origin. It accounts for 67 of the 83 accepted differences (one per
   response).

5. **Accepted: preflight status/body/vary/content-type metadata.** FastAPI
   answers `200 text/plain "OK"` with Starlette's full `Vary` set;
   `@fastify/cors` answers `204` with no body and a narrower `Vary`. The Vitest
   CORS suite pins `204`. Both are successful preflights, and
   allow-origin/methods/headers/credentials/max-age are equivalent.

6. **Accepted: human-readable `detail`/`message` wording (12 differences).**
   Pydantic and Zod phrase validation failures differently, and the reference's
   generic 404 is `"Not Found"` while Fastify names the route. `type`, `title`,
   `status`, and the stable `code` match exactly in every case; clients branch
   on `code`.

No difference was left unexplained, and no endpoint changed its stable
status/code behavior other than the malformed-JSON fix above.

## 3. Full ported suite and contract conformance against the clone

The clone database from section 1 was used as both `TEST_DATABASE_URL` and
`DATABASE_URL`. Vitest creates one isolated schema per worker and applies the
Drizzle migrations there; the public clone data is untouched.

```bash
TEST_DATABASE_URL=postgresql://paul@127.0.0.1:5432/template_fastify_cutover_clone \
DATABASE_URL=postgresql://paul@127.0.0.1:5432/template_fastify_cutover_clone \
pnpm test
```

Observed:

```text
Test Files  43 passed (43)
     Tests  571 passed (571)
```

The final count includes two new SSE CORS regression tests added with the fix
above (the final run shared the machine with `typecheck` and `lint`; an earlier
uncontended run completed in about 31 seconds). It includes
`tests/contract/operations.test.ts`,
`tests/contract/responses.test.ts`, and
`tests/contract/success-responses.test.ts`. The contract coverage allowlist is
empty.

Typecheck and lint:

```bash
pnpm run typecheck   # tsc --noEmit, exit 0
pnpm run lint        # eslint ., exit 0
```

`docs/openapi.yaml` was not changed:

```bash
git diff --exit-code -- docs/openapi.yaml   # no output, exit 0
```

## 4. Host real-backend smoke

Frontend checkout: `/Users/paul/code/template-reactjs-micro-frontend` (existing
dependencies and Chromium 1254 were already installed; no source was modified).
The Host was served with:

```text
VITE_API_URL=http://127.0.0.1:8000/api/v1
VITE_MOCK_LIVE_ACTIVITY=false
VITE_GOOGLE_CLIENT_ID=""
```

A local Fastify instance ran on `127.0.0.1:8000` against a dedicated local
database (`template_fastify_frontend_smoke`) seeded with
`admin@example.com` / `adminpass` and one Task. CORS allowed
`http://localhost:5173`, `http://localhost:5174`, and
`http://localhost:5175`.

The frontend's `.env` files were not read. Process environment values take
precedence in Vite, so `VITE_API_URL` selected real-backend mode and disabled
the MSW worker.

### Passed

Password auth flow:

```bash
cd /Users/paul/code/template-reactjs-micro-frontend/apps/host
node scripts/free-ports.mjs
VITE_API_URL=http://127.0.0.1:8000/api/v1 \
  pnpm exec playwright test e2e/auth.spec.ts \
  --grep "register → login → logout" --reporter=line
# 1 passed (6.9s)
```

Dashboard paths except the Live mutation:

```bash
VITE_API_URL=http://127.0.0.1:8000/api/v1 \
  pnpm exec playwright test e2e/dashboard.spec.ts \
  --grep-invert "Live event" --reporter=line
# 4 passed (9.3s)
```

This includes direct load and refresh of the Dashboard Remote inside the Host
shell, sidebar navigation with the shell kept mounted, Vietnamese locale
switching, the `Live` status, and the accessible chart table.

Live update end-to-end probe (standalone, outside the frontend source):
log in as the seeded Administrator, wait for the Dashboard's `Live` status,
read the total/open KPIs, `POST /api/v1/tasks` directly to Fastify from the
page, then observe the KPIs refetch from the SSE invalidation.

```json
{
  "ok": true,
  "mutationStatus": 201,
  "totalBefore": 2,
  "totalAfter": 3,
  "openBefore": 2,
  "openAfter": 3,
  "liveStatus": "Live"
}
```

### Blocked: the checked-in live-update spec

```bash
VITE_API_URL=http://127.0.0.1:8000/api/v1 \
  pnpm exec playwright test e2e/dashboard.spec.ts \
  --grep "dashboard refreshes its Task summary from a Live event" --reporter=line
```

Result: `1 failed`. The test reaches `Live`, then fails at
`apps/host/e2e/dashboard.spec.ts:142`:

```text
expect(status).toBe(201)
Expected: 201
Received: 404
```

Precise blocker: the spec mutates with `fetch("/api/tasks", ...)` (a relative
URL). In real-backend mode the page origin is the Host dev server
(`http://localhost:5173`), not the API, so the mutation never reaches Fastify;
the Host returns its SPA 404. The same spec passes in its designed MSW mode,
where `"/api/tasks"` is intercepted. Fixing it requires a frontend test change
(use the configured `apiUrl` or an absolute backend URL); this ticket must not
modify frontend source. The standalone probe above verifies the underlying
live-update behavior against Fastify.

### Not attempted

Most other e2e specs depend on the mock seed fixtures
(`member@example.com`/`memberpass`, `bob@example.com`/`bobpass`,
`Grace Google`) and mock-only behavior such as the demo Google path and the
mock live simulator. They are not real-backend-compatible without changing
frontend source or providing a real Google ID token. Only the
real-backend-compatible auth and Dashboard subset above was attempted.

## 5. Locally verified vs production-only

Locally verified:

- Alembic schema, baseline stamp, no-op migrate, idempotent seed, row survival,
  and no DDL drift.
- Golden behavior parity on the critical endpoints.
- Full ported suite, contract conformance, typecheck, lint.
- Host real-backend auth, Dashboard reads, CORS, SSE, and live KPI updates.

Requires production credentials/access (not executed; see the runbook):

- Supabase clone/direct connection and production backup/restore.
- Registry image build/push/pull and tag/digest recording.
- Container start/stop, DNS/load-balancer changes, and the maintenance window.
- Production SMTP delivery and real Google token verification.
- OTLP/Prometheus/Grafana scraping and alerting.
- Multi-browser and real-user traffic.

## Reproduction

```bash
# 1. Clone/baseline/migrate/seed verification
scripts/verify-cutover/clone.sh

# 2. Golden FastAPI vs Fastify comparison
scripts/verify-cutover/golden-requests.sh

# 3. Full suite + contract conformance against the clone
TEST_DATABASE_URL=postgresql://paul@127.0.0.1:5432/template_fastify_cutover_clone \
DATABASE_URL=postgresql://paul@127.0.0.1:5432/template_fastify_cutover_clone \
pnpm test

# 4. Static gates
pnpm run typecheck
pnpm run lint
```
