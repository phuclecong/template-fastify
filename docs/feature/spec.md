# Spec: Template Dashboard API

## Problem Statement

A developer starting a new authenticated dashboard app has to hand-assemble the same backend every time: registration and login with tokens, a role-based user model, a task board with filtering/sorting/pagination, and password handling. There is no single, contract-first FastAPI implementation to copy.

## Solution

Implement the **Template Dashboard API** as a FastAPI service that conforms exactly to the OpenAPI contract in `docs/openapi.yaml`. The service exposes versioned JSON APIs under `/api/v1`, generates its OpenAPI schema from the code, and keeps it in sync with the contract that drives the frontend MSW/TypeScript layer. It is a single-tenant dashboard: one user pool, one task board, and a role-based user model with two seeded System Roles (`Administrator`, `Member`) plus administrator-managed custom Roles.

## User Stories

### Authentication

1. As a visitor, I want to register with a name, email, and password, so that I can get an account.
2. As a visitor, I want my email to be treated case-insensitively (lowercased) at registration, so that `Alice@X.com` and `alice@x.com` are the same account.
3. As a visitor, I want a clear 409 when my email is already taken, so that I know to log in instead.
4. As a visitor, I want registration to return access and refresh tokens plus my user, so that I'm signed in immediately.
5. As a visitor, I want to log in with email and password, so that I can start a session.
6. As a visitor, I want a 401 on a wrong email or password, so that failed logins are indistinguishable but rejected.
7. As an authenticated user, I want to exchange my refresh token for a new access token, so that I stay signed in without re-entering my password.
8. As an authenticated user, I want refresh to rotate the refresh token (and reject reuse of a stale one), so that a stolen refresh token is detected.
9. As an authenticated user, I want logout to revoke my session, so that the refresh token stops working.
10. As a registrant, I want my account created with the Member System Role, so that only administrators grant elevated access.

### Users & roles

11. As an authenticated user, I want to fetch my own profile (`GET /users/me`), so that the client can rehydrate my session without a full login.
12. As a non-administrator, I want to list all users in the workspace, so that I can pick an assignee for a task.
13. As an authenticated user, I want to list all users with pagination, so that the user management screen scales.
14. As an administrator, I want to replace another user's complete Role set with active Roles, so that I can grant or revoke administrative access and organise the workspace.
15. As an administrator, I want a guard that prevents removing the Administrator Role from — or deleting — the last Administrator, so that the workspace can never be left admin-less.
16. As an administrator, I want to delete a user, so that I can remove someone from the workspace.
17. As an administrator, I want deleting a user to leave their tasks unassigned (not delete them), so that no work is silently lost.
18. As an administrator, I want to be unable to delete my own account, so that deletion always goes through another administrator.
19. As an administrator, I want to create the first administrator via a deterministic seed (env var), so that a fresh deploy is not locked out.

### Tasks — creation & editing

20. As an authenticated user, I want to create a task with just a title, so that I can capture work quickly.
21. As an authenticated user, I want to create a task with optional description, status, priority, assignee, and due date, so that I can capture full detail up front.
22. As an authenticated user, I want a new task to default to `todo`, so that tasks don't appear in arbitrary states.
23. As an authenticated user, I want to be able to create a task directly in `in-progress` or `blocked`, but not `done`, so that `done` is only ever reached by a transition.
24. As a non-administrator, I want to edit a task I am assigned to, so that I can keep my work current.
25. As a non-administrator, I want to be forbidden (403) from editing a task assigned to someone else, so that tasks are owned by their assignee.
26. As a non-administrator, I want to reassign or unassign my own tasks, so that I can hand work off.
27. As a non-administrator, I want to be unable to acquire someone else's task by setting its assignee to myself, so that self-assignment can't bypass ownership.
28. As an administrator, I want to edit or reassign any task, so that I can keep the board correct.
29. As an authenticated user, I want to update a single field without touching others, so that partial updates are safe.
30. As an authenticated user, I want an explicit `null` to clear an optional field (unassign, clear due date), so that clearing is unambiguous.
31. As an authenticated user, I want to move a task through `todo → in-progress → done`, so that status reflects real progress.
32. As an authenticated user, I want to mark a task `blocked` from `todo` or `in-progress`, so that I can flag a dependency.
33. As an authenticated user, I want unblocking a task to return it to its prior state, so that the pause is reversible.
34. As a non-administrator, I want to delete a task I am assigned to, so that I can remove my own work.
35. As a non-administrator, I want to be forbidden (403) from deleting someone else's task, so that ownership is respected.
36. As an authenticated user, I want to fetch a single task by id, so that the client can deep-link to it.
37. As an authenticated user, I want a 404 for a task id that doesn't exist, so that missing resources are clear.

