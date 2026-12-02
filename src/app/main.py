"""FastAPI application entry point."""

from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from app.api.v1.router import api_router
from app.core.config import get_settings
from app.core.database import async_session_factory, engine
from app.core.errors import register_exception_handlers
from app.core.mailer import warn_if_password_reset_undeliverable
from app.core.seed import seed_admin, seed_system_roles

settings = get_settings()


@asynccontextmanager
async def lifespan(app: FastAPI) -> AsyncIterator[None]:
    """Run startup/shutdown tasks (seed System Roles and admin, dispose the engine)."""
    await seed_system_roles(async_session_factory)
    await seed_admin(async_session_factory, settings)
    warn_if_password_reset_undeliverable(settings)
    yield
    await engine.dispose()


def create_app() -> FastAPI:
    """Build the FastAPI application."""
    application = FastAPI(
        title=settings.app_name,
        version=settings.app_version,
        lifespan=lifespan,
    )
    register_exception_handlers(application)
    application.add_middleware(
        CORSMiddleware,
        allow_origins=settings.cors_origins,
        allow_credentials=True,
        allow_methods=["*"],
        allow_headers=["*"],
    )
    application.include_router(api_router, prefix=settings.api_v1_str)
    return application


app = create_app()
