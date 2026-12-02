# Template Dashboard API

A contract-first FastAPI backend for the authenticated dashboard template. The OpenAPI
contract in [docs/openapi.yaml](docs/openapi.yaml) is the single source of truth for API
consumers; the app implements it under `/api/v1`, and
`tests/test_contract_coverage.py` fails if a contract path, method, or `operationId` is
missing from the generated schema.

## Features

- **Auth** — registration, email/password login, Google sign-in with server-side ID-token
  verification, stateful refresh-token sessions with rotation, logout, password change,
  and emailed password reset.
- **Users** — self-service profile read/update, a paginated directory,
  administrator-managed Role sets, and soft delete.
- **Roles** — a configurable catalogue with two protected System Roles (Administrator,
  Member), filtering/sorting/pagination, and administrator-only bulk edit/delete.
- **Tasks** — a shared board with ownership rules, a `todo → in-progress → done` status
  machine (plus `blocked`), filtering/sorting/pagination, bulk update, and CSV
  import/export.
- **Dashboard** — workspace-wide task totals, distributions, and busiest assignees.
- **Cross-cutting** — RFC 9457 problem details with stable error codes, in-process auth
  rate limiting, an SSE invalidation stream, soft delete, and audit columns.

Domain vocabulary lives in [GLOSSARY.md](GLOSSARY.md), decisions in
[docs/adr/](docs/adr/), and the baseline behaviour spec in
[docs/feature/spec.md](docs/feature/spec.md).

## Setup

Requires [uv](https://docs.astral.sh/uv/).

```bash
uv sync
```

## Run

Apply migrations first (creates the application tables — `users`, `sessions`, `roles`,
`user_roles`, `tasks`, and `password_reset_tokens`), then start the server:

```bash
uv run alembic upgrade head
uv run uvicorn app.main:app --reload
```

The API is served under `/api/v1` (health check at `GET /api/v1/health`, registration at
`POST /api/v1/auth/register`). Interactive docs are at `/docs`.

## Configuration

Settings are read from environment variables (or a `.env` file). The important ones:

| Variable                                                   | Default                        | Purpose                                             |
| ---------------------------------------------------------- | ------------------------------ | --------------------------------------------------- |
| `DATABASE_URL`                                             | `sqlite+aiosqlite:///./dev.db` | SQLAlchemy async URL                                |
| `ENVIRONMENT`                                              | `development`                  | `production` disables the console reset-link mailer |
| `PROBLEMS_BASE_URL`                                        | `https://api.example.com/problems` | Base URI for RFC 9457 problem `type` values     |
| `JWT_SECRET`                                               | dev-only placeholder           | HMAC secret for access tokens — set in production   |
| `ACCESS_TOKEN_EXPIRE_MINUTES`                              | `15`                           | JWT access-token lifetime                           |
| `REFRESH_TOKEN_EXPIRE_DAYS`                                | `30`                           | Refresh-session lifetime                            |
| `PASSWORD_RESET_TOKEN_EXPIRE_MINUTES`                      | `30`                           | Reset-token lifetime                                |
| `FRONTEND_BASE_URL`                                        | `http://localhost:5173`        | Base URL used to build the emailed reset link       |
| `GOOGLE_CLIENT_ID`                                         | unset                          | Public OAuth client ID Google ID tokens are audienced to; unset makes `/auth/google` a configuration error |
| `GOOGLE_JWKS_URL`                                          | Google's public JWKS           | Certificate endpoint used to verify ID-token signatures |
| `GOOGLE_CLOCK_SKEW_SECONDS`                                | `60`                           | Tolerated clock skew for `exp`/`iat`                |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_USERNAME`, `SMTP_PASSWORD` | unset / `587`                  | SMTP delivery for reset emails                      |
| `SMTP_STARTTLS`, `SMTP_USE_TLS`                            | `true` / `false`               | STARTTLS (587) or implicit TLS (465)                |
| `MAIL_FROM`                                                | `no-reply@example.com`         | From address for reset emails                       |
| `ADMIN_NAME`, `ADMIN_EMAIL`, `ADMIN_PASSWORD`              | `Admin` / unset                | Seed the first admin at startup (set email and password together) |
| `AUTH_RATE_LIMIT_MAX_ATTEMPTS`                             | `5`                            | Per-IP, per-endpoint attempts allowed on auth routes |
| `AUTH_RATE_LIMIT_WINDOW_SECONDS`                           | `60`                           | Sliding window for the auth rate limiter            |
| `CORS_ORIGINS`                                             | localhost Vite dev origins     | Allowed browser origins (JSON array)                |

Run `alembic upgrade head` before starting the app so the seed has its tables.

Password reset emails need `SMTP_*`. Without it, development logs the reset link and
production answers `202` while discarding the message (logged once at startup), so the
endpoint never writes a token to production logs.

## Deployment

See [docs/deploy/vercel.md](docs/deploy/vercel.md) for the Vercel checklist: PostgreSQL,
running migrations, environment variables, and the runtime limitations (notably SSE and
per-instance rate limiting).

## Migrations

```bash
uv run alembic upgrade head        # apply migrations
uv run alembic revision --autogenerate -m "..."   # create a new migration
```

## Test, lint, type-check

```bash
uv run pytest
uv run ruff check .
uv run ruff format --check .
uv run mypy
```

## SMTP configuration (password reset)

Example values for a Resend account, plus the matching Vercel environment commands:

```bash
SMTP_HOST=smtp.resend.com
SMTP_PORT=587
SMTP_USERNAME=resend
SMTP_PASSWORD=re_xxxxxxx # your Resend API key
SMTP_STARTTLS=true
SMTP_USE_TLS=false
MAIL_FROM=no-reply@yourverifieddomain.com

vercel env add SMTP_HOST --environment production --force --sensitive --value 'smtp.resend.com'
vercel env add SMTP_PORT --environment production --force --sensitive --value '587'
vercel env add SMTP_USERNAME --environment production --force --sensitive --value 'resend'
vercel env add SMTP_PASSWORD --environment production --force --sensitive --value 're_xxxxxxx' # your Resend API key
vercel env add SMTP_STARTTLS --environment production --force --sensitive --value 'true'
vercel env add SMTP_USE_TLS --environment production --force --sensitive --value 'false'
vercel env add MAIL_FROM --environment production --force --sensitive --value 'no-reply@yourverifieddomain.com'
```