### Tasks — listing, filtering, sorting, pagination

38. As an authenticated user, I want to list all tasks, so that I can see the whole board.
39. As an authenticated user, I want to filter tasks by a case-insensitive substring on the title (`q`), so that I can search.
40. As an authenticated user, I want to filter by one or more statuses, so that I can see only what's `todo`, `in-progress`, `done`, or `blocked`.
41. As an authenticated user, I want to filter by one or more priorities, so that I can triage by importance.
42. As an authenticated user, I want to filter by one or more assignees (or the literal `unassigned`), so that I can see a group's workload.
43. As an authenticated user, I want to filter by a due-date instant range (`dueDate_gte`/`dueDate_lte`), so that I can see what's due soon.
44. As an authenticated user, I want to paginate with `_start`/`_end`, so that I don't fetch the whole board at once.
45. As an authenticated user, I want an `x-total-count` header with the total matching count, so that the client can render "N of M".
46. As an authenticated user, I want to sort by `title`, `status`, `priority`, or `dueDate`, so that I can order the board my way.
47. As an authenticated user, I want `asc`/`desc` control, so that sorting direction is explicit.
48. As an authenticated user, I want enum fields (`status`, `priority`) to sort in their declared order, so that sorting is meaningful rather than alphabetical.

### Bulk update

49. As an authenticated user, I want to update status, priority, and/or assignee across many tasks in one request, so that I can batch triage.
50. As a non-administrator, I want bulk update to apply only to my own tasks and report per-id failures for the rest, so that a mixed batch is safe and transparent.
51. As an authenticated user, I want a bulk response reporting the count updated and the per-id failures, so that I can act on what didn't apply.

### Tasks — CSV import & export

#### Import

