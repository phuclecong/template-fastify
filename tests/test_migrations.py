"""Verify Alembic migrations run against SQLite and preserve legacy data."""

from datetime import UTC, datetime
from pathlib import Path

import pytest
import sqlalchemy as sa
from alembic import command
from alembic.config import Config
from sqlalchemy import create_engine, inspect, text
from sqlalchemy.exc import IntegrityError

from app.core.time import ensure_utc

ROOT = Path(__file__).resolve().parents[1]
PREVIOUS_HEAD = "577673d76c9f"
# Head immediately before the audit/soft-delete schema foundation.
SOFT_DELETE_PARENT = "8d6f4c2a1b90"
# Head immediately before User Role membership moved to the user_roles join table.
PRE_JOIN_HEAD = "b7a1c5d9e2f4"


def _config(db_path: Path) -> Config:
    config = Config(str(ROOT / "alembic.ini"))
    config.set_main_option("script_location", str(ROOT / "migrations"))
    config.set_main_option("sqlalchemy.url", f"sqlite+aiosqlite:///{db_path}")
    return config


def test_alembic_upgrade_runs_against_sqlite(tmp_path: Path) -> None:
    db_path = tmp_path / "test.db"
    config = _config(db_path)

    command.upgrade(config, "head")

    engine = create_engine(f"sqlite:///{db_path}")
    try:
        with engine.connect() as connection:
            tables = inspect(connection).get_table_names()
    finally:
        engine.dispose()

    assert "alembic_version" in tables


def _seed_legacy_rows(db_path: Path) -> None:
    """Insert the pre-Role rows the migration must backfill."""
    engine = create_engine(f"sqlite:///{db_path}")
    users = [
        {
            "id": "user-admin",
            "name": "Admin",
            "email": "admin@example.com",
            "hashed_password": "hash",
            "role": "admin",
        },
        {
            "id": "user-member",
            "name": "Member",
            "email": "member@example.com",
            "hashed_password": "hash",
            "role": "member",
        },
        {
            "id": "user-unknown",
            "name": "Unknown",
            "email": "unknown@example.com",
            "hashed_password": "hash",
            "role": "superadmin",
        },
    ]
    tasks = [
        {
            "id": "task-dated",
            "title": "Dated",
            "description": None,
            "status": "todo",
            "priority": None,
            "assignee_id": "user-admin",
            "due_date": "2026-03-04",
        },
        {
            "id": "task-undated",
            "title": "Undated",
            "description": None,
            "status": "todo",
            "priority": None,
            "assignee_id": None,
            "due_date": None,
        },
    ]
    try:
        with engine.begin() as connection:
            connection.execute(
                text(
                    "INSERT INTO users "
                    "(id, name, email, hashed_password, role, created_at) "
                    "VALUES (:id, :name, :email, :hashed_password, :role, :created_at)"
                ),
                [{**user, "created_at": "2026-01-01 00:00:00.000000"} for user in users],
            )
            connection.execute(
                text(
                    "INSERT INTO tasks "
                    "(id, title, description, status, priority, assignee_id, due_date, "
                    "created_at, updated_at) "
                    "VALUES (:id, :title, :description, :status, :priority, :assignee_id, "
                    ":due_date, :created_at, :updated_at)"
                ),
                [
                    {
                        **task,
                        "created_at": "2026-01-01 00:00:00.000000",
                        "updated_at": "2026-01-01 00:00:00.000000",
                    }
                    for task in tasks
                ],
            )
    finally:
        engine.dispose()


