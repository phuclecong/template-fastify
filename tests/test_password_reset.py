"""Password reset tests: POST /auth/forgot-password and /auth/reset-password."""

from __future__ import annotations

import hashlib
from dataclasses import dataclass
from datetime import timedelta
from typing import Any
from urllib.parse import parse_qs, urlparse

import pytest
from httpx import AsyncClient, Response
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.core.mailer import get_mailer
from app.core.security import hash_reset_token
from app.core.time import utcnow
from app.main import app
from app.models.password_reset_token import PasswordResetToken
from app.models.user import User
from tests.helpers import PASSWORD, auth, create_deleted_user

_NEW_PASSWORD = "brand new secret phrase"


@dataclass
class SentResetEmail:
    """One captured Reset email; the token is read back out of the link."""

    to: str
    reset_link: str
    expires_in_minutes: int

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
        self.sent.append(
            SentResetEmail(
                to=to,
                reset_link=reset_link,
                expires_in_minutes=expires_in_minutes,
            )
        )


@pytest.fixture
def mailer(client: AsyncClient) -> RecordingMailer:
    """Capture reset emails instead of sending them."""
    recording = RecordingMailer()
    app.dependency_overrides[get_mailer] = lambda: recording
    return recording


async def _register(client: AsyncClient, *, email: str = "ada@example.com") -> dict[str, Any]:
    response = await client.post(
        "/api/v1/auth/register",
        json={"name": "Ada Lovelace", "email": email, "password": PASSWORD},
    )
    assert response.status_code == 201
    return response.json()


async def _forgot(client: AsyncClient, email: str) -> Response:
    return await client.post("/api/v1/auth/forgot-password", json={"email": email})


async def _reset(client: AsyncClient, token: str, new_password: str) -> Response:
    return await client.post(
        "/api/v1/auth/reset-password",
        json={"token": token, "newPassword": new_password},
    )


async def _login(client: AsyncClient, email: str, password: str) -> Response:
    return await client.post("/api/v1/auth/login", json={"email": email, "password": password})


async def test_forgot_password_sends_link_without_leaking_it(
    client: AsyncClient, mailer: RecordingMailer
) -> None:
    await _register(client)

    response = await _forgot(client, "Ada@Example.COM")

    assert response.status_code == 202
    assert response.content == b""
    assert len(mailer.sent) == 1
    sent = mailer.sent[0]
    assert sent.to == "ada@example.com"
    assert sent.expires_in_minutes == 30
    assert sent.reset_link == f"http://localhost:5173/reset-password?token={sent.token}"
    assert sent.token not in response.text


