# Soft delete and audit columns

Status: Accepted.

## Context

Tasks, Roles, and Users were destroyed on DELETE and recorded no creator or last
writer. Deletion was therefore unrecoverable, and it permanently consumed
identifiers: a deleted account's email could never be registered again, and a
deleted Role's title could never be reused through the API. A developer copying
this template also had no way to answer "who created this Task?", "who last
changed this Role?", or "what happened to the User who left?".

## Decision

Deletion of a User, Role, or Task is a **soft delete**. A nullable deletion
instant is the flag, accompanied by the User who performed the deletion; the row
stays in storage and is retained indefinitely. Deleted rows behave exactly like
rows that never existed: a Deleted Task or Role returns 404 on GET, PATCH, and
DELETE, and repeated deletion returns 404. A Deleted User is an inert identity —
access-token resolution, login, refresh, and the event stream reject it with 401
— and deleting a User revokes its active sessions and unassigns its Tasks rather
than deleting them. Deleted rows are excluded from every list, `x-total-count`,
dashboard aggregate, and bulk operation; a Deleted id in a bulk request reports
the existing `not_found` reason. Guards count live rows only: the
last-Administrator guard ignores Deleted Users, and a Role held only by Deleted
Users can be Deleted.

Every User, Role, and Task carries the audit columns `createdAt`, `updatedAt`,
`createdBy`, and `updatedBy`. They are server-managed: they are never accepted
from request bodies, are ignored if supplied, and are exposed as User ids.
Timestamps and actors are last-writer snapshots written as one atomic pair, so
`updatedAt` cannot advance without `updatedBy`. Creation records the initial
last writer; self-registration records the new User as its own creator; seeded
System Roles, the seeded first Administrator, and legacy rows have a null Audit
actor, so unknown attribution is never fabricated. Login, refresh, and logout
write only Session rows and leave the User's audit pair untouched. There is no
change-history table: the audit fields answer "who last touched this?" but not
"what did it look like before?".

Uniqueness applies to live rows only. `users.email` and the case-insensitive
Role title are partial unique indexes over rows that are not Deleted, so a
Deleted email can be registered again as a brand-new User identity with no link
to the old row, and a Deleted Role's title can be reused. Live duplicates still
conflict.

Session is deliberately excluded from both the audit and soft-delete columns: its
lifecycle is credentials, not workspace content, and it keeps its purpose-built
`createdAt`, `expiresAt`, and `revokedAt`.

## Alternatives considered

- **Keep hard delete.** Rejected: it destroys attribution, makes deletion
  unrecoverable, and permanently consumes identifiers, which the template's
  problem statement calls out directly.
- **A boolean `isDeleted` flag.** Rejected in favour of a nullable instant,
  which records when the row was Deleted as well as that it was, without a
  separate redundant flag.
- **Global query filtering.** Rejected: an implicit filter hides which reads
  opt in and is easy to bypass; every soft-deletable lookup instead uses one
  explicit live helper.
- **Global uniqueness with identifier tombstones.** Rejected: it preserves the
  status-quo defect that a Deleted identifier can never be reused. Partial
  indexes over live rows preserve uniqueness where it matters.
- **A full audit log or per-field history.** Rejected for now: last-writer
  snapshots give attribution at a fraction of the complexity. A history table
  would be a separate, deliberate decision.
- **Restore, trash views, and purge/retention jobs.** Deliberately not built
  now. Deleted rows are retained indefinitely; restore and purge are follow-up
  work, not part of this decision.

## Consequences

- Storage grows without bound until a purge/retention feature is added.
- Every read of a soft-deletable table must opt in to the live filter. The
  helper makes the filter explicit, but forgetting it silently leaks Deleted
  rows.
- Uniqueness relies on partial indexes that are declared on the models and
  recreated in the migration for both SQLite and PostgreSQL.
- Deleting a User has side effects — session revocation and Task unassignment —
  that a hard delete did not need.
- The API contract exposes the audit fields but not the deletion columns; the
  Deleted state is observable only through 404/401 and absence from reads.
- Attribution is a last-writer snapshot, not a trail: an earlier editor is
  overwritten and cannot be recovered from the audit columns.