def test_migration_backfills_roles_and_converts_due_dates(tmp_path: Path) -> None:
    db_path = tmp_path / "legacy.db"
    config = _config(db_path)

    command.upgrade(config, PREVIOUS_HEAD)
    _seed_legacy_rows(db_path)
    command.upgrade(config, "head")

    engine = create_engine(f"sqlite:///{db_path}")
    try:
        with engine.connect() as connection:
            inspector = inspect(connection)
            user_columns = {column["name"] for column in inspector.get_columns("users")}
            role_rows = connection.execute(
                text("SELECT id, title, status FROM roles ORDER BY id")
            ).all()
            user_role_rows = connection.execute(
                text("SELECT user_id, role_id FROM user_roles ORDER BY user_id")
            ).all()

            tasks = sa.Table("tasks", sa.MetaData(), autoload_with=connection)
            task_rows = connection.execute(
                sa.select(tasks.c.id, tasks.c.due_date).order_by(tasks.c.id)
            ).all()
            due_date_type = tasks.c.due_date.type
    finally:
        engine.dispose()

    # The Role table exists with exactly the two seeded System Roles.
    assert [tuple(row) for row in role_rows] == [
        ("rol_admin", "Administrator", "active"),
        ("rol_member", "Member", "active"),
    ]

    # Membership is backfilled into the join table: admin -> rol_admin, member ->
    # rol_member, anything else -> rol_member. Both legacy columns are gone.
    assert "role" not in user_columns
    assert "role_id" not in user_columns
    assert {row[0]: row[1] for row in user_role_rows} == {
        "user-admin": "rol_admin",
        "user-member": "rol_member",
        "user-unknown": "rol_member",
    }

    # Due dates are instants now; legacy date-only values become UTC midnight.
    assert isinstance(due_date_type, sa.DateTime)
    due_dates = {row[0]: row[1] for row in task_rows}
    assert due_dates["task-dated"] is not None
    assert ensure_utc(due_dates["task-dated"]) == datetime(2026, 3, 4, tzinfo=UTC)
    assert due_dates["task-undated"] is None


def test_migration_upgrades_and_downgrades_on_sqlite(tmp_path: Path) -> None:
    db_path = tmp_path / "roundtrip.db"
    config = _config(db_path)

    command.upgrade(config, "head")

    engine = create_engine(f"sqlite:///{db_path}")
    try:
        with engine.connect() as connection:
            inspector = inspect(connection)
            role_id_type = next(
                column["type"]
                for column in inspector.get_columns("roles")
                if column["name"] == "id"
            )
            join_role_id_type = next(
                column["type"]
                for column in inspector.get_columns("user_roles")
                if column["name"] == "role_id"
            )
            user_columns = {column["name"] for column in inspector.get_columns("users")}
    finally:
        engine.dispose()

    # ``rol_`` + UUID is 40 chars; both the Role id and the join table's foreign
    # key must fit.
    assert "role_id" not in user_columns
    assert isinstance(role_id_type, sa.String)
    assert role_id_type.length == 40
    assert isinstance(join_role_id_type, sa.String)
    assert join_role_id_type.length == 40

    command.downgrade(config, PREVIOUS_HEAD)

    engine = create_engine(f"sqlite:///{db_path}")
    try:
        with engine.connect() as connection:
            inspector = inspect(connection)
            tables = set(inspector.get_table_names())
            user_columns = {column["name"] for column in inspector.get_columns("users")}
    finally:
        engine.dispose()

    assert "roles" not in tables
    assert "role_id" not in user_columns
    assert "role" in user_columns


def test_migration_backfills_user_roles_including_deleted_users(tmp_path: Path) -> None:
    db_path = tmp_path / "join.db"
    config = _config(db_path)

    command.upgrade(config, PRE_JOIN_HEAD)

    engine = create_engine(f"sqlite:///{db_path}")
    try:
        with engine.begin() as connection:
            connection.execute(
                text(
                    "INSERT INTO roles "
                    "(id, title, description, status, created_at, updated_at) "
                    "VALUES ('rol_custom', 'Custom', NULL, 'active', "
                    "'2025-01-01 00:00:00.000000', '2025-01-01 00:00:00.000000')"
                )
            )
            connection.execute(
                text(
                    "INSERT INTO users "
                    "(id, name, email, hashed_password, role_id, created_at, updated_at, "
                    "deleted_at) "
                    "VALUES "
                    "('user-admin', 'Admin', 'admin@example.com', 'hash', 'rol_admin', "
                    "'2025-01-01 00:00:00.000000', '2025-01-01 00:00:00.000000', NULL), "
                    "('user-member', 'Member', 'member@example.com', 'hash', 'rol_member', "
                    "'2025-01-01 00:00:00.000000', '2025-01-01 00:00:00.000000', NULL), "
                    "('user-custom', 'Custom', 'custom@example.com', 'hash', 'rol_custom', "
                    "'2025-01-01 00:00:00.000000', '2025-01-01 00:00:00.000000', NULL), "
                    "('user-deleted', 'Deleted', 'deleted@example.com', 'hash', 'rol_custom', "
                    "'2025-01-01 00:00:00.000000', '2025-01-01 00:00:00.000000', "
                    "'2025-02-01 00:00:00.000000')"
                )
            )
    finally:
        engine.dispose()

    command.upgrade(config, "head")

    engine = create_engine(f"sqlite:///{db_path}")
    try:
        with engine.connect() as connection:
            inspector = inspect(connection)
            user_columns = {column["name"] for column in inspector.get_columns("users")}
            user_role_rows = connection.execute(
                text("SELECT user_id, role_id FROM user_roles ORDER BY user_id")
            ).all()
            primary_key = inspector.get_pk_constraint("user_roles")
            foreign_keys = {
                fk["constrained_columns"][0]: fk for fk in inspector.get_foreign_keys("user_roles")
            }
            indexes = {index["name"] for index in inspector.get_indexes("user_roles")}
    finally:
        engine.dispose()

    assert "role_id" not in user_columns
    # Deleted Users are backfilled too: membership outlives soft deletion.
    assert {row[0]: row[1] for row in user_role_rows} == {
        "user-admin": "rol_admin",
        "user-member": "rol_member",
        "user-custom": "rol_custom",
        "user-deleted": "rol_custom",
    }
    assert set(primary_key["constrained_columns"]) == {"user_id", "role_id"}
    assert foreign_keys["user_id"]["referred_table"] == "users"
    assert foreign_keys["user_id"]["options"].get("ondelete") == "CASCADE"
    assert foreign_keys["role_id"]["referred_table"] == "roles"
    assert foreign_keys["role_id"]["options"].get("ondelete") == "RESTRICT"
    assert "ix_user_roles_role_id" in indexes


