"""Role-set write contract: PUT /users/{id}/roles."""

from __future__ import annotations

from typing import Any

from httpx import AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.models.role import ADMIN_ROLE_ID, MEMBER_ROLE_ID, Role, RoleStatus
from tests.helpers import PASSWORD as _PASSWORD
from tests.helpers import admin_token as _admin_token
from tests.helpers import auth as _auth
from tests.helpers import create_admin as _create_admin
from tests.helpers import member_token as _member_token


async def _new_role(
    client: AsyncClient,
    *,
    token: str,
    title: str,
    status: str | None = None,
) -> dict[str, Any]:
    payload: dict[str, Any] = {"title": title}
    if status is not None:
        payload["status"] = status
    response = await client.post("/api/v1/roles", json=payload, headers=_auth(token))
    assert response.status_code == 201
    return response.json()


async def _register(client: AsyncClient, *, email: str = "ada@example.com") -> dict[str, Any]:
    response = await client.post(
        "/api/v1/auth/register",
        json={"name": "Ada Lovelace", "email": email, "password": _PASSWORD},
    )
    assert response.status_code == 201
    return response.json()["user"]


async def _set_roles(client: AsyncClient, *, token: str, user_id: str, role_ids: list[str]) -> Any:
    return await client.put(
        f"/api/v1/users/{user_id}/roles",
        json={"roleIds": role_ids},
        headers=_auth(token),
    )


async def _me(client: AsyncClient, *, token: str) -> dict[str, Any]:
    response = await client.get("/api/v1/users/me", headers=_auth(token))
    assert response.status_code == 200
    return response.json()


async def _set_role_status(
    factory: async_sessionmaker[AsyncSession], *, role_id: str, status: RoleStatus
) -> None:
    async with factory() as db:
        role = await db.get(Role, role_id)
        assert role is not None
        role.status = status.value
        await db.commit()