async def test_forgot_password_unknown_and_deleted_addresses_are_indistinguishable(
    client: AsyncClient,
    mailer: RecordingMailer,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    await create_deleted_user(session_factory, email="deleted@example.com")

    unknown = await _forgot(client, "nobody@example.com")
    deleted = await _forgot(client, "deleted@example.com")

    assert unknown.status_code == deleted.status_code == 202
    assert unknown.content == deleted.content == b""
    assert mailer.sent == []


async def test_forgot_password_malformed_email_returns_400(client: AsyncClient) -> None:
    response = await _forgot(client, "not-an-email")

    assert response.status_code == 400
    body = response.json()
    assert body["code"] == "validation_error"
    assert body["type"].endswith("/validation_error")


async def test_forgot_password_missing_email_returns_422(client: AsyncClient) -> None:
    response = await client.post("/api/v1/auth/forgot-password", json={})

    assert response.status_code == 422
    assert response.json()["code"] == "validation_error"


async def test_forgot_password_replaces_the_previous_token(
    client: AsyncClient, mailer: RecordingMailer
) -> None:
    await _register(client)
    await _forgot(client, "ada@example.com")
    await _forgot(client, "ada@example.com")
    first, second = mailer.sent
    assert first.token != second.token

    superseded = await _reset(client, first.token, _NEW_PASSWORD)
    assert superseded.status_code == 400
    assert superseded.json()["code"] == "invalid_token"

    accepted = await _reset(client, second.token, _NEW_PASSWORD)
    assert accepted.status_code == 204


async def test_reset_password_sets_new_password_and_consumes_token(
    client: AsyncClient, mailer: RecordingMailer
) -> None:
    await _register(client)
    await _forgot(client, "ada@example.com")
    token = mailer.sent[0].token

    response = await _reset(client, token, _NEW_PASSWORD)

    assert response.status_code == 204
    assert response.content == b""
    assert (await _login(client, "ada@example.com", PASSWORD)).status_code == 401
    assert (await _login(client, "ada@example.com", _NEW_PASSWORD)).status_code == 200

    replay = await _reset(client, token, "another secret phrase")
    assert replay.status_code == 400
    assert replay.json()["code"] == "invalid_token"


async def test_reset_password_rejects_invalid_expired_and_deleted_user_tokens(
    client: AsyncClient,
    mailer: RecordingMailer,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    invalid = await _reset(client, "not-a-real-token", _NEW_PASSWORD)
    assert invalid.status_code == 400
    assert invalid.json()["code"] == "invalid_token"
    assert invalid.json()["type"].endswith("/invalid_token")
    assert invalid.json()["title"] == "Invalid token"

    registered = await _register(client)
    await _forgot(client, "ada@example.com")
    expired_token = mailer.sent[0].token
    async with session_factory() as db:
        record = await db.scalar(
            select(PasswordResetToken).where(
                PasswordResetToken.token_hash == hash_reset_token(expired_token)
            )
        )
        assert record is not None
        record.expires_at = utcnow() - timedelta(minutes=1)
        await db.commit()

    expired = await _reset(client, expired_token, _NEW_PASSWORD)
    assert expired.status_code == 400
    assert expired.json()["code"] == "invalid_token"

    # A token issued before the User was Deleted cannot authorise a write.
    await _forgot(client, "ada@example.com")
    deleted_token = mailer.sent[1].token
    async with session_factory() as db:
        user = await db.get(User, registered["user"]["id"])
        assert user is not None
        user.deleted_at = utcnow()
        await db.commit()

    deleted = await _reset(client, deleted_token, _NEW_PASSWORD)
    assert deleted.status_code == 400
    assert deleted.json()["code"] == "invalid_token"


@pytest.mark.parametrize("new_password", ["", "   ", "short"])
async def test_reset_password_rejects_blank_and_short_passwords(
    client: AsyncClient, new_password: str
) -> None:
    response = await _reset(client, "irrelevant-token", new_password)

    assert response.status_code == 400
    assert response.json()["code"] == "validation_error"


async def test_reset_password_revokes_sessions_issued_before(
    client: AsyncClient, mailer: RecordingMailer
) -> None:
    registered = await _register(client)
    old_access = registered["accessToken"]
    old_refresh = registered["refreshToken"]

    second = await _login(client, "ada@example.com", PASSWORD)
    assert second.status_code == 200
    second_access = second.json()["accessToken"]
    second_refresh = second.json()["refreshToken"]

    await _forgot(client, "ada@example.com")
    token = mailer.sent[0].token
    assert (await _reset(client, token, _NEW_PASSWORD)).status_code == 204

    for stale_access in (old_access, second_access):
        me = await client.get("/api/v1/users/me", headers=auth(stale_access))
        assert me.status_code == 401
        events = await client.get(
            "/api/v1/events",
            params={"channel": "resources/tasks", "access_token": stale_access},
        )
        assert events.status_code == 401

    for stale_refresh in (old_refresh, second_refresh):
        refreshed = await client.post("/api/v1/auth/refresh", json={"refreshToken": stale_refresh})
        assert refreshed.status_code == 401

    assert (await _login(client, "ada@example.com", _NEW_PASSWORD)).status_code == 200


async def test_reset_password_records_user_as_own_updater(
    client: AsyncClient, mailer: RecordingMailer
) -> None:
    registered = await _register(client)
    before = registered["user"]

    await _forgot(client, "ada@example.com")
    assert (await _reset(client, mailer.sent[0].token, _NEW_PASSWORD)).status_code == 204

    login = await _login(client, "ada@example.com", _NEW_PASSWORD)
    me = await client.get("/api/v1/users/me", headers=auth(login.json()["accessToken"]))
    assert me.status_code == 200
    after = me.json()
    assert after["updatedBy"] == before["id"]
    assert after["createdBy"] == before["createdBy"] == before["id"]
    assert after["createdAt"] == before["createdAt"]
    assert after["updatedAt"] != before["updatedAt"]


async def test_forgot_password_stores_only_the_hash(
    client: AsyncClient,
    mailer: RecordingMailer,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    await _register(client)
    await _forgot(client, "ada@example.com")
    token = mailer.sent[0].token

    async with session_factory() as db:
        records = (await db.scalars(select(PasswordResetToken))).all()

    assert len(records) == 1
    assert records[0].token_hash == hashlib.sha256(token.encode()).hexdigest()
    assert token not in records[0].token_hash
