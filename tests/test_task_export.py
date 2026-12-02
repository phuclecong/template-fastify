"""Task export tests: GET /tasks/export (the filtered Task view as CSV)."""

from __future__ import annotations

import asyncio
import codecs
import csv
import io
from collections.abc import Iterator
from contextlib import contextmanager
from datetime import UTC, datetime
from typing import Any

import pytest
from httpx import AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.core.events import TASKS_CHANNEL, LiveEvent, live_event_bus
from app.models.task import Priority, Status, Task
from tests.helpers import PASSWORD, auth, create_admin, create_deleted_user

_EXPORT_URL = "/api/v1/tasks/export"
_IMPORT_URL = "/api/v1/tasks/import"
_HEADER = ["id", "title", "description", "status", "priority", "assignee", "dueDate"]


@contextmanager
def _subscribed() -> Iterator[asyncio.Queue[LiveEvent]]:
    """Subscribe the test to the tasks channel and always unsubscribe afterwards."""
    queue = live_event_bus.subscribe(TASKS_CHANNEL)
    try:
        yield queue
    finally:
        live_event_bus.unsubscribe(TASKS_CHANNEL, queue)


async def _register(
    client: AsyncClient,
    *,
    email: str = "ada@example.com",
    name: str = "Ada Lovelace",
) -> tuple[str, str]:
    """Register a Member over HTTP and return (access token, user id)."""
    response = await client.post(
        "/api/v1/auth/register",
        json={"name": name, "email": email, "password": PASSWORD},
    )
    assert response.status_code == 201
    body = response.json()
    return body["accessToken"], body["user"]["id"]


async def _admin_token(client: AsyncClient, factory: async_sessionmaker[AsyncSession]) -> str:
    """Seed and log in an Administrator; return its access token."""
    await create_admin(factory)
    response = await client.post(
        "/api/v1/auth/login", json={"email": "admin@example.com", "password": PASSWORD}
    )
    assert response.status_code == 200
    return response.json()["accessToken"]


async def _create(client: AsyncClient, token: str, **fields: Any) -> dict[str, Any]:
    """Create a task over HTTP and return its representation."""
    response = await client.post(
        "/api/v1/tasks", json={"title": "Seed task", **fields}, headers=auth(token)
    )
    assert response.status_code == 201
    return response.json()


async def _seed_task(
    factory: async_sessionmaker[AsyncSession],
    *,
    title: str,
    description: str | None = None,
    status: str = Status.TODO.value,
    previous_status: str | None = None,
    priority: str | None = None,
    assignee_id: str | None = None,
    due_date: datetime | None = None,
    deleted_at: datetime | None = None,
) -> str:
    """Insert a task directly; needed to seed ``done``/``blocked`` or Deleted rows."""
    task = Task(
        title=title,
        description=description,
        status=status,
        previous_status=previous_status,
        priority=priority,
        assignee_id=assignee_id,
        due_date=due_date,
        deleted_at=deleted_at,
    )
    async with factory() as db:
        db.add(task)
        await db.commit()
        return task.id


async def _export(
    client: AsyncClient,
    token: str | None = None,
    params: Any = None,
) -> Any:
    """GET the export endpoint, optionally authenticated and filtered."""
    headers = auth(token) if token is not None else {}
    return await client.get(_EXPORT_URL, params=params, headers=headers)


def _csv_rows(response: Any) -> list[list[str]]:
    """Parse the response body as RFC 4180 CSV, preserving quoted newlines."""
    return list(csv.reader(io.StringIO(response.content.decode("utf-8"), newline="")))


def _records(response: Any) -> list[dict[str, str]]:
    """Return each data row as a mapping from the exported header."""
    rows = _csv_rows(response)
    header, data = rows[0], rows[1:]
    return [dict(zip(header, row, strict=True)) for row in data]


def _titles(response: Any) -> list[str]:
    return [record["title"] for record in _records(response)]


async def test_export_requires_authentication(client: AsyncClient) -> None:
    response = await client.get(_EXPORT_URL)

    assert response.status_code == 401
    assert response.json()["code"] == "unauthorized"


