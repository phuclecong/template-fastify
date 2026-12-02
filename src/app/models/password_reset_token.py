"""Pending Reset token model (see docs/adr/0008-password-reset.md).

A Reset token is a credential, like a Session: it has a lifecycle of
``created_at``/``expires_at``/``used_at`` and is deliberately excluded from the
audit and soft-delete mixins.
"""

from __future__ import annotations

from datetime import datetime
from uuid import uuid4

from sqlalchemy import DateTime, ForeignKey, String
from sqlalchemy.orm import Mapped, mapped_column

from app.core.database import Base
from app.core.time import utcnow


class PasswordResetToken(Base):
    """A single-use, expiring token authorising one Password reset."""

    __tablename__ = "password_reset_tokens"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=lambda: str(uuid4()))
    # At most one Reset token per User: a new request replaces the pending row.
    user_id: Mapped[str] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), unique=True)
    # The raw token exists only in the delivered link; storage holds its hash.
    token_hash: Mapped[str] = mapped_column(String(64), unique=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    used_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