52. As an administrator, I want to preview a parsed CSV before any write, so that I can see what the import would do.
53. As an administrator, I want the preview to report how many rows would create, update, or fail, so that I can judge the file at a glance.
54. As an administrator, I want each invalid row identified by its 1-based file line and a stable reason, so that I can fix the file.
55. As an administrator, I want a dry run to write nothing, so that previewing is safe.
56. As an administrator, I want to apply the same rows after previewing, so that the write matches what I approved.
57. As an administrator, I want per-row created/updated/failed results, so that I know exactly what happened.
58. As an administrator, I want valid rows to apply even when other rows are invalid, so that one bad row does not discard the file.
59. As an administrator, I want an apply to commit as one transaction, so that a mid-request failure cannot leave a half-imported file.
60. As an administrator, I want a row with an empty or omitted id to create a Task, so that new work can be added.
61. As an administrator, I want a row with a known live id to update that Task, so that existing work can be corrected.
62. As an administrator, I want a row with an unknown or Deleted id to fail as `not_found`, so that I do not accidentally create a Task with a stale id.
63. As an administrator, I want duplicate non-empty ids in one file to make every occurrence invalid, so that two rows cannot claim one Task.
64. As an administrator, I want only the columns present in a row to be written, so that a partial row does not erase fields it omits.
65. As an administrator, I want an empty cell to clear an optional field, so that the file can blank a value.
66. As an administrator, I want an empty status to default to `todo` on a create, so that new Tasks have a valid starting status.
67. As an administrator, I want an empty status on an update to fail, so that a blank cell cannot silently change lifecycle state.
68. As an administrator, I want status and priority values to be exact lowercase enums, so that the file is unambiguous.
69. As an administrator, I want an invalid status or priority to fail only that row, so that other rows still apply.
70. As an administrator, I want an empty priority cell to clear the Priority, so that triage can be removed.
71. As an administrator, I want to assign by email, so that the file is human-editable.
72. As an administrator, I want an unknown or Deleted assignee email to fail that row, so that no Task points at a nonexistent User.
73. As an administrator, I want an empty assignee cell to leave the Task unassigned, so that the file can express "nobody".
74. As an administrator, I want an empty due date cell to clear the due date, so that the file can remove a deadline.
75. As an administrator, I want a due date to be an ISO 8601 instant with `Z` or an offset, so that all rows are unambiguous.
76. As an administrator, I want a date-only due date to fail that row, so that local-midnight ambiguity never enters the board.
77. As an administrator, I want a title to be required and non-empty, so that every Task is identifiable.
78. As an administrator, I want a whitespace-only or over-255-character title to fail that row, so that invalid titles never reach storage.
79. As an administrator, I want description text stored verbatim, so that formatting survives the round trip.
80. As an administrator, I want a whitespace-only description cell to clear the field, so that blanking works like other optional fields.
81. As an administrator, I want import to write status directly rather than through the normal lifecycle, so that `done` and `blocked` Tasks can be exported, edited, and re-imported.
82. As an administrator, I want an imported `blocked` Task to remember a sensible prior state, so that a later normal unblock returns to `todo` or the state it came from.
83. As an administrator, I want the acting administrator recorded as the Audit actor on created and updated Tasks, so that attribution is preserved.
84. As an administrator, I want updated Tasks to advance their audit pair, so that `updatedAt` reflects the import.
85. As an administrator, I want an apply to publish `created` and `updated` live events, so that connected clients refresh the board.
86. As an administrator, I want the import to be limited to 5,000 rows and 5 MB, so that one request cannot overwhelm the service.
87. As a Member, I want import to return 403, so that the endpoint itself enforces administrator-only access.
88. As an API consumer, I want preview and apply to run the same classification, so that they cannot disagree.
89. As an API consumer, I want the seven stable reason tokens, so that clients can translate row failures.
90. As an API consumer, I want failures in the RFC 9457 problem-detail envelope, so that error handling is consistent with the rest of the API.
91. As an API consumer, I want an import with zero rows to succeed with an empty plan or empty results, so that an empty array is a valid no-op.
92. As an API consumer, I want row failures on apply to name the file line, so that I can locate them.
93. As an API consumer, I want created and updated results to carry the Task id, so that I can follow up.

#### Export

94. As an authenticated User, I want to export the current Task view, so that I can take the board offline.
95. As an authenticated User, I want export to honor the same filters as the Task list, so that the file matches what I see.
96. As an authenticated User, I want export to honor the same sort and order, so that the file is ordered as expected.
97. As an authenticated User, I want every matching Task in the file, not just the visible page, so that the export is complete.
98. As an authenticated User, I want the seven shared columns, so that the file can be edited and imported back.
99. As an authenticated User, I want the Assignee as an email, so that the file is human-editable.
100. As an authenticated User, I want an unassigned Task to export an empty assignee cell, so that the file expresses "nobody".
101. As an authenticated User, I want null optional fields as empty cells, so that the file is clean.
102. As an authenticated User, I want due dates as UTC ISO 8601 instants, so that they are portable.
103. As an authenticated User, I want Deleted Tasks excluded, so that the export reflects the live board.
104. As an authenticated User, I want an empty result to be a header-only file, so that the download is still a valid CSV.
105. As an authenticated User, I want the download named `tasks.csv` with `text/csv`, so that browsers and tools recognize it.
106. As an authenticated User, I want UTF-8 without a BOM and RFC 4180-style quoting, so that scripts and spreadsheets both read it correctly.
107. As an authenticated User, I want a final CRLF, so that the file is a standard text file.
108. As an authenticated User, I want the response streamed, so that a large board does not have to be buffered.
109. As an authenticated User, I want export to be read-only, so that it never changes the board or publishes events.
110. As an unauthenticated visitor, I want export rejected with 401, so that the board is not exposed.
111. As an API consumer, I want invalid filter values to return 400 like the list endpoint, so that validation is consistent.
112. As an administrator, I want to export, edit, and re-import without transformation, so that bulk maintenance is one loop.