async def test_put_replaces_the_whole_role_set_and_returns_the_user(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    token = await _admin_token(client, session_factory)
    member = await _register(client)
    editor = await _new_role(client, token=token, title="Editor")
    reviewer = await _new_role(client, token=token, title="Reviewer")

    response = await _set_roles(
        client,
        token=token,
        user_id=member["id"],
        role_ids=[reviewer["id"], editor["id"]],
    )

    assert response.status_code == 200
    body = response.json()
    assert body["id"] == member["id"]
    assert body["roles"] == [
        {"id": editor["id"], "title": "Editor", "status": "active"},
        {"id": reviewer["id"], "title": "Reviewer", "status": "active"},
    ]

    # The previously held Member Role was replaced, not added to.
    no_member = await client.get(
        "/api/v1/users", params={"roleId": MEMBER_ROLE_ID}, headers=_auth(token)
    )
    assert no_member.json() == []
    filtered = await client.get(
        "/api/v1/users", params={"roleId": editor["id"]}, headers=_auth(token)
    )
    assert [user["id"] for user in filtered.json()] == [member["id"]]


async def test_no_op_replacement_still_stamps_the_audit_fields(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    token = await _admin_token(client, session_factory)
    admin_id = (await _me(client, token=token))["id"]
    member = await _register(client)

    first = await _set_roles(client, token=token, user_id=member["id"], role_ids=[MEMBER_ROLE_ID])
    second = await _set_roles(client, token=token, user_id=member["id"], role_ids=[MEMBER_ROLE_ID])

    assert first.status_code == 200
    assert second.status_code == 200
    body = second.json()
    assert body["roles"] == [{"id": MEMBER_ROLE_ID, "title": "Member", "status": "active"}]
    assert body["updatedBy"] == admin_id
    assert body["createdAt"] == first.json()["createdAt"]
    assert body["updatedAt"] != first.json()["updatedAt"]


async def test_structural_failures_are_invalid_request(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    token = await _admin_token(client, session_factory)
    member = await _register(client)
    url = f"/api/v1/users/{member['id']}/roles"
    headers = {**_auth(token), "Content-Type": "application/json"}

    responses = [
        await client.put(url, content=b"{not json", headers=headers),
        await client.put(url, content=b"[]", headers=headers),
        await client.put(url, json={}, headers=_auth(token)),
        await client.put(url, json={"roleIds": "rol_member"}, headers=_auth(token)),
        await client.put(url, json={"roleIds": [1]}, headers=_auth(token)),
        await client.put(url, json={"roleIds": [""]}, headers=_auth(token)),
    ]

    for response in responses:
        assert response.status_code == 400
        assert response.json()["code"] == "invalid_request"


async def test_empty_role_set_is_rejected(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    token = await _admin_token(client, session_factory)
    member = await _register(client)

    response = await _set_roles(client, token=token, user_id=member["id"], role_ids=[])

    assert response.status_code == 400
    body = response.json()
    assert body["code"] == "empty_roles"
    assert body["title"] == "Role set cannot be empty"


async def test_duplicate_role_ids_are_rejected(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    token = await _admin_token(client, session_factory)
    member = await _register(client)
    editor = await _new_role(client, token=token, title="Editor")

    response = await _set_roles(
        client,
        token=token,
        user_id=member["id"],
        role_ids=[editor["id"], editor["id"]],
    )

    assert response.status_code == 400
    assert response.json()["code"] == "duplicate_roles"


async def test_duplicate_check_precedes_unknown_role(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    token = await _admin_token(client, session_factory)
    member = await _register(client)

    response = await _set_roles(
        client,
        token=token,
        user_id=member["id"],
        role_ids=["rol_missing", "rol_missing"],
    )

    assert response.status_code == 400
    assert response.json()["code"] == "duplicate_roles"


async def test_unknown_role_id_is_rejected(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    token = await _admin_token(client, session_factory)
    member = await _register(client)

    response = await _set_roles(client, token=token, user_id=member["id"], role_ids=["rol_missing"])

    assert response.status_code == 400
    assert response.json()["code"] == "unknown_role"


async def test_deleted_role_counts_as_unknown(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    token = await _admin_token(client, session_factory)
    member = await _register(client)
    editor = await _new_role(client, token=token, title="Editor")
    assert (
        await client.delete(f"/api/v1/roles/{editor['id']}", headers=_auth(token))
    ).status_code == 204

    response = await _set_roles(client, token=token, user_id=member["id"], role_ids=[editor["id"]])

    assert response.status_code == 400
    assert response.json()["code"] == "unknown_role"


async def test_unknown_check_precedes_inactive_role(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    token = await _admin_token(client, session_factory)
    member = await _register(client)
    retired = await _new_role(client, token=token, title="Retired", status="inactive")

    response = await _set_roles(
        client,
        token=token,
        user_id=member["id"],
        role_ids=[retired["id"], "rol_missing"],
    )

    assert response.status_code == 400
    assert response.json()["code"] == "unknown_role"


async def test_newly_added_inactive_role_is_rejected(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    token = await _admin_token(client, session_factory)
    member = await _register(client)
    retired = await _new_role(client, token=token, title="Retired", status="inactive")

    response = await _set_roles(client, token=token, user_id=member["id"], role_ids=[retired["id"]])

    assert response.status_code == 400
    assert response.json()["code"] == "inactive_role"


async def test_held_inactive_role_may_remain(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    token = await _admin_token(client, session_factory)
    member = await _register(client)
    retired = await _new_role(client, token=token, title="Retired")
    assigned = await _set_roles(client, token=token, user_id=member["id"], role_ids=[retired["id"]])
    assert assigned.status_code == 200
    await _set_role_status(session_factory, role_id=retired["id"], status=RoleStatus.INACTIVE)

    response = await _set_roles(client, token=token, user_id=member["id"], role_ids=[retired["id"]])

    assert response.status_code == 200
    assert response.json()["roles"] == [
        {"id": retired["id"], "title": "Retired", "status": "inactive"}
    ]


async def test_requires_authentication(client: AsyncClient) -> None:
    response = await client.put("/api/v1/users/some-id/roles", json={"roleIds": [MEMBER_ROLE_ID]})

    assert response.status_code == 401
    assert response.json()["code"] == "unauthorized"


async def test_is_forbidden_for_non_administrators(client: AsyncClient) -> None:
    token = await _member_token(client)
    me = await _me(client, token=token)

    response = await _set_roles(client, token=token, user_id=me["id"], role_ids=[MEMBER_ROLE_ID])

    assert response.status_code == 403
    assert response.json()["code"] == "forbidden"


async def test_unknown_target_user_returns_404(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    token = await _admin_token(client, session_factory)

    response = await _set_roles(
        client,
        token=token,
        user_id="00000000-0000-0000-0000-000000000000",
        role_ids=[MEMBER_ROLE_ID],
    )

    assert response.status_code == 404
    assert response.json()["code"] == "not_found"


async def test_deleted_target_user_returns_404(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    token = await _admin_token(client, session_factory)
    member = await _register(client)
    assert (
        await client.delete(f"/api/v1/users/{member['id']}", headers=_auth(token))
    ).status_code == 204

    response = await _set_roles(
        client, token=token, user_id=member["id"], role_ids=[MEMBER_ROLE_ID]
    )

    assert response.status_code == 404
    assert response.json()["code"] == "not_found"


async def test_self_demoting_the_last_administrator_is_rejected(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    token = await _admin_token(client, session_factory)
    admin_id = (await _me(client, token=token))["id"]

    response = await _set_roles(client, token=token, user_id=admin_id, role_ids=[MEMBER_ROLE_ID])

    assert response.status_code == 409
    body = response.json()
    assert body["code"] == "last_administrator"
    assert body["title"] == "Last administrator"
    assert (await _me(client, token=token))["roles"][0]["id"] == ADMIN_ROLE_ID


async def test_self_demotion_succeeds_when_another_administrator_remains(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    await _create_admin(session_factory, name="Admin One", email="admin1@example.com")
    await _create_admin(session_factory, name="Admin Two", email="admin2@example.com")
    login = await client.post(
        "/api/v1/auth/login",
        json={"email": "admin1@example.com", "password": _PASSWORD},
    )
    token = login.json()["accessToken"]
    admin_id = (await _me(client, token=token))["id"]

    response = await _set_roles(client, token=token, user_id=admin_id, role_ids=[MEMBER_ROLE_ID])

    assert response.status_code == 200
    assert response.json()["roles"] == [
        {"id": MEMBER_ROLE_ID, "title": "Member", "status": "active"}
    ]

    # The demotion takes effect on the very next request: no longer an admin.
    forbidden = await _set_roles(client, token=token, user_id=admin_id, role_ids=[MEMBER_ROLE_ID])
    assert forbidden.status_code == 403
    assert forbidden.json()["code"] == "forbidden"


async def test_another_administrator_can_be_demoted_when_two_exist(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    await _create_admin(session_factory, name="Admin One", email="admin1@example.com")
    admin2_id = await _create_admin(session_factory, name="Admin Two", email="admin2@example.com")
    login = await client.post(
        "/api/v1/auth/login",
        json={"email": "admin1@example.com", "password": _PASSWORD},
    )
    token = login.json()["accessToken"]

    response = await _set_roles(client, token=token, user_id=admin2_id, role_ids=[MEMBER_ROLE_ID])

    assert response.status_code == 200
    assert response.json()["roles"] == [
        {"id": MEMBER_ROLE_ID, "title": "Member", "status": "active"}
    ]


async def test_legacy_patch_role_endpoint_is_gone(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    token = await _admin_token(client, session_factory)
    member = await _register(client)

    response = await client.patch(
        f"/api/v1/users/{member['id']}/role",
        json={"roleId": MEMBER_ROLE_ID},
        headers=_auth(token),
    )

    assert response.status_code == 404
    assert response.json()["code"] == "not_found"
