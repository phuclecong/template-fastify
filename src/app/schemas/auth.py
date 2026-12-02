"""Authentication request/response schemas."""

from __future__ import annotations

from pydantic import BaseModel, EmailStr, Field

from app.core.security import MIN_PASSWORD_LENGTH
from app.schemas.user import User


class RegisterRequest(BaseModel):
    """Body of POST /auth/register."""

    name: str = Field(min_length=1, max_length=255)
    email: EmailStr
    password: str = Field(min_length=MIN_PASSWORD_LENGTH)


class LoginRequest(BaseModel):
    """Body of POST /auth/login."""

    email: EmailStr
    password: str


class GoogleLoginRequest(BaseModel):
    """Body of POST /auth/google."""

    idToken: str


class PasswordUpdateRequest(BaseModel):
    """Body of PUT /password."""

    currentPassword: str
    newPassword: str = Field(min_length=MIN_PASSWORD_LENGTH)


class ForgotPasswordRequest(BaseModel):
    """Body of POST /auth/forgot-password.

    ``email`` stays a plain string so a malformed address is a contract 400
    rather than a schema 422; the endpoint validates it. The extra keeps the
    generated schema's ``format: email`` that ``EmailStr`` would have produced.
    """

    email: str = Field(json_schema_extra={"format": "email"})


class ResetPasswordRequest(BaseModel):
    """Body of POST /auth/reset-password."""

    token: str
    newPassword: str


class RefreshRequest(BaseModel):
    """Body of POST /auth/refresh."""

    refreshToken: str


class AuthResponse(BaseModel):
    """Access + refresh tokens, plus the authenticated user."""

    accessToken: str
    refreshToken: str
    user: User


class RefreshResponse(BaseModel):
    """A rotated access + refresh token pair, plus the current user."""

    accessToken: str
    refreshToken: str
    user: User