def test_migration_downgrade_restores_a_deterministic_single_role(tmp_path: Path) -> None:
    db_path = tmp_path / "join-downgrade.db"
    config = _config(db_path)

    command.upgrade(config, "head")

    engine = create_engine(f"sqlite:///{db_path}")
    try:
        with engine.begin() as connection:
            _insert_role(connection, "rol_custom_a", "Alpha")
            _insert_role(connection, "rol_custom_b", "Beta")
            _insert_user(connection, "user-admin", "admin@example.com")
            _insert_user(connection, "user-member", "member@example.com")
            _insert_user(connection, "user-smallest", "smallest@example.com")
            _insert_user(connection, "user-none", "none@example.com")
            _insert_user(
                connection, "user-deleted", "deleted@example.com", "2025-02-01 00:00:00.000000"
            )
            _insert_user_role(connection, "user-admin", "rol_admin")
            _insert_user_role(connection, "user-admin", "rol_custom_a")
            _insert_user_role(connection, "user-member", "rol_member")
            _insert_user_role(connection, "user-member", "rol_custom_b")
            _insert_user_role(connection, "user-smallest", "rol_custom_b")
            _insert_user_role(connection, "user-smallest", "rol_custom_a")
            _insert_user_role(connection, "user-deleted", "rol_custom_b")
    finally:
        engine.dispose()

    command.downgrade(config, PRE_JOIN_HEAD)

    engine = create_engine(f"sqlite:///{db_path}")
    try:
        with engine.connect() as connection:
            inspector = inspect(connection)
            tables = set(inspector.get_table_names())
            rows = connection.execute(text("SELECT id, role_id FROM users ORDER BY id")).all()
    finally:
        engine.dispose()

    assert "user_roles" not in tables
    # Administrator wins, then Member, then the smallest held Role id, then Member.
    assert {row[0]: row[1] for row in rows} == {
        "user-admin": "rol_admin",
        "user-deleted": "rol_custom_b",
        "user-member": "rol_member",
        "user-none": "rol_member",
        "user-smallest": "rol_custom_a",
    }


def _seed_pre_soft_delete_user(db_path: Path) -> None:
    """Insert a user row created before the audit/soft-delete columns existed."""
    engine = create_engine(f"sqlite:///{db_path}")
    try:
        with engine.begin() as connection:
            connection.execute(
                text(
                    "INSERT INTO users "
                    "(id, name, email, hashed_password, role_id, created_at) "
                    "VALUES ('user-legacy', 'Legacy', 'legacy@example.com', 'hash', "
                    "'rol_member', '2025-05-01 12:34:56.000000')"
                )
            )
    finally:
        engine.dispose()


def _index_sql(connection: sa.Connection, name: str) -> str:
    """Return the stored ``CREATE INDEX`` statement for ``name``."""
    row = connection.execute(
        text("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = :name"),
        {"name": name},
    ).one()
    return str(row[0])


