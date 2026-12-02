# Template Dashboard

A single-tenant, authenticated dashboard: users manage a shared task board.

## Language

**User**:
A person with an account in the dashboard, identified by a case-insensitive email that is unique among live Users. Each User holds a non-empty Role set.
_Avoid_: Account, member record

**Profile**:
The authenticated User's own view of their identity: a name only they may edit, with email and Roles read-only. Administrators change another User's Role set, not their Profile.
_Avoid_: Account, user settings

**Role**:
A named capability level a User may hold. The Administrator System Role grants workspace administration; the Member System Role is the default for new Users. Administrators may create further Roles, but only the Administrator System Role grants administration.
_Avoid_: Permission, privilege, group

**Role set**:
The non-empty set of Roles a User holds. Access is the union of the held Roles — no Role outranks another — so an Administrator is simply a User whose set contains the Administrator System Role. An inactive Role remains in the set but grants nothing, and it cannot be newly added.
_Avoid_: Role list, permissions

**System Role**:
One of the two built-in Roles — Administrator and Member — that the workspace can neither deactivate nor delete. Their identities are fixed; their titles are display labels.
_Avoid_: Fixed role, built-in role

**Role status**:
Whether a Role is `active` (assignable to Users) or `inactive` (kept for its current holders, but no longer assignable).
_Avoid_: Enabled/disabled, archived

**Task**:
A unit of work on the shared board, with a title, an optional description, priority, due date, and assignee, and a status.
_Avoid_: Ticket, item, card

**Assignee**:
The user responsible for a task; may be unassigned. A non-administrator may update or delete only tasks assigned to them, and may change the assignee only on a task they already own. Distinct from the **Audit actor**, which records who changed a record.
_Avoid_: Owner, handler

**Audit actor**:
The User recorded as a resource's creator, last updater, or deleter. Identified by a User id, it is distinct from the Assignee: assignment says who is responsible for a Task, while the Audit actor says who changed a User, Role, or Task. System-created and legacy resources have no Audit actor.
_Avoid_: Author, editor, modifier

**Deleted**:
A resource removed from the workspace but retained in storage; it is unreadable and immutable through the API, and is excluded from lists, counts, and aggregates. A Deleted User cannot authenticate, a Deleted Role cannot be assigned, and a Deleted identifier — an email or Role title — becomes available for reuse.
_Avoid_: Removed, archived, disabled, soft-disabled (suspension is distinct)

**Task status**:
A task's position in its lifecycle: `todo`, `in-progress`, `done`, or `blocked`. Moves `todo → in-progress → done`; `blocked` is set from `todo` or `in-progress` and clears back to the prior state. A task enters the board at `todo` (or `in-progress`/`blocked`), never `done`.
_Avoid_: State, phase

**Priority**:
A task's importance: `low`, `medium`, or `high`; may be unset.
_Avoid_: Severity, urgency

**Dashboard**:
The workspace-wide summary of Tasks: totals, status and priority distributions, and the busiest assignees.
_Avoid_: Overview, home, analytics

**Session**:
An authenticated login. Revoked on logout; holds the refresh credential.
_Avoid_: Login, auth record

**Access token**:
The credential that authenticates a request as a given user.
_Avoid_: Bearer token, auth token

**Refresh token**:
The credential used to obtain a new access token. Rotated on each use; the old one stops working.
_Avoid_: Renewal token

**Google sign-in**:
A Federated login where Google vouches for a User's identity; the SPA exchanges Google's ID token for the application's own Access token.
_Avoid_: SSO, social login, Google OAuth

**ID token**:
A short-lived, Google-signed credential asserting who is signing in. It is verified server-side and exchanged for a Session; it never authorises API calls itself.
_Avoid_: Google token, access token

**Google subject**:
Google's stable identifier for a Google account. A Google sign-in is matched to a User on this value, never on email alone. It is stored server-side and never appears in the API.
_Avoid_: Google id, external id

**Google-only User**:
A User who signs in through Google sign-in and holds no password. A Password reset may set a first password, after which both sign-in methods work.
_Avoid_: SSO user, federated user, passwordless account

**Password change**:
An authenticated User setting a new password by supplying the current one.
_Avoid_: Password update, credential rotation

**Password reset**:
Setting a new password without the current one, after proving control of the account's email address through a Reset token.
_Avoid_: Password recovery, reset password

**Reset token**:
A single-use, expiring secret that authorises exactly one Password reset; it is delivered to the account's email address.
_Avoid_: Recovery code, OTP, reset link
