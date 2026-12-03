# 0004 · Data, soft delete, and audit

> **Lesson 4 of 7** · about 14 minutes · [Course index](../README.md)

**You will learn:** how tables are defined, why rows are soft-deleted, how audit
columns stay consistent, and which writes must share a transaction.

**Primary source:** [Drizzle ORM — PostgreSQL schema](https://orm.drizzle.team/docs/column-types/pg)
and [ADR-0005](../../adr/0005-soft-delete-and-audit-columns.md). Then read
[`src/db/schema/`](../../../src/db/schema/) and
[`src/lib/audit.ts`](../../../src/lib/audit.ts).

---

## The schema is deliberately boring

The Drizzle schema in `src/db/schema/` is an **exact mirror of the final legacy
database**, applied as one baseline migration
([`src/db/migrations/0000_baseline.sql`](../../../src/db/migrations/0000_baseline.sql)).
The old migration history was not ported. This is a port, not a redesign
([ADR-0011](../../adr/0011-fastify-drizzle-port-with-frozen-contract.md)).

Six tables:

| Table                   | Purpose                      | Has soft delete? | Has audit columns? |
| ----------------------- | ---------------------------- | ---------------- | ------------------ |
| `users`                 | People and their credentials | Yes              | Yes                |
| `roles`                 | Role catalogue               | Yes              | Yes                |
| `user_roles`            | Membership join              | No               | No                 |
| `tasks`                 | Shared board                 | Yes              | Yes                |
| `sessions`              | Refresh-credential lifecycle | No               | No                 |
| `password_reset_tokens` | One-time reset grants        | No               | No                 |

The two credential tables carry lifecycle columns (`expires_at`, `revoked_at`,
`used_at`) instead of audit/soft-delete columns; they are not workspace content.
The join table is replaced atomically and has no independent identity.

### The `users` table as a specimen

[`src/db/schema/users.ts`](../../../src/db/schema/users.ts):

| Column group | Columns                                                                            | Notes                             |
| ------------ | ---------------------------------------------------------------------------------- | --------------------------------- |
| Identity     | `id` (UUID string), `name`, `email`                                                | Email is stored normalized        |
| Credential   | `hashed_password` (nullable), `password_version`, `google_sub`                     | `NULL` password means Google-only |
| Audit        | `created_at`, `updated_at`, `created_by`, `updated_by`, `deleted_by`, `deleted_at` | Actors are self-FKs               |
| Lifecycle    | `deleted_at`                                                                       | `NULL` means live                 |

Two details carry a lot of weight:

- **Partial unique indexes** (`:42-47`):

  ```sql
  CREATE UNIQUE INDEX ix_users_email
    ON users (email) WHERE deleted_at IS NULL;
  CREATE UNIQUE INDEX ix_users_google_sub
    ON users (google_sub) WHERE deleted_at IS NULL;
  ```

  An email is unique among _live_ Users. Soft-delete a User and the address
  becomes available again — while the old row stays for audit.

- **Self-referencing audit actors** use `ON DELETE SET NULL`. Rows are never
  hard-deleted in normal operation, but the constraint means a removed actor
  cannot corrupt a record.

### Application-enforced enums

`tasks.status`, `tasks.priority`, and `roles.status` are `varchar`, not
PostgreSQL enums, and the baseline has no `CHECK` constraints. Their allowed
values are enforced by Zod and handler rules. When reading the schema, do not
assume the database will reject `status = 'banana'`; the HTTP boundary does.

## Soft delete: a convention, not a database feature

There is no view, no row-level security, no global query scope. A row is
"Deleted" when `deleted_at` is non-null, and **every query must say so**:

```ts
.where(and(eq(users.id, id), isNull(users.deletedAt)))
```

Search for `isNull(...deletedAt)` and you will find the live-row filter in every
module. The consequences:

- A deleted User cannot authenticate (the guard's lookup filters live rows).
- A deleted Role cannot be assigned, and its title is reusable.
- A deleted Task is unreadable, immutable, absent from lists/counts/aggregates.
- A deleted email or Role title can be reused.
- Deletion is a normal `UPDATE`, not `DELETE`.

When you add a query, the first question is: **should this see deleted rows?**
Almost always the answer is no. Audit and cleanup jobs are the rare exception.

## Audit columns: one pair, always moving

`src/lib/audit.ts` exposes four helpers:

| Helper                       | Writes                                              | Used when                 |
| ---------------------------- | --------------------------------------------------- | ------------------------- |
| `stampCreation(actor)`       | `createdAt`, `updatedAt`, `createdBy`, `updatedBy`  | Insert                    |
| `touch(actor)`               | `updatedAt`, `updatedBy`                            | Update                    |
| `markDeleted(actor)`         | `deletedAt`, `deletedBy`, plus touch fields         | Soft delete               |
| `advanceAuditTime(previous)` | a time at least 1 ms after the previous `updatedAt` | Update of an existing row |

Two rules matter:

1. **Timestamp and actor are produced together.** There is no path that moves
   `updated_at` without recording `updated_by`.
2. **Every recognized write advances the pair, even a same-value write.** JS
   `Date` has millisecond resolution, so a read-then-write in the same
   millisecond would leave `updated_at` unchanged. `advanceAuditTime()` forces
   `previous + 1ms`.

There is no history table. The audit columns record only the **last** writer.
That is the product decision in
[ADR-0005](../../adr/0005-soft-delete-and-audit-columns.md).

## Transactions: where rows must agree

A transaction is required when one request changes more than one row and a
partial result would violate a promise. The important examples:

### Replacing a User's Role set

[`src/modules/users/index.ts:220-275`](../../../src/modules/users/index.ts):
read the target's live Roles, validate the requested set, then **delete all
links and insert the new set** inside one transaction. The join table has no
soft delete; replacement is atomic.

### Protecting the last Administrator

Same file (`:245-260`). If the update removes `rol_admin`, the code locks the
Administrator Role row with `SELECT … FOR UPDATE`, counts remaining live
administrators, and only then proceeds. The lock serializes concurrent
demotions. Deleting a User path repeats the check (`:364-378`), and checks it
**before** self-deletion so a sole Administrator sees `last_administrator`
rather than "cannot delete yourself".

### Deleting a User

[`src/modules/users/index.ts:361-391`](../../../src/modules/users/index.ts) does
four things in one transaction:

1. unassign every Task, including already-deleted ones (Tasks survive),
2. revoke every live Session,
3. soft-delete the User,
4. commit.

The `user_roles` rows are left in place; membership has no soft-delete columns
and survives User soft-deletion by design.

### Password reset

[`src/modules/auth/index.ts:553-580`](../../../src/modules/auth/index.ts):
consume the Reset token with a conditional `UPDATE … WHERE used_at IS NULL`,
change the password, bump `password_version`, and revoke all Sessions — all in
one transaction. The conditional update is what makes two concurrent
redemptions safe.

### CSV import apply

`src/modules/tasks/import.ts` classifies rows first, then applies all changes in
one transaction. A mid-request failure cannot leave a half-imported file.

## Reading data: the common query pattern

Most reads follow the same shape:

```ts
const [row] = await app.db.orm
  .select()
  .from(tasks)
  .where(and(eq(tasks.id, id), isNull(tasks.deletedAt)))
  .limit(1);

if (row === undefined) throw notFound();
return serializeTask(row);
```

Lists add filters, a deterministic sort (with `id` as a tiebreaker), `limit` /
`offset`, and a separate `count(*)` for the `x-total-count` header
([`src/modules/users/index.ts:302-339`](../../../src/modules/users/index.ts)).
The count and the page must use the **same** conditions, or the header lies.

## Serializers: the only way out

Rows are never returned directly. Serializers in `src/lib/`:

- select exactly the contract fields,
- hide `hashed_password`,
- load related rows (a User's Roles),
- sort deterministically (Roles by lowercased title, then id),
- format timestamps as ISO instants,
- and tolerate a missing related row rather than failing the request.

That last point is subtle: `serializeUser()` degrades a referential gap into a
Role summary derived from the stored id instead of returning a `500`.

## Migrations and startup

- Edit `src/db/schema/` → `pnpm db:generate` → review the SQL in
  `src/db/migrations/`.
- `pnpm db:migrate` applies pending migrations.
- `pnpm db:baseline` stamps the baseline for an existing, already-matching
  database without running its DDL.
- In production the entrypoint runs migrations and seed under an advisory lock
  before listening (`src/db/startup.ts`).

Tests never use the development database. Each Vitest worker creates its own
schema, runs the real migrations into it, truncates between tests, and drops it
at the end ([`tests/support/database.ts`](../../../tests/support/database.ts)).

---

**Primary source:** [Drizzle ORM — PostgreSQL schema](https://orm.drizzle.team/docs/column-types/pg)
and [PostgreSQL partial indexes](https://www.postgresql.org/docs/current/indexes-partial.html).

**Previous:** [0003 · Anatomy of a module](0003-anatomy-of-a-module.md) ·
**Next:** [0005 · Authentication and sessions](0005-authentication-and-sessions.md)

> **Ask your teacher.** If you want, ask me to walk through one transaction in
> the users module line by line, including the failure it prevents.
