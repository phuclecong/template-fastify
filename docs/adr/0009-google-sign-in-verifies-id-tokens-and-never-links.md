# Google sign-in verifies ID tokens and never auto-links

**Status**: accepted

`POST /auth/google` exchanges a Google Identity Services ID token for the
application's own Access and Refresh tokens. The backend — not the SPA's mock
decode — verifies the RS256 signature against Google's published JWKS, the `aud`
(the public OAuth client ID), both accepted `iss` spellings, `exp` with a small
clock skew, a plausible `iat`, `email_verified: true`, and non-blank `sub`,
`email`, and `name` claims. A failure is `401 invalid_google_token`; a missing or
non-string `idToken` is `400 invalid_request`.

A first verified identity provisions a Member with a lowercased email, the
Google-provided name, and no password. Returning identities are matched on the
stored Google subject (`users.google_sub`), so a name edited in the Profile and
an Administrator-assigned Role survive later sign-ins. If no subject matches but
the verified email belongs to a live User, the request is refused with
`409 email_taken`: because registration does not verify email ownership, linking
would let a pre-registered address capture the real owner's Google identity.

The subject is stored in a nullable column, unique among live Users and absent
from every API response. `hashed_password` is nullable, and the User contract
derives `hasPassword` from it. A Google-only User cannot log in with a password
or change one; Forgot password may set a first password, which revokes the
sessions issued before it. A Deleted User releases both its email and its Google
subject, so a later sign-in provisions a brand-new User.

## Considered Options

- **Auto-link a Google identity to an existing same-email User**: friendly, but
  unsafe while registration does not verify email ownership. Rejected.
- **Trust the token shape without a signature check**: the mock does this in the
  browser, where it is not a security boundary. Rejected for a real backend.
- **A provider/identities abstraction**: one provider is in scope; a nullable
  `google_sub` is enough. Rejected.
- **Keep the password column NOT NULL and store a random unusable hash**: keeps
  the schema simpler but lies about `hasPassword` and leaves a credential-shaped
  value. Rejected.

## Consequences

- `cryptography`/`PyJWT` must stay installed for RSA verification.
- The JWKS client is cached process-wide and re-fetches on an unknown `kid`, so
  key rotation is transparent.
- The verifier is a dependency seam: tests stub it for account-flow behaviour and
  exercise the real signature/claim checks with locally signed tokens.
- Rolling the feature back requires deleting passwordless Users, because the
  previous schema required a password.
