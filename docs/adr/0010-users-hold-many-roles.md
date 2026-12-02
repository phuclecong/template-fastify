# Users hold many Roles

**Status**: accepted

A User previously held exactly one Role through a scalar `users.role_id`. Users now hold a non-empty **Role set**, stored in a `user_roles` join table; the User contract exposes `roles: RoleSummary[]` and an Administrator replaces the whole set through `PUT /users/{id}/roles` with `{ roleIds }`. Access is the **union** of the held Roles' grants — no Role outranks another — so an Administrator is simply a User whose set contains the `rol_admin` System Role. An inactive Role grants nothing but stays in the set, so reactivation restores access without reassignment; only active Roles may be newly added. The scalar column is dropped rather than kept alongside, so there is one source of truth.

## Considered Options

- **Role hierarchy** (a higher Role subsumes lower ones): adds precedence rules and ordering the template never needed; the existing policy is already "Administrator or everyone else", which is a union of one. Rejected.
- **`POST`/`DELETE /users/{id}/roles/{roleId}` add/remove endpoints**: the UI saves a whole selection at once, and a declarative set is idempotent and atomic. Rejected.
- **Keeping the scalar `role_id` alongside the set**: two sources of truth that can disagree. Rejected; the template has no deployed clients to protect.
- **Removing a deleted Role from every holder's set**: silently changes Users' access and complicates the non-empty invariant. Rejected in favour of the existing "a Role held by a live User cannot be deleted" rule.

## Consequences

- Authorization is unchanged in shape: tokens carry no Role claim and every request reloads the User from the database, so a Role-set change takes effect on the next request without revoking sessions or reissuing tokens.
- The Users Role filter stays single-valued (`?roleId=`) but now means "holds this Role", and `roleId` is no longer a sortable field.
- The last-Administrator guard is carried over for Role-set replacement, now returns `409 last_administrator`, and serializes concurrent changes by locking the Administrator Role row. `DELETE /users/{id}` still returns `403 forbidden` when it would remove the last Administrator.
- The migration backfills one join row per existing `users.role_id` for every User, including Deleted ones, then drops the column; the downgrade restores a deterministic single Role.
- A User may hold only inactive Roles and therefore have no effective access while still satisfying the non-empty invariant.
