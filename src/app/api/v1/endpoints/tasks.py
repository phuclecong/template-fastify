"""Task endpoints: list, create, get, update, delete, bulk update, CSV import and export."""

from __future__ import annotations

import csv
import io
from collections import Counter
from collections.abc import AsyncGenerator, Sequence
from dataclasses import dataclass, field
from datetime import UTC, datetime
from typing import Annotated, Any, Literal

from fastapi import APIRouter, Depends, Query, Request, Response
from fastapi.responses import StreamingResponse
from pydantic import AwareDatetime
from sqlalchemy import and_, case, func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.v1.dependencies import FORBIDDEN_DETAIL, get_current_admin, get_current_user
from app.core.audit import get_live, live, mark_deleted, stamp_creation, touch
from app.core.database import get_db
from app.core.errors import ErrorCode, ProblemDetailError
from app.core.events import publish_task_event
from app.core.text import escape_like
from app.core.time import ensure_utc, to_utc
from app.models.task import Priority, Status, Task
from app.models.user import User, normalize_email
from app.schemas.task import (
    BulkFailure,
    ImportReason,
    TaskBulkUpdateRequest,
    TaskBulkUpdateResponse,
    TaskCreateRequest,
    TaskImportApplyResponse,
    TaskImportApplySummary,
    TaskImportPlanEntry,
    TaskImportPreviewResponse,
    TaskImportPreviewSummary,
    TaskImportRequest,
    TaskImportResultEntry,
    TaskImportRow,
    TaskUpdateRequest,
)
from app.schemas.task import Task as TaskOut

router = APIRouter(prefix="/tasks", tags=["tasks"])

_TASK_NOT_FOUND_DETAIL = "No task exists with this id."
_BORN_DONE_DETAIL = "A task cannot be created with status done."
_ASSIGNEE_NOT_FOUND_DETAIL = "No user exists with the given assigneeId."
_INVALID_STATUS_TRANSITION_DETAIL = "Invalid status transition."
_INVALID_SORT_FIELD_DETAIL = "Unknown sort field."
_IMPORT_BODY_TOO_LARGE_DETAIL = "The request body must not exceed 5 MB."

_IMPORT_MAX_BODY_BYTES = 5 * 1024 * 1024
_IMPORT_MAX_TITLE_LENGTH = 255
_STATUS_VALUES = {value.value for value in Status}
_PRIORITY_VALUES = {value.value for value in Priority}

# The seven columns shared with import; an exported file can be edited and re-imported.
_EXPORT_COLUMNS = ("id", "title", "description", "status", "priority", "assignee", "dueDate")

# Sort order is the spec's declared order (docs/openapi.yaml §Status/§Priority), not
# alphabetical and not the enum declaration order — keep them literal.
_STATUS_SORT_ORDER = {"todo": 0, "in-progress": 1, "done": 2, "blocked": 3}
_PRIORITY_SORT_ORDER = {"low": 0, "medium": 1, "high": 2}

_SORT_KEYS: dict[str, Any] = {
    "title": Task.title,
    "status": case(_STATUS_SORT_ORDER, value=Task.status, else_=len(_STATUS_SORT_ORDER)),
    "priority": case(_PRIORITY_SORT_ORDER, value=Task.priority, else_=len(_PRIORITY_SORT_ORDER)),
    "dueDate": Task.due_date,
}


def _validated_values(values: list[str] | None, allowed: set[str], field: str) -> list[str]:
    """Drop empty repeats and reject values outside ``allowed`` as malformed (422)."""
    cleaned = [value for value in (values or []) if value != ""]
    for value in cleaned:
        if value not in allowed:
            raise ProblemDetailError(
                422, ErrorCode.VALIDATION_ERROR, f"Invalid {field} value: {value}."
            )
    return cleaned


async def _get_task_or_404(db: AsyncSession, task_id: str) -> Task:
    """Return the live task with ``task_id``, or raise 404 (Deleted counts as absent)."""
    task = await get_live(db, Task, task_id)
    if task is None:
        raise ProblemDetailError(404, ErrorCode.NOT_FOUND, _TASK_NOT_FOUND_DETAIL)
    return task


