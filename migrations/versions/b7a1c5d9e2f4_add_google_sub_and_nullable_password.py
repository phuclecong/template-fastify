"""add google_sub and make the password nullable

Revision ID: b7a1c5d9e2f4
Revises: d8f2a6b4c9e1
Create Date: 2026-12-01 12:00:00.000000

"""

from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


# revision identifiers, used by Alembic.
revision: str = "b7a1c5d9e2f4"
down_revision: Union[str, None] = "d8f2a6b4c9e1"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def _recreate_email_index() -> None:
    op.create_index(
        "ix_users_email",
        "users",
        ["email"],
        unique=True,
        sqlite_where=sa.text("deleted_at IS NULL"),
        postgresql_where=sa.text("deleted_at IS NULL"),
    )


def upgrade() -> None:
    # Drop the partial index before the SQLite batch rebuild: its reflection does
    # not reliably preserve the WHERE clause, so it is recreated explicitly below.
    op.drop_index("ix_users_email", table_name="users")

    with op.batch_alter_table("users") as batch:
        # A Google-only User stores no password; a reset may set a first one.
        batch.alter_column(
            "hashed_password",
            existing_type=sa.String(length=255),
            nullable=True,
        )
        # The Google ID token's subject; never exposed through the API.
        batch.add_column(sa.Column("google_sub", sa.String(length=255), nullable=True))

    _recreate_email_index()
    # Live Users only, like email: a Deleted User releases its subject for reuse.
    op.create_index(
        "ix_users_google_sub",
        "users",
        ["google_sub"],
        unique=True,
        sqlite_where=sa.text("deleted_at IS NULL"),
        postgresql_where=sa.text("deleted_at IS NULL"),
    )


def downgrade() -> None:
    op.drop_index("ix_users_google_sub", table_name="users")
    op.drop_index("ix_users_email", table_name="users")

    # The pre-Google schema requires a password, so passwordless rows cannot
    # survive the rollback. Sessions and reset tokens cascade with their User.
    op.execute(sa.text("DELETE FROM users WHERE hashed_password IS NULL"))

    with op.batch_alter_table("users") as batch:
        batch.drop_column("google_sub")
        batch.alter_column(
            "hashed_password",
            existing_type=sa.String(length=255),
            nullable=False,
        )

    _recreate_email_index()
