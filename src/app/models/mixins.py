"""Shared audit and soft-delete columns for domain entities.

The mixins are applied to exactly User, Role, and Task. Session is deliberately
excluded: its lifecycle is credentials (``created_at``/``expires_at``/``revoked_at``),
not workspace content. Audit actors are written together with their timestamps by
:mod:`app.core.audit`, so the pairs cannot diverge.
"""

from __future__ import annotations

from datetime import datetime

from sqlalchemy import DateTime, ForeignKey, String
from sqlalchemy.orm import Mapped, mapped_column

from app.core.time import utcnow


class AuditMixin:
    """Server-managed creation and last-writer update columns."""

    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
    created_by: Mapped[str | None] = mapped_column(
        String(36), ForeignKey("users.id", ondelete="SET NULL"), nullable=True
    )
    updated_by: Mapped[str | None] = mapped_column(
        String(36), ForeignKey("users.id", ondelete="SET NULL"), nullable=True
    )


class SoftDeleteMixin:
    """Deletion is a nullable instant; presence is the flag (no boolean)."""

    deleted_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    deleted_by: Mapped[str | None] = mapped_column(
        String(36), ForeignKey("users.id", ondelete="SET NULL"), nullable=True
    )