async def _require_assignee(db: AsyncSession, assignee_id: str) -> None:
    """Raise 400 unless a live user has ``assignee_id`` (Deleted counts as absent)."""
    assignee = await db.scalar(select(User).where(User.id == assignee_id, live(User)))
    if assignee is None:
        raise ProblemDetailError(400, ErrorCode.VALIDATION_ERROR, _ASSIGNEE_NOT_FOUND_DETAIL)


def _is_assignee_or_admin(task: Task, user: User) -> bool:
    """Return True if ``user`` is an Administrator or the task's assignee."""
    return user.is_administrator or task.assignee_id == user.id


def _ensure_assignee_or_admin(task: Task, user: User) -> None:
    """Raise 403 unless ``user`` is an admin or the task's assignee."""
    if not _is_assignee_or_admin(task, user):
        raise ProblemDetailError(403, ErrorCode.FORBIDDEN, FORBIDDEN_DETAIL)


def _apply_status_transition(task: Task, new_status: Status) -> None:
    """Move ``task`` to ``new_status`` under the status machine, or raise 400.

    Forward path is ``todo -> in-progress -> done``; ``blocked`` is a pause entered
    from ``todo``/``in-progress`` that records the prior state and, on unblock,
    restores it (see GLOSSARY and spec §Domain).
    """
    current = task.status
    new = new_status.value

    if new == current:
        return

    if new == Status.BLOCKED.value:
        if current in (Status.TODO.value, Status.IN_PROGRESS.value):
            task.previous_status = current
            task.status = new
            return
        raise ProblemDetailError(400, ErrorCode.VALIDATION_ERROR, _INVALID_STATUS_TRANSITION_DETAIL)

    if current == Status.BLOCKED.value:
        # Unblocking returns to the prior state; done is never reachable from blocked.
        if new == Status.DONE.value or task.previous_status is None:
            raise ProblemDetailError(
                400, ErrorCode.VALIDATION_ERROR, _INVALID_STATUS_TRANSITION_DETAIL
            )
        task.status = task.previous_status
        task.previous_status = None
        return

    if current == Status.TODO.value and new == Status.IN_PROGRESS.value:
        task.status = new
        return
    if current == Status.IN_PROGRESS.value and new == Status.DONE.value:
        task.status = new
        return

    raise ProblemDetailError(400, ErrorCode.VALIDATION_ERROR, _INVALID_STATUS_TRANSITION_DETAIL)


@dataclass
class _ImportDecision:
    """The shared classification of one import row, used by preview and apply."""

    line: int
    action: Literal["create", "update", "invalid"]
    task: Task | None = None
    reason: ImportReason | None = None
    values: dict[str, Any] = field(default_factory=dict)


async def _enforce_import_body_limit(
    request: Request,
    _admin: Annotated[User, Depends(get_current_admin)],
) -> None:
    """Reject a raw import body over 5 MB with ``400 validation_error``.

    Depends on authentication so unauthenticated (401) and non-Administrator (403)
    requests are rejected before the size check instead of as a 400. FastAPI's
    dependency cache reuses the resolved Administrator for the endpoint.
    """
    body = await request.body()
    if len(body) > _IMPORT_MAX_BODY_BYTES:
        raise ProblemDetailError(400, ErrorCode.VALIDATION_ERROR, _IMPORT_BODY_TOO_LARGE_DETAIL)


def _parse_import_due_date(value: str) -> datetime | None:
    """Parse an ISO 8601 instant carrying ``Z`` or an offset; normalize to UTC.

    A date-only or offset-less value is not an instant and returns ``None``.
    """
    try:
        parsed = datetime.fromisoformat(value)
    except ValueError:
        return None
    if parsed.tzinfo is None:
        return None
    return parsed.astimezone(UTC)


