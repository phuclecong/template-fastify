"""Task import tests: POST /tasks/import (administrator preview and apply)."""

from __future__ import annotations

import asyncio
import json
from collections.abc import Iterator
from contextlib import contextmanager
from datetime import UTC, datetime
from typing import Any

import pytest
from httpx import AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.core.events import TASKS_CHANNEL, LiveEvent, live_event_bus
from app.models.task import Status, Task
from tests.helpers import (
    PASSWORD,
    auth,
    create_admin,
    create_deleted_user,
    member_token,
)

_IMPORT_URL = "/api/v1/tasks/import"
_MAX_BODY_BYTES = 5 * 1024 * 1024


@contextmanager
def _subscribed() -> Iterator[asyncio.Queue[LiveEvent]]:
    """Subscribe the test to the tasks channel and always unsubscribe afterwards."""
    queue = live_event_bus.subscribe(TASKS_CHANNEL)
    try:
        yield queue
    finally:
        live_event_bus.unsubscribe(TASKS_CHANNEL, queue)


async def _import(
    client: AsyncClient,
    token: str,
    *,
    dry_run: bool,
    rows: list[dict[str, Any]],
) -> Any:
    """POST an import request and return the raw response."""
    return await client.post(
        _IMPORT_URL,
        json={"dryRun": dry_run, "rows": rows},
        headers=auth(token),
    )


async def _admin(
    client: AsyncClient,
    factory: async_sessionmaker[AsyncSession],
) -> tuple[str, str]:
    """Seed and log in an Administrator; return (access token, user id)."""
    await create_admin(factory)
    response = await client.post(
        "/api/v1/auth/login", json={"email": "admin@example.com", "password": PASSWORD}
    )
    body = response.json()
    return body["accessToken"], body["user"]["id"]


async def _member(client: AsyncClient, *, email: str = "ada@example.com") -> tuple[str, str]:
    """Register and log in a Member; return (access token, user id)."""
    token = await member_token(client, email=email)
    response = await client.post("/api/v1/auth/login", json={"email": email, "password": PASSWORD})
    return token, response.json()["user"]["id"]


async def _create(client: AsyncClient, token: str, **fields: Any) -> dict[str, Any]:
    """Create a task over HTTP and return its representation."""
    response = await client.post(
        "/api/v1/tasks", json={"title": "Seed task", **fields}, headers=auth(token)
    )
    assert response.status_code == 201
    return response.json()


async def _patch(client: AsyncClient, token: str, task_id: str, **fields: Any) -> dict[str, Any]:
    """PATCH a task over HTTP and return its representation."""
    response = await client.patch(f"/api/v1/tasks/{task_id}", json=fields, headers=auth(token))
    assert response.status_code == 200
    return response.json()


async def _get(client: AsyncClient, token: str, task_id: str) -> dict[str, Any]:
    """GET a single task over HTTP."""
    response = await client.get(f"/api/v1/tasks/{task_id}", headers=auth(token))
    assert response.status_code == 200
    return response.json()


async def _seed_task(
    factory: async_sessionmaker[AsyncSession],
    *,
    title: str = "Seeded",
    status: str = Status.TODO.value,
    previous_status: str | None = None,
    deleted_at: datetime | None = None,
) -> str:
    """Insert a task directly; the only way to seed a ``done`` or Deleted task."""
    task = Task(
        title=title,
        status=status,
        previous_status=previous_status,
        deleted_at=deleted_at,
    )
    async with factory() as db:
        db.add(task)
        await db.commit()
        return task.id


def _instant(value: str) -> datetime:
    return datetime.fromisoformat(value)


async def test_import_requires_authentication(client: AsyncClient) -> None:
    response = await client.post(_IMPORT_URL, json={"dryRun": True, "rows": []})

    assert response.status_code == 401
    assert response.json()["code"] == "unauthorized"


async def test_import_forbidden_for_member(client: AsyncClient) -> None:
    token = await member_token(client)

    response = await _import(client, token, dry_run=True, rows=[])

    assert response.status_code == 403
    assert response.json()["code"] == "forbidden"