#### Cross-cutting

113. As an API consumer, I want `GET /tasks/export` declared in the contract with its operationId, so that contract coverage catches drift.
114. As a developer, I want the decisions recorded in an ADR, so that future readers know why import bypasses the status machine and why export is a backend endpoint despite the frontend's client-side export.

### Roles

115. As an authenticated user, I want to list and read Roles, so that I can populate role pickers and inspect a Role.
116. As an authenticated user, I want to filter Roles by title/description substring, status, and creation/update date range, so that I can find a Role in a large catalogue.
117. As an authenticated user, I want to sort and paginate Roles with an `x-total-count` header, so that the role catalogue scales.
118. As an administrator, I want to create a Role with a unique, trimmed title, an optional description, and an optional status, so that I can introduce new assignment labels.
119. As an administrator, I want to partially update a Role's title, description, or status, so that I can correct it without touching other fields.
120. As an administrator, I want System Roles to be protected from deactivation and deletion, so that the workspace always keeps its Administrator and Member roles.
121. As an administrator, I want to delete a Role that is neither a System Role nor held by a User, so that unused labels can be removed.
122. As an administrator, I want to bulk-edit descriptions/statuses and bulk-delete Roles, with per-id failures, so that catalogue maintenance is safe and transparent.

### Dashboard

123. As an authenticated user, I want a workspace-wide Task summary with totals, open, overdue, and completion rate, so that I can see the board's health at a glance.
124. As an authenticated user, I want zero-filled status and priority distributions and the busiest assignees, so that the dashboard charts always have a stable shape.
125. As an operator, I want the summary computed from the whole board for every authenticated user, so that the dashboard reflects the single shared workspace.

### Password

126. As an authenticated user, I want to update my password by providing my current password, so that I can rotate credentials.
127. As an authenticated user, I want a wrong current password to be rejected (400), so that only the account holder can change it.
128. As an authenticated user, I want changing my password to revoke all my other sessions, so that a leaked password locks out other devices.

### Subsequent features

These shipped after the baseline spec; their ADRs are authoritative.

- **Google sign-in** (ADR-0009): `POST /auth/google` verifies a Google ID token
  server-side and exchanges it for the application's own Access and Refresh tokens. A
  verified email owned by an existing password User is refused (`409 email_taken`)
  rather than linked.
- **Password reset** (ADR-0008): `POST /auth/forgot-password` and
  `POST /auth/reset-password` use an anti-enumeration `202`, a hashed single-use Reset
  token valid for 30 minutes, and email delivery; a reset revokes every session.
- **Self-service profile** (ADR-0007): `PATCH /users/me` lets a User change only their
  own name. Email and Roles stay read-only.
- **Many-Role membership** (ADR-0010): a User holds a non-empty Role set through the
  `user_roles` join table; `PUT /users/{id}/roles` replaces the whole set.

### Cross-cutting

129. As an API consumer, I want every error as an RFC 9457 problem detail (`type`, `title`, `status`, `detail`) with a stable `code` and a human-readable `message` alias, so that both machines and the web client can act on it.
130. As an API consumer, I want a stable, documented set of `code` values, so that I can rely on them.
131. As an operator, I want login/register/refresh rate-limited, so that brute-force is slowed.
132. As an operator, I want every contract path/method/operationId checked against the app's generated OpenAPI schema, so that an unimplemented endpoint is caught in CI.

## Implementation Decisions

### Stack

- FastAPI + Python, async endpoints and async database access.
- SQLAlchemy 2.0 async ORM with Alembic migrations.
- Pydantic v2 schemas for request/response validation and serialization.
- PostgreSQL in production; SQLite for local development and tests.
- Argon2id password hashing, minimum 8 characters, no forced character-class rules.
- UUID v4 string identifiers for users and tasks; Roles use `rol_<uuid4>` identifiers, except the two System Roles, whose ids are fixed.

### Contract & conventions

