# Invariants cheat sheet

The rules the service promises to keep, where each is enforced, and what a
violation returns. When a change seems to require breaking one of these, it is
probably a product decision, not an implementation detail.

## Identity and Roles

| Invariant                                                                                          | Enforced in                                                                                                                   | Failure                                                                   |
| -------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| Emails are compared case-insensitively                                                             | `normalizeEmail()` in `src/lib/text.ts`, called on register/login/Google                                                      | —                                                                         |
| A live email is unique; a soft-deleted email is reusable                                           | Partial unique index `ix_users_email ... WHERE deleted_at IS NULL` (`src/db/schema/users.ts:42`) plus register pre-check      | `409 conflict` on register; `409 email_taken` when Google refuses to link |
| A live Google subject is unique                                                                    | Partial unique index `ix_users_google_sub`                                                                                    | Race backstop re-reads by subject                                         |
| Google sign-in matches on subject, never email, and never links to an existing password account    | `src/modules/auth/index.ts:171-184`                                                                                           | `409 email_taken`                                                         |
| A User always holds at least one Role                                                              | `PUT /users/:id/roles` and registration                                                                                       | `400 empty_roles`                                                         |
| A Role set has no duplicates and only live Roles                                                   | `src/modules/users/index.ts:208-243`                                                                                          | `400 duplicate_roles`, `400 unknown_role`                                 |
| An inactive Role cannot be newly added, but may be retained                                        | `src/modules/users/index.ts:237-243`                                                                                          | `400 inactive_role`                                                       |
| System Roles (`rol_admin`, `rol_member`) cannot be deactivated or deleted                          | `src/modules/roles/index.ts`                                                                                                  | `400` with system-role detail                                             |
| A Role held by a User cannot be deleted                                                            | `src/modules/roles/index.ts`                                                                                                  | `409`/`400` role-in-use                                                   |
| The last live Administrator cannot lose the Role or be deleted                                     | `liveAdministratorCount()` under a `FOR UPDATE` lock on the Admin Role row (`src/modules/users/index.ts:245-260`, `:364-378`) | `409 last_administrator` / `403 forbidden`                                |
| An Administrator cannot delete their own account                                                   | `src/modules/users/index.ts:376-378`                                                                                          | `403 forbidden`                                                           |
| Deleting a User keeps their Tasks but unassigns them, revokes Sessions, then soft-deletes the User | `src/modules/users/index.ts:380-391`                                                                                          | —                                                                         |

## Tasks

| Invariant                                                                                       | Enforced in                                                       | Failure                   |
| ----------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- | ------------------------- |
| Status follows `todo → in-progress → done`; `done` is terminal                                  | `applyStatusTransition()` in `src/modules/tasks/index.ts:125-158` | `400 validation_error`    |
| `blocked` is entered from `todo`/`in-progress` and unblocks to the prior state; never to `done` | Same function                                                     | `400 validation_error`    |
| A Task cannot be created already `done`                                                         | `src/modules/tasks/index.ts:232-235`                              | `400 validation_error`    |
| A Task born `blocked` remembers `todo` as its prior state                                       | `src/modules/tasks/index.ts:248-249`                              | —                         |
| A non-Administrator may mutate only a Task assigned to them                                     | `ensureAssigneeOrAdmin()` (`src/modules/tasks/index.ts:96-112`)   | `403 forbidden`           |
| A caller cannot acquire someone else's Task by setting the assignee                             | Ownership is checked before body semantics (`:411-414`)           | `403 forbidden`           |
| An Assignee must be a live User                                                                 | `requireLiveAssignee()`                                           | `400 validation_error`    |
| Bulk update applies each row independently and reports per-id failures                          | `src/modules/tasks/index.ts:280-367`                              | `200 { updated, failed }` |

## Visibility and audit

