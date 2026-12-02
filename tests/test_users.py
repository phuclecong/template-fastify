"""Users tests: GET /users, GET/PATCH /users/me, PUT /users/{id}/roles, DELETE /users/{id}."""

from datetime import UTC, datetime
from typing import Any

import pytest
from httpx import AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.core.security import hash_password
from app.models.role import ADMIN_ROLE_ID, MEMBER_ROLE_ID, Role
from app.models.user import User, UserRole
from tests.helpers import PASSWORD as _PASSWORD
from tests.helpers import auth as _auth
from tests.helpers import create_admin as _create_admin


def _register(
    client: AsyncClient,
    *,
    name: str,
    email: str,
    password: str = _PASSWORD,
) -> Any:
    return client.post(
        "/api/v1/auth/register",
        json={"name": name, "email": email, "password": password},
    )


def _login(
    client: AsyncClient,
    *,
    email: str,
    password: str = _PASSWORD,
) -> Any:
    return client.post("/api/v1/auth/login", json={"email": email, "password": password})


async def _create_user(
    factory: async_sessionmaker[AsyncSession],
    *,
    name: str,
    email: str,
    role_ids: list[str] | None = None,
    password: str = _PASSWORD,
    created_at: datetime | None = None,
) -> str:
    """Insert a user directly; the only way to seed an Administrator (members register).

    A User always holds at least one Role, so ``role_ids`` defaults to Member.
    """
    async with factory() as db:
        user = User(
            name=name,
            email=email,
            hashed_password=hash_password(password),
        )
        for held_id in role_ids if role_ids is not None else [MEMBER_ROLE_ID]:
            if held_id is None:
                continue
            role = await db.get(Role, held_id)
            if role is not None:
                user.roles.append(role)
            else:
                # A referential gap the response must degrade over, not crash on.
                user.role_links.append(UserRole(role_id=held_id))
        if created_at is not None:
            user.created_at = created_at
        db.add(user)
        await db.commit()
        return user.id


def _create_task(
    client: AsyncClient,
    *,
    token: str,
    assignee_id: str | None = None,
    title: str = "A task",
) -> Any:
    """Create a task via the API (optionally assigned), returning the response."""
    json: dict[str, Any] = {"title": title}
    if assignee_id is not None:
        json["assigneeId"] = assignee_id
    return client.post("/api/v1/tasks", json=json, headers=_auth(token))


async def test_me_returns_authenticated_user(client: AsyncClient) -> None:
    registered = await _register(client, name="Ada Lovelace", email="ada@example.com")
    access_token = registered.json()["accessToken"]
    registered_user = registered.json()["user"]

    response = await client.get("/api/v1/users/me", headers=_auth(access_token))

    assert response.status_code == 200
    assert response.json() == registered_user


async def test_me_without_token_returns_401(client: AsyncClient) -> None:
    response = await client.get("/api/v1/users/me")

    assert response.status_code == 401
    assert response.json()["code"] == "unauthorized"