def _resolve_import_columns(
    row: TaskImportRow, *, is_create: bool, assignees: dict[str, str]
) -> dict[str, Any] | ImportReason:
    """Resolve the columns present on ``row`` to ORM values, or the invalid reason.

    Trimming only decides whether a cell is empty; values are otherwise stored
    verbatim and enums must match exactly. Absent create columns take their default.
    """
    present = row.model_fields_set
    values: dict[str, Any] = {}

    if "title" in present:
        title = row.title
        if title is None or not title.strip() or len(title) > _IMPORT_MAX_TITLE_LENGTH:
            return ImportReason.INVALID_TITLE
        values["title"] = title
    elif is_create:
        return ImportReason.INVALID_TITLE

    if "description" in present:
        description = row.description
        values["description"] = (
            None if description is None or not description.strip() else description
        )

    if "status" in present:
        status = row.status
        if status is None or not status.strip():
            if is_create:
                values["status"] = Status.TODO.value
            else:
                return ImportReason.INVALID_STATUS
        elif status not in _STATUS_VALUES:
            return ImportReason.INVALID_STATUS
        else:
            values["status"] = status
    elif is_create:
        values["status"] = Status.TODO.value

    if "priority" in present:
        priority = row.priority
        if priority is None or not priority.strip():
            values["priority"] = None
        elif priority not in _PRIORITY_VALUES:
            return ImportReason.INVALID_PRIORITY
        else:
            values["priority"] = priority

    if "assignee" in present:
        assignee = row.assignee
        if assignee is None or not assignee.strip():
            values["assignee_id"] = None
        else:
            user_id = assignees.get(normalize_email(assignee))
            if user_id is None:
                return ImportReason.UNKNOWN_ASSIGNEE
            values["assignee_id"] = user_id

    if "due_date" in present:
        due_date = row.due_date
        if due_date is None or not due_date.strip():
            values["due_date"] = None
        else:
            parsed = _parse_import_due_date(due_date)
            if parsed is None:
                return ImportReason.INVALID_DUE_DATE
            values["due_date"] = parsed

    return values


def _classify_import_row(
    row: TaskImportRow,
    row_id: str,
    duplicates: set[str],
    tasks: dict[str, Task],
    assignees: dict[str, str],
) -> _ImportDecision:
    """Classify one row as create, update, or invalid."""
    if row_id and row_id in duplicates:
        return _ImportDecision(row.line, "invalid", reason=ImportReason.DUPLICATE_ID)
    task = tasks.get(row_id) if row_id else None
    if row_id and task is None:
        return _ImportDecision(row.line, "invalid", reason=ImportReason.NOT_FOUND)
    values = _resolve_import_columns(row, is_create=task is None, assignees=assignees)
    if isinstance(values, ImportReason):
        return _ImportDecision(row.line, "invalid", reason=values)
    return _ImportDecision(
        row.line, "create" if task is None else "update", task=task, values=values
    )


async def _classify_import_rows(
    db: AsyncSession, rows: list[TaskImportRow]
) -> list[_ImportDecision]:
    """The single classification pass shared by preview and apply."""
    stripped_ids = [(row.id or "").strip() for row in rows]
    counts = Counter(row_id for row_id in stripped_ids if row_id)
    duplicates = {row_id for row_id, count in counts.items() if count > 1}

    unique_ids = {row_id for row_id in stripped_ids if row_id and row_id not in duplicates}
    tasks: dict[str, Task] = {}
    if unique_ids:
        loaded = (await db.scalars(select(Task).where(Task.id.in_(unique_ids), live(Task)))).all()
        tasks = {task.id: task for task in loaded}

    emails = {
        normalize_email(row.assignee)
        for row in rows
        if row.assignee is not None and row.assignee.strip()
    }
    assignees: dict[str, str] = {}
    if emails:
        pairs = (
            await db.execute(
                select(User.id, User.email).where(func.lower(User.email).in_(emails), live(User))
            )
        ).all()
        assignees = {normalize_email(email): user_id for user_id, email in pairs}

    return [
        _classify_import_row(row, row_id, duplicates, tasks, assignees)
        for row, row_id in zip(rows, stripped_ids, strict=True)
    ]


def _build_import_preview(decisions: list[_ImportDecision]) -> TaskImportPreviewResponse:
    """Render the dry-run plan and its create/update/invalid counts."""
    plan: list[TaskImportPlanEntry] = []
    create_count = 0
    update_count = 0
    invalid_count = 0
    for decision in decisions:
        if decision.action == "create":
            plan.append(TaskImportPlanEntry(line=decision.line, action="create"))
            create_count += 1
        elif decision.action == "update":
            plan.append(
                TaskImportPlanEntry(
                    line=decision.line,
                    action="update",
                    id=decision.task.id if decision.task is not None else None,
                )
            )
            update_count += 1
        else:
            plan.append(
                TaskImportPlanEntry(
                    line=decision.line,
                    action="invalid",
                    reason=decision.reason,
                )
            )
            invalid_count += 1
    return TaskImportPreviewResponse(
        plan=plan,
        summary=TaskImportPreviewSummary(
            create=create_count, update=update_count, invalid=invalid_count
        ),
    )


