"""User model: an account holding a non-empty Role set."""

from __future__ import annotations

from typing import TYPE_CHECKING
from uuid import uuid4

from sqlalchemy import ColumnElement, ForeignKey, Index, Integer, String, select, text
from sqlalchemy.ext.associationproxy import AssociationProxy, association_proxy
from sqlalchemy.ext.hybrid import hybrid_property
from sqlalchemy.orm import Mapped, mapped_column, relationship

from app.core.database import Base
from app.core.time import utcnow
from app.models.mixins import AuditMixin, SoftDeleteMixin
from app.models.role import ADMIN_ROLE_ID

if TYPE_CHECKING:
    from app.models.role import Role


def normalize_email(email: str) -> str:
    """Lowercase and trim an email for case-insensitive uniqueness."""
    return email.strip().lower()


class UserRole(Base):
    """Membership of a Role by a User (see ADR-0010); carries no audit columns."""

    __tablename__ = "user_roles"

    user_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("users.id", ondelete="CASCADE"), primary_key=True
    )
    role_id: Mapped[str] = mapped_column(
        String(40),
        ForeignKey("roles.id", ondelete="RESTRICT"),
        primary_key=True,
        index=True,
    )
    role: Mapped[Role] = relationship(lazy="selectin")


class User(AuditMixin, SoftDeleteMixin, Base):
    """A person with an account, identified by a unique, case-insensitive email."""

    __tablename__ = "users"
    __table_args__ = (
        # Email uniqueness applies to live rows only, so a Deleted account's email
        # can be registered again. Mirrored by the Alembic migration.
        Index(
            "ix_users_email",
            "email",
            unique=True,
            sqlite_where=text("deleted_at IS NULL"),
            postgresql_where=text("deleted_at IS NULL"),
        ),
        # A Google subject identifies at most one live User. Like email, it is
        # released when the User is Deleted, so a later sign-in provisions a new
        # User rather than reviving the old row.
        Index(
            "ix_users_google_sub",
            "google_sub",
            unique=True,
            sqlite_where=text("deleted_at IS NULL"),
            postgresql_where=text("deleted_at IS NULL"),
        ),
    )

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=lambda: str(uuid4()))
    name: Mapped[str] = mapped_column(String(255))
    email: Mapped[str] = mapped_column(String(255))
    # Null for a User who signs in only with Google; a Password reset may set one.
    hashed_password: Mapped[str | None] = mapped_column(String(255), nullable=True)
    # The Google ID token's subject. Server-managed and never returned in the
    # API, it matches a returning Google identity without trusting the email.
    google_sub: Mapped[str | None] = mapped_column(String(255), nullable=True)
    # Bumped by a Password reset; access tokens carry the value they were issued
    # with, so tokens minted before the reset stop resolving. Legacy tokens and
    # rows read as zero through the column default.
    password_version: Mapped[int] = mapped_column(Integer, default=0, server_default=text("0"))

    # Async ORM cannot lazy-load: selectin makes every User load carry its Role
    # links. The link rows are kept (not only a secondary join) so a User whose Role
    # row has vanished can still be serialized from the stored id.
    role_links: Mapped[list[UserRole]] = relationship(
        lazy="selectin",
        cascade="all, delete-orphan",
        order_by="UserRole.role_id",
    )
    # Writable view of the Role set used by provisioning and the Role-change
    # endpoint; replacing it drops the old link rows and inserts the new ones.
    roles: AssociationProxy[list[Role]] = association_proxy(
        "role_links",
        "role",
        creator=lambda role: UserRole(role=role),
    )

    @hybrid_property
    def is_administrator(self) -> bool:
        """Whether this User holds the Administrator System Role."""
        return any(link.role_id == ADMIN_ROLE_ID for link in self.role_links)

    @is_administrator.inplace.expression
    @classmethod
    def _is_administrator_expression(cls) -> ColumnElement[bool]:
        """SQL predicate: the User has a link to the Administrator System Role."""
        return (
            select(UserRole.user_id)
            .where(UserRole.user_id == cls.id, UserRole.role_id == ADMIN_ROLE_ID)
            .exists()
        )


__all__ = ["User", "UserRole", "normalize_email", "utcnow"]
