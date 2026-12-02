"""add audit and soft-delete columns; make email and role title uniqueness partial

Revision ID: c4e7f2a9b1d3
Revises: 8d6f4c2a1b90
Create Date: 2026-11-30 10:00:00.000000

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


# revision identifiers, used by Alembic.
revision: str = 'c4e7f2a9b1d3'
down_revision: Union[str, None] = '8d6f4c2a1b90'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None

DOMAIN_TABLES = ("users", "roles", "tasks")
ACTOR_COLUMNS = ("created_by", "updated_by", "deleted_by")


def _fk_name(table: str, column: str) -> str:
    return f"fk_{table}_{column}_users"


def upgrade() -> None:
    # Drop the global unique indexes before SQLite batch-rebuilds the tables:
    # expression-index reflection is unreliable, and the partial versions are
    # recreated at the end of this migration.
    op.drop_index("ix_users_email", table_name="users")
    op.drop_index("ix_roles_title_lower", table_name="roles")

    for table in DOMAIN_TABLES:
        with op.batch_alter_table(table) as batch:
            if table == "users":
                # Users gain updated_at; Roles and Tasks already have it. Nullable
                # first so fresh and legacy rows can be backfilled below.
                batch.add_column(
                    sa.Column("updated_at", sa.DateTime(timezone=True), nullable=True)
                )
            batch.add_column(sa.Column("created_by", sa.String(length=36), nullable=True))
            batch.add_column(sa.Column("updated_by", sa.String(length=36), nullable=True))
            batch.add_column(sa.Column("deleted_by", sa.String(length=36), nullable=True))
            batch.add_column(
                sa.Column("deleted_at", sa.DateTime(timezone=True), nullable=True)
            )
            for column in ACTOR_COLUMNS:
                batch.create_foreign_key(
                    _fk_name(table, column),
                    "users",
                    [column],
                    ["id"],
                    ondelete="SET NULL",
                )

    # Backfill legacy rows; unknown attribution is never fabricated.
    op.execute(
        sa.text("UPDATE users SET updated_at = created_at WHERE updated_at IS NULL")
    )

    with op.batch_alter_table("users") as batch:
        batch.alter_column(
            "updated_at",
            existing_type=sa.DateTime(timezone=True),
            nullable=False,
        )

    # Identifiers are reusable once a row is Deleted: uniqueness spans live rows only.
    op.create_index(
        "ix_users_email",
        "users",
        ["email"],
        unique=True,
        sqlite_where=sa.text("deleted_at IS NULL"),
        postgresql_where=sa.text("deleted_at IS NULL"),
    )
    op.create_index(
        "ix_roles_title_lower",
        "roles",
        [sa.text("lower(title)")],
        unique=True,
        sqlite_where=sa.text("deleted_at IS NULL"),
        postgresql_where=sa.text("deleted_at IS NULL"),
    )


def downgrade() -> None:
    # Remove the partial indexes first so the SQLite batch rebuilds need not reflect
    # the expression index (and so the columns they reference can be dropped).
    op.drop_index("ix_roles_title_lower", table_name="roles")
    op.drop_index("ix_users_email", table_name="users")

    # The pre-soft-delete schema cannot represent Deleted rows and requires global
    # uniqueness, so rows reusing a Deleted identifier would block the unique
    # indexes recreated below. Purge them while ``deleted_at`` still exists. Delete
    # users first: sessions cascade and the users/roles/tasks audit FKs plus the
    # task assignee FK are SET NULL. Then roles, then tasks, so every delete is
    # valid under enforced foreign keys on PostgreSQL.
    for table in ("users", "roles", "tasks"):
        op.execute(sa.text(f"DELETE FROM {table} WHERE deleted_at IS NOT NULL"))

    for table in DOMAIN_TABLES:
        with op.batch_alter_table(table) as batch:
            for column in ACTOR_COLUMNS:
                batch.drop_constraint(_fk_name(table, column), type_="foreignkey")
            batch.drop_column("deleted_at")
            batch.drop_column("deleted_by")
            batch.drop_column("updated_by")
            batch.drop_column("created_by")
            if table == "users":
                batch.drop_column("updated_at")

    # Restore global uniqueness: Deleted rows do not exist in this schema.
    op.create_index("ix_users_email", "users", ["email"], unique=True)
    op.create_index(
        "ix_roles_title_lower",
        "roles",
        [sa.text("lower(title)")],
        unique=True,
    )
