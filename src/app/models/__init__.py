"""ORM models.

Import every model module here so Alembic autogenerate can discover them.
"""

from app.models import password_reset_token, role, session, task, user  # noqa: F401
