# 0005 · Authentication and sessions

> **Lesson 5 of 7** · about 15 minutes · [Course index](../README.md)

**You will learn:** how a request becomes an authenticated User, how login
survives without long-lived access tokens, and exactly what logout, password
change, and password reset revoke.

**Primary source:** [ADR-0002](../../adr/0002-stateful-refresh-token-sessions.md),
[ADR-0008](../../adr/0008-password-reset.md),
[ADR-0009](../../adr/0009-google-sign-in-verifies-id-tokens-and-never-links.md),
then [`src/lib/auth-guards.ts`](../../../src/lib/auth-guards.ts) and
[`src/modules/auth/index.ts`](../../../src/modules/auth/index.ts).

---

## The two credentials

The system deliberately separates a **short-lived access token** from a
**long-lived, stateful refresh token**.

|              | Access token                               | Refresh token                            |
| ------------ | ------------------------------------------ | ---------------------------------------- |
| Form         | HS256 JWT                                  | 32 random bytes, base64url               |
| Stored where | Nowhere; the client holds it               | PostgreSQL `sessions`, as a SHA-256 hash |
| Lifetime     | 15 minutes (`ACCESS_TOKEN_EXPIRE_MINUTES`) | 30 days (`REFRESH_TOKEN_EXPIRE_DAYS`)    |
| Purpose      | Authenticate one request                   | Obtain a new access token                |
| Revocable?   | Only by expiry, `pv`, or User deletion     | Yes, by revoking the Session             |

The JWT carries three claims:

```json
{ "sub": "<user id>", "sid": "<session id>", "pv": 0, "iat": …, "exp": … }
```

`sub` identifies the User, `sid` identifies the Session (so logout can revoke
it), and `pv` is the password version. **Roles are not in the token.**

## How a request becomes a User

`requireAuth` in [`src/lib/auth-guards.ts:132-141`](../../../src/lib/auth-guards.ts)
runs before the handler:

1. Read the `Authorization: Bearer <token>` header.
2. Verify the JWT signature and expiry.
3. Load the User by `sub`, filtered to live rows.
4. Check the token's `pv` against `users.password_version`.
5. Attach `request.authUser` and `request.authPayload`.

Two consequences are easy to miss but important:

- **Every request reloads the User.** A deleted User stops working immediately;
  a Role change applies on the next request; a stale token version fails. The
  token is an identity claim, not a snapshot of authority.
- **Role checks happen per request.** `requireAdmin` first does the above, then
  queries `user_roles` for `rol_admin`
  ([`src/lib/auth-guards.ts:143-151`](../../../src/lib/auth-guards.ts)). This is
  why removing the Administrator Role from a User takes effect without waiting
  for token expiry.

## Session creation, refresh, and reuse detection

`issueSession()` at
[`src/modules/auth/index.ts:67-88`](../../../src/modules/auth/index.ts) creates a
`randomUUID()` Session, stores `hash(refreshToken)`, sets `expiresAt`, and mints
the access token.

Login calls it; registration creates the same Session shape inline inside its
transaction. Refresh is the interesting part
([`src/modules/auth/index.ts:378-451`](../../../src/modules/auth/index.ts)):

```
client presents refresh token R
  │
  ├─ hash(R) and find a Session where
  │     refresh_token_hash = hash(R)          (current)
  │  or previous_refresh_token_hash = hash(R) (already rotated)
  │
  ├─ not found / revoked / expired ─────────────► 401
  │
  ├─ matches *previous* hash ──► revoke the Session, 401 "reuse detected"
  │
  └─ matches current hash
        ├─ previous := current hash
        ├─ current  := hash(new refresh token)
        ├─ extend expires_at
        └─ return new access + refresh tokens
```

Why the previous hash exists: if an attacker steals an old refresh token and
uses it, the legitimate client's next refresh will also look "stale" — the
service detects the conflict and kills the Session rather than silently
continuing.

## What each action actually revokes

| Action              | Access token now                           | Refresh token now                                | Other sessions |
| ------------------- | ------------------------------------------ | ------------------------------------------------ | -------------- |
| **Logout**          | Still valid until expiry                   | Revoked with the Session                         | Unaffected     |
| **Password change** | Still valid until expiry                   | Other Sessions revoked; current Session retained | Revoked        |
| **Password reset**  | Fails immediately (`pv` bumped)            | All revoked                                      | All revoked    |
| **User deleted**    | Fails on next request (User lookup misses) | All revoked                                      | All revoked    |