def _apply_import_decision(db: AsyncSession, decision: _ImportDecision, actor_id: str) -> Task:
    """Write one valid row, bypassing the status machine and recording the actor."""
    values = decision.values
    if decision.action == "create":
        status = values["status"]
        task = Task(
            title=values["title"],
            description=values.get("description"),
            status=status,
            previous_status=Status.TODO.value if status == Status.BLOCKED.value else None,
            priority=values.get("priority"),
            assignee_id=values.get("assignee_id"),
            due_date=values.get("due_date"),
        )
        stamp_creation(task, actor_id)
        db.add(task)
        return task

    existing = decision.task
    assert existing is not None
    for attribute in ("title", "description", "priority", "assignee_id", "due_date"):
        if attribute in values:
            setattr(existing, attribute, values[attribute])
    if "status" in values:
        new_status = values["status"]
        previous = existing.previous_status
        if new_status == Status.BLOCKED.value:
            if existing.status in (Status.TODO.value, Status.IN_PROGRESS.value):
                previous = existing.status
            elif existing.status != Status.BLOCKED.value:
                previous = Status.TODO.value
        else:
            previous = None
        existing.status = new_status
        existing.previous_status = previous
    touch(existing, actor_id)
    return existing


async def _apply_import(
    db: AsyncSession, decisions: list[_ImportDecision], actor_id: str
) -> TaskImportApplyResponse:
    """Apply valid rows in file order, commit once, then publish the events."""
    records: list[
        tuple[int, Literal["created", "updated", "failed"], Task | None, ImportReason | None]
    ] = []
    for decision in decisions:
        if decision.action == "invalid":
            records.append((decision.line, "failed", None, decision.reason))
            continue
        task = _apply_import_decision(db, decision, actor_id)
        status: Literal["created", "updated"] = (
            "created" if decision.action == "create" else "updated"
        )
        records.append((decision.line, status, task, None))

    await db.flush()
    created_ids = [
        task.id for _, status, task, _ in records if status == "created" and task is not None
    ]
    updated_ids = [
        task.id for _, status, task, _ in records if status == "updated" and task is not None
    ]
    await db.commit()
    publish_task_event("created", created_ids)
    publish_task_event("updated", updated_ids)

    results = [
        TaskImportResultEntry(
            line=line,
            status=status,
            id=task.id if task is not None else None,
            reason=reason,
        )
        for line, status, task, reason in records
    ]
    return TaskImportApplyResponse(
        results=results,
        summary=TaskImportApplySummary(
            created=sum(1 for _, status, _, _ in records if status == "created"),
            updated=sum(1 for _, status, _, _ in records if status == "updated"),
            failed=sum(1 for _, status, _, _ in records if status == "failed"),
        ),
    )


@router.post(
    "/import",
    response_model=TaskImportPreviewResponse | TaskImportApplyResponse,
    response_model_exclude_none=True,
    operation_id="importTasks",
)
async def import_tasks(
    payload: TaskImportRequest,
    db: Annotated[AsyncSession, Depends(get_db)],
    _body_limit: Annotated[None, Depends(_enforce_import_body_limit)],
    current_user: Annotated[User, Depends(get_current_admin)],
) -> TaskImportPreviewResponse | TaskImportApplyResponse:
    """Preview (dry run) or apply parsed Task CSV rows as an Administrator."""
    decisions = await _classify_import_rows(db, payload.rows)
    if payload.dry_run:
        return _build_import_preview(decisions)
    return await _apply_import(db, decisions, current_user.id)


@dataclass(frozen=True)
class _TaskListQuery:
    """Filters, validated ordering, and matching count for a Task view."""

    conditions: list[Any]
    order_by: Any
    total: int


