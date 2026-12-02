"""Task audit-field tests: createdBy/updatedBy across create, single PATCH, and bulk PATCH."""

from datetime import datetime
from typing import Any

from httpx import AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from tests.helpers import PASSWORD as _PASSWORD
from tests.helpers import auth as _auth
from tests.helpers import create_admin as _create_admin


async def _register(
    client: AsyncClient,
    *,
    email: str,
    name: str = "Member",
) -> dict[str, Any]:
    response = await client.post(
        "/api/v1/auth/register",
        json={"name": name, "email": email, "password": _PASSWORD},
    )
    return response.json()


async def _login(client: AsyncClient, *, email: str) -> str:
    response = await client.post(
        "/api/v1/auth/login",
        json={"email": email, "password": _PASSWORD},
    )
    return response.json()["accessToken"]


async def _create_task(
    client: AsyncClient,
    *,
    token: str,
    **fields: Any,
) -> dict[str, Any]:
    response = await client.post(
        "/api/v1/tasks", json={"title": "A task", **fields}, headers=_auth(token)
    )
    return response.json()


def _instant(value: str) -> datetime:
    return datetime.fromisoformat(value)


async def test_create_task_records_creator_as_audit_actor(client: AsyncClient) -> None:
    member = await _register(client, email="ada@example.com")

    task = await _create_task(client, token=member["accessToken"])

    assert task["createdBy"] == member["user"]["id"]
    assert task["updatedBy"] == member["user"]["id"]
    assert _instant(task["updatedAt"]) == _instant(task["createdAt"])


async def test_patch_task_records_actor_and_advances_updated_at(client: AsyncClient) -> None:
    member = await _register(client, email="ada@example.com")
    token = member["accessToken"]
    task = await _create_task(client, token=token, assigneeId=member["user"]["id"])

    response = await client.patch(
        f"/api/v1/tasks/{task['id']}", json={"title": "Renamed"}, headers=_auth(token)
    )

    assert response.status_code == 200
    body = response.json()
    assert body["createdBy"] == member["user"]["id"]
    assert body["updatedBy"] == member["user"]["id"]
    assert _instant(body["updatedAt"]) > _instant(task["createdAt"])


async def test_patch_task_without_fields_does_not_advance_updated_at(
    client: AsyncClient,
) -> None:
    member = await _register(client, email="ada@example.com")
    token = member["accessToken"]
    task = await _create_task(client, token=token, assigneeId=member["user"]["id"])

    response = await client.patch(f"/api/v1/tasks/{task['id']}", json={}, headers=_auth(token))

    assert response.status_code == 200
    body = response.json()
    assert body["updatedAt"] == task["updatedAt"]
    assert body["updatedBy"] == task["updatedBy"]


