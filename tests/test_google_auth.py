"""Google sign-in tests: POST /auth/google and ID-token verification.

The HTTP tests stub the verifier at its dependency seam, while the verifier's own
tests sign real RS256 tokens so signature, audience, issuer, expiry, and claim
checks are exercised for real.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import UTC, datetime
from types import SimpleNamespace
from typing import Any
from urllib.parse import parse_qs, urlparse

import jwt
import pytest
from cryptography.hazmat.primitives.asymmetric import rsa
from httpx import AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.core.config import Settings
from app.core.errors import ErrorCode, ProblemDetailError
from app.core.google import (
    GoogleIdentity,
    InvalidGoogleTokenError,
    JwksGoogleTokenVerifier,
    get_google_verifier,
)
from app.core.mailer import get_mailer
from app.core.ratelimit import SlidingWindowRateLimiter, get_auth_rate_limiter
from app.main import app
from app.models.user import User
from tests.helpers import PASSWORD, admin_token, auth

_NEW_PASSWORD = "brand new secret phrase"
_CLIENT_ID = "test-client-id"


# --- Verifier unit tests -----------------------------------------------------


def _now() -> int:
    return int(datetime.now(UTC).timestamp())


def _claims(**overrides: Any) -> dict[str, Any]:
    claims: dict[str, Any] = {
        "sub": "google-sub-1",
        "email": "grace@example.com",
        "name": "Grace Google",
        "email_verified": True,
        "iss": "https://accounts.google.com",
        "aud": _CLIENT_ID,
        "iat": _now(),
        "exp": _now() + 300,
    }
    claims.update(overrides)
    return claims


def _token(
    key: rsa.RSAPrivateKey,
    *,
    algorithm: str = "RS256",
    **overrides: Any,
) -> str:
    return jwt.encode(_claims(**overrides), key, algorithm=algorithm, headers={"kid": "test-kid"})


@pytest.fixture(scope="module")
def signing_key() -> rsa.RSAPrivateKey:
    return rsa.generate_private_key(public_exponent=65537, key_size=2048)


@pytest.fixture
def verifier(signing_key: rsa.RSAPrivateKey) -> JwksGoogleTokenVerifier:
    """A verifier whose key lookup returns the test public key, avoiding the network."""
    public_key = signing_key.public_key()
    return JwksGoogleTokenVerifier(
        client_id=_CLIENT_ID,
        leeway_seconds=0,
        key_resolver=lambda _token: SimpleNamespace(key=public_key),
    )


async def test_verifier_accepts_a_valid_token(
    verifier: JwksGoogleTokenVerifier, signing_key: rsa.RSAPrivateKey
) -> None:
    identity = await verifier.verify(_token(signing_key, email="Grace@Example.COM"))

    assert identity == GoogleIdentity(
        subject="google-sub-1", email="grace@example.com", name="Grace Google"
    )


async def test_verifier_accepts_the_bare_issuer_spelling(
    verifier: JwksGoogleTokenVerifier, signing_key: rsa.RSAPrivateKey
) -> None:
    identity = await verifier.verify(_token(signing_key, iss="accounts.google.com"))

    assert identity.subject == "google-sub-1"


@pytest.mark.parametrize(
    "overrides",
    [
        {"exp": _now() - 10},
        {"aud": "some-other-client"},
        {"iss": "https://accounts.evil.example.com"},
        {"email_verified": False},
        {"email_verified": "true"},
        {"email_verified": None},
        {"sub": ""},
        {"email": ""},
        {"name": "   "},
        {"name": "x" * 256},
        {"email": "not-an-email"},
        {"iat": _now() + 3600},
    ],
)
async def test_verifier_rejects_claims_that_fail_verification(
    verifier: JwksGoogleTokenVerifier,
    signing_key: rsa.RSAPrivateKey,
    overrides: dict[str, Any],
) -> None:
    with pytest.raises(InvalidGoogleTokenError):
        await verifier.verify(_token(signing_key, **overrides))


@pytest.mark.parametrize("missing", ["sub", "email", "name", "exp"])
async def test_verifier_rejects_tokens_missing_a_required_claim(
    verifier: JwksGoogleTokenVerifier,
    signing_key: rsa.RSAPrivateKey,
    missing: str,
) -> None:
    claims = _claims()
    del claims[missing]
    token = jwt.encode(claims, signing_key, algorithm="RS256", headers={"kid": "test-kid"})

    with pytest.raises(InvalidGoogleTokenError):
        await verifier.verify(token)


async def test_verifier_rejects_a_token_signed_by_another_key(
    verifier: JwksGoogleTokenVerifier,
) -> None:
    other_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)

    with pytest.raises(InvalidGoogleTokenError):
        await verifier.verify(_token(other_key))


async def test_verifier_rejects_an_unsigned_or_non_rsa_token(
    verifier: JwksGoogleTokenVerifier,
) -> None:
    hs256 = jwt.encode(_claims(), "x" * 32, algorithm="HS256", headers={"kid": "test-kid"})

    with pytest.raises(InvalidGoogleTokenError):
        await verifier.verify(hs256)


async def test_verifier_rejects_a_malformed_token(
    verifier: JwksGoogleTokenVerifier,
) -> None:
    with pytest.raises(InvalidGoogleTokenError):
        await verifier.verify("not-a-google-id-token")


def test_unconfigured_google_sign_in_is_a_server_error(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr("app.core.google.get_settings", lambda: Settings(google_client_id=None))

    with pytest.raises(ProblemDetailError) as excinfo:
        get_google_verifier()

    assert excinfo.value.status_code == 500
    assert excinfo.value.code == ErrorCode.INTERNAL_ERROR


# --- HTTP endpoint tests -----------------------------------------------------


class StubVerifier:
    """Maps opaque token strings to verified identities for endpoint tests."""

    def __init__(self) -> None:
        self.identities: dict[str, GoogleIdentity] = {}

    async def verify(self, id_token: str) -> GoogleIdentity:
        identity = self.identities.get(id_token)
        if identity is None:
            raise InvalidGoogleTokenError
        return identity


@pytest.fixture
def stub_verifier(client: AsyncClient) -> StubVerifier:
    stub = StubVerifier()
    app.dependency_overrides[get_google_verifier] = lambda: stub
    return stub


@dataclass
class SentResetEmail:
    """One captured Reset email; the token is read back out of the link."""

    to: str
    reset_link: str

    @property
    def token(self) -> str:
        return parse_qs(urlparse(self.reset_link).query)["token"][0]


class RecordingMailer:
    """Test double that captures what the endpoint would have delivered."""

    def __init__(self) -> None:
        self.sent: list[SentResetEmail] = []

    async def send_password_reset(
        self, *, to: str, reset_link: str, expires_in_minutes: int
    ) -> None:
        self.sent.append(SentResetEmail(to=to, reset_link=reset_link))


@pytest.fixture
def mailer(client: AsyncClient) -> RecordingMailer:
    recording = RecordingMailer()
    app.dependency_overrides[get_mailer] = lambda: recording
    return recording


def _google_login(client: AsyncClient, id_token: object) -> Any:
    return client.post("/api/v1/auth/google", json={"idToken": id_token})


def _password_login(client: AsyncClient, email: str, password: str) -> Any:
    return client.post("/api/v1/auth/login", json={"email": email, "password": password})


async def test_first_google_sign_in_provisions_a_passwordless_member(
    client: AsyncClient, stub_verifier: StubVerifier
) -> None:
    stub_verifier.identities["google-token"] = GoogleIdentity(
        subject="google-sub-1", email="grace@example.com", name="Grace Google"
    )

    response = await _google_login(client, "google-token")

    assert response.status_code == 200
    body = response.json()
    assert set(body) == {"accessToken", "refreshToken", "user"}
    user = body["user"]
    assert set(user) == {
        "id",
        "name",
        "email",
        "roles",
        "hasPassword",
        "createdAt",
        "updatedAt",
        "createdBy",
        "updatedBy",
    }
    assert user["name"] == "Grace Google"
    assert user["email"] == "grace@example.com"
    assert user["roles"] == [{"id": "rol_member", "title": "Member", "status": "active"}]
    assert user["hasPassword"] is False
    assert user["createdBy"] == user["id"]
    assert user["updatedBy"] == user["id"]
    assert user["createdAt"] == user["updatedAt"]
    assert body["accessToken"] and body["refreshToken"]

    me = await client.get("/api/v1/users/me", headers=auth(body["accessToken"]))
    assert me.status_code == 200
    assert me.json() == user


async def test_google_only_user_cannot_use_password_login_or_change(
    client: AsyncClient, stub_verifier: StubVerifier
) -> None:
    stub_verifier.identities["google-token"] = GoogleIdentity(
        subject="google-sub-1", email="grace@example.com", name="Grace Google"
    )
    session = (await _google_login(client, "google-token")).json()

    login = await _password_login(client, "grace@example.com", PASSWORD)
    assert login.status_code == 401
    assert login.json()["code"] == "invalid_credentials"

    change = await client.put(
        "/api/v1/password",
        json={"currentPassword": PASSWORD, "newPassword": _NEW_PASSWORD},
        headers=auth(session["accessToken"]),
    )
    assert change.status_code == 400
    assert change.json()["code"] == "validation_error"


async def test_returning_identity_is_matched_by_subject_and_keeps_the_profile(
    client: AsyncClient, stub_verifier: StubVerifier
) -> None:
    stub_verifier.identities["first"] = GoogleIdentity(
        subject="google-sub-1", email="grace@example.com", name="Grace Google"
    )
    first = (await _google_login(client, "first")).json()
    user_id = first["user"]["id"]

    patched = await client.patch(
        "/api/v1/users/me",
        json={"name": "Grace Hopper"},
        headers=auth(first["accessToken"]),
    )
    assert patched.status_code == 200

    # A Google-side rename changes the claims but not the matched User.
    stub_verifier.identities["second"] = GoogleIdentity(
        subject="google-sub-1", email="other@example.com", name="Someone Else"
    )
    second = await _google_login(client, "second")

    assert second.status_code == 200
    user = second.json()["user"]
    assert user["id"] == user_id
    assert user["name"] == "Grace Hopper"
    assert user["email"] == "grace@example.com"

    listing = await client.get("/api/v1/users", headers=auth(first["accessToken"]))
    assert listing.headers["x-total-count"] == "1"


async def test_administrator_role_survives_a_later_google_sign_in(
    client: AsyncClient,
    session_factory: async_sessionmaker[AsyncSession],
    stub_verifier: StubVerifier,
) -> None:
    admin_access = await admin_token(client, session_factory)
    stub_verifier.identities["first"] = GoogleIdentity(
        subject="google-sub-1", email="grace@example.com", name="Grace Google"
    )
    first = (await _google_login(client, "first")).json()

    promoted = await client.put(
        f"/api/v1/users/{first['user']['id']}/roles",
        json={"roleIds": ["rol_admin"]},
        headers=auth(admin_access),
    )
    assert promoted.status_code == 200
    assert promoted.json()["roles"] == [
        {"id": "rol_admin", "title": "Administrator", "status": "active"}
    ]

    stub_verifier.identities["second"] = GoogleIdentity(
        subject="google-sub-1", email="grace@example.com", name="Grace Google"
    )
    second = await _google_login(client, "second")

    assert second.status_code == 200
    assert second.json()["user"]["roles"] == [
        {"id": "rol_admin", "title": "Administrator", "status": "active"}
    ]


async def test_verified_email_owned_by_a_password_user_is_refused(
    client: AsyncClient,
    session_factory: async_sessionmaker[AsyncSession],
    stub_verifier: StubVerifier,
) -> None:
    registered = await client.post(
        "/api/v1/auth/register",
        json={"name": "Grace Google", "email": "grace@example.com", "password": PASSWORD},
    )
    assert registered.status_code == 201
    owner_id = registered.json()["user"]["id"]

    stub_verifier.identities["google-token"] = GoogleIdentity(
        subject="google-sub-1", email="grace@example.com", name="Grace Google"
    )
    response = await _google_login(client, "google-token")

    assert response.status_code == 409
    assert response.json()["code"] == "email_taken"

    async with session_factory() as db:
        owner = await db.get(User, owner_id)
        assert owner is not None
        # Never auto-link: the password account stays a password-only account.
        assert owner.google_sub is None


async def test_deleted_google_user_is_provisioned_afresh(
    client: AsyncClient,
    session_factory: async_sessionmaker[AsyncSession],
    stub_verifier: StubVerifier,
) -> None:
    admin_access = await admin_token(client, session_factory)
    stub_verifier.identities["first"] = GoogleIdentity(
        subject="google-sub-1", email="grace@example.com", name="Grace Google"
    )
    first = (await _google_login(client, "first")).json()
    old_id = first["user"]["id"]

    deleted = await client.delete(f"/api/v1/users/{old_id}", headers=auth(admin_access))
    assert deleted.status_code == 204

    stub_verifier.identities["second"] = GoogleIdentity(
        subject="google-sub-1", email="grace@example.com", name="Grace Google"
    )
    second = await _google_login(client, "second")

    assert second.status_code == 200
    assert second.json()["user"]["id"] != old_id
    assert second.json()["user"]["email"] == "grace@example.com"


@pytest.mark.parametrize("body", [{}, {"idToken": 123}, {"idToken": ""}, {"idToken": "   "}, []])
async def test_missing_or_non_string_id_token_is_invalid_request(
    client: AsyncClient, stub_verifier: StubVerifier, body: Any
) -> None:
    response = await client.post("/api/v1/auth/google", json=body)

    assert response.status_code == 400
    assert response.json()["code"] == "invalid_request"


async def test_malformed_json_body_is_invalid_request(
    client: AsyncClient, stub_verifier: StubVerifier
) -> None:
    response = await client.post(
        "/api/v1/auth/google",
        content=b"{not json",
        headers={"Content-Type": "application/json"},
    )

    assert response.status_code == 400
    assert response.json()["code"] == "invalid_request"


async def test_unverifiable_id_token_returns_invalid_google_token(
    client: AsyncClient, stub_verifier: StubVerifier
) -> None:
    response = await _google_login(client, "unknown-token")

    assert response.status_code == 401
    assert response.json()["code"] == "invalid_google_token"


async def test_google_login_is_rate_limited(
    client: AsyncClient, stub_verifier: StubVerifier
) -> None:
    limiter = SlidingWindowRateLimiter(2, window_seconds=3600)
    app.dependency_overrides[get_auth_rate_limiter] = lambda: limiter

    for _ in range(2):
        assert (await _google_login(client, "unknown-token")).status_code == 401

    response = await _google_login(client, "unknown-token")
    assert response.status_code == 429
    assert response.json()["code"] == "too_many_requests"


async def test_password_reset_sets_a_first_password_and_keeps_google_sign_in(
    client: AsyncClient, stub_verifier: StubVerifier, mailer: RecordingMailer
) -> None:
    stub_verifier.identities["google-token"] = GoogleIdentity(
        subject="google-sub-1", email="grace@example.com", name="Grace Google"
    )
    first = (await _google_login(client, "google-token")).json()
    pre_reset_access = first["accessToken"]

    forgot = await client.post("/api/v1/auth/forgot-password", json={"email": "grace@example.com"})
    assert forgot.status_code == 202
    assert len(mailer.sent) == 1

    reset = await client.post(
        "/api/v1/auth/reset-password",
        json={"token": mailer.sent[0].token, "newPassword": _NEW_PASSWORD},
    )
    assert reset.status_code == 204

    # The reset revokes the Google-issued session.
    stale = await client.get("/api/v1/users/me", headers=auth(pre_reset_access))
    assert stale.status_code == 401

    login = await _password_login(client, "grace@example.com", _NEW_PASSWORD)
    assert login.status_code == 200
    assert login.json()["user"]["hasPassword"] is True

    # Google sign-in still resolves the same identity and reports the password.
    again = await _google_login(client, "google-token")
    assert again.status_code == 200
    assert again.json()["user"]["id"] == first["user"]["id"]
    assert again.json()["user"]["hasPassword"] is True

    change = await client.put(
        "/api/v1/password",
        json={"currentPassword": _NEW_PASSWORD, "newPassword": "third secret phrase"},
        headers=auth(again.json()["accessToken"]),
    )
    assert change.status_code == 204


async def test_google_user_is_listed_with_has_password_false(
    client: AsyncClient,
    session_factory: async_sessionmaker[AsyncSession],
    stub_verifier: StubVerifier,
) -> None:
    admin_access = await admin_token(client, session_factory)
    stub_verifier.identities["google-token"] = GoogleIdentity(
        subject="google-sub-1", email="grace@example.com", name="Grace Google"
    )
    await _google_login(client, "google-token")

    response = await client.get("/api/v1/users", headers=auth(admin_access))

    assert response.status_code == 200
    listed = {user["email"]: user for user in response.json()}
    assert listed["grace@example.com"]["hasPassword"] is False
    assert listed["admin@example.com"]["hasPassword"] is True