async def _build_task_list_query(
    db: AsyncSession,
    *,
    q: str | None = None,
    status: list[str] | None = None,
    priority: list[str] | None = None,
    assignee_id: list[str] | None = None,
    due_date_gte: AwareDatetime | None = None,
    due_date_lte: AwareDatetime | None = None,
    sort: str = "title",
    order: Literal["asc", "desc"] = "asc",
) -> _TaskListQuery:
    """Build the shared Task view: filters, validated sort order, and total.

    Both the list and export endpoints use this so their filtering and ordering cannot
    drift. Pagination is the caller's concern: ``total`` counts every matching task, and
    ``conditions``/``order_by`` can be combined with or without ``offset``/``limit``.
    """
    conditions: list[Any] = [live(Task)]
    if q is not None:
        conditions.append(Task.title.ilike(f"%{escape_like(q)}%", escape="\\"))
    statuses = _validated_values(status, _STATUS_VALUES, "status")
    if statuses:
        conditions.append(Task.status.in_(statuses))
    priorities = _validated_values(priority, _PRIORITY_VALUES, "priority")
    if priorities:
        conditions.append(Task.priority.in_(priorities))
    assignees = [value for value in (assignee_id or []) if value != ""]
    if assignees:
        # ``unassigned`` matches a null Assignee; other values must be existing Users.
        user_ids = list(dict.fromkeys(value for value in assignees if value != "unassigned"))
        if user_ids:
            existing = set(
                (await db.scalars(select(User.id).where(User.id.in_(user_ids), live(User)))).all()
            )
            if any(user_id not in existing for user_id in user_ids):
                raise ProblemDetailError(
                    400, ErrorCode.VALIDATION_ERROR, _ASSIGNEE_NOT_FOUND_DETAIL
                )
        assignee_conditions: list[Any] = []
        if user_ids:
            assignee_conditions.append(Task.assignee_id.in_(user_ids))
        if "unassigned" in assignees:
            assignee_conditions.append(Task.assignee_id.is_(None))
        conditions.append(or_(*assignee_conditions))
    if due_date_gte is not None:
        conditions.append(Task.due_date >= to_utc(due_date_gte))
    if due_date_lte is not None:
        conditions.append(Task.due_date <= to_utc(due_date_lte))

    total = await db.scalar(select(func.count()).select_from(Task).where(*conditions))

    sort_key = _SORT_KEYS.get(sort)
    if sort_key is None:
        raise ProblemDetailError(400, ErrorCode.VALIDATION_ERROR, _INVALID_SORT_FIELD_DETAIL)
    if sort == "dueDate":
        # Nulls always sort last, regardless of direction.
        order_by = sort_key.asc().nulls_last() if order == "asc" else sort_key.desc().nulls_last()
    else:
        order_by = sort_key.asc() if order == "asc" else sort_key.desc()

    return _TaskListQuery(conditions=conditions, order_by=order_by, total=total or 0)


@router.get("", response_model=list[TaskOut], operation_id="listTasks")
async def list_tasks(
    response: Response,
    db: Annotated[AsyncSession, Depends(get_db)],
    _current_user: Annotated[User, Depends(get_current_user)],
    q: Annotated[str | None, Query()] = None,
    status: Annotated[list[str] | None, Query()] = None,
    priority: Annotated[list[str] | None, Query()] = None,
    assignee_id: Annotated[list[str] | None, Query(alias="assigneeId")] = None,
    due_date_gte: Annotated[AwareDatetime | None, Query(alias="dueDate_gte")] = None,
    due_date_lte: Annotated[AwareDatetime | None, Query(alias="dueDate_lte")] = None,
    _start: Annotated[int, Query(ge=0)] = 0,
    _end: Annotated[int | None, Query(ge=0)] = None,
    _sort: Annotated[str, Query()] = "title",
    _order: Annotated[Literal["asc", "desc"], Query()] = "asc",
) -> list[Task]:
    """Return tasks filtered, sorted, and paginated, with the total in ``x-total-count``."""
    query = await _build_task_list_query(
        db,
        q=q,
        status=status,
        priority=priority,
        assignee_id=assignee_id,
        due_date_gte=due_date_gte,
        due_date_lte=due_date_lte,
        sort=_sort,
        order=_order,
    )

    statement = (
        select(Task).where(*query.conditions).order_by(query.order_by, Task.id).offset(_start)
    )
    if _end is not None:
        statement = statement.limit(max(0, _end - _start))

    tasks = list((await db.scalars(statement)).all())
    response.headers["x-total-count"] = str(query.total)
    return tasks


def _export_due_date(value: datetime | None) -> str:
    """Render a due date as a UTC ISO 8601 instant ending in ``Z``, or empty."""
    if value is None:
        return ""
    return ensure_utc(value).isoformat().replace("+00:00", "Z")


