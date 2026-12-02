# Password reset uses a hashed single-use token and a password version

**Status**: accepted

`POST /auth/forgot-password` answers an empty `202` for every well-formed address — live, unknown, or Deleted — so it cannot be used to discover accounts. Only a live User creates a Reset token, and that token is delivered by email, never in the response body. `POST /auth/reset-password` consumes the token, sets the new password, records the User as its own last updater, and revokes every session.

The Reset token is opaque (256 bits), stored only as a SHA-256 hash in `password_reset_tokens`, valid for 30 minutes, and single-use. A new request replaces the User's pending row, so only the newest token is accepted. Unknown and Deleted addresses get no row and no email.

A successful reset bumps `users.password_version` and revokes all of the User's sessions. Access tokens carry the version they were issued with in a `pv` claim; `get_current_user` and the event stream reject a token whose version is stale. A missing claim reads as zero, so tokens minted before the field existed keep working until the User's first reset. `PUT /password` deliberately does not bump the version: its current session must stay signed in, and the contract's revocation claim for that endpoint remains a refresh-token-only guarantee.

Delivery goes through a `Mailer` seam. Development logs the link; production uses SMTP when `SMTP_HOST` is set and otherwise discards the message (with a startup warning) rather than writing a credential to production logs. Mail is scheduled after the token row commits, and transport failures are swallowed so the `202` stays uniform.

## Considered Options

- **Return the token in the `202` body**: makes the flow work without email, but puts a bearer secret in a contract handed to clients and leaks it in production. Rejected.
- **Check the session row on every authenticated request**: no new column or claim, but adds a database read to the hot path and changes `PUT /password`'s observable behaviour. Rejected in favour of a per-token version claim.
- **Store the token in plaintext**: a database read would hand out a usable reset link. Rejected.
- **Console-only delivery**: fine for development, but leaves production with no delivery path that does not log the secret. Rejected.

## Consequences

- The `password_reset_tokens` table carries at most one row per User; a request deletes the previous row before inserting the new one.
- Expired and used rows are removed by the next request for that User; no background sweeper is needed.
- A live-account request does slightly more work than an unknown-address request. The response timing difference is not equalised.
- The frontend reset form accepts any non-empty password, so a 1–7 character value is rejected by the API as `validation_error` and shown by that form as an invalid link.
- Reset tokens are bearer secrets in the emailed URL; call sites must not log the full link outside development.
