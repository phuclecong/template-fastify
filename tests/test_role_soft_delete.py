"""Role soft-delete behaviour: visibility, assignment, bulk reporting, guards, and reuse."""

from typing import Any

from httpx import AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.core.audit import mark_deleted
from app.models.user import User
from tests.helpers import PASSWORD as _PASSWORD
from tests.helpers import admin_token as _admin_token
from tests.helpers import auth as _auth


async def _new_role(
    client: AsyncClient, *, token: str, title: str, **fields: Any
) -> dict[str, Any]:
    response = await client.post(
        "/api/v1/roles", json={"title": title, **fields}, headers=_auth(token)
    )
    assert response.status_code == 201
    return response.json()


async def _delete(client: AsyncClient, *, token: str, role_id: str) -> Any:
    return await client.delete(f"/api/v1/roles/{role_id}", headers=_auth(token))


async def _register(client: AsyncClient, *, email: str = "ada@example.com") -> dict[str, Any]:
    response = await client.post(
        "/api/v1/auth/register",
        json={"name": "Ada Lovelace", "email": email, "password": _PASSWORD},
    )
    assert response.status_code == 201
    return response.json()["user"]


async def _assign_role(client: AsyncClient, *, token: str, user_id: str, role_id: str) -> Any:
    return await client.put(
        f"/api/v1/users/{user_id}/roles",
        json={"roleIds": [role_id]},
        headers=_auth(token),
    )


async def _soft_delete_user(factory: async_sessionmaker[AsyncSession], *, user_id: str) -> None:
    """Mark a User Deleted directly for setup, bypassing the HTTP delete endpoint."""
    async with factory() as db:
        user = await db.get(User, user_id)
        assert user is not None
        mark_deleted(user, None)
        await db.commit()


async def test_deleted_role_returns_404_on_get_patch_and_delete(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    token = await _admin_token(client, session_factory)
    role = await _new_role(client, token=token, title="Editor")

    assert (await _delete(client, token=token, role_id=role["id"])).status_code == 204

    fetched = await client.get(f"/api/v1/roles/{role['id']}", headers=_auth(token))
    patched = await client.patch(
        f"/api/v1/roles/{role['id']}", json={"title": "Nope"}, headers=_auth(token)
    )
    deleted_again = await _delete(client, token=token, role_id=role["id"])

    for response in (fetched, patched, deleted_again):
        assert response.status_code == 404
        assert response.json()["code"] == "not_found"


async def test_deleted_role_is_absent_from_lists_and_total_count(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    token = await _admin_token(client, session_factory)
    kept = await _new_role(client, token=token, title="Editor")
    removed = await _new_role(client, token=token, title="Reviewer")
    assert (await _delete(client, token=token, role_id=removed["id"])).status_code == 204

    response = await client.get("/api/v1/roles", headers=_auth(token))

    assert response.status_code == 200
    ids = [role["id"] for role in response.json()]
    assert removed["id"] not in ids
    assert kept["id"] in ids
    assert response.headers["x-total-count"] == str(len(ids))


async def test_assigning_a_deleted_role_to_a_user_returns_400(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    token = await _admin_token(client, session_factory)
    role = await _new_role(client, token=token, title="Editor")
    user = await _register(client)
    assert (await _delete(client, token=token, role_id=role["id"])).status_code == 204

    response = await _assign_role(client, token=token, user_id=user["id"], role_id=role["id"])

    assert response.status_code == 400
    assert response.json()["code"] == "unknown_role"


async def test_bulk_update_reports_a_deleted_role_as_not_found(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    token = await _admin_token(client, session_factory)
    deleted_role = await _new_role(client, token=token, title="Retired")
    live_role = await _new_role(client, token=token, title="Editor")
    assert (await _delete(client, token=token, role_id=deleted_role["id"])).status_code == 204

    response = await client.patch(
        "/api/v1/roles/bulk",
        json={"ids": [deleted_role["id"], live_role["id"]], "status": "inactive"},
        headers=_auth(token),
    )

    assert response.status_code == 200
    assert response.json() == {
        "updated": 1,
        "failed": [{"id": deleted_role["id"], "reason": "not_found"}],
    }


async def test_bulk_delete_reports_a_deleted_role_as_not_found(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    token = await _admin_token(client, session_factory)
    role = await _new_role(client, token=token, title="Editor")
    assert (await _delete(client, token=token, role_id=role["id"])).status_code == 204

    response = await client.post(
        "/api/v1/roles/bulk-delete", json={"ids": [role["id"]]}, headers=_auth(token)
    )

    assert response.status_code == 200
    assert response.json() == {
        "deleted": 0,
        "failed": [{"id": role["id"], "reason": "not_found"}],
    }


async def test_role_held_only_by_deleted_users_can_be_deleted(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    token = await _admin_token(client, session_factory)
    role = await _new_role(client, token=token, title="Editor")
    user = await _register(client)
    assert (
        await _assign_role(client, token=token, user_id=user["id"], role_id=role["id"])
    ).status_code == 200

    await _soft_delete_user(session_factory, user_id=user["id"])

    response = await _delete(client, token=token, role_id=role["id"])

    assert response.status_code == 204
    fetched = await client.get(f"/api/v1/roles/{role['id']}", headers=_auth(token))
    assert fetched.status_code == 404


async def test_role_held_by_a_live_user_still_cannot_be_deleted(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    token = await _admin_token(client, session_factory)
    role = await _new_role(client, token=token, title="Editor")
    user = await _register(client)
    assert (
        await _assign_role(client, token=token, user_id=user["id"], role_id=role["id"])
    ).status_code == 200

    response = await _delete(client, token=token, role_id=role["id"])

    assert response.status_code == 409
    assert response.json()["code"] == "conflict"


async def test_deleted_role_title_can_be_reused_but_a_live_duplicate_conflicts(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    token = await _admin_token(client, session_factory)
    original = await _new_role(client, token=token, title="Editor")
    assert (await _delete(client, token=token, role_id=original["id"])).status_code == 204

    reused = await client.post("/api/v1/roles", json={"title": "Editor"}, headers=_auth(token))
    duplicate = await client.post("/api/v1/roles", json={"title": "eDiToR"}, headers=_auth(token))

    assert reused.status_code == 201
    assert reused.json()["id"] != original["id"]
    assert duplicate.status_code == 409
    assert duplicate.json()["code"] == "conflict"
