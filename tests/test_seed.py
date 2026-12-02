"""First-admin seed tests.

The seed is an operator action with no HTTP seam, so it is exercised at its
function boundary against a real per-test SQLite database (no mocks).
"""

from pathlib import Path
from typing import Any

from argon2 import PasswordHasher
from pytest import MonkeyPatch
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import (
    AsyncEngine,
    AsyncSession,
    async_sessionmaker,
    create_async_engine,
)

import app.models as _models  # noqa: F401  # ensure models register with Base.metadata
from app.core.config import Settings
from app.core.database import Base
from app.core.seed import seed_admin, seed_system_roles
from app.core.time import utcnow
from app.models.role import ADMIN_ROLE_ID, MEMBER_ROLE_ID, Role
from app.models.user import User


def _settings(**overrides: Any) -> Settings:
    """Build Settings without reading a ``.env`` file."""
    return Settings(_env_file=None, **overrides)  # type: ignore[call-arg]


async def _build_db(
    tmp_path: Path, name: str
) -> tuple[async_sessionmaker[AsyncSession], AsyncEngine]:
    engine = create_async_engine(f"sqlite+aiosqlite:///{tmp_path / name}")
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    factory = async_sessionmaker(engine, expire_on_commit=False)
    # Production seeds the System Roles before the first Administrator.
    await seed_system_roles(factory)
    return factory, engine


async def test_seed_creates_admin_from_env(tmp_path: Path) -> None:
    factory, engine = await _build_db(tmp_path, "seed.db")
    settings = _settings(
        admin_name="Root Admin",
        admin_email="  ADMIN@Example.com ",
        admin_password="admin-password-123",
    )

    await seed_admin(factory, settings)

    async with factory() as db:
        user = await db.scalar(select(User).where(User.email == "admin@example.com"))

    assert user is not None
    assert user.name == "Root Admin"
    assert user.email == "admin@example.com"
    assert [role.id for role in user.roles] == [ADMIN_ROLE_ID]
    assert user.hashed_password is not None
    PasswordHasher().verify(user.hashed_password, "admin-password-123")  # raises on mismatch

    await engine.dispose()


async def test_seed_system_roles_is_idempotent(tmp_path: Path) -> None:
    factory, engine = await _build_db(tmp_path, "seed.db")

    await seed_system_roles(factory)
    await seed_system_roles(factory)

    async with factory() as db:
        roles = list((await db.scalars(select(Role).order_by(Role.id))).all())

    assert [role.id for role in roles] == [ADMIN_ROLE_ID, MEMBER_ROLE_ID]
    assert [role.title for role in roles] == ["Administrator", "Member"]
    assert {role.status for role in roles} == {"active"}

    await engine.dispose()


async def test_seed_is_idempotent(tmp_path: Path) -> None:
    factory, engine = await _build_db(tmp_path, "seed.db")
    settings = _settings(
        admin_email="admin@example.com",
        admin_password="admin-password-123",
    )

    await seed_admin(factory, settings)
    await seed_admin(factory, settings)

    async with factory() as db:
        count = await db.scalar(select(func.count()).select_from(User))

    assert count == 1

    await engine.dispose()


async def test_seed_noops_when_admin_env_is_unset(tmp_path: Path, monkeypatch: MonkeyPatch) -> None:
    factory, engine = await _build_db(tmp_path, "seed.db")
    for name in ("ADMIN_EMAIL", "admin_email", "ADMIN_PASSWORD", "admin_password"):
        monkeypatch.delenv(name, raising=False)

    await seed_admin(factory, _settings())

    async with factory() as db:
        count = await db.scalar(select(func.count()).select_from(User))

    assert count == 0

    await engine.dispose()


async def test_seed_recreates_a_deleted_admin(tmp_path: Path) -> None:
    factory, engine = await _build_db(tmp_path, "seed.db")
    settings = _settings(
        admin_email="admin@example.com",
        admin_password="admin-password-123",
    )
    await seed_admin(factory, settings)

    async with factory() as db:
        original = await db.scalar(select(User).where(User.email == "admin@example.com"))
        assert original is not None
        original.deleted_at = utcnow()
        await db.commit()
        original_id = original.id

    await seed_admin(factory, settings)

    async with factory() as db:
        live_admin = await db.scalar(
            select(User).where(User.email == "admin@example.com", User.deleted_at.is_(None))
        )
        total = await db.scalar(select(func.count()).select_from(User))

    assert live_admin is not None
    assert live_admin.id != original_id
    assert [role.id for role in live_admin.roles] == [ADMIN_ROLE_ID]
    assert live_admin.created_by is None
    assert live_admin.updated_by is None
    assert total == 2

    await engine.dispose()
