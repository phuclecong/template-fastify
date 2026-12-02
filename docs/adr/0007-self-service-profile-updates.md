# Self-service profile updates use PATCH /users/me

**Status**: accepted

A User edits their own name through `PATCH /users/me`, not a general `PATCH /users/{id}`. The endpoint resolves the caller from the access token, accepts only `name`, and returns the updated User; email stays read-only, and an Administrator still changes another User's Role set through `PUT /users/{id}/roles`. Keeping own-profile writes separate from Administrator user administration means the self-service surface cannot grow into editing other Users, and changing email later is a deliberate contract change rather than an accidental member write.

## Consequences

- There is no API path for an Administrator to rename another User; administrative User writes remain Role assignment and deletion.
- The name is trimmed and must be 1–100 characters. Every invalid body — missing, non-string, blank, whitespace-only, over-length, malformed, or non-object — is a 400.
