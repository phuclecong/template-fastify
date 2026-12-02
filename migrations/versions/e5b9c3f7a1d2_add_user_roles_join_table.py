"""move User Role membership to the user_roles join table

Revision ID: e5b9c3f7a1d2
Revises: b7a1c5d9e2f4
Create Date: 2026-12-01 15:00:00.000000

"""

from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


# revision identifiers, used by Alembic.
revision: str = "e5b9c3f7a1d2"
down_revision: Union[str, None] = "b7a1c5d9e2f4"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    # One row per held Role. Soft-deleted Users keep their membership, so the
    # backfill deliberately has no ``deleted_at`` filter.
    op.create_table(
        "user_roles",
        sa.Column("user_id", sa.String(length=36), nullable=False),
        sa.Column("role_id", sa.String(length=40), nullable=False),
        sa.PrimaryKeyConstraint("user_id", "role_id"),
        sa.ForeignKeyConstraint(
            ["user_id"],
            ["users.id"],
            name="fk_user_roles_user_id_users",
            ondelete="CASCADE",
        ),
        sa.ForeignKeyConstraint(
            ["role_id"],
            ["roles.id"],
            name="fk_user_roles_role_id_roles",
            ondelete="RESTRICT",
        ),
    )
    op.create_index("ix_user_roles_role_id", "user_roles", ["role_id"], unique=False)

    # Backfill every User, including Deleted ones, then drop the scalar source.
    op.execute(sa.text("INSERT INTO user_roles (user_id, role_id) SELECT id, role_id FROM users"))

    op.drop_index("ix_users_role_id", table_name="users")
    with op.batch_alter_table("users") as batch:
        batch.drop_column("role_id")


def downgrade() -> None:
    # Restore the scalar column nullable so it can be backfilled deterministically.
    with op.batch_alter_table("users") as batch:
        batch.add_column(sa.Column("role_id", sa.String(length=40), nullable=True))
        batch.create_foreign_key(
            "fk_users_role_id_roles",
            "roles",
            ["role_id"],
            ["id"],
            ondelete="RESTRICT",
        )

    # Administrator if held, else Member if held, else the smallest held Role id,
    # else Member. No live filter: Deleted Users are restored too.
    op.execute(
        sa.text(
            "UPDATE users SET role_id = COALESCE("
            "(SELECT 'rol_admin' FROM user_roles ur "
            "WHERE ur.user_id = users.id AND ur.role_id = 'rol_admin' LIMIT 1), "
            "(SELECT 'rol_member' FROM user_roles ur "
            "WHERE ur.user_id = users.id AND ur.role_id = 'rol_member' LIMIT 1), "
            "(SELECT MIN(ur.role_id) FROM user_roles ur WHERE ur.user_id = users.id), "
            "'rol_member')"
        )
    )

    with op.batch_alter_table("users") as batch:
        batch.alter_column(
            "role_id",
            existing_type=sa.String(length=40),
            nullable=False,
        )
    op.create_index("ix_users_role_id", "users", ["role_id"], unique=False)

    op.drop_index("ix_user_roles_role_id", table_name="user_roles")
    op.drop_table("user_roles")
