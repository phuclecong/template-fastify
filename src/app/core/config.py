"""Environment-based application settings."""

from functools import lru_cache

from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    """Application settings, populated from environment variables and a ``.env`` file."""

    model_config = SettingsConfigDict(
        env_file=".env",
        env_file_encoding="utf-8",
        extra="ignore",
    )

    app_name: str = "Template Dashboard API"
    app_version: str = "0.1.0"
    api_v1_str: str = "/api/v1"
    environment: str = "development"
    database_url: str = "sqlite+aiosqlite:///./dev.db"
    # database_url = 'postgresql://postgres:test123!@Localhost/...'
    problems_base_url: str = "https://api.example.com/problems"

    # CORS — allowed browser origins for cross-origin requests from the React SPA.
    # Dev serves on Vite's default ports; add production origins by setting
    # CORS_ORIGINS to a JSON array, e.g. '["https://app.example.com"]'.
    cors_origins: list[str] = [
        "http://localhost:5173",
        "http://localhost:5174",
        "http://127.0.0.1:5173",
        "http://127.0.0.1:5174",
    ]

    # Auth — access token is a JWT carrying the session id; refresh token is a
    # stateful server-side record (see docs/adr/0002-stateful-refresh-token-sessions.md).
    jwt_secret: str = "dev-only-secret-change-me-in-production"
    jwt_algorithm: str = "HS256"
    access_token_expire_minutes: int = 15
    refresh_token_expire_days: int = 30

    # Google sign-in — the public OAuth client ID the SPA's ID tokens are audienced
    # to. Unset disables the endpoint (it answers 500 as a configuration error).
    google_client_id: str | None = None
    google_jwks_url: str = "https://www.googleapis.com/oauth2/v3/certs"
    # Tolerated clock skew when checking ``exp`` and ``iat`` on a Google ID token.
    google_clock_skew_seconds: int = 60

    # Password reset — the emailed link points at the frontend's reset route.
    password_reset_token_expire_minutes: int = 30
    frontend_base_url: str = "http://localhost:5173"

    # Mail delivery for password reset. With SMTP_HOST unset, development logs the
    # link and production discards it (with a startup warning): the token must
    # never reach production logs.
    smtp_host: str | None = None
    smtp_port: int = 587
    smtp_username: str | None = None
    smtp_password: str | None = None
    # STARTTLS on a submission port (587); SMTP_USE_TLS for implicit TLS (465).
    smtp_starttls: bool = True
    smtp_use_tls: bool = False
    mail_from: str = "no-reply@example.com"

    # Rate limiting on the auth brute-force surface (login/register/refresh and
    # the password-reset endpoints), keyed by client IP per endpoint.
    auth_rate_limit_max_attempts: int = 5
    auth_rate_limit_window_seconds: int = 60

    # First-admin seed. Set ADMIN_EMAIL and ADMIN_PASSWORD together to create the
    # first admin at startup; registration always produces a `member`.
    admin_name: str = "Admin"
    admin_email: str | None = None
    admin_password: str | None = None


@lru_cache
def get_settings() -> Settings:
    """Return the cached application settings."""
    return Settings()