| Invariant                                                                         | Enforced in                                    | Failure                             |
| --------------------------------------------------------------------------------- | ---------------------------------------------- | ----------------------------------- |
| Deleted rows are invisible to reads, lists, counts, and aggregates                | `isNull(...deletedAt)` in every query          | Treated as absent: `404` or omitted |
| Deleted rows are immutable through the API                                        | Lookups return only live rows before any write | `404`                               |
| Every write moves the audit pair; a same-value write still advances `updated_at`  | `advanceAuditTime()` in `src/lib/audit.ts:61`  | —                                   |
| Creation records creator and creation time in one stamp                           | `stampCreation()`                              | —                                   |
| Deletion records deleter, deletion time, and advances the pair                    | `markDeleted()`                                | —                                   |
| Audit actors are self-references; deleting an actor nulls the reference           | `ON DELETE SET NULL` foreign keys              | —                                   |
| Membership rows (`user_roles`) survive User soft-delete and have no audit columns | `src/db/schema/user-roles.ts`                  | —                                   |

## Sessions and credentials

| Invariant                                                                                                 | Enforced in                                                    | Failure                                 |
| --------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- | --------------------------------------- |
| Access tokens are short-lived JWTs (`sub`, `sid`, `pv`)                                                   | `createAccessToken()` in `src/lib/auth-tokens.ts:27`           | —                                       |
| Every authenticated request reloads the live User and checks `pv`                                         | `resolveAuthenticated()` in `src/lib/auth-guards.ts:63-87`     | `401 unauthorized`                      |
| Roles are never trusted from the token; they are read from the database                                   | Guards call `isAdministrator()` per request                    | `403 forbidden`                         |
| Refresh tokens are stored only as SHA-256 hashes                                                          | `hashToken()`                                                  | —                                       |
| Refresh rotates the token and extends the Session                                                         | `src/modules/auth/index.ts:431-449`                            | —                                       |
| Presenting the previous refresh token revokes the Session                                                 | `src/modules/auth/index.ts:412-420`                            | `401 unauthorized`                      |
| Logout revokes the Session; the current access token still works until it expires                         | `src/modules/auth/index.ts:597-601`                            | —                                       |
| A Password reset consumes the Reset token atomically, bumps `password_version`, and revokes every Session | `src/modules/auth/index.ts:553-580`                            | `400 invalid_token` on bad/reused token |
| A Password change verifies the current password, keeps the current Session, and revokes all others        | `src/modules/password/index.ts`                                | `400 validation_error`                  |
| A Google-only User has no password and cannot use Password change until a reset sets one                  | `hashedPassword === null` checks                               | `400 validation_error`                  |
| Reset tokens are single-use and only the newest per User is valid                                         | `DELETE` + `INSERT` on request; `used_at` update on redemption | `400 invalid_token`                     |

> **Access-token revocation window.** Guards verify the JWT and reload the User,
> but they do not read the Session row. Revoking a Session stops _refresh_; the
> already-issued access token remains valid until its 15-minute expiry. A
> Password reset is the exception that kills access tokens immediately, because
> it increments `pv`.

## HTTP and operations

| Invariant                                                                | Enforced in                                                   | Failure                                |
| ------------------------------------------------------------------------ | ------------------------------------------------------------- | -------------------------------------- |
| Schema failures are `422 validation_error`                               | Global error handler (`src/plugins/error-handler.ts:40-51`)   | `422`                                  |
| Semantic failures are `400`; conflicts `409`                             | Modules throw `ProblemDetailError`                            | `400` / `409`                          |
| All errors use the RFC 9457 envelope with a stable `code`                | `buildProblemDetail()` in `src/lib/errors.ts:69`              | —                                      |
| Every success response matches the contract's declared status and schema | `tests/contract/success-responses.test.ts`                    | Test failure                           |
| Every contract path/method/`operationId` is registered                   | `tests/contract/operations.test.ts`                           | Test failure                           |
| Auth routes are rate-limited per IP and per path                         | `src/plugins/auth-rate-limit.ts`                              | `429 too_many_requests`                |
| Readiness reflects database connectivity; liveness does not              | `src/modules/health/health.routes.ts`                         | `503` from `/ready`                    |
| SSE and auth rate limiting are in-process, so phase 1 is one replica     | `src/modules/events/bus.ts`, `src/plugins/auth-rate-limit.ts` | Operational constraint, not a response |

See also: [architecture map](architecture-map.md) · [glossary](glossary.md) ·
[course index](../README.md)