def _insert_user(
    connection: sa.Connection, user_id: str, email: str, deleted_at: str | None = None
) -> None:
    connection.execute(
        text(
            "INSERT INTO users "
            "(id, name, email, hashed_password, created_at, updated_at, deleted_at) "
            "VALUES (:id, 'Someone', :email, 'hash', "
            "'2025-01-01 00:00:00.000000', '2025-01-01 00:00:00.000000', :deleted_at)"
        ),
        {"id": user_id, "email": email, "deleted_at": deleted_at},
    )


def _insert_user_role(connection: sa.Connection, user_id: str, role_id: str) -> None:
    connection.execute(
        text("INSERT INTO user_roles (user_id, role_id) VALUES (:user_id, :role_id)"),
        {"user_id": user_id, "role_id": role_id},
    )


def _insert_role(
    connection: sa.Connection, role_id: str, title: str, deleted_at: str | None = None
) -> None:
    connection.execute(
        text(
            "INSERT INTO roles "
            "(id, title, description, status, created_at, updated_at, deleted_at) "
            "VALUES (:id, :title, NULL, 'active', "
            "'2025-01-01 00:00:00.000000', '2025-01-01 00:00:00.000000', :deleted_at)"
        ),
        {"id": role_id, "title": title, "deleted_at": deleted_at},
    )


def test_migration_adds_audit_and_soft_delete_columns(tmp_path: Path) -> None:
    db_path = tmp_path / "audit.db"
    config = _config(db_path)

    command.upgrade(config, SOFT_DELETE_PARENT)
    _seed_pre_soft_delete_user(db_path)
    command.upgrade(config, "head")

    engine = create_engine(f"sqlite:///{db_path}")
    try:
        with engine.connect() as connection:
            inspector = inspect(connection)
            columns = {
                table: {column["name"]: column for column in inspector.get_columns(table)}
                for table in ("users", "roles", "tasks", "sessions")
            }
            foreign_keys = {
                table: inspector.get_foreign_keys(table) for table in ("users", "roles", "tasks")
            }
            users = sa.Table("users", sa.MetaData(), autoload_with=connection)
            legacy = connection.execute(
                sa.select(
                    users.c.created_at,
                    users.c.updated_at,
                    users.c.created_by,
                    users.c.updated_by,
                    users.c.deleted_at,
                    users.c.deleted_by,
                ).where(users.c.id == "user-legacy")
            ).one()
    finally:
        engine.dispose()

    audit_columns = {"created_at", "updated_at", "created_by", "updated_by"}
    soft_delete_columns = {"deleted_at", "deleted_by"}
    for table in ("users", "roles", "tasks"):
        assert audit_columns | soft_delete_columns <= set(columns[table])
        for optional in ("created_by", "updated_by", "deleted_at", "deleted_by"):
            assert columns[table][optional]["nullable"] is True
        for required in ("created_at", "updated_at"):
            assert columns[table][required]["nullable"] is False

        actor_fks = {
            fk["constrained_columns"][0]: fk
            for fk in foreign_keys[table]
            if fk["constrained_columns"][0] in {"created_by", "updated_by", "deleted_by"}
        }
        assert set(actor_fks) == {"created_by", "updated_by", "deleted_by"}
        for fk in actor_fks.values():
            assert fk["referred_table"] == "users"
            assert fk["options"].get("ondelete") == "SET NULL"

    # Session keeps its purpose-built created_at/expires_at/revoked_at; it gains no
    # audit pair and no soft-delete columns.
    session_columns = set(columns["sessions"])
    session_forbidden = {
        "updated_at",
        "created_by",
        "updated_by",
        "deleted_at",
        "deleted_by",
    }
    assert not session_forbidden & session_columns

    # The legacy row gets updated_at backfilled from created_at and null actors.
    assert legacy.updated_at is not None
    assert ensure_utc(legacy.updated_at) == ensure_utc(legacy.created_at)
    assert legacy.created_by is None
    assert legacy.updated_by is None
    assert legacy.deleted_at is None
    assert legacy.deleted_by is None