async def test_admin_patch_records_admin_as_last_updater(
    client: AsyncClient,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    member = await _register(client, email="ada@example.com")
    task = await _create_task(client, token=member["accessToken"], assigneeId=member["user"]["id"])
    admin_id = await _create_admin(session_factory)
    admin_token = await _login(client, email="admin@example.com")

    response = await client.patch(
        f"/api/v1/tasks/{task['id']}", json={"priority": "high"}, headers=_auth(admin_token)
    )

    assert response.status_code == 200
    body = response.json()
    assert body["createdBy"] == member["user"]["id"]
    assert body["updatedBy"] == admin_id
    assert _instant(body["updatedAt"]) > _instant(task["createdAt"])


async def test_bulk_update_records_actor_and_advances_updated_at(client: AsyncClient) -> None:
    member = await _register(client, email="ada@example.com")
    token = member["accessToken"]
    first = await _create_task(client, token=token, assigneeId=member["user"]["id"])
    second = await _create_task(client, token=token, assigneeId=member["user"]["id"])

    response = await client.patch(
        "/api/v1/tasks/bulk",
        json={"ids": [first["id"], second["id"]], "priority": "high"},
        headers=_auth(token),
    )

    assert response.status_code == 200
    assert response.json() == {"updated": 2, "failed": []}
    for created in (first, second):
        after = await client.get(f"/api/v1/tasks/{created['id']}", headers=_auth(token))
        body = after.json()
        assert body["createdBy"] == member["user"]["id"]
        assert body["updatedBy"] == member["user"]["id"]
        assert _instant(body["updatedAt"]) > _instant(created["createdAt"])


async def test_bulk_update_by_admin_records_admin_as_last_updater(
    client: AsyncClient,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    member = await _register(client, email="ada@example.com")
    task = await _create_task(client, token=member["accessToken"], assigneeId=member["user"]["id"])
    admin_id = await _create_admin(session_factory)
    admin_token = await _login(client, email="admin@example.com")

    response = await client.patch(
        "/api/v1/tasks/bulk",
        json={"ids": [task["id"]], "priority": "high"},
        headers=_auth(admin_token),
    )

    assert response.status_code == 200
    assert response.json() == {"updated": 1, "failed": []}
    after = await client.get(f"/api/v1/tasks/{task['id']}", headers=_auth(admin_token))
    body = after.json()
    assert body["createdBy"] == member["user"]["id"]
    assert body["updatedBy"] == admin_id


async def test_bulk_update_touches_only_updated_tasks(client: AsyncClient) -> None:
    assignee_user = await _register(client, email="owner@example.com")
    other = await _register(client, email="other@example.com")
    own = await _create_task(
        client, token=assignee_user["accessToken"], assigneeId=assignee_user["user"]["id"]
    )
    theirs = await _create_task(client, token=other["accessToken"], assigneeId=other["user"]["id"])

    response = await client.patch(
        "/api/v1/tasks/bulk",
        json={"ids": [own["id"], theirs["id"]], "priority": "high"},
        headers=_auth(assignee_user["accessToken"]),
    )

    assert response.status_code == 200
    assert response.json()["updated"] == 1

    own_after = (
        await client.get(f"/api/v1/tasks/{own['id']}", headers=_auth(assignee_user["accessToken"]))
    ).json()
    theirs_after = (
        await client.get(f"/api/v1/tasks/{theirs['id']}", headers=_auth(other["accessToken"]))
    ).json()
    assert own_after["updatedBy"] == assignee_user["user"]["id"]
    assert _instant(own_after["updatedAt"]) > _instant(own["createdAt"])
    assert theirs_after["updatedBy"] == other["user"]["id"]
    assert theirs_after["updatedAt"] == theirs["updatedAt"]


async def test_create_ignores_client_supplied_audit_fields(client: AsyncClient) -> None:
    member = await _register(client, email="ada@example.com")
    impostor = await _register(client, email="impostor@example.com")

    task = await _create_task(
        client,
        token=member["accessToken"],
        createdBy=impostor["user"]["id"],
        updatedBy=impostor["user"]["id"],
        createdAt="2000-01-01T00:00:00Z",
        updatedAt="2000-01-01T00:00:00Z",
    )

    assert task["createdBy"] == member["user"]["id"]
    assert task["updatedBy"] == member["user"]["id"]
    assert task["createdAt"] != "2000-01-01T00:00:00Z"
    assert task["updatedAt"] != "2000-01-01T00:00:00Z"


async def test_patch_ignores_client_supplied_audit_fields(client: AsyncClient) -> None:
    member = await _register(client, email="ada@example.com")
    impostor = await _register(client, email="impostor@example.com")
    token = member["accessToken"]
    task = await _create_task(client, token=token, assigneeId=member["user"]["id"])

    response = await client.patch(
        f"/api/v1/tasks/{task['id']}",
        json={
            "title": "Renamed",
            "createdBy": impostor["user"]["id"],
            "updatedBy": impostor["user"]["id"],
            "createdAt": "2000-01-01T00:00:00Z",
            "updatedAt": "2000-01-01T00:00:00Z",
        },
        headers=_auth(token),
    )

    assert response.status_code == 200
    body = response.json()
    assert body["createdBy"] == member["user"]["id"]
    assert body["updatedBy"] == member["user"]["id"]
    assert body["createdAt"] == task["createdAt"]
    assert body["updatedAt"] != "2000-01-01T00:00:00Z"


async def test_bulk_update_ignores_client_supplied_audit_fields(client: AsyncClient) -> None:
    member = await _register(client, email="ada@example.com")
    impostor = await _register(client, email="impostor@example.com")
    token = member["accessToken"]
    task = await _create_task(client, token=token, assigneeId=member["user"]["id"])

    response = await client.patch(
        "/api/v1/tasks/bulk",
        json={
            "ids": [task["id"]],
            "priority": "high",
            "createdBy": impostor["user"]["id"],
            "updatedBy": impostor["user"]["id"],
            "createdAt": "2000-01-01T00:00:00Z",
            "updatedAt": "2000-01-01T00:00:00Z",
        },
        headers=_auth(token),
    )

    assert response.status_code == 200
    after = await client.get(f"/api/v1/tasks/{task['id']}", headers=_auth(token))
    body = after.json()
    assert body["createdBy"] == member["user"]["id"]
    assert body["updatedBy"] == member["user"]["id"]
    assert body["createdAt"] == task["createdAt"]
    assert body["updatedAt"] != "2000-01-01T00:00:00Z"
