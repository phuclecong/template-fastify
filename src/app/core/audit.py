"""Shared audit and soft-delete helpers.

Timestamps and their actors are written as one atomic pair, so ``updated_at`` can
never advance without also recording ``updated_by``. Reads use :func:`live` or
:func:`get_live`; there is no global query filter, so every soft-deletable read has
to opt in explicitly.
"""

from __future__ import annotations

from datetime import datetime
from typing import Any, Protocol

from sqlalchemy import ColumnElement, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.time import utcnow


class Auditable(Protocol):
    """A row carrying the audit columns supplied by ``AuditMixin``."""

    created_at: datetime
    updated_at: datetime
    created_by: str | None
    updated_by: str | None


class SoftDeletable(Protocol):
    """A row carrying the columns supplied by ``SoftDeleteMixin``."""

    deleted_at: datetime | None
    deleted_by: str | None


class SoftDeletableRow(Auditable, SoftDeletable, Protocol):
    """A domain row carrying both the audit and soft-delete columns."""


def stamp_creation(row: Auditable, actor_id: str | None) -> None:
    """Record creation and the initial last-writer pair on ``row``.

    ``actor_id`` is the Audit actor's User id, or ``None`` for system-created rows.
    """
    now = utcnow()
    row.created_at = now
    row.updated_at = now
    row.created_by = actor_id
    row.updated_by = actor_id


def touch(row: Auditable, actor_id: str | None) -> None:
    """Advance the last-writer pair on ``row`` without changing creation fields."""
    row.updated_at = utcnow()
    row.updated_by = actor_id


def mark_deleted(row: SoftDeletableRow, actor_id: str | None) -> None:
    """Soft-delete ``row``, recording who deleted it and advancing the audit pair."""
    row.deleted_at = utcnow()
    row.deleted_by = actor_id
    touch(row, actor_id)


def live(model: type[Any]) -> ColumnElement[bool]:
    """Return the predicate selecting only live (not Deleted) rows of ``model``."""
    predicate: ColumnElement[bool] = model.deleted_at.is_(None)
    return predicate


async def get_live(db: AsyncSession, model: type[Any], row_id: str) -> Any:
    """Look up ``row_id`` in ``model``, treating a Deleted row as absent."""
    return await db.scalar(select(model).where(model.id == row_id, live(model)))