async def test_dry_run_returns_plan_and_summary_without_writing(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    admin, _ = await _admin(client, session_factory)
    existing = await _create(client, admin, title="Existing")
    rows = [
        {"line": 1, "title": "New task"},
        {"line": 2, "id": existing["id"], "title": "Renamed"},
        {"line": 3, "id": "missing-id", "title": "Nope"},
        {"line": 4, "title": "   "},
    ]

    with _subscribed() as queue:
        response = await _import(client, admin, dry_run=True, rows=rows)
        assert queue.empty()

    assert response.status_code == 200
    assert response.json() == {
        "plan": [
            {"line": 1, "action": "create"},
            {"line": 2, "action": "update", "id": existing["id"]},
            {"line": 3, "action": "invalid", "reason": "not_found"},
            {"line": 4, "action": "invalid", "reason": "invalid_title"},
        ],
        "summary": {"create": 1, "update": 1, "invalid": 2},
    }
    assert (await _get(client, admin, existing["id"]))["title"] == "Existing"
    listing = await client.get("/api/v1/tasks", headers=auth(admin))
    assert listing.headers["x-total-count"] == "1"


async def test_preview_and_apply_agree(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    admin, _ = await _admin(client, session_factory)
    existing = await _create(client, admin, title="Existing")
    rows = [
        {"line": 1, "title": "Created"},
        {"line": 2, "id": existing["id"], "title": "Updated"},
        {"line": 3, "id": "missing-id", "title": "Bad id"},
        {"line": 4, "title": "", "status": "bogus"},
    ]

    preview = (await _import(client, admin, dry_run=True, rows=rows)).json()
    applied = (await _import(client, admin, dry_run=False, rows=rows)).json()

    action_to_status = {"create": "created", "update": "updated", "invalid": "failed"}
    expected = [(entry["line"], action_to_status[entry["action"]]) for entry in preview["plan"]]
    actual = [(entry["line"], entry["status"]) for entry in applied["results"]]
    assert actual == expected
    for planned, result in zip(preview["plan"], applied["results"], strict=True):
        if planned["action"] == "invalid":
            assert result["reason"] == planned["reason"]

    assert preview["summary"] == {
        "create": applied["summary"]["created"],
        "update": applied["summary"]["updated"],
        "invalid": applied["summary"]["failed"],
    }


async def test_apply_creates_updates_reports_failures_and_audits(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    member, member_id = await _member(client)
    existing = await _create(client, member, title="Before")
    admin, admin_id = await _admin(client, session_factory)
    rows = [
        {
            "line": 1,
            "title": "Brand new",
            "createdBy": "impostor",
            "createdAt": "2000-01-01T00:00:00Z",
        },
        {"line": 2, "id": existing["id"], "title": "After", "priority": "high"},
        {"line": 3, "id": "missing-id", "title": "Nope"},
    ]

    with _subscribed() as queue:
        response = await _import(client, admin, dry_run=False, rows=rows)
        assert response.status_code == 200
        body = response.json()
        created_event = queue.get_nowait()
        updated_event = queue.get_nowait()
        assert queue.empty()

    assert body["summary"] == {"created": 1, "updated": 1, "failed": 1}
    assert body["results"][0]["line"] == 1
    assert body["results"][0]["status"] == "created"
    new_id = body["results"][0]["id"]
    assert isinstance(new_id, str) and new_id
    assert body["results"][1] == {"line": 2, "status": "updated", "id": existing["id"]}
    assert body["results"][2] == {"line": 3, "status": "failed", "reason": "not_found"}

    created = await _get(client, admin, new_id)
    assert created["title"] == "Brand new"
    assert created["status"] == "todo"
    assert created["createdBy"] == admin_id
    assert created["updatedBy"] == admin_id
    assert _instant(created["createdAt"]) != _instant("2000-01-01T00:00:00Z")

    updated = await _get(client, admin, existing["id"])
    assert updated["title"] == "After"
    assert updated["priority"] == "high"
    assert updated["createdBy"] == member_id
    assert updated["updatedBy"] == admin_id
    assert _instant(updated["updatedAt"]) > _instant(existing["updatedAt"])

    assert created_event.type == "created"
    assert created_event.ids == (new_id,)
    assert updated_event.type == "updated"
    assert updated_event.ids == (existing["id"],)


async def test_duplicate_ids_make_every_occurrence_invalid(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    admin, _ = await _admin(client, session_factory)
    existing = await _create(client, admin, title="Dup")
    rows = [
        {"line": 1, "id": existing["id"], "title": "First"},
        {"line": 2, "id": f"  {existing['id']}  ", "title": "Second"},
        {"line": 3, "title": "Create me"},
    ]

    response = await _import(client, admin, dry_run=False, rows=rows)

    assert response.status_code == 200
    body = response.json()
    assert body["results"][0] == {"line": 1, "status": "failed", "reason": "duplicate_id"}
    assert body["results"][1] == {"line": 2, "status": "failed", "reason": "duplicate_id"}
    assert body["results"][2]["status"] == "created"
    assert body["summary"] == {"created": 1, "updated": 0, "failed": 2}
    assert (await _get(client, admin, existing["id"]))["title"] == "Dup"


async def test_unknown_and_deleted_ids_are_not_found(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    admin, _ = await _admin(client, session_factory)
    deleted_id = await _seed_task(session_factory, title="Gone", deleted_at=datetime.now(UTC))
    rows = [
        {"line": 1, "id": "00000000-0000-0000-0000-000000000000", "title": "Unknown"},
        {"line": 2, "id": deleted_id, "title": "Deleted"},
    ]

    response = await _import(client, admin, dry_run=True, rows=rows)

    assert response.status_code == 200
    assert [entry["reason"] for entry in response.json()["plan"]] == [
        "not_found",
        "not_found",
    ]


async def test_invalid_title_reasons(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    admin, _ = await _admin(client, session_factory)
    rows: list[dict[str, Any]] = [
        {"line": 1, "title": ""},
        {"line": 2, "title": "   "},
        {"line": 3, "title": "x" * 256},
        {"line": 4},
    ]

    response = await _import(client, admin, dry_run=True, rows=rows)

    assert response.status_code == 200
    body = response.json()
    assert [entry["reason"] for entry in body["plan"]] == ["invalid_title"] * 4
    assert body["summary"] == {"create": 0, "update": 0, "invalid": 4}


async def test_invalid_status_reasons(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    admin, _ = await _admin(client, session_factory)
    first = await _create(client, admin, title="First")
    second = await _create(client, admin, title="Second")
    rows = [
        {"line": 1, "title": "Upper", "status": "TODO"},
        {"line": 2, "title": "Unknown", "status": "nope"},
        {"line": 3, "id": first["id"], "status": ""},
        {"line": 4, "id": second["id"], "status": "   "},
    ]

    response = await _import(client, admin, dry_run=True, rows=rows)

    assert response.status_code == 200
    assert [entry["reason"] for entry in response.json()["plan"]] == ["invalid_status"] * 4


async def test_invalid_priority_reasons(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    admin, _ = await _admin(client, session_factory)
    rows = [
        {"line": 1, "title": "Upper", "priority": "HIGH"},
        {"line": 2, "title": "Unknown", "priority": "urgent"},
    ]

    response = await _import(client, admin, dry_run=True, rows=rows)

    assert response.status_code == 200
    assert [entry["reason"] for entry in response.json()["plan"]] == ["invalid_priority"] * 2


async def test_unknown_assignee_includes_deleted_users(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    admin, _ = await _admin(client, session_factory)
    await create_deleted_user(session_factory, email="deleted@example.com")
    rows = [
        {"line": 1, "title": "Unknown", "assignee": "nobody@example.com"},
        {"line": 2, "title": "Deleted", "assignee": "deleted@example.com"},
    ]

    response = await _import(client, admin, dry_run=True, rows=rows)

    assert response.status_code == 200
    assert [entry["reason"] for entry in response.json()["plan"]] == ["unknown_assignee"] * 2


@pytest.mark.parametrize("due_date", ["2026-12-31", "2026-12-31T10:30:00", "not-a-date"])
async def test_invalid_due_date_reasons(
    client: AsyncClient,
    session_factory: async_sessionmaker[AsyncSession],
    due_date: str,
) -> None:
    admin, _ = await _admin(client, session_factory)
    rows = [{"line": 1, "title": "Task", "dueDate": due_date}]

    response = await _import(client, admin, dry_run=True, rows=rows)

    assert response.status_code == 200
    assert response.json()["plan"][0]["reason"] == "invalid_due_date"


async def test_assignee_email_is_case_insensitive_and_due_date_normalizes(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    _, member_id = await _member(client)
    admin, _ = await _admin(client, session_factory)
    rows = [
        {
            "line": 1,
            "title": "Assigned",
            "assignee": " ADA@Example.COM ",
            "dueDate": "2026-12-31T18:30:00+05:30",
        }
    ]

    response = await _import(client, admin, dry_run=False, rows=rows)

    assert response.status_code == 200
    task_id = response.json()["results"][0]["id"]
    task = await _get(client, admin, task_id)
    assert task["assigneeId"] == member_id
    assert task["dueDate"] == "2026-12-31T13:00:00Z"


async def test_create_uses_defaults_for_absent_optional_columns(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    admin, _ = await _admin(client, session_factory)
    rows = [{"line": 1, "title": "Only title"}]

    response = await _import(client, admin, dry_run=False, rows=rows)

    assert response.status_code == 200
    task = await _get(client, admin, response.json()["results"][0]["id"])
    assert task["title"] == "Only title"
    assert task["status"] == "todo"
    assert task["description"] is None
    assert task["priority"] is None
    assert task["assigneeId"] is None
    assert task["dueDate"] is None


async def test_update_leaves_absent_columns_unchanged(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    member, member_id = await _member(client)
    admin, _ = await _admin(client, session_factory)
    existing = await _create(
        client,
        member,
        title="Original",
        description="Keep me",
        priority="high",
        assigneeId=member_id,
        dueDate="2026-01-01T00:00:00Z",
    )
    other = await _create(client, member, title="Other")
    rows = [
        {"line": 1, "id": existing["id"], "title": "Renamed"},
        {"line": 2, "id": other["id"], "priority": "low"},
    ]

    response = await _import(client, admin, dry_run=False, rows=rows)

    assert response.status_code == 200
    after = await _get(client, admin, existing["id"])
    assert after["title"] == "Renamed"
    assert after["description"] == "Keep me"
    assert after["priority"] == "high"
    assert after["assigneeId"] == member_id
    assert after["dueDate"] == "2026-01-01T00:00:00Z"
    assert after["status"] == "todo"

    other_after = await _get(client, admin, other["id"])
    assert other_after["title"] == "Other"
    assert other_after["priority"] == "low"


async def test_empty_cells_clear_optional_fields(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    member, member_id = await _member(client)
    admin, _ = await _admin(client, session_factory)
    existing = await _create(
        client,
        member,
        title="Task",
        description="Text",
        priority="high",
        assigneeId=member_id,
        dueDate="2026-01-01T00:00:00Z",
    )
    rows = [
        {
            "line": 1,
            "id": existing["id"],
            "description": "",
            "priority": "",
            "assignee": "",
            "dueDate": "",
        }
    ]

    response = await _import(client, admin, dry_run=False, rows=rows)

    assert response.status_code == 200
    after = await _get(client, admin, existing["id"])
    assert after["title"] == "Task"
    assert after["description"] is None
    assert after["priority"] is None
    assert after["assigneeId"] is None
    assert after["dueDate"] is None
    assert after["status"] == "todo"


async def test_description_stored_verbatim_and_whitespace_clears(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    admin, _ = await _admin(client, session_factory)
    description = '  line one,\nline two "quoted"  '
    created = await _import(
        client,
        admin,
        dry_run=False,
        rows=[{"line": 1, "title": "Task", "description": description}],
    )

    assert created.status_code == 200
    task_id = created.json()["results"][0]["id"]
    assert (await _get(client, admin, task_id))["description"] == description

    cleared = await _import(
        client,
        admin,
        dry_run=False,
        rows=[{"line": 1, "id": task_id, "description": "   "}],
    )

    assert cleared.status_code == 200
    assert (await _get(client, admin, task_id))["description"] is None


async def test_empty_status_defaults_to_todo_on_create(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    admin, _ = await _admin(client, session_factory)
    rows = [
        {"line": 1, "title": "Empty", "status": ""},
        {"line": 2, "title": "Whitespace", "status": "   "},
    ]

    response = await _import(client, admin, dry_run=False, rows=rows)

    assert response.status_code == 200
    assert response.json()["summary"] == {"created": 2, "updated": 0, "failed": 0}
    for result in response.json()["results"]:
        assert (await _get(client, admin, result["id"]))["status"] == "todo"


async def test_import_writes_status_directly_bypassing_machine(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    admin, _ = await _admin(client, session_factory)
    todo = await _create(client, admin, title="Todo")
    done_id = await _seed_task(session_factory, title="Done", status=Status.DONE.value)
    rows = [
        {"line": 1, "id": todo["id"], "status": "done"},
        {"line": 2, "id": done_id, "status": "todo"},
    ]

    response = await _import(client, admin, dry_run=False, rows=rows)

    assert response.status_code == 200
    assert response.json()["summary"] == {"created": 0, "updated": 2, "failed": 0}
    assert (await _get(client, admin, todo["id"]))["status"] == "done"
    assert (await _get(client, admin, done_id))["status"] == "todo"


async def test_created_blocked_task_keeps_todo_as_prior_state(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    admin, _ = await _admin(client, session_factory)
    response = await _import(
        client,
        admin,
        dry_run=False,
        rows=[{"line": 1, "title": "Blocked at birth", "status": "blocked"}],
    )

    task_id = response.json()["results"][0]["id"]
    assert (await _get(client, admin, task_id))["status"] == "blocked"
    unblocked = await _patch(client, admin, task_id, status="todo")
    assert unblocked["status"] == "todo"


async def test_import_blocked_from_in_progress_unblocks_to_in_progress(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    admin, _ = await _admin(client, session_factory)
    task = await _create(client, admin, title="Task")
    await _patch(client, admin, task["id"], status="in-progress")

    response = await _import(
        client, admin, dry_run=False, rows=[{"line": 1, "id": task["id"], "status": "blocked"}]
    )

    assert response.status_code == 200
    assert (await _get(client, admin, task["id"]))["status"] == "blocked"
    unblocked = await _patch(client, admin, task["id"], status="todo")
    assert unblocked["status"] == "in-progress"


async def test_import_blocked_from_done_unblocks_to_todo(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    admin, _ = await _admin(client, session_factory)
    done_id = await _seed_task(session_factory, title="Done", status=Status.DONE.value)

    response = await _import(
        client, admin, dry_run=False, rows=[{"line": 1, "id": done_id, "status": "blocked"}]
    )

    assert response.status_code == 200
    assert (await _get(client, admin, done_id))["status"] == "blocked"
    unblocked = await _patch(client, admin, done_id, status="todo")
    assert unblocked["status"] == "todo"


async def test_import_already_blocked_leaves_prior_state(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    admin, _ = await _admin(client, session_factory)
    task = await _create(client, admin, title="Task")
    await _patch(client, admin, task["id"], status="in-progress")
    await _patch(client, admin, task["id"], status="blocked")

    response = await _import(
        client, admin, dry_run=False, rows=[{"line": 1, "id": task["id"], "status": "blocked"}]
    )

    assert response.status_code == 200
    assert (await _get(client, admin, task["id"]))["status"] == "blocked"
    unblocked = await _patch(client, admin, task["id"], status="todo")
    assert unblocked["status"] == "in-progress"


async def test_raw_body_over_5mb_returns_400(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    admin, _ = await _admin(client, session_factory)
    oversized = json.dumps(
        {
            "dryRun": True,
            "rows": [{"line": 1, "description": "x" * (_MAX_BODY_BYTES + 1)}],
        }
    )

    response = await client.post(
        _IMPORT_URL,
        content=oversized,
        headers={**auth(admin), "Content-Type": "application/json"},
    )

    assert response.status_code == 400
    assert response.json()["code"] == "validation_error"


async def test_unauthenticated_oversized_body_returns_401(client: AsyncClient) -> None:
    oversized = json.dumps(
        {
            "dryRun": True,
            "rows": [{"line": 1, "description": "x" * (_MAX_BODY_BYTES + 1)}],
        }
    )

    response = await client.post(
        _IMPORT_URL,
        content=oversized,
        headers={"Content-Type": "application/json"},
    )

    assert response.status_code == 401
    assert response.json()["code"] == "unauthorized"


async def test_member_oversized_body_returns_403(client: AsyncClient) -> None:
    token = await member_token(client)
    oversized = json.dumps(
        {
            "dryRun": True,
            "rows": [{"line": 1, "description": "x" * (_MAX_BODY_BYTES + 1)}],
        }
    )

    response = await client.post(
        _IMPORT_URL,
        content=oversized,
        headers={**auth(token), "Content-Type": "application/json"},
    )

    assert response.status_code == 403
    assert response.json()["code"] == "forbidden"


async def test_more_than_5000_rows_returns_422(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    admin, _ = await _admin(client, session_factory)
    rows: list[dict[str, Any]] = [{"line": index, "title": "Task"} for index in range(1, 5002)]

    response = await _import(client, admin, dry_run=True, rows=rows)

    assert response.status_code == 422
    assert response.json()["code"] == "validation_error"


async def test_5000_rows_is_accepted(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    admin, _ = await _admin(client, session_factory)
    rows: list[dict[str, Any]] = [{"line": index, "title": "Task"} for index in range(1, 5001)]

    response = await _import(client, admin, dry_run=True, rows=rows)

    assert response.status_code == 200
    body = response.json()
    assert len(body["plan"]) == 5000
    assert body["plan"][0]["line"] == 1
    assert body["plan"][-1]["line"] == 5000
    assert body["summary"] == {"create": 5000, "update": 0, "invalid": 0}


async def test_empty_rows_is_a_noop(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    admin, _ = await _admin(client, session_factory)

    preview = await _import(client, admin, dry_run=True, rows=[])
    applied = await _import(client, admin, dry_run=False, rows=[])

    assert preview.status_code == 200
    assert preview.json() == {
        "plan": [],
        "summary": {"create": 0, "update": 0, "invalid": 0},
    }
    assert applied.status_code == 200
    assert applied.json() == {
        "results": [],
        "summary": {"created": 0, "updated": 0, "failed": 0},
    }