def test_migration_creates_partial_unique_indexes(tmp_path: Path) -> None:
    db_path = tmp_path / "partial.db"
    config = _config(db_path)

    command.upgrade(config, "head")

    engine = create_engine(f"sqlite:///{db_path}")
    try:
        with engine.connect() as connection:
            users_sql = _index_sql(connection, "ix_users_email")
            roles_sql = _index_sql(connection, "ix_roles_title_lower")

        # A deleted row stops reserving the identifier while live duplicates still clash.
        with engine.begin() as connection:
            _insert_user(connection, "user-live", "shared@example.com")
            _insert_user(
                connection, "user-deleted", "shared@example.com", "2025-02-01 00:00:00.000000"
            )
            _insert_role(connection, "rol_live", "Editor")
            _insert_role(connection, "rol_deleted", "editor", "2025-02-01 00:00:00.000000")

        with pytest.raises(IntegrityError), engine.begin() as connection:
            _insert_user(connection, "user-dup", "shared@example.com")

        with pytest.raises(IntegrityError), engine.begin() as connection:
            _insert_role(connection, "rol_dup", "EDITOR")
    finally:
        engine.dispose()

    assert "unique" in users_sql.lower()
    assert "where" in users_sql.lower()
    assert "deleted_at is null" in users_sql.lower()
    assert "unique" in roles_sql.lower()
    assert "where" in roles_sql.lower()
    assert "deleted_at is null" in roles_sql.lower()


def test_migration_downgrade_drops_deleted_rows_before_restoring_uniqueness(
    tmp_path: Path,
) -> None:
    db_path = tmp_path / "reuse-downgrade.db"
    config = _config(db_path)

    command.upgrade(config, "head")

    # A Deleted row reusing an identifier is representable while soft-delete exists.
    engine = create_engine(f"sqlite:///{db_path}")
    try:
        with engine.begin() as connection:
            _insert_user(connection, "user-live", "shared@example.com")
            _insert_user(
                connection,
                "user-deleted",
                "shared@example.com",
                "2025-02-01 00:00:00.000000",
            )
            _insert_role(connection, "rol_live", "Editor")
            _insert_role(connection, "rol_deleted", "editor", "2025-02-01 00:00:00.000000")
    finally:
        engine.dispose()

    # Restoring global uniqueness is impossible unless Deleted rows go first.
    command.downgrade(config, SOFT_DELETE_PARENT)

    engine = create_engine(f"sqlite:///{db_path}")
    try:
        with engine.connect() as connection:
            user_ids = [row[0] for row in connection.execute(text("SELECT id FROM users")).all()]
            role_titles = [
                row[0]
                for row in connection.execute(
                    text("SELECT title FROM roles WHERE id NOT IN ('rol_admin', 'rol_member')")
                ).all()
            ]

        # Only the live rows survived the rollback.
        assert user_ids == ["user-live"]
        assert role_titles == ["Editor"]

        # Global uniqueness is enforced again for both email and case-insensitive title.
        with pytest.raises(IntegrityError), engine.begin() as connection:
            connection.execute(
                text(
                    "INSERT INTO users "
                    "(id, name, email, hashed_password, role_id, created_at) "
                    "VALUES ('user-dup', 'Dup', 'shared@example.com', 'hash', "
                    "'rol_member', '2025-01-01 00:00:00.000000')"
                )
            )

        with pytest.raises(IntegrityError), engine.begin() as connection:
            connection.execute(
                text(
                    "INSERT INTO roles "
                    "(id, title, description, status, created_at, updated_at) "
                    "VALUES ('rol_dup', 'EDITOR', NULL, 'active', "
                    "'2025-01-01 00:00:00.000000', '2025-01-01 00:00:00.000000')"
                )
            )
    finally:
        engine.dispose()


def test_migration_downgrade_restores_global_uniqueness_and_drops_columns(
    tmp_path: Path,
) -> None:
    db_path = tmp_path / "partial-downgrade.db"
    config = _config(db_path)

    command.upgrade(config, "head")
    command.downgrade(config, SOFT_DELETE_PARENT)

    engine = create_engine(f"sqlite:///{db_path}")
    try:
        with engine.connect() as connection:
            inspector = inspect(connection)
            added_columns = {"created_by", "updated_by", "deleted_at", "deleted_by"}
            for table in ("users", "roles", "tasks"):
                assert not added_columns & {
                    column["name"] for column in inspector.get_columns(table)
                }
            user_columns = {column["name"] for column in inspector.get_columns("users")}
            assert "updated_at" not in user_columns
            users_sql = _index_sql(connection, "ix_users_email")
            roles_sql = _index_sql(connection, "ix_roles_title_lower")

        # Global uniqueness is back: neither index is partial.
        assert "unique" in users_sql.lower()
        assert "where" not in users_sql.lower()
        assert "unique" in roles_sql.lower()
        assert "where" not in roles_sql.lower()
    finally:
        engine.dispose()
