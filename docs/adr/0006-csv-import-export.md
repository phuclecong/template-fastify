# CSV import and export

Status: Accepted.

## Context

The Task board supported only single-Task writes. An administrator onboarding a
backlog had to create or edit every Task in its own request, and there was no
portable snapshot of the current filtered view for a spreadsheet, a script, or a
review. We added a seven-column CSV export of the current Task view and an
administrator-only import that accepts already-parsed rows.

Three parts of the design are surprising enough to record: the server never
parses CSV; import must write statuses the normal lifecycle would never produce
from outside; and the two directions must round-trip through one column set.
Separately, the reference frontend already exports client-side, which raises the
question of why a backend export endpoint exists at all.

## Decision

**CSV parsing stays client-side.** `POST /tasks/import` accepts already-parsed
rows (`dryRun` plus `rows`), not a multipart file upload; the client parses the
file, rejects file-level problems, and sends rows. The server never sees CSV
bytes and classifies each row as create, update, or invalid in one pass shared by
preview and apply, so preview and apply cannot disagree. Import is
administrator-only through the existing administrator guard, and one request is
bounded by a 5 MB raw-body cap and the contract's `maxItems: 5000`.

**Import bypasses the Task status machine.** A normal create may not be born
`done`, and `blocked` is entered only from `todo` or `in-progress`. Import writes
`status` directly, so a `done` or `blocked` Task can be exported, edited, and
re-imported; routing through the lifecycle would make the round trip lossy. To
keep normal unblocking working, `previousStatus` is derived: a created `blocked`
Task records `todo`; an update to `blocked` records the current
`todo`/`in-progress` (else `todo`) and leaves it untouched when already
`blocked`; writing any non-`blocked` status clears it; omitting the status column
changes neither.

**Export and import share seven columns.** `id`, `title`, `description`,
`status`, `priority`, `assignee`, and `dueDate` are the common column set, with
`assignee` as an email so the file is human-editable. Export writes every
matching live Task with the same filters and sort as the Task list but without
`_start`/`_end`, as UTF-8 without a BOM, with RFC 4180 minimal quoting and
CRLF-terminated records, `text/csv; charset=utf-8`, and
`Content-Disposition: attachment; filename="tasks.csv"`. Unknown or Deleted ids
are `not_found`; duplicate non-empty ids make every occurrence `duplicate_id`;
empty and absent columns have distinct meanings; and seven reason tokens
(`duplicate_id`, `not_found`, `invalid_title`, `invalid_status`,
`invalid_priority`, `unknown_assignee`, `invalid_due_date`) form the stable
vocabulary.

**The backend export endpoint is authoritative even though the reference
frontend exports client-side.** The reference dashboard uses Refine's
`useExport` with an on-demand Users lookup. `GET /tasks/export` is still declared
in the contract and implemented server-side as the API's own capability: any
authenticated User may call it, it is read-only, and contract coverage pins its
`operationId`. The two may diverge in encoding — the frontend writes a BOM, the
backend does not — without breaking the frontend, whose parser strips the BOM.

## Alternatives considered

- **Server-side CSV parsing or multipart upload.** Rejected: the contract already
  defines a parsed-row body, the client must own file-level errors (parse errors,
  bad headers, oversized files), and keeping bytes out of the API avoids
  reimplementing CSV quirks server-side.
- **Route import through the normal status machine.** Rejected: it would reject
  `done` on create and mis-handle `blocked`, making an exported board impossible
  to re-import unchanged. Deriving `previousStatus` preserves the normal unblock
  behaviour that bypassing the transition would otherwise lose.
- **Different or disjoint import and export column sets.** Rejected: one shared
  seven-column set is what makes export → edit → import lossless and keeps the
  reason vocabulary and the tests aligned.
- **Rely on the frontend's client-side export only.** Rejected: that leaves
  scripts, other API clients, and contract coverage without an export
  capability; a backend endpoint keeps the API self-sufficient.
- **A database migration for import state.** Not needed: Task already stores
  `status`, `previousStatus`, the optional fields, the audit columns, and the
  soft-delete columns.
- **Per-row transactions, asynchronous jobs, locale delimiters, and other
  formats.** Out of scope: an apply commits once, and the API is not a general
  import/export service.

## Consequences

- The API imports only well-formed parsed rows; a broken CSV is a client
  concern, and the server's validation is row-level rather than file-level.
- Import can produce status combinations the normal lifecycle forbids, so any
  future lifecycle change must account for imported rows and the derived
  `previousStatus`.
- The seven columns are now a compatibility surface: adding, removing, or
  reordering one is a breaking change to the round trip and must update both
  directions together.
- The backend export and the reference frontend's export are two implementations
  that can drift; the contract and tests pin the backend one, and the tolerated
  BOM difference lets the frontend consume either file.
- Import is a privileged bulk write behind a 5,000-row / 5 MB cap and a single
  commit: a mid-request failure rolls the whole file back, and per-row
  best-effort applies only to validation, not to commits.