def _csv_record(values: Sequence[Any]) -> bytes:
    """Encode one CSV record: UTF-8, RFC 4180 minimal quoting, CRLF-terminated."""
    buffer = io.StringIO(newline="")
    csv.writer(buffer, lineterminator="\r\n", quoting=csv.QUOTE_MINIMAL).writerow(values)
    return buffer.getvalue().encode("utf-8")


async def _export_csv(db: AsyncSession, query: _TaskListQuery) -> AsyncGenerator[bytes, None]:
    """Yield the header then every matching row from an incrementally streamed query.

    The rows come from one LEFT OUTER JOIN whose ON clause carries ``live(User)``, so
    an unassigned Task or one pointing at a missing or Deleted User yields an empty
    assignee cell without a second lookup. Nothing is materialized in full.
    """
    yield _csv_record(_EXPORT_COLUMNS)

    statement = (
        select(
            Task.id,
            Task.title,
            Task.description,
            Task.status,
            Task.priority,
            Task.due_date,
            User.email,
        )
        .outerjoin(User, and_(Task.assignee_id == User.id, live(User)))
        .where(*query.conditions)
        .order_by(query.order_by, Task.id)
    )
    result = await db.stream(statement)
    try:
        async for task_id, title, description, status, priority, due_date, email in result:
            yield _csv_record(
                [
                    task_id,
                    title,
                    description if description is not None else "",
                    status,
                    priority if priority is not None else "",
                    email if email is not None else "",
                    _export_due_date(due_date),
                ]
            )
    finally:
        await result.close()


@router.get("/export", operation_id="exportTasks")
async def export_tasks(
    db: Annotated[AsyncSession, Depends(get_db)],
    _current_user: Annotated[User, Depends(get_current_user)],
    q: Annotated[str | None, Query()] = None,
    status: Annotated[list[str] | None, Query()] = None,
    priority: Annotated[list[str] | None, Query()] = None,
    assignee_id: Annotated[list[str] | None, Query(alias="assigneeId")] = None,
    due_date_gte: Annotated[AwareDatetime | None, Query(alias="dueDate_gte")] = None,
    due_date_lte: Annotated[AwareDatetime | None, Query(alias="dueDate_lte")] = None,
    _sort: Annotated[str, Query()] = "title",
    _order: Annotated[Literal["asc", "desc"], Query()] = "asc",
) -> StreamingResponse:
    """Export every live task in the filtered view as a seven-column CSV download.

    Shares filter and sort construction with ``listTasks`` so the two cannot drift.
    ``_start``/``_end`` are deliberately absent: the whole view is exported. The body
    is produced lazily by ``_export_csv`` from the request-scoped session, which
    FastAPI finalizes only after the streaming response completes.
    """
    query = await _build_task_list_query(
        db,
        q=q,
        status=status,
        priority=priority,
        assignee_id=assignee_id,
        due_date_gte=due_date_gte,
        due_date_lte=due_date_lte,
        sort=_sort,
        order=_order,
    )

    return StreamingResponse(
        _export_csv(db, query),
        media_type="text/csv; charset=utf-8",
        headers={"Content-Disposition": 'attachment; filename="tasks.csv"'},
    )


@router.post("", status_code=201, response_model=TaskOut, operation_id="createTask")
async def create_task(
    payload: TaskCreateRequest,
    db: Annotated[AsyncSession, Depends(get_db)],
    current_user: Annotated[User, Depends(get_current_user)],
) -> Task:
    """Create a task (never ``done`` at birth)."""
    if payload.status == Status.DONE:
        raise ProblemDetailError(400, ErrorCode.VALIDATION_ERROR, _BORN_DONE_DETAIL)

    if payload.assignee_id is not None:
        await _require_assignee(db, payload.assignee_id)

    task = Task(
        title=payload.title,
        description=payload.description,
        status=payload.status.value,
        # A task born blocked has no prior state; unblocking resumes from ``todo``.
        previous_status=Status.TODO.value if payload.status == Status.BLOCKED else None,
        priority=payload.priority.value if payload.priority is not None else None,
        assignee_id=payload.assignee_id,
        due_date=to_utc(payload.due_date),
    )
    stamp_creation(task, current_user.id)
    db.add(task)
    await db.flush()
    # Commit before publishing so a connected client that refetches on the event
    # observes the new task. The request-scoped commit in get_db is then a no-op.
    await db.commit()
    publish_task_event("created", [task.id])
    return task