The access-token column surprises people. Guards do **not** read the Session
row, so revoking a Session only stops _renewal_. The existing access token lives
out its short lifetime. Password reset is the exception because it increments
`password_version`, which the guard checks on every request. This trade-off is
explicit in [ADR-0008](../../adr/0008-password-reset.md): checking the Session
on every request was rejected as a hot-path database read.

## Password reset in detail

`POST /auth/forgot-password`
([`src/modules/auth/index.ts:453-506`](../../../src/modules/auth/index.ts)):

1. Validate the address; return `202` for **every** well-formed address,
   whether live, unknown, or deleted.
2. Only a live User gets a Reset token.
3. Delete any previous token for that User, insert the new one. Only the newest
   request works.
4. Store only `hash(token)`; the plaintext exists only in the emailed link.
5. Delivery failure is logged and swallowed so the response stays uniform.

`POST /auth/reset-password`
([`src/modules/auth/index.ts:508-584`](../../../src/modules/auth/index.ts)):

- Reject used or expired tokens with `400 invalid_token`.
- Consume the row atomically: `UPDATE … SET used_at = now WHERE used_at IS NULL`.
  A concurrent second redemption gets zero rows and fails.
- Hash and set the new password.
- Increment `password_version`, which invalidates every earlier access token.
- Revoke every Session, including Google-issued ones.

A Google-only User has `hashed_password = NULL`; a reset can set a first
password, after which both sign-in methods work.

## Password change is not reset

`PUT /api/v1/password` ([`src/modules/password/index.ts`](../../../src/modules/password/index.ts))
requires the **current** password. It:

- does **not** bump `password_version` (the current access token must keep
  working),
- keeps the current Session,
- revokes all _other_ Sessions (their refresh tokens stop working).

So the contract's promise here is refresh-token-only revocation. If you ever
want immediate access-token death across devices, that is a product change, not
a small edit.

## Google sign-in

`POST /auth/google` verifies Google's ID token server-side — signature against
JWKS, audience, issuer, expiry, `email_verified`, and non-blank claims — then:

- **Returning identity:** match on `users.google_sub`, never email. A renamed
  profile and an Administrator-assigned Role survive sign-in.
- **New identity:** refuse if the verified email already belongs to a live User
  (`409 email_taken`). Linking would let a pre-registered address capture the
  real owner's identity, because registration does not verify email ownership.
- **Otherwise:** create a Member with no password and issue a Session.

The subject is unique among live Users and never leaves the server. Deleting a
User releases both the email and the Google subject.

## The SSE exception

`EventSource` cannot send an `Authorization` header, so
`GET /api/v1/events` accepts the access token as an `access_token` query
parameter ([`src/modules/events/index.ts:41-49`](../../../src/modules/events/index.ts)).
It uses the same `resolveAuthenticated()` path. Because the token is in a URL,
the logging layer explicitly redacts that query parameter — see
[`src/observability/logging.ts`](../../../src/observability/logging.ts).

## Brute-force protection

Every auth route opts into `app.authRateLimit`
([`src/plugins/auth-rate-limit.ts`](../../../src/plugins/auth-rate-limit.ts)): a
sliding window per IP **and** per request path. It is in-memory, so it is per
process. Tests reset it between cases.

## The mental model

- The **JWT** says who is asking. It is cheap to check and short-lived.
- The **Session** says whether the client may still renew. It is authoritative
  and revocable.
- The **User row** says whether the identity exists, is live, and has the right
  password version.
- **Roles** are read fresh from the database; they are never trusted from the
  token.

---

**Primary source:** ADR-0002, ADR-0008, ADR-0009, plus
[OWASP JWT Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/JSON_Web_Token_for_Java_Cheat_Sheet.html)
for the general principles (ignore language-specific advice).

**Previous:** [0004 · Data, soft delete, and audit](0004-data-soft-delete-and-audit.md) ·
**Next:** [0006 · The frozen contract and its tests](0006-the-frozen-contract-and-tests.md)

> **Ask your teacher.** If you want the token/refresh/Session interactions drawn
> out for a specific attack scenario, ask in chat.