async def test_patch_me_trims_and_persists_the_name(client: AsyncClient) -> None:
    registered = await _register(client, name="Ada Lovelace", email="ada@example.com")
    access_token = registered.json()["accessToken"]

    response = await client.patch(
        "/api/v1/users/me",
        json={"name": "  Ada Byron  "},
        headers=_auth(access_token),
    )

    assert response.status_code == 200
    body = response.json()
    assert body["name"] == "Ada Byron"
    assert set(body) == {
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
    assert body["hasPassword"] is True
    assert body["roles"] == [{"id": MEMBER_ROLE_ID, "title": "Member", "status": "active"}]

    read = await client.get("/api/v1/users/me", headers=_auth(access_token))
    assert read.status_code == 200
    assert read.json()["name"] == "Ada Byron"


async def test_patch_me_records_caller_as_updater_and_leaves_identity_fields_alone(
    client: AsyncClient,
) -> None:
    registered = await _register(client, name="Ada Lovelace", email="ada@example.com")
    before = registered.json()["user"]
    access_token = registered.json()["accessToken"]

    response = await client.patch(
        "/api/v1/users/me",
        json={"name": "Ada Renamed"},
        headers=_auth(access_token),
    )

    assert response.status_code == 200
    after = response.json()
    assert after["id"] == before["id"]
    assert after["email"] == before["email"]
    assert after["roles"] == before["roles"]
    assert after["createdAt"] == before["createdAt"]
    assert after["createdBy"] == before["createdBy"]
    assert after["updatedBy"] == before["id"]
    assert datetime.fromisoformat(after["updatedAt"]) > datetime.fromisoformat(before["updatedAt"])


async def test_patch_me_same_trimmed_name_still_advances_the_audit_pair(
    client: AsyncClient,
) -> None:
    registered = await _register(client, name="Ada Lovelace", email="ada@example.com")
    before = registered.json()["user"]
    access_token = registered.json()["accessToken"]

    response = await client.patch(
        "/api/v1/users/me",
        json={"name": f"  {before['name']}  "},
        headers=_auth(access_token),
    )

    assert response.status_code == 200
    after = response.json()
    assert after["name"] == before["name"]
    assert after["updatedBy"] == before["id"]
    assert after["updatedAt"] != before["updatedAt"]


@pytest.mark.parametrize(
    ("payload", "detail"),
    [
        ({}, "A name is required."),
        ({"name": None}, "A name is required."),
        ({"name": 42}, "A name is required."),
        ({"name": ""}, "The name must be between 1 and 100 characters."),
        ({"name": "   "}, "The name must be between 1 and 100 characters."),
        ({"name": "a" * 101}, "The name must be between 1 and 100 characters."),
    ],
)
async def test_patch_me_rejects_invalid_names(
    client: AsyncClient, payload: dict[str, Any], detail: str
) -> None:
    registered = await _register(client, name="Ada Lovelace", email="ada@example.com")
    access_token = registered.json()["accessToken"]

    response = await client.patch("/api/v1/users/me", json=payload, headers=_auth(access_token))

    assert response.status_code == 400
    assert response.json()["code"] == "validation_error"
    assert response.json()["detail"] == detail

    read = await client.get("/api/v1/users/me", headers=_auth(access_token))
    assert read.json()["name"] == "Ada Lovelace"


async def test_patch_me_accepts_the_100_character_boundary(client: AsyncClient) -> None:
    registered = await _register(client, name="Ada Lovelace", email="ada@example.com")
    access_token = registered.json()["accessToken"]
    name = "a" * 100

    response = await client.patch(
        "/api/v1/users/me", json={"name": name}, headers=_auth(access_token)
    )

    assert response.status_code == 200
    assert response.json()["name"] == name


async def test_patch_me_ignores_an_email_field(client: AsyncClient) -> None:
    registered = await _register(client, name="Ada Lovelace", email="ada@example.com")
    access_token = registered.json()["accessToken"]

    response = await client.patch(
        "/api/v1/users/me",
        json={"name": "Ada Renamed", "email": "evil@example.com"},
        headers=_auth(access_token),
    )

    assert response.status_code == 200
    assert response.json()["name"] == "Ada Renamed"
    assert response.json()["email"] == "ada@example.com"

    read = await client.get("/api/v1/users/me", headers=_auth(access_token))
    assert read.json()["email"] == "ada@example.com"


async def test_patch_me_without_token_returns_401(client: AsyncClient) -> None:
    response = await client.patch("/api/v1/users/me", json={"name": "Nobody"})

    assert response.status_code == 401
    assert response.json()["code"] == "unauthorized"


async def test_patch_me_with_invalid_token_returns_401(client: AsyncClient) -> None:
    response = await client.patch(
        "/api/v1/users/me",
        json={"name": "Nobody"},
        headers=_auth("not-a-valid-token"),
    )

    assert response.status_code == 401
    assert response.json()["code"] == "unauthorized"


async def test_deleted_user_cannot_patch_me(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    await _create_admin(session_factory)
    registered = await _register(client, name="Ada Lovelace", email="ada@example.com")
    member_id = registered.json()["user"]["id"]
    member_token = registered.json()["accessToken"]
    admin_token = (await _login(client, email="admin@example.com")).json()["accessToken"]

    deleted = await client.delete(f"/api/v1/users/{member_id}", headers=_auth(admin_token))
    assert deleted.status_code == 204

    response = await client.patch(
        "/api/v1/users/me", json={"name": "Ghost"}, headers=_auth(member_token)
    )

    assert response.status_code == 401
    assert response.json()["code"] == "unauthorized"


@pytest.mark.parametrize("content", [b"", b"{", b"[]", b'"Ada"'])
async def test_patch_me_rejects_malformed_bodies(client: AsyncClient, content: bytes) -> None:
    registered = await _register(client, name="Ada Lovelace", email="ada@example.com")
    access_token = registered.json()["accessToken"]

    response = await client.patch(
        "/api/v1/users/me",
        content=content,
        headers={**_auth(access_token), "content-type": "application/json"},
    )

    assert response.status_code == 400
    assert response.json()["code"] == "validation_error"


async def test_patch_me_keeps_the_session_and_password_valid(client: AsyncClient) -> None:
    registered = await _register(client, name="Ada Lovelace", email="ada@example.com")
    access_token = registered.json()["accessToken"]
    refresh_token = registered.json()["refreshToken"]

    response = await client.patch(
        "/api/v1/users/me", json={"name": "Ada Renamed"}, headers=_auth(access_token)
    )
    assert response.status_code == 200

    me = await client.get("/api/v1/users/me", headers=_auth(access_token))
    assert me.status_code == 200

    login = await _login(client, email="ada@example.com")
    assert login.status_code == 200
    assert login.json()["user"]["name"] == "Ada Renamed"

    refreshed = await client.post("/api/v1/auth/refresh", json={"refreshToken": refresh_token})
    assert refreshed.status_code == 200
    assert refreshed.json()["user"]["name"] == "Ada Renamed"


async def test_list_users_returns_all_with_total_count(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    await _create_admin(session_factory)
    await _register(client, name="Ada Lovelace", email="ada@example.com")
    await _register(client, name="Grace Hopper", email="grace@example.com")
    member_token = (await _login(client, email="ada@example.com")).json()["accessToken"]

    response = await client.get("/api/v1/users", headers=_auth(member_token))

    assert response.status_code == 200
    assert response.headers["x-total-count"] == "3"
    users = response.json()
    assert {user["email"] for user in users} == {
        "admin@example.com",
        "ada@example.com",
        "grace@example.com",
    }
    for user in users:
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
        assert user["hasPassword"] is True
        assert len(user["roles"]) == 1
        assert set(user["roles"][0]) == {"id", "title", "status"}


async def test_list_users_paginates_with_start_and_end(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    await _create_admin(session_factory)
    await _register(client, name="Ada Lovelace", email="ada@example.com")
    await _register(client, name="Grace Hopper", email="grace@example.com")
    await _register(client, name="Linus Torvalds", email="linus@example.com")
    member_token = (await _login(client, email="ada@example.com")).json()["accessToken"]

    response = await client.get(
        "/api/v1/users",
        params={"_start": 1, "_end": 3},
        headers=_auth(member_token),
    )

    assert response.status_code == 200
    assert response.headers["x-total-count"] == "4"
    users = response.json()
    # Default sort is name: Ada, Admin, Grace, Linus -> slice [1, 3) is admin + grace.
    assert [user["email"] for user in users] == ["admin@example.com", "grace@example.com"]


async def test_list_users_filters_by_q_on_name_and_email(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    await _create_admin(session_factory)
    await _register(client, name="Ada Lovelace", email="ada@example.com")
    await _register(client, name="Grace Hopper", email="grace@example.com")
    member_token = (await _login(client, email="ada@example.com")).json()["accessToken"]

    by_name = await client.get("/api/v1/users", params={"q": "GRACE"}, headers=_auth(member_token))
    by_email = await client.get(
        "/api/v1/users", params={"q": "admin@"}, headers=_auth(member_token)
    )

    assert by_name.status_code == 200
    assert by_name.headers["x-total-count"] == "1"
    assert [user["email"] for user in by_name.json()] == ["grace@example.com"]

    assert by_email.status_code == 200
    assert by_email.headers["x-total-count"] == "1"
    assert [user["email"] for user in by_email.json()] == ["admin@example.com"]


async def test_list_users_filters_by_role_id(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    await _create_admin(session_factory)
    await _register(client, name="Ada Lovelace", email="ada@example.com")
    member_token = (await _login(client, email="ada@example.com")).json()["accessToken"]

    admins = await client.get(
        "/api/v1/users", params={"roleId": ADMIN_ROLE_ID}, headers=_auth(member_token)
    )
    members = await client.get(
        "/api/v1/users", params={"roleId": MEMBER_ROLE_ID}, headers=_auth(member_token)
    )

    assert admins.status_code == 200
    assert admins.headers["x-total-count"] == "1"
    assert [user["email"] for user in admins.json()] == ["admin@example.com"]
    assert members.status_code == 200
    assert members.headers["x-total-count"] == "1"
    assert [user["email"] for user in members.json()] == ["ada@example.com"]


async def test_list_users_role_id_filter_matches_multi_role_holders(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    await _create_admin(session_factory)
    await _register(client, name="Ada Lovelace", email="ada@example.com")
    member_token = (await _login(client, email="ada@example.com")).json()["accessToken"]
    async with session_factory() as db:
        db.add(Role(id="rol_auditor", title="Auditor", description=None, status="active"))
        await db.commit()
    multi_id = await _create_user(
        session_factory,
        name="Multi Holder",
        email="multi@example.com",
        role_ids=[MEMBER_ROLE_ID, "rol_auditor"],
    )

    by_role = await client.get(
        "/api/v1/users", params={"roleId": "rol_auditor"}, headers=_auth(member_token)
    )
    combined = await client.get(
        "/api/v1/users",
        params={"q": "Multi", "roleId": "rol_auditor"},
        headers=_auth(member_token),
    )
    excluded = await client.get(
        "/api/v1/users",
        params={"q": "Ada", "roleId": "rol_auditor"},
        headers=_auth(member_token),
    )
    paged = await client.get(
        "/api/v1/users",
        params={"roleId": "rol_auditor", "_start": 0, "_end": 1},
        headers=_auth(member_token),
    )

    assert by_role.status_code == 200
    assert by_role.headers["x-total-count"] == "1"
    assert [user["id"] for user in by_role.json()] == [multi_id]
    assert "rol_auditor" in {role["id"] for role in by_role.json()[0]["roles"]}
    assert combined.headers["x-total-count"] == "1"
    assert [user["id"] for user in combined.json()] == [multi_id]
    assert excluded.headers["x-total-count"] == "0"
    assert excluded.json() == []
    assert paged.headers["x-total-count"] == "1"
    assert len(paged.json()) == 1


async def test_user_roles_are_sorted_case_insensitively_and_include_inactive(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    async with session_factory() as db:
        db.add_all(
            [
                Role(id="rol_zebra", title="zebra", description=None, status="active"),
                Role(id="rol_alpha", title="Alpha", description=None, status="active"),
                Role(id="rol_retired", title="beta", description=None, status="inactive"),
                Role(id="rol_apple", title="apple", description=None, status="active"),
            ]
        )
        await db.commit()
    await _create_user(
        session_factory,
        name="Ada Lovelace",
        email="ada@example.com",
        role_ids=["rol_zebra", "rol_alpha", "rol_retired", "rol_apple"],
    )
    token = (await _login(client, email="ada@example.com")).json()["accessToken"]

    response = await client.get("/api/v1/users/me", headers=_auth(token))

    assert response.status_code == 200
    roles = response.json()["roles"]
    assert [role["title"] for role in roles] == ["Alpha", "apple", "beta", "zebra"]
    assert {role["id"]: role["status"] for role in roles}["rol_retired"] == "inactive"


async def test_list_users_sorts_by_name_desc(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    await _create_admin(session_factory, name="Admin", email="admin@example.com")
    await _register(client, name="Ada Lovelace", email="ada@example.com")
    await _register(client, name="Grace Hopper", email="grace@example.com")
    member_token = (await _login(client, email="ada@example.com")).json()["accessToken"]

    response = await client.get(
        "/api/v1/users",
        params={"_sort": "name", "_order": "desc"},
        headers=_auth(member_token),
    )

    assert [user["name"] for user in response.json()] == ["Grace Hopper", "Admin", "Ada Lovelace"]


async def test_list_users_rejects_role_id_sort(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    await _create_admin(session_factory, name="Zed Admin", email="zadmin@example.com")
    await _register(client, name="A Member", email="amember@example.com")
    member_token = (await _login(client, email="amember@example.com")).json()["accessToken"]

    response = await client.get(
        "/api/v1/users", params={"_sort": "roleId"}, headers=_auth(member_token)
    )

    assert response.status_code == 400
    assert response.json()["code"] == "validation_error"


async def test_list_users_sorts_by_email(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    await _create_admin(session_factory, name="Zed Admin", email="aaron@example.com")
    await _register(client, name="Ada Lovelace", email="zulu@example.com")
    await _register(client, name="Mona Lisa", email="mike@example.com")
    member_token = (await _login(client, email="zulu@example.com")).json()["accessToken"]

    ascending = await client.get(
        "/api/v1/users", params={"_sort": "email"}, headers=_auth(member_token)
    )
    descending = await client.get(
        "/api/v1/users",
        params={"_sort": "email", "_order": "desc"},
        headers=_auth(member_token),
    )

    assert [user["email"] for user in ascending.json()] == [
        "aaron@example.com",
        "mike@example.com",
        "zulu@example.com",
    ]
    assert [user["email"] for user in descending.json()] == [
        "zulu@example.com",
        "mike@example.com",
        "aaron@example.com",
    ]


async def test_list_users_sorts_by_created_at(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    await _create_user(
        session_factory,
        name="Oldest",
        email="oldest@example.com",
        role_ids=[ADMIN_ROLE_ID],
        created_at=datetime(2024, 1, 1, tzinfo=UTC),
    )
    await _create_user(
        session_factory,
        name="Newest",
        email="newest@example.com",
        created_at=datetime(2024, 3, 1, tzinfo=UTC),
    )
    await _create_user(
        session_factory,
        name="Middle",
        email="middle@example.com",
        created_at=datetime(2024, 2, 1, tzinfo=UTC),
    )
    token = (await _login(client, email="middle@example.com")).json()["accessToken"]

    ascending = await client.get(
        "/api/v1/users", params={"_sort": "createdAt"}, headers=_auth(token)
    )
    descending = await client.get(
        "/api/v1/users",
        params={"_sort": "createdAt", "_order": "desc"},
        headers=_auth(token),
    )

    assert [user["email"] for user in ascending.json()] == [
        "oldest@example.com",
        "middle@example.com",
        "newest@example.com",
    ]
    assert [user["email"] for user in descending.json()] == [
        "newest@example.com",
        "middle@example.com",
        "oldest@example.com",
    ]


async def test_list_users_role_id_filter_is_exact(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    await _create_admin(session_factory)
    member = await _register(client, name="Ada Lovelace", email="ada@example.com")
    member_id = member.json()["user"]["id"]
    token = member.json()["accessToken"]

    partial = await client.get("/api/v1/users", params={"roleId": "rol_adm"}, headers=_auth(token))
    exact = await client.get(
        "/api/v1/users", params={"roleId": MEMBER_ROLE_ID}, headers=_auth(token)
    )

    assert partial.status_code == 200
    assert partial.json() == []
    assert exact.status_code == 200
    assert [user["id"] for user in exact.json()] == [member_id]


async def test_list_users_total_count_reflects_filters(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    await _create_admin(session_factory)
    await _register(client, name="Ada Lovelace", email="ada@example.com")
    await _register(client, name="Grace Hopper", email="grace@example.com")
    member_token = (await _login(client, email="ada@example.com")).json()["accessToken"]

    response = await client.get(
        "/api/v1/users",
        params={"q": "example.com", "_start": 0, "_end": 2},
        headers=_auth(member_token),
    )

    assert response.status_code == 200
    assert response.headers["x-total-count"] == "3"
    assert len(response.json()) == 2


async def test_list_users_rejects_unknown_sort_field(client: AsyncClient) -> None:
    registered = await _register(client, name="Ada Lovelace", email="ada@example.com")
    token = registered.json()["accessToken"]

    response = await client.get("/api/v1/users", params={"_sort": "bogus"}, headers=_auth(token))

    assert response.status_code == 400
    assert response.json()["code"] == "validation_error"


async def test_list_users_rejects_invalid_order(client: AsyncClient) -> None:
    registered = await _register(client, name="Ada Lovelace", email="ada@example.com")
    token = registered.json()["accessToken"]

    response = await client.get(
        "/api/v1/users", params={"_order": "sideways"}, headers=_auth(token)
    )

    assert response.status_code == 422
    assert response.json()["code"] == "validation_error"


async def test_list_users_filters_by_unknown_role_id_returns_empty(client: AsyncClient) -> None:
    registered = await _register(client, name="Ada Lovelace", email="ada@example.com")
    token = registered.json()["accessToken"]

    response = await client.get(
        "/api/v1/users", params={"roleId": "rol_missing"}, headers=_auth(token)
    )

    assert response.status_code == 200
    assert response.headers["x-total-count"] == "0"
    assert response.json() == []


async def test_list_users_without_token_returns_401(client: AsyncClient) -> None:
    response = await client.get("/api/v1/users")

    assert response.status_code == 401
    assert response.json()["code"] == "unauthorized"


async def test_admin_promotes_member(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    await _create_admin(session_factory)
    member = await _register(client, name="Ada Lovelace", email="ada@example.com")
    member_id = member.json()["user"]["id"]
    admin_token = (await _login(client, email="admin@example.com")).json()["accessToken"]

    response = await client.put(
        f"/api/v1/users/{member_id}/roles",
        json={"roleIds": [ADMIN_ROLE_ID]},
        headers=_auth(admin_token),
    )

    assert response.status_code == 200
    body = response.json()
    assert body["id"] == member_id
    assert body["roles"] == [{"id": ADMIN_ROLE_ID, "title": "Administrator", "status": "active"}]


async def test_admin_role_change_records_admin_as_updater(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    admin_id = await _create_admin(session_factory)
    member = await _register(client, name="Ada Lovelace", email="ada@example.com")
    member_id = member.json()["user"]["id"]
    before = member.json()["user"]
    admin_token = (await _login(client, email="admin@example.com")).json()["accessToken"]

    response = await client.put(
        f"/api/v1/users/{member_id}/roles",
        json={"roleIds": [ADMIN_ROLE_ID]},
        headers=_auth(admin_token),
    )

    assert response.status_code == 200
    body = response.json()
    assert body["createdBy"] == member_id
    assert body["updatedBy"] == admin_id
    assert body["createdAt"] == before["createdAt"]
    assert body["updatedAt"] != before["updatedAt"]


async def test_directly_created_user_has_null_audit_actors(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    await _create_admin(session_factory)

    response = await _login(client, email="admin@example.com")

    assert response.status_code == 200
    user = response.json()["user"]
    assert user["createdBy"] is None
    assert user["updatedBy"] is None


async def test_admin_assigns_custom_active_role(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    await _create_admin(session_factory)
    member = await _register(client, name="Ada Lovelace", email="ada@example.com")
    member_id = member.json()["user"]["id"]
    admin_token = (await _login(client, email="admin@example.com")).json()["accessToken"]
    async with session_factory() as db:
        db.add(Role(id="rol_engineer", title="Engineer", description=None, status="active"))
        await db.commit()

    response = await client.put(
        f"/api/v1/users/{member_id}/roles",
        json={"roleIds": ["rol_engineer"]},
        headers=_auth(admin_token),
    )

    assert response.status_code == 200
    body = response.json()
    assert body["roles"] == [{"id": "rol_engineer", "title": "Engineer", "status": "active"}]

    filtered = await client.get(
        "/api/v1/users", params={"roleId": "rol_engineer"}, headers=_auth(admin_token)
    )
    assert [user["id"] for user in filtered.json()] == [member_id]


async def test_update_roles_without_role_ids_returns_400(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    await _create_admin(session_factory)
    member = await _register(client, name="Ada Lovelace", email="ada@example.com")
    member_id = member.json()["user"]["id"]
    admin_token = (await _login(client, email="admin@example.com")).json()["accessToken"]

    response = await client.put(
        f"/api/v1/users/{member_id}/roles",
        json={},
        headers=_auth(admin_token),
    )

    assert response.status_code == 400
    assert response.json()["code"] == "invalid_request"


async def test_member_cannot_change_role(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    admin_id = await _create_admin(session_factory)
    member = await _register(client, name="Ada Lovelace", email="ada@example.com")
    member_token = member.json()["accessToken"]

    response = await client.put(
        f"/api/v1/users/{admin_id}/roles",
        json={"roleIds": [MEMBER_ROLE_ID]},
        headers=_auth(member_token),
    )

    assert response.status_code == 403
    assert response.json()["code"] == "forbidden"


async def test_demoting_last_admin_is_blocked(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    admin_id = await _create_admin(session_factory)
    admin_token = (await _login(client, email="admin@example.com")).json()["accessToken"]

    response = await client.put(
        f"/api/v1/users/{admin_id}/roles",
        json={"roleIds": [MEMBER_ROLE_ID]},
        headers=_auth(admin_token),
    )

    assert response.status_code == 409
    assert response.json()["code"] == "last_administrator"


async def test_admin_can_be_demoted_when_another_admin_exists(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    await _create_admin(session_factory, name="Admin One", email="admin1@example.com")
    admin2_id = await _create_admin(session_factory, name="Admin Two", email="admin2@example.com")
    admin1_token = (await _login(client, email="admin1@example.com")).json()["accessToken"]

    response = await client.put(
        f"/api/v1/users/{admin2_id}/roles",
        json={"roleIds": [MEMBER_ROLE_ID]},
        headers=_auth(admin1_token),
    )

    assert response.status_code == 200
    assert response.json()["roles"] == [
        {"id": MEMBER_ROLE_ID, "title": "Member", "status": "active"}
    ]


async def test_update_role_unknown_user_returns_404(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    await _create_admin(session_factory)
    admin_token = (await _login(client, email="admin@example.com")).json()["accessToken"]

    response = await client.put(
        "/api/v1/users/00000000-0000-0000-0000-000000000000/roles",
        json={"roleIds": [ADMIN_ROLE_ID]},
        headers=_auth(admin_token),
    )

    assert response.status_code == 404
    assert response.json()["code"] == "not_found"


async def test_update_role_without_token_returns_401(client: AsyncClient) -> None:
    response = await client.put(
        "/api/v1/users/some-id/roles",
        json={"roleIds": [ADMIN_ROLE_ID]},
    )

    assert response.status_code == 401
    assert response.json()["code"] == "unauthorized"


async def test_update_role_unknown_role_returns_400(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    await _create_admin(session_factory)
    member = await _register(client, name="Ada Lovelace", email="ada@example.com")
    member_id = member.json()["user"]["id"]
    admin_token = (await _login(client, email="admin@example.com")).json()["accessToken"]

    response = await client.put(
        f"/api/v1/users/{member_id}/roles",
        json={"roleIds": ["rol_missing"]},
        headers=_auth(admin_token),
    )

    assert response.status_code == 400
    assert response.json()["code"] == "unknown_role"


async def test_update_role_inactive_role_returns_400(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    await _create_admin(session_factory)
    member = await _register(client, name="Ada Lovelace", email="ada@example.com")
    member_id = member.json()["user"]["id"]
    admin_token = (await _login(client, email="admin@example.com")).json()["accessToken"]
    async with session_factory() as db:
        db.add(
            Role(
                id="rol_retired",
                title="Retired",
                description=None,
                status="inactive",
            )
        )
        await db.commit()

    response = await client.put(
        f"/api/v1/users/{member_id}/roles",
        json={"roleIds": ["rol_retired"]},
        headers=_auth(admin_token),
    )

    assert response.status_code == 400
    assert response.json()["code"] == "inactive_role"


async def test_missing_role_row_degrades_user_response(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    await _create_user(
        session_factory,
        name="Ghost",
        email="ghost@example.com",
        role_ids=["rol_ghost"],
    )

    response = await _login(client, email="ghost@example.com")

    assert response.status_code == 200
    user = response.json()["user"]
    assert "roleId" not in user
    assert "role" not in user
    assert user["roles"] == [{"id": "rol_ghost", "title": "rol_ghost", "status": "active"}]


async def test_role_title_and_status_change_reflect_in_next_user_response(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    registered = await _register(client, name="Ada Lovelace", email="ada@example.com")
    token = registered.json()["accessToken"]

    async with session_factory() as db:
        role = await db.get(Role, MEMBER_ROLE_ID)
        assert role is not None
        role.title = "Associate"
        role.status = "inactive"
        await db.commit()

    response = await client.get("/api/v1/users/me", headers=_auth(token))
    listed = await client.get(
        "/api/v1/users", params={"q": "ada@example.com"}, headers=_auth(token)
    )

    expected_role = {
        "id": MEMBER_ROLE_ID,
        "title": "Associate",
        "status": "inactive",
    }
    assert response.status_code == 200
    assert response.json()["roles"] == [expected_role]
    assert listed.status_code == 200
    assert listed.json()[0]["roles"] == [expected_role]


async def test_admin_deletes_member_and_unassigns_their_tasks(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    await _create_admin(session_factory)
    member = await _register(client, name="Ada Lovelace", email="ada@example.com")
    member_id = member.json()["user"]["id"]
    member_token = member.json()["accessToken"]
    admin_token = (await _login(client, email="admin@example.com")).json()["accessToken"]

    task = await _create_task(client, token=member_token, assignee_id=member_id)
    task_id = task.json()["id"]

    response = await client.delete(f"/api/v1/users/{member_id}", headers=_auth(admin_token))

    assert response.status_code == 204

    # The member's account is gone…
    login_after = await _login(client, email="ada@example.com")
    assert login_after.status_code == 401

    # …but their tasks survive, unassigned.
    fetched = await client.get(f"/api/v1/tasks/{task_id}", headers=_auth(admin_token))
    assert fetched.status_code == 200
    assert fetched.json()["assigneeId"] is None


async def test_admin_deleting_assignee_advances_task_audit(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    admin_id = await _create_admin(session_factory)
    member = await _register(client, name="Ada Lovelace", email="ada@example.com")
    member_id = member.json()["user"]["id"]
    member_token = member.json()["accessToken"]
    admin_token = (await _login(client, email="admin@example.com")).json()["accessToken"]

    created = await _create_task(client, token=member_token, assignee_id=member_id)
    task_id = created.json()["id"]
    before = created.json()

    deleted = await client.delete(f"/api/v1/users/{member_id}", headers=_auth(admin_token))
    assert deleted.status_code == 204

    fetched = await client.get(f"/api/v1/tasks/{task_id}", headers=_auth(admin_token))
    assert fetched.status_code == 200
    body = fetched.json()
    assert body["assigneeId"] is None
    assert body["updatedBy"] == admin_id
    assert datetime.fromisoformat(body["updatedAt"]) > datetime.fromisoformat(before["updatedAt"])


async def test_member_cannot_delete_user(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    admin_id = await _create_admin(session_factory)
    member = await _register(client, name="Ada Lovelace", email="ada@example.com")
    member_token = member.json()["accessToken"]

    response = await client.delete(f"/api/v1/users/{admin_id}", headers=_auth(member_token))

    assert response.status_code == 403
    assert response.json()["code"] == "forbidden"


async def test_admin_cannot_delete_self_even_with_another_admin(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    admin_id = await _create_admin(session_factory, name="Admin One", email="admin1@example.com")
    await _create_admin(session_factory, name="Admin Two", email="admin2@example.com")
    admin1_token = (await _login(client, email="admin1@example.com")).json()["accessToken"]

    response = await client.delete(f"/api/v1/users/{admin_id}", headers=_auth(admin1_token))

    assert response.status_code == 403
    assert response.json()["code"] == "forbidden"


async def test_admin_cannot_delete_last_admin(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    admin_id = await _create_admin(session_factory)
    admin_token = (await _login(client, email="admin@example.com")).json()["accessToken"]

    response = await client.delete(f"/api/v1/users/{admin_id}", headers=_auth(admin_token))

    assert response.status_code == 403
    assert response.json()["code"] == "forbidden"


async def test_admin_can_delete_another_admin_when_not_last(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    await _create_admin(session_factory, name="Admin One", email="admin1@example.com")
    admin2_id = await _create_admin(session_factory, name="Admin Two", email="admin2@example.com")
    admin1_token = (await _login(client, email="admin1@example.com")).json()["accessToken"]

    response = await client.delete(f"/api/v1/users/{admin2_id}", headers=_auth(admin1_token))

    assert response.status_code == 204


async def test_delete_unknown_user_returns_404(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    await _create_admin(session_factory)
    admin_token = (await _login(client, email="admin@example.com")).json()["accessToken"]

    response = await client.delete(
        "/api/v1/users/00000000-0000-0000-0000-000000000000", headers=_auth(admin_token)
    )

    assert response.status_code == 404
    assert response.json()["code"] == "not_found"


async def test_delete_user_without_token_returns_401(client: AsyncClient) -> None:
    response = await client.delete("/api/v1/users/some-id")

    assert response.status_code == 401
    assert response.json()["code"] == "unauthorized"


async def test_deleted_user_is_hidden_from_lists_and_repeated_operations_return_404(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    await _create_admin(session_factory)
    member = await _register(client, name="Ada Lovelace", email="ada@example.com")
    member_id = member.json()["user"]["id"]
    admin_token = (await _login(client, email="admin@example.com")).json()["accessToken"]

    deleted = await client.delete(f"/api/v1/users/{member_id}", headers=_auth(admin_token))
    assert deleted.status_code == 204

    listing = await client.get("/api/v1/users", headers=_auth(admin_token))
    assert listing.status_code == 200
    assert listing.headers["x-total-count"] == "1"
    assert [user["email"] for user in listing.json()] == ["admin@example.com"]

    searched = await client.get(
        "/api/v1/users", params={"q": "ada@example.com"}, headers=_auth(admin_token)
    )
    assert searched.status_code == 200
    assert searched.headers["x-total-count"] == "0"
    assert searched.json() == []

    role_change = await client.put(
        f"/api/v1/users/{member_id}/roles",
        json={"roleIds": [MEMBER_ROLE_ID]},
        headers=_auth(admin_token),
    )
    assert role_change.status_code == 404
    assert role_change.json()["code"] == "not_found"

    repeated = await client.delete(f"/api/v1/users/{member_id}", headers=_auth(admin_token))
    assert repeated.status_code == 404
    assert repeated.json()["code"] == "not_found"


async def test_deleted_user_access_token_login_and_refresh_are_rejected(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    await _create_admin(session_factory)
    registered = await _register(client, name="Ada Lovelace", email="ada@example.com")
    body = registered.json()
    member_id = body["user"]["id"]
    member_token = body["accessToken"]
    refresh_token = body["refreshToken"]
    admin_token = (await _login(client, email="admin@example.com")).json()["accessToken"]

    deleted = await client.delete(f"/api/v1/users/{member_id}", headers=_auth(admin_token))
    assert deleted.status_code == 204

    me = await client.get("/api/v1/users/me", headers=_auth(member_token))
    assert me.status_code == 401
    assert me.json()["code"] == "unauthorized"

    login_after = await _login(client, email="ada@example.com")
    assert login_after.status_code == 401
    assert login_after.json()["code"] == "invalid_credentials"

    refreshed = await client.post("/api/v1/auth/refresh", json={"refreshToken": refresh_token})
    assert refreshed.status_code == 401
    assert refreshed.json()["code"] == "unauthorized"


async def test_deleted_user_access_token_cannot_logout(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    await _create_admin(session_factory)
    registered = await _register(client, name="Ada Lovelace", email="ada@example.com")
    member_id = registered.json()["user"]["id"]
    member_token = registered.json()["accessToken"]
    admin_token = (await _login(client, email="admin@example.com")).json()["accessToken"]

    deleted = await client.delete(f"/api/v1/users/{member_id}", headers=_auth(admin_token))
    assert deleted.status_code == 204

    logout = await client.post("/api/v1/auth/logout", headers=_auth(member_token))
    assert logout.status_code == 401
    assert logout.json()["code"] == "unauthorized"


async def test_deleted_admin_is_ignored_by_last_admin_guard(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    admin1_id = await _create_admin(session_factory, name="Admin One", email="admin1@example.com")
    admin2_id = await _create_admin(session_factory, name="Admin Two", email="admin2@example.com")
    admin1_token = (await _login(client, email="admin1@example.com")).json()["accessToken"]

    deleted = await client.delete(f"/api/v1/users/{admin2_id}", headers=_auth(admin1_token))
    assert deleted.status_code == 204

    demote = await client.put(
        f"/api/v1/users/{admin1_id}/roles",
        json={"roleIds": [MEMBER_ROLE_ID]},
        headers=_auth(admin1_token),
    )
    assert demote.status_code == 409
    assert demote.json()["code"] == "last_administrator"


async def test_deleted_user_email_can_be_registered_again(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    await _create_admin(session_factory)
    first = await _register(client, name="Ada Lovelace", email="ada@example.com")
    first_id = first.json()["user"]["id"]
    admin_token = (await _login(client, email="admin@example.com")).json()["accessToken"]

    deleted = await client.delete(f"/api/v1/users/{first_id}", headers=_auth(admin_token))
    assert deleted.status_code == 204

    again = await _register(client, name="Ada Again", email="ada@example.com")
    assert again.status_code == 201
    assert again.json()["user"]["id"] != first_id
    assert again.json()["user"]["email"] == "ada@example.com"

    live_duplicate = await _register(client, name="Ada Third", email="ada@example.com")
    assert live_duplicate.status_code == 409
    assert live_duplicate.json()["code"] == "conflict"