- The OpenAPI spec is the single source of truth; the app implements every operation in `docs/openapi.yaml`, and a test checks path/method/operationId coverage rather than a brittle full-schema diff.
- Base path `/api/v1`.
- Pagination is `_start`/`_end` with an `x-total-count` response header; the same convention applies to `GET /tasks`, `GET /users`, and `GET /roles`.
- Sorting: `_sort` + `_order` (`asc` default), with an id tie-break. Enum fields sort in their declared spec order — `status`: `todo, in-progress, done, blocked`; `priority`: `low, medium, high`. Roles sort by case-insensitive title, status (`active` before `inactive`), `createdAt`, or `updatedAt`.
- PATCH semantics: omitted field = unchanged; explicit `null` = clear.
- Framework-validated endpoints return `422 validation_error` for malformed bodies and query values, `400 validation_error` for semantic failures, and `409 conflict` for conflicts. `PUT /users/{id}/roles` is hand-parsed: structural body failures return `400 invalid_request`, semantic failures use `400 empty_roles`, `duplicate_roles`, `unknown_role`, or `inactive_role`, and blocking the removal of the last Administrator returns `409 last_administrator`.
- Error envelope is RFC 9457: `type`, `title`, `status`, `detail`, plus a stable `code` and an additive `message` alias of `detail`. Fixed `code` set: `validation_error`, `invalid_request`, `invalid_token`, `invalid_google_token`, `invalid_credentials`, `email_taken`, `unauthorized`, `forbidden`, `not_found`, `conflict`, `empty_roles`, `duplicate_roles`, `unknown_role`, `inactive_role`, `last_administrator`, `too_many_requests`, `internal_error`.

### Domain model

