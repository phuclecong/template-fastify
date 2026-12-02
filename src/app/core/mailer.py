"""Password-reset mail delivery.

This template ships a mailer seam rather than an inbox: development logs the
reset link, production uses SMTP when configured, and an unconfigured
production instance discards the message instead of writing the token to logs.
"""

from __future__ import annotations

import logging
from email.message import EmailMessage
from typing import Protocol
from urllib.parse import quote

import aiosmtplib

from app.core.config import Settings, get_settings

logger = logging.getLogger(__name__)


class Mailer(Protocol):
    """Delivers a Reset token to the account's email address."""

    async def send_password_reset(
        self, *, to: str, reset_link: str, expires_in_minutes: int
    ) -> None:
        """Deliver the reset link to ``to``."""


class ConsoleMailer:
    """Development delivery: emit the reset link to the server log."""

    async def send_password_reset(
        self, *, to: str, reset_link: str, expires_in_minutes: int
    ) -> None:
        logger.warning("Password reset link (console delivery): %s", reset_link)


class NullMailer:
    """Production fallback when SMTP is unconfigured; discards the message."""

    async def send_password_reset(
        self, *, to: str, reset_link: str, expires_in_minutes: int
    ) -> None:
        return


class SmtpMailer:
    """Deliver the reset link over SMTP."""

    def __init__(self, settings: Settings) -> None:
        host = settings.smtp_host
        if host is None:
            raise ValueError("SMTP_HOST is required for SmtpMailer.")
        if settings.smtp_starttls and settings.smtp_use_tls:
            raise ValueError("SMTP_STARTTLS and SMTP_USE_TLS are mutually exclusive.")
        self._host = host
        self._port = settings.smtp_port
        self._username = settings.smtp_username
        self._password = settings.smtp_password
        self._starttls = settings.smtp_starttls
        self._use_tls = settings.smtp_use_tls
        self._mail_from = settings.mail_from

    async def send_password_reset(
        self, *, to: str, reset_link: str, expires_in_minutes: int
    ) -> None:
        message = EmailMessage()
        message["From"] = self._mail_from
        message["To"] = to
        message["Subject"] = "Reset your password"
        message.set_content(
            "Use this link to set a new password:\n\n"
            f"{reset_link}\n\n"
            f"The link expires in {expires_in_minutes} minutes. "
            "If you did not request it, you can ignore this email."
        )
        await aiosmtplib.send(
            message,
            hostname=self._host,
            port=self._port,
            username=self._username,
            password=self._password,
            start_tls=self._starttls,
            use_tls=self._use_tls,
        )


def build_password_reset_link(token: str) -> str:
    """Build the frontend reset URL carrying the opaque token."""
    base = get_settings().frontend_base_url.rstrip("/")
    return f"{base}/reset-password?token={quote(token, safe='')}"


def get_mailer() -> Mailer:
    """Select the mail transport for the current settings."""
    settings = get_settings()
    if settings.smtp_host:
        return SmtpMailer(settings)
    if settings.environment == "production":
        return NullMailer()
    return ConsoleMailer()


def warn_if_password_reset_undeliverable(settings: Settings) -> None:
    """Warn at startup when production has no mail transport."""
    if settings.environment == "production" and not settings.smtp_host:
        logger.warning(
            "SMTP_HOST is not set; password reset emails will be discarded in production."
        )