@router.patch("/bulk", response_model=TaskBulkUpdateResponse, operation_id="bulkUpdateTasks")
async def bulk_update_tasks(
    payload: TaskBulkUpdateRequest,
    db: Annotated[AsyncSession, Depends(get_db)],
    current_user: Annotated[User, Depends(get_current_user)],
) -> TaskBulkUpdateResponse:
    """Update status/priority/assignee/due date across many tasks; per-id failures are reported.

    A task is updated as a unit: it either applies all requested fields or is reported
    in ``failed`` with a reason (not found, forbidden, or an invalid status transition).
    """
    updated = 0
    updated_ids: list[str] = []
    failed: list[BulkFailure] = []
    updatable: list[Task] = []
    seen: set[str] = set()

    for task_id in payload.ids:
        # A repeated id is updated (and counted) once; the contract leaves this undefined.
        if task_id in seen:
            continue
        seen.add(task_id)

        task = await get_live(db, Task, task_id)
        if task is None:
            failed.append(BulkFailure(id=task_id, reason=_TASK_NOT_FOUND_DETAIL))
            continue

        if not _is_assignee_or_admin(task, current_user):
            failed.append(BulkFailure(id=task_id, reason=FORBIDDEN_DETAIL))
            continue

        updatable.append(task)

    # Validate the assignee only when it will actually be applied to a task the caller
    # can touch, mirroring single-PATCH (ownership is checked before assignee existence).
    if payload.assignee_id is not None and updatable:
        await _require_assignee(db, payload.assignee_id)

    for task in updatable:
        try:
            if "status" in payload.model_fields_set and payload.status is not None:
                _apply_status_transition(task, payload.status)
            if "priority" in payload.model_fields_set:
                task.priority = payload.priority.value if payload.priority is not None else None
            if "assignee_id" in payload.model_fields_set:
                task.assignee_id = payload.assignee_id
            if "due_date" in payload.model_fields_set:
                task.due_date = to_utc(payload.due_date)
            touch(task, current_user.id)
        except ProblemDetailError as exc:
            failed.append(BulkFailure(id=task.id, reason=exc.detail))
            continue

        updated += 1
        updated_ids.append(task.id)

    await db.flush()
    await db.commit()
    publish_task_event("updated", updated_ids)
    return TaskBulkUpdateResponse(updated=updated, failed=failed)


@router.get("/{id}", response_model=TaskOut, operation_id="getTask")
async def get_task(
    id: str,
    db: Annotated[AsyncSession, Depends(get_db)],
    _current_user: Annotated[User, Depends(get_current_user)],
) -> Task:
    """Return a task by id, or 404."""
    return await _get_task_or_404(db, id)


@router.patch("/{id}", response_model=TaskOut, operation_id="updateTask")
async def update_task(
    id: str,
    payload: TaskUpdateRequest,
    db: Annotated[AsyncSession, Depends(get_db)],
    current_user: Annotated[User, Depends(get_current_user)],
) -> Task:
    """Update a task (assignee or admin); omitted fields are unchanged, null clears."""
    task = await _get_task_or_404(db, id)

    _ensure_assignee_or_admin(task, current_user)

    fields = payload.model_fields_set

    if "title" in fields and payload.title is not None:
        task.title = payload.title
    if "description" in fields:
        task.description = payload.description
    if "priority" in fields:
        task.priority = payload.priority.value if payload.priority is not None else None
    if "due_date" in fields:
        task.due_date = to_utc(payload.due_date)
    if "assignee_id" in fields:
        if payload.assignee_id is not None:
            await _require_assignee(db, payload.assignee_id)
        task.assignee_id = payload.assignee_id
    if "status" in fields and payload.status is not None:
        _apply_status_transition(task, payload.status)
    if fields:
        touch(task, current_user.id)

    await db.flush()
    await db.commit()
    publish_task_event("updated", [task.id])
    return task


@router.delete("/{id}", status_code=204, operation_id="deleteTask")
async def delete_task(
    id: str,
    db: Annotated[AsyncSession, Depends(get_db)],
    current_user: Annotated[User, Depends(get_current_user)],
) -> Response:
    """Delete a task (assignee or admin)."""
    task = await _get_task_or_404(db, id)

    _ensure_assignee_or_admin(task, current_user)

    mark_deleted(task, current_user.id)
    await db.commit()
    publish_task_event("deleted", [id])
    return Response(status_code=204)