- **Single tenant**: one shared workspace, no organization/team boundary.
- **Role**: an assignable entity with a case-insensitive `title` that is unique among live Roles, an optional `description`, and an `active|inactive` status. Two System Roles — Administrator and Member — are seeded with fixed ids, and cannot be deactivated or deleted. Only the Administrator System Role grants administration; custom Roles are assignment labels, not capability grants.
- **User**: identified by a case-insensitive email (lowercased) that is unique among live Users, holding a non-empty Role set by identity. Lifecycle is register → role-set change → delete (Deleted); there is no account status or soft-disable. A Deleted User's email can be registered again as a new, unrelated User.
- **Task**: has `title` (required), optional `description`/`priority`/`dueDate`/`assigneeId`, a `status`, and the audit fields `createdAt`/`updatedAt`/`createdBy`/`updatedBy`. `assigneeId` may be `null` (unassigned).
- **Audit fields**: every User, Role, and Task records `createdAt`, `updatedAt`, `createdBy`, and `updatedBy`, where the actor fields are the User ids of the **Audit actor** (creator and last writer). They are server-managed — never accepted from request bodies and ignored if supplied — and are last-writer snapshots written as one atomic timestamp/actor pair, not a change history. Seeded and legacy rows have a null Audit actor. Session is deliberately excluded and keeps its own `createdAt`/`expiresAt`/`revokedAt`.
- **Deleted**: deletion is soft. A Deleted User, Role, or Task is removed from the workspace but retained in storage indefinitely: it is unreadable and immutable through the API, excluded from lists, `x-total-count`, dashboard aggregates, and bulk operations, and treated as nonexistent (404 for resources, 401 for identities). Uniqueness applies to live rows only, so a Deleted User's email and a Deleted Role's title become reusable.
- **Ownership = assignment**: a non-administrator may update or delete only tasks assigned to them, and may change the assignee only on a task they already own (no self-assignment of others' tasks). Administrators may act on any task.
- **Status machine** (from decisions, not a code prototype):

```
todo → in-progress → done
blocked: entered from todo or in-progress; clearing returns to the prior state
never born done (reject status=done on create)
```

- **Due date**: an ISO 8601 date-time instant. Writes and filter bounds require an explicit offset; date-only values are rejected. Legacy date-only rows are converted to UTC-midnight instants during migration.
- **Dashboard**: workspace-wide Task aggregates — totals, open/overdue/completion rate, zero-filled status and priority distributions, and the five busiest assignees plus the Unassigned bucket.

### Authorization rules

- Self-registration always assigns the Member System Role; the first administrator is seeded via an env var (e.g. `ADMIN_EMAIL`) with the Administrator System Role, not by "first user is administrator".
- `PUT /users/{id}/roles` and `DELETE /users/{id}` are administrator-only. A Role-set replacement is non-empty and duplicate-free, and every id must reference a live Role; unknown, Deleted, and newly added inactive Roles are rejected with 400. A Role the User already holds may remain even when inactive.
- Role create, update, delete, and bulk operations are administrator-only; role list/read is available to any authenticated user.
- Demoting or deleting the last live Administrator is blocked; a Deleted administrator no longer counts. An administrator cannot delete their own account.
- `GET /users` and `GET /users/me` are available to any authenticated user; `/users/me` returns 401 once the User is Deleted.
- Task mutation (update/delete) is allowed for the assignee, or any Administrator; otherwise 403. A Deleted Task returns 404 and cannot be read or mutated.
- Deleting a user soft-deletes the account, revokes all of its active sessions, and sets its tasks' `assigneeId` to `null` (including already-Deleted tasks); the tasks themselves are not deleted.
- System Roles cannot be deactivated or deleted; a Role held by a live User cannot be deleted, while a Role held only by Deleted Users can be.
- Every list, count, dashboard aggregate, assignee check, and bulk operation considers live rows only: Deleted Users, Roles, and Tasks are excluded, and a Deleted id in a bulk request reports `not_found`.

### Auth & session model

- Access token: JWT bearer, 15-minute lifetime, carries the session identifier.
- Refresh token: stateful, stored server-side in a session record; 30-day lifetime, sliding on rotation; rotated on every refresh (single-use — presenting a stale token revokes the whole session).
- `POST /auth/refresh` returns a new `accessToken`, a new `refreshToken`, and the current `user`.
- `POST /auth/logout` revokes the session identified by the access token's session identifier.
- Password change revokes every other session but keeps the current one.
- Deleting a User revokes every active session; a Deleted User's access token, login, refresh, and event stream are rejected with 401.
- Login, refresh, and logout write only Session rows and leave the User's audit fields untouched; a role-set change or password change advances them.
- Email normalization: lowercase + trim before uniqueness check; duplicate among live Users → 409, while a Deleted User's email can be registered again as a new identity.

### Task CSV import & export

- **Shared columns**: import and export use the same seven columns in order — `id`, `title`, `description`, `status`, `priority`, `assignee`, `dueDate` — so an exported file can be edited and re-imported without transformation. `assignee` is a live User's email (matched case-insensitively on import), not an id.
- **Export contract**: `GET /tasks/export` (`operationId: exportTasks`) accepts the same filters as `GET /tasks` — `q`, repeated `status`, repeated `priority`, repeated `assigneeId` (including the literal `unassigned`), `dueDate_gte`, `dueDate_lte`, `_sort`, and `_order` — but never `_start`/`_end`. Any authenticated User may call it; it returns every matching live Task, ordered by the requested sort with the existing id tie-break, and is read-only (no writes, no events). `200` is `text/csv; charset=utf-8` with `Content-Disposition: attachment; filename="tasks.csv"` and no `x-total-count` header; zero matches return the header row only. `400` and `401` reuse the standard problem-detail responses.
- **CSV encoding**: UTF-8 without a BOM, comma delimiter, RFC 4180 minimal quoting (quote a cell only when it contains a comma, quote, CR, or LF; double embedded quotes), and every record — including the last — ends with CRLF. `dueDate` exports as a UTC ISO 8601 instant ending in `Z`; absent optional fields and an unassigned Task (or one pointing at a missing/Deleted User) export as empty cells. The body is streamed.
- **Import contract**: `POST /tasks/import` (`operationId: importTasks`) takes already-parsed rows (`dryRun` plus `rows`), not a multipart upload: the client parses the file and the server never sees CSV bytes. It is administrator-only through the existing administrator guard (a Member receives `403` from the endpoint itself); the raw JSON body is capped at 5 MB (`400 validation_error`) and the contract's `maxItems: 5000` yields `422`. An empty `rows` array is a valid no-op.
- **One classification pass**: preview (`dryRun`) and apply share the same classification, so they cannot disagree. Each row resolves to create, update, or invalid: an empty or whitespace-only `id` creates, a known live id updates, an unknown or Deleted id is `not_found`, and a non-empty id repeated in the file makes every occurrence `duplicate_id`. Only file-level problems (parse errors, unknown or duplicate headers, an empty file, and the row/byte limits) are rejected client-side; every row problem is classified server-side.
- **Empty vs absent cells**: trimming is used only to decide whether a cell is empty; values are otherwise stored verbatim, and enums must be exact lowercase.
  - `title`: present but empty/whitespace-only, or longer than 255 characters, is `invalid_title`; a create without the column is `invalid_title`; an update without the column leaves the title unchanged.
  - `description`: present and empty/whitespace-only clears it; otherwise stored verbatim.
  - `status`: present and empty is `todo` on a create and `invalid_status` on an update; a value outside the four statuses is `invalid_status`; a create without the column takes `todo`; an update without the column leaves it unchanged.
  - `priority`: present and empty clears it; a value outside the three priorities is `invalid_priority`; otherwise written only when present.
  - `assignee`: present and empty means unassigned; otherwise matched case-insensitively against the emails of live Users, and no match is `unknown_assignee`.
  - `dueDate`: present and empty clears it; otherwise it must be an ISO 8601 instant with `Z` or an offset, is normalized to UTC, and a date-only or malformed value is `invalid_due_date`.
- **Reason vocabulary**: the stable tokens are `duplicate_id`, `not_found`, `invalid_title`, `invalid_status`, `invalid_priority`, `unknown_assignee`, and `invalid_due_date`. New reasons are additive, and clients print an unknown reason rather than hide it.
- **Dry run vs apply**: a dry run returns the plan (`create`/`update`/`invalid`, with the target id on updates and the reason token on invalid rows) and a create/update/invalid summary, writing and publishing nothing. An apply reclassifies the same rows, writes valid rows in file order, reports every row as `created`, `updated`, or `failed` (with the reason token and the 1-based file line), carries the Task id on created/updated results, and commits once — a mid-request failure rolls the whole import back. Best-effort describes per-row validation, not per-row commits.
- **Status bypass**: import writes `status` directly rather than through the normal status machine, so `done` and `blocked` Tasks can be exported, edited, and re-imported. `previousStatus` is derived so a later normal unblock still behaves: a created `blocked` Task records `todo`; an update to `blocked` records the Task's current `todo`/`in-progress` as the prior state (from any other current status it records `todo`, and if already `blocked` it is left untouched); writing any non-`blocked` status clears the prior state; omitting the status column leaves both the status and its prior state unchanged.
- **Audit & events**: created Tasks record the acting administrator as creator and last writer; updated Tasks advance their audit pair to the acting administrator; audit fields remain server-managed and are not importable. After the single commit, publish a `created` event with the new Task ids and an `updated` event with the changed ids, so connected clients refetch; a dry run publishes nothing.
- **Shared helper & no migration**: extract the Task list's filter construction and sort/order validation into a shared helper used by both the list and export endpoints, so the two cannot drift. No database migration is required — Task already carries `status`, `previousStatus`, `priority`, `assigneeId`, `dueDate`, the audit columns, and the soft-delete columns.

## Testing Decisions

- **What makes a good test**: assert only on external behavior — HTTP status, response headers (e.g. `x-total-count`; for export `Content-Type`, `Content-Disposition`, and the absence of `x-total-count`), the exported CSV bytes, and JSON body shape/values. Never assert on implementation details (queries, internal call order, table names).
- **The single seam**: the HTTP boundary. Drive the ASGI app through `httpx`/Starlette's `TestClient`, backed by a real per-test SQLite database (not mocks), so persistence and auth paths run for real.
- **Modules exercised (through the seam only)**: auth (register/login/Google/refresh/logout/forgot-password/reset-password), users (list/me/profile update/roles/delete), roles (list/get/create/update/delete/bulk update/bulk delete), tasks (list/get/create/update/delete/bulk/import/export), dashboard (summary), password, and the SSE event stream.
- **Prior art**: none yet (greenfield) — this spec establishes the pattern; later specs should follow it.
- **Coverage emphasis**: authorization boundaries (non-administrator vs Administrator, own-vs-other task, role writes), Role-set replacement and the non-empty/active-Role rules, System Role protection and per-id bulk failure reasons, the status machine (including `done`-on-create rejection and unblock return-to-prior), refresh rotation + reuse detection, last-Administrator guard, multi-valued task filters and date-time due dates, dashboard aggregation edge cases (zero-fill, overdue, assignee ties, Unassigned bucket), migration backfill, Google ID-token verification and the anti-enumeration password-reset flow, the RFC 9457 error shape + stable `code` set + `message` alias, and contract operation coverage.
- **Import/export coverage emphasis**: administrator-only import and the Member `403`; any authenticated User may export, and unauthenticated export returns `401`; every reason token; create/update/invalid classification, preview counts, apply results, and agreement between preview and apply; a dry run writes nothing and publishes nothing while an apply writes, advances audit fields, and publishes `created`/`updated`; duplicate ids, unknown ids, Deleted ids, empty-versus-absent columns, and every empty-cell semantic; the status bypass and `previousStatus` derivation including a later normal unblock; the 5 MB raw-body limit (`400`) and the 5,000-row limit (`422`); export filters, multi-valued filters, due-date bounds, sort order, live-only results, assignee-email resolution, empty cells, CSV quoting for commas/quotes/newlines, no BOM, the final CRLF, header-only output, and the download headers; and an export → import round trip that proves the shared column set and status handling.

## Out of Scope

The following are deferred (tracked as separate GitHub issues, not part of this spec):

- Permission/ACL system or per-role capability grants — custom Roles are assignment labels; only the Administrator System Role grants administration.
- Restore/undelete, trash views, and an `includeDeleted` query parameter — Deleted rows can only be recovered out of band.
- Purge, retention windows, and hard-deletion/erasure jobs — Deleted rows are retained indefinitely.
- A full audit/change-history log, per-field diffs, or an audit trail beyond last-writer snapshots.
- Audit columns on Sessions — Session keeps its own `createdAt`/`expiresAt`/`revokedAt`.
- Settings module (user preferences, theme, language).
- Account status / suspension ("soft-disable"), which is distinct from Deleted.
- Search suggestions/autocomplete beyond the `q` substring filter.
- Third-party integrations (payment, shipping, marketing).
- Bulk delete for tasks.
- Server-side CSV parsing or multipart upload; the client parses the file and the import endpoint accepts already-parsed rows.
- Locale-specific delimiters (for example semicolons), other export formats (JSON, XLSX), and Excel-specific BOM output.
- Import of Users, Roles, or Dashboard data.
- Undo/rollback of an applied import, import history, and background or asynchronous import jobs.
- Frontend changes; the reference frontend already implements the client side.
- Pagination or partial export; export returns the full matching view.
- Importing audit timestamps or actor ids.
- Per-row transactions; an import commits once.
- Changing the normal Task status machine or lifecycle rules.
- General rate limiting beyond the auth endpoints.

## Further Notes

- The contract already lives in `docs/openapi.yaml`; a test asserts every contract path/method/operationId exists in the app's generated OpenAPI, catching unimplemented endpoints without a brittle schema diff.
- The domain vocabulary is defined in `GLOSSARY.md`; use those terms (e.g. "assignee", not "owner"/"handler") in code, tests, and issue titles. Import and export are operations over existing terms, so the glossary is unchanged.
- The current ADRs apply: single-tenant workspace (0001), stateful refresh-token sessions (0002), configurable roles with two System Roles (0004, superseding 0003) and many-Role membership (0010), soft delete with audit columns (0005), CSV import and export (0006), self-service profile updates (0007), password reset (0008), and Google sign-in (0009) — the implementation must not quietly deviate from them.
- The reference dashboard exports client-side with Refine's `useExport` and an on-demand Users lookup, and imports through `POST /tasks/import`. The backend `GET /tasks/export` is the authoritative API capability even though the reference frontend does not call it today. The frontend's export writes a BOM while the backend's does not; its parser strips the BOM, so either file is consumable there.
