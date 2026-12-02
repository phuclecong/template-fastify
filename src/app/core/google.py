"""Google Identity Services ID-token verification.

The SPA exchanges a Google ID token for the application's own session (ADR-0025
in the frontend contract). A token is only trusted after the backend verifies its
RS256 signature against Google's published JWKS, plus ``aud``, ``iss``, ``exp``,
``iat``, and ``email_verified``. The mock's browser-side decode is not a
security boundary; this module is.
"""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from functools import lru_cache
from typing import Any, Protocol

import jwt
from jwt import PyJWKClient
from jwt.exceptions import PyJWTError
from pydantic import EmailStr, TypeAdapter, ValidationError
from starlette.concurrency import run_in_threadpool

from app.core.config import get_settings
from app.core.errors import ErrorCode, ProblemDetailError
from app.models.user import normalize_email

# Google documents both spellings as valid ``iss`` values.
GOOGLE_ISSUERS = ("accounts.google.com", "https://accounts.google.com")
GOOGLE_JWKS_URL = "https://www.googleapis.com/oauth2/v3/certs"

# Matches the storage width of ``users.name``/``email``/``google_sub``.
_MAX_CLAIM_LENGTH = 255

_GOOGLE_NOT_CONFIGURED_DETAIL = "Google sign-in is not configured."
_email_adapter = TypeAdapter(EmailStr)


class InvalidGoogleTokenError(Exception):
    """The ID token failed verification for any reason the client can fix."""


@dataclass(frozen=True)
class GoogleIdentity:
    """The verified claims the account model needs; the raw token is discarded."""

    subject: str
    email: str
    name: str


class GoogleTokenVerifier(Protocol):
    """The seam between the route and Google's JWKS."""

    async def verify(self, id_token: str) -> GoogleIdentity: ...


def _non_empty_claim(claims: dict[str, Any], key: str) -> str:
    """Return ``claims[key]`` when it is a non-blank string, else reject the token."""
    value = claims.get(key)
    if not isinstance(value, str) or not value.strip() or len(value) > _MAX_CLAIM_LENGTH:
        raise InvalidGoogleTokenError
    return value


def _identity_from_claims(claims: dict[str, Any], *, leeway_seconds: int) -> GoogleIdentity:
    """Apply the claim checks PyJWT does not perform on its own."""
    # A verified email is the whole point: an unverified address must never
    # become an account, or it could be used to claim someone else's identity.
    if claims.get("email_verified") is not True:
        raise InvalidGoogleTokenError

    subject = _non_empty_claim(claims, "sub")
    raw_email = _non_empty_claim(claims, "email")
    name = _non_empty_claim(claims, "name")

    try:
        email = normalize_email(str(_email_adapter.validate_python(raw_email.strip())))
    except ValidationError:
        raise InvalidGoogleTokenError from None

    # PyJWT validates ``exp``; it does not police ``iat``. A token issued in the
    # future is malformed or from a badly skewed issuer, so refuse it too.
    issued_at = claims.get("iat")
    if issued_at is not None:
        if isinstance(issued_at, bool) or not isinstance(issued_at, (int, float)):
            raise InvalidGoogleTokenError
        if issued_at > datetime.now(UTC).timestamp() + leeway_seconds:
            raise InvalidGoogleTokenError

    return GoogleIdentity(subject=subject, email=email, name=name)


class JwksGoogleTokenVerifier:
    """Verify a Google ID token whose signing key is selected by its ``kid``."""

    def __init__(
        self,
        *,
        client_id: str,
        jwks_url: str = GOOGLE_JWKS_URL,
        leeway_seconds: int = 60,
        key_resolver: Callable[[str], Any] | None = None,
    ) -> None:
        self._client_id = client_id
        self._leeway_seconds = leeway_seconds
        if key_resolver is None:
            # cache_keys keeps rotation cheap; the client re-fetches on an
            # unknown ``kid`` rather than caching forever.
            jwks = PyJWKClient(jwks_url, cache_keys=True, lifespan=3600)
            key_resolver = jwks.get_signing_key_from_jwt
        self._key_resolver = key_resolver

    async def verify(self, id_token: str) -> GoogleIdentity:
        """Return the verified identity or raise :class:`InvalidGoogleTokenError`."""
        try:
            # PyJWKClient fetches over blocking urllib; keep the event loop free.
            signing_key = await run_in_threadpool(self._key_resolver, id_token)
            claims: dict[str, Any] = jwt.decode(
                id_token,
                signing_key.key,
                algorithms=["RS256"],
                audience=self._client_id,
                issuer=list(GOOGLE_ISSUERS),
                leeway=timedelta(seconds=self._leeway_seconds),
                options={"require": ["exp", "sub", "email", "name"]},
            )
        except (PyJWTError, OSError, ValueError) as exc:
            raise InvalidGoogleTokenError from exc

        return _identity_from_claims(claims, leeway_seconds=self._leeway_seconds)


@lru_cache
def _build_verifier(client_id: str, jwks_url: str, leeway_seconds: int) -> JwksGoogleTokenVerifier:
    """Build (and reuse) the verifier so its JWKS cache survives across requests."""
    return JwksGoogleTokenVerifier(
        client_id=client_id, jwks_url=jwks_url, leeway_seconds=leeway_seconds
    )


def get_google_verifier() -> GoogleTokenVerifier:
    """FastAPI dependency returning the configured Google token verifier."""
    settings = get_settings()
    if not settings.google_client_id:
        raise ProblemDetailError(500, ErrorCode.INTERNAL_ERROR, _GOOGLE_NOT_CONFIGURED_DETAIL)
    return _build_verifier(
        settings.google_client_id,
        settings.google_jwks_url,
        settings.google_clock_skew_seconds,
    )


__all__ = [
    "GOOGLE_ISSUERS",
    "GOOGLE_JWKS_URL",
    "GoogleIdentity",
    "GoogleTokenVerifier",
    "InvalidGoogleTokenError",
    "JwksGoogleTokenVerifier",
    "get_google_verifier",
]