async def test_export_allows_a_member(client: AsyncClient) -> None:
    token, _ = await _register(client)
    await _create(client, token, title="Only")

    response = await _export(client, token)

    assert response.status_code == 200
    assert _titles(response) == ["Only"]


async def test_export_allows_an_administrator(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    token = await _admin_token(client, session_factory)

    response = await _export(client, token)

    assert response.status_code == 200
    assert _csv_rows(response) == [_HEADER]


async def test_export_returns_every_matching_task(client: AsyncClient) -> None:
    token, _ = await _register(client)
    for index in range(15):
        await _create(client, token, title=f"Task {index:02d}")

    response = await _export(client, token)

    assert response.status_code == 200
    assert len(_records(response)) == 15


async def test_export_excludes_deleted_tasks(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    token, _ = await _register(client)
    await _seed_task(session_factory, title="Live")
    await _seed_task(session_factory, title="Gone", deleted_at=datetime.now(UTC))

    response = await _export(client, token)

    assert response.status_code == 200
    assert _titles(response) == ["Live"]


async def test_export_filters_by_q(client: AsyncClient) -> None:
    token, _ = await _register(client)
    for title in ("Ship feature", "Ship tests", "Write tests"):
        await _create(client, token, title=title)

    response = await _export(client, token, {"q": "ship"})

    assert response.status_code == 200
    assert _titles(response) == ["Ship feature", "Ship tests"]


async def test_export_filters_by_repeated_status(client: AsyncClient) -> None:
    token, _ = await _register(client)
    await _create(client, token, title="Todo")
    await _create(client, token, title="Doing", status="in-progress")
    await _create(client, token, title="Blocked", status="blocked")

    response = await _export(client, token, [("status", "todo"), ("status", "in-progress")])

    assert response.status_code == 200
    assert set(_titles(response)) == {"Todo", "Doing"}


async def test_export_filters_by_repeated_priority(client: AsyncClient) -> None:
    token, _ = await _register(client)
    await _create(client, token, title="High", priority="high")
    await _create(client, token, title="Low", priority="low")
    await _create(client, token, title="Medium", priority="medium")

    response = await _export(client, token, [("priority", "high"), ("priority", "medium")])

    assert response.status_code == 200
    assert _titles(response) == ["High", "Medium"]


async def test_export_filters_by_repeated_assignee_and_unassigned(
    client: AsyncClient,
) -> None:
    token, creator_id = await _register(client)
    _, assignee_id = await _register(client, email="assignee@example.com", name="Assignee")
    await _create(client, token, title="Assigned", assigneeId=assignee_id)
    await _create(client, token, title="Mine", assigneeId=creator_id)
    await _create(client, token, title="Free")

    response = await _export(
        client,
        token,
        [("assigneeId", assignee_id), ("assigneeId", "unassigned")],
    )

    assert response.status_code == 200
    assert _titles(response) == ["Assigned", "Free"]


async def test_export_filters_by_due_date_range(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    token, _ = await _register(client)
    for title, due in (
        ("Early", datetime(2026, 1, 1, 9, 0, tzinfo=UTC)),
        ("Mid", datetime(2026, 6, 15, 12, 0, tzinfo=UTC)),
        ("Late", datetime(2026, 12, 31, 23, 59, tzinfo=UTC)),
    ):
        await _seed_task(session_factory, title=title, due_date=due)
    await _seed_task(session_factory, title="No date")

    response = await _export(
        client,
        token,
        {
            "dueDate_gte": "2026-06-15T12:00:00+00:00",
            "dueDate_lte": "2026-12-31T23:59:00+00:00",
        },
    )

    assert response.status_code == 200
    assert set(_titles(response)) == {"Mid", "Late"}


async def test_export_combines_filters_with_and(client: AsyncClient) -> None:
    token, _ = await _register(client)
    await _create(client, token, title="Match A", status="in-progress", priority="high")
    await _create(client, token, title="Match B", status="in-progress", priority="high")
    await _create(client, token, title="Wrong status", priority="high")
    await _create(client, token, title="Wrong priority", status="in-progress", priority="low")

    response = await _export(client, token, {"status": "in-progress", "priority": "high"})

    assert response.status_code == 200
    assert _titles(response) == ["Match A", "Match B"]


async def test_export_sorts_by_title_desc(client: AsyncClient) -> None:
    token, _ = await _register(client)
    for title in ("Beta", "Alpha", "Gamma"):
        await _create(client, token, title=title)

    response = await _export(client, token, {"_sort": "title", "_order": "desc"})

    assert _titles(response) == ["Gamma", "Beta", "Alpha"]


async def test_export_sorts_by_status_in_declared_order(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    token, _ = await _register(client)
    for title, status in (
        ("Blocked", Status.BLOCKED.value),
        ("Done", Status.DONE.value),
        ("In progress", Status.IN_PROGRESS.value),
        ("Todo", Status.TODO.value),
    ):
        await _seed_task(session_factory, title=title, status=status)

    response = await _export(client, token, {"_sort": "status"})

    assert [record["status"] for record in _records(response)] == [
        "todo",
        "in-progress",
        "done",
        "blocked",
    ]


async def test_export_sorts_by_priority_in_declared_order(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    token, _ = await _register(client)
    for title, priority in (
        ("High", Priority.HIGH.value),
        ("Low", Priority.LOW.value),
        ("Medium", Priority.MEDIUM.value),
        ("None", None),
    ):
        await _seed_task(session_factory, title=title, priority=priority)

    response = await _export(client, token, {"_sort": "priority"})

    assert _titles(response) == ["Low", "Medium", "High", "None"]


async def test_export_sorts_by_due_date_with_nulls_last(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    token, _ = await _register(client)
    for title, due in (
        ("Undated", None),
        ("Later", datetime(2026, 12, 31, tzinfo=UTC)),
        ("Earlier", datetime(2026, 1, 1, tzinfo=UTC)),
    ):
        await _seed_task(session_factory, title=title, due_date=due)

    ascending = await _export(client, token, {"_sort": "dueDate"})
    descending = await _export(client, token, {"_sort": "dueDate", "_order": "desc"})

    assert _titles(ascending) == ["Earlier", "Later", "Undated"]
    assert _titles(descending) == ["Later", "Earlier", "Undated"]


async def test_export_ignores_start_and_end(client: AsyncClient) -> None:
    token, _ = await _register(client)
    for title in ("A", "B", "C", "D"):
        await _create(client, token, title=title)

    response = await _export(client, token, {"_start": 1, "_end": 2})

    assert response.status_code == 200
    assert _titles(response) == ["A", "B", "C", "D"]


async def test_export_header_and_column_order(client: AsyncClient) -> None:
    token, member_id = await _register(client)
    await _create(
        client,
        token,
        title="Full",
        description="Body",
        priority="high",
        assigneeId=member_id,
        dueDate="2026-06-15T12:00:00Z",
    )

    response = await _export(client, token)
    rows = _csv_rows(response)
    record = _records(response)[0]

    assert rows[0] == _HEADER
    assert [record[column] for column in _HEADER] == [
        rows[1][0],
        "Full",
        "Body",
        "todo",
        "high",
        "ada@example.com",
        "2026-06-15T12:00:00Z",
    ]
    assert all(len(row) == 7 for row in rows)


async def test_export_blanks_unassigned_missing_and_deleted_assignees(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    token, _ = await _register(client)
    await _create(client, token, title="Unassigned")
    await _seed_task(session_factory, title="Missing", assignee_id="ghost-user")
    deleted_id = await create_deleted_user(
        session_factory, email="gone@example.com", user_id="user-deleted"
    )
    await _seed_task(session_factory, title="Deleted", assignee_id=deleted_id)

    response = await _export(client, token)
    records = {record["title"]: record for record in _records(response)}

    for title in ("Unassigned", "Missing", "Deleted"):
        assert records[title]["assignee"] == ""
    assert "gone@example.com" not in response.content.decode("utf-8")


async def test_export_blanks_null_optional_fields_and_normalizes_due_date(
    client: AsyncClient,
) -> None:
    token, _ = await _register(client)
    await _create(client, token, title="Nulls")
    await _create(client, token, title="Dated", dueDate="2026-06-15T12:00:00+02:00")

    response = await _export(client, token)
    records = {record["title"]: record for record in _records(response)}

    assert records["Nulls"]["description"] == ""
    assert records["Nulls"]["priority"] == ""
    assert records["Nulls"]["assignee"] == ""
    assert records["Nulls"]["dueDate"] == ""
    assert records["Dated"]["dueDate"] == "2026-06-15T10:00:00Z"


async def test_export_quotes_commas_quotes_and_newlines(client: AsyncClient) -> None:
    token, _ = await _register(client)
    await _create(client, token, title="Comma, title")
    await _create(client, token, title='Quote " title')
    await _create(client, token, title="Line\nbreak")
    await _create(client, token, title="CR desc", description="cr\rhere")

    response = await _export(client, token)
    text = response.content.decode("utf-8")

    assert '"Comma, title"' in text
    assert '"Quote "" title"' in text
    assert '"Line\nbreak"' in text
    assert '"cr\rhere"' in text

    records = {record["title"]: record for record in _records(response)}
    assert records["Comma, title"]["title"] == "Comma, title"
    assert records['Quote " title']["title"] == 'Quote " title'
    assert records["Line\nbreak"]["title"] == "Line\nbreak"
    assert records["CR desc"]["description"] == "cr\rhere"


async def test_export_is_utf8_without_bom_and_ends_every_record_with_crlf(
    client: AsyncClient,
) -> None:
    token, _ = await _register(client)
    await _create(client, token, title="Café")

    response = await _export(client, token)
    content = response.content

    assert not content.startswith(codecs.BOM_UTF8)
    assert content.startswith(b"id,title,")
    assert content.endswith(b"\r\n")
    # Every line break is a CRLF (the title contains none).
    assert b"\n" not in content.replace(b"\r\n", b"")
    assert "Café" in content.decode("utf-8")


async def test_export_with_no_matches_returns_header_only(client: AsyncClient) -> None:
    token, _ = await _register(client)

    response = await _export(client, token)

    assert response.status_code == 200
    assert response.content == (b"id,title,description,status,priority,assignee,dueDate\r\n")


async def test_export_download_headers_and_no_total_count(client: AsyncClient) -> None:
    token, _ = await _register(client)
    await _create(client, token, title="One")

    response = await _export(client, token)

    assert response.headers["content-type"] == "text/csv; charset=utf-8"
    assert response.headers["content-disposition"] == 'attachment; filename="tasks.csv"'
    assert "x-total-count" not in response.headers


async def test_export_body_is_readable_in_full(client: AsyncClient) -> None:
    token, _ = await _register(client)
    for title in ("Alpha", "Beta"):
        await _create(client, token, title=title)

    response = await _export(client, token)

    assert response.is_stream_consumed
    assert "Alpha" in response.text
    assert "Beta" in response.text


async def test_export_publishes_no_events(client: AsyncClient) -> None:
    token, _ = await _register(client)
    await _create(client, token, title="One")

    with _subscribed() as queue:
        response = await _export(client, token)
        assert queue.empty()

    assert response.status_code == 200


async def test_export_streams_the_whole_filtered_view(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    token, _ = await _register(client)
    async with session_factory() as db:
        db.add_all([Task(title=f"Task {index:03d}") for index in range(250)])
        await db.commit()

    response = await _export(client, token, {"_sort": "title"})

    assert response.status_code == 200
    titles = _titles(response)
    assert len(titles) == 250
    assert titles[0] == "Task 000"
    assert titles[-1] == "Task 249"
    assert response.content.endswith(b"\r\n")
    assert response.content.count(b"\r\n") == 251


@pytest.mark.parametrize(
    ("params", "status_code"),
    [
        ({"_sort": "bogus"}, 400),
        ({"assigneeId": "00000000-0000-0000-0000-000000000000"}, 400),
        ({"status": "bogus"}, 422),
        ({"priority": "urgent"}, 422),
        ({"_order": "sideways"}, 422),
        ({"dueDate_gte": "2026-06-15"}, 422),
        ({"dueDate_lte": "2026-06-15T12:00:00"}, 422),
    ],
)
async def test_export_invalid_filters_mirror_the_list(
    client: AsyncClient, params: dict[str, str], status_code: int
) -> None:
    token, _ = await _register(client)

    response = await _export(client, token, params)

    assert response.status_code == status_code
    assert response.json()["code"] == "validation_error"


async def test_export_rejects_deleted_assignee_like_the_list(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    token, _ = await _register(client)
    deleted_id = await create_deleted_user(session_factory)

    response = await _export(client, token, {"assigneeId": deleted_id})

    assert response.status_code == 400
    assert response.json()["code"] == "validation_error"


async def test_export_then_import_round_trip(
    client: AsyncClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    token, member_id = await _register(client)
    admin_token = await _admin_token(client, session_factory)

    await _create(
        client,
        token,
        title='Comma, "quote"',
        description="multi\nline",
        status="in-progress",
        priority="high",
        assigneeId=member_id,
        dueDate="2026-06-15T12:00:00Z",
    )
    await _seed_task(
        session_factory,
        title="Done task",
        description="done\r\nbody",
        status=Status.DONE.value,
        priority=Priority.LOW.value,
        assignee_id=member_id,
        due_date=datetime(2026, 7, 1, 9, 0, tzinfo=UTC),
    )
    await _seed_task(
        session_factory,
        title="Blocked task",
        status=Status.BLOCKED.value,
        previous_status=Status.TODO.value,
        priority=Priority.MEDIUM.value,
        due_date=datetime(2026, 8, 1, 9, 0, tzinfo=UTC),
    )

    exported = await _export(client, token)
    assert exported.status_code == 200
    rows = _csv_rows(exported)
    header, data = rows[0], rows[1:]
    assert header == _HEADER

    # Build raw import rows keyed by the CSV header so `dueDate` survives; a
    # schema round trip would rename it to `due_date` and the server would ignore it.
    import_rows = [
        {"line": line, **dict(zip(header, values, strict=True))}
        for line, values in enumerate(data, start=2)
    ]
    by_title = {row["title"]: row for row in import_rows}
    original_ids = {row["title"]: row["id"] for row in import_rows}
    assert set(by_title) == {'Comma, "quote"', "Done task", "Blocked task"}

    # Edit values a client would naturally change before applying: a text field,
    # due dates, and a title. The re-import must actually write them.
    by_title["Done task"]["description"] = "edited description"
    by_title["Done task"]["dueDate"] = "2027-01-02T03:04:05Z"
    by_title["Blocked task"]["dueDate"] = "2027-02-03T04:05:06Z"
    by_title['Comma, "quote"']["title"] = 'Renamed, "quoted"'

    preview = await client.post(
        _IMPORT_URL,
        json={"dryRun": True, "rows": import_rows},
        headers=auth(admin_token),
    )
    assert preview.status_code == 200
    assert preview.json()["summary"] == {
        "create": 0,
        "update": len(import_rows),
        "invalid": 0,
    }

    applied = await client.post(
        _IMPORT_URL,
        json={"dryRun": False, "rows": import_rows},
        headers=auth(admin_token),
    )
    assert applied.status_code == 200
    assert applied.json()["summary"] == {
        "created": 0,
        "updated": len(import_rows),
        "failed": 0,
    }

    # Re-exporting shows the edits while every other column and both non-todo
    # statuses survive the round trip (ids prove each row updated the same Task).
    re_exported = await _export(client, token)
    assert re_exported.status_code == 200
    records = {record["title"]: record for record in _records(re_exported)}

    assert set(records) == {'Renamed, "quoted"', "Done task", "Blocked task"}
    assert records['Renamed, "quoted"'] == {
        "id": original_ids['Comma, "quote"'],
        "title": 'Renamed, "quoted"',
        "description": "multi\nline",
        "status": "in-progress",
        "priority": "high",
        "assignee": "ada@example.com",
        "dueDate": "2026-06-15T12:00:00Z",
    }
    assert records["Done task"] == {
        "id": original_ids["Done task"],
        "title": "Done task",
        "description": "edited description",
        "status": "done",
        "priority": "low",
        "assignee": "ada@example.com",
        "dueDate": "2027-01-02T03:04:05Z",
    }
    assert records["Blocked task"] == {
        "id": original_ids["Blocked task"],
        "title": "Blocked task",
        "description": "",
        "status": "blocked",
        "priority": "medium",
        "assignee": "",
        "dueDate": "2027-02-03T04:05:06Z",
    }
