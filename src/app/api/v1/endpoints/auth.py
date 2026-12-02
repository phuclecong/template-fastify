"""Authentication endpoints: register, login, refresh, logout, password reset."""

from __future__ import annotations

import logging
from datetime import timedelta
from typing import Annotated, Any, cast

from fastapi import APIRouter, BackgroundTasks, Depends, Request, Response
from pydantic import EmailStr, TypeAdapter, ValidationError
from sqlalchemy import delete, or_, select, update
from sqlalchemy.engine import CursorResult
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.v1.dependencies import (
    enforce_rate_limit,
    get_current_session_id,
    get_current_user,
)
from app.core.audit import get_live, live, stamp_creation, touch
from app.core.config import get_settings
from app.core.database import get_db
from app.core.errors import ErrorCode, ProblemDetailError
from app.core.google import (
    GoogleTokenVerifier,
    InvalidGoogleTokenError,
    get_google_verifier,
)
from app.core.mailer import Mailer, build_password_reset_link, get_mailer
from app.core.security import (
    MIN_PASSWORD_LENGTH,
    create_access_token,
    generate_refresh_token,
    generate_reset_token,
    hash_password,
    hash_refresh_token,
    hash_reset_token,
    verify_password,
)
from app.core.time import ensure_utc, utcnow
from app.models.password_reset_token import PasswordResetToken
from app.models.role import MEMBER_ROLE_ID, Role
from app.models.session import Session
from app.models.user import User, normalize_email
from app.schemas.auth import (
    AuthResponse,
    ForgotPasswordRequest,
    GoogleLoginRequest,
    LoginRequest,
    RefreshRequest,
    RefreshResponse,
    RegisterRequest,
    ResetPasswordRequest,
)
from app.schemas.user import User as UserOut

router = APIRouter(prefix="/auth", tags=["auth"])

logger = logging.getLogger(__name__)
_email_adapter = TypeAdapter(EmailStr)

_DUPLICATE_EMAIL_DETAIL = "A user with this email already exists."
_INVALID_CREDENTIALS_DETAIL = "Invalid email or password."
_INVALID_REFRESH_TOKEN_DETAIL = "Invalid refresh token."
_REFRESH_REUSE_DETAIL = "Refresh token reuse detected; session revoked."
_INVALID_RESET_TOKEN_DETAIL = "This reset link is invalid or has expired."
_INVALID_EMAIL_DETAIL = "A valid email address is required."
_BLANK_PASSWORD_DETAIL = "A new password is required."
_GOOGLE_ID_TOKEN_REQUIRED_DETAIL = "idToken is required."
_INVALID_GOOGLE_TOKEN_DETAIL = "The Google ID token is invalid or has expired."
_GOOGLE_EMAIL_TAKEN_DETAIL = (
    "An account with this email already exists. Sign in with your password instead."
)
_MALFORMED_BODY_DETAIL = "The request body must be a JSON object."


def _normalized_email_or_400(raw: str) -> str:
    """Validate a submitted email and return its canonical (lowercase) form."""
    try:
        validated = _email_adapter.validate_python(raw.strip())
    except ValidationError:
        raise ProblemDetailError(400, ErrorCode.VALIDATION_ERROR, _INVALID_EMAIL_DETAIL) from None
    return normalize_email(str(validated))


async def _json_object(request: Request) -> dict[str, Any]:
    """Parse the JSON body as an object; anything else is ``invalid_request``."""
    try:
        body = await request.json()
    except ValueError:
        raise ProblemDetailError(400, ErrorCode.INVALID_REQUEST, _MALFORMED_BODY_DETAIL) from None
    if not isinstance(body, dict):
        raise ProblemDetailError(400, ErrorCode.INVALID_REQUEST, _MALFORMED_BODY_DETAIL)
    return body


async def _deliver_reset_email(
    mailer: Mailer, *, to: str, reset_link: str, expires_in_minutes: int
) -> None:
    """Send the reset link, swallowing transport failures to keep the 202 uniform."""
    try:
        await mailer.send_password_reset(
            to=to, reset_link=reset_link, expires_in_minutes=expires_in_minutes
        )
    except Exception:
        # Never log the address or the token; the stack trace is enough to act on.
        logger.exception("Password reset email delivery failed.")


async def _issue_session_tokens(db: AsyncSession, user: User) -> AuthResponse:
    """Create a session for ``user`` and return its tokens plus the user."""
    refresh_token = generate_refresh_token()
    session = Session(
        user_id=user.id,
        refresh_token_hash=hash_refresh_token(refresh_token),
        expires_at=utcnow() + timedelta(days=get_settings().refresh_token_expire_days),
    )
    db.add(session)
    await db.flush()

    access_token = create_access_token(
        sub=user.id, session_id=session.id, password_version=user.password_version
    )

    return AuthResponse(
        accessToken=access_token,
        refreshToken=refresh_token,
        user=UserOut.model_validate(user),
    )


@router.post("/register", status_code=201, response_model=AuthResponse, operation_id="register")
async def register(
    payload: RegisterRequest,
    db: Annotated[AsyncSession, Depends(get_db)],
    _rate_limit: Annotated[None, Depends(enforce_rate_limit)],
) -> AuthResponse:
    """Create a user holding ``rol_member`` and start a session."""
    email = normalize_email(payload.email)

    existing = await db.scalar(select(User).where(User.email == email, live(User)))
    if existing is not None:
        raise ProblemDetailError(409, ErrorCode.CONFLICT, _DUPLICATE_EMAIL_DETAIL)

    member_role = await get_live(db, Role, MEMBER_ROLE_ID)
    if member_role is None:
        raise ProblemDetailError(
            500,
            ErrorCode.INTERNAL_ERROR,
            "The Member System Role is not seeded.",
        )

    user = User(
        name=payload.name,
        email=email,
        hashed_password=hash_password(payload.password),
        roles=[member_role],
    )
    db.add(user)
    try:
        await db.flush()
    except IntegrityError:
        # Backstop for the unique-email constraint under concurrent registration.
        raise ProblemDetailError(409, ErrorCode.CONFLICT, _DUPLICATE_EMAIL_DETAIL) from None

    # The id is assigned at flush; a self-registered User is its own Audit actor.
    stamp_creation(user, user.id)
    return await _issue_session_tokens(db, user)


@router.post("/login", response_model=AuthResponse, operation_id="login")
async def login(
    payload: LoginRequest,
    db: Annotated[AsyncSession, Depends(get_db)],
    _rate_limit: Annotated[None, Depends(enforce_rate_limit)],
) -> AuthResponse:
    """Start a session for a user with valid email + password."""
    email = normalize_email(payload.email)

    user = await db.scalar(select(User).where(User.email == email, live(User)))
    # A Google-only User has no stored password, so no supplied value can match.
    # The generic error keeps the account's sign-in method undisclosed.
    if (
        user is None
        or user.hashed_password is None
        or not verify_password(payload.password, user.hashed_password)
    ):
        raise ProblemDetailError(401, ErrorCode.INVALID_CREDENTIALS, _INVALID_CREDENTIALS_DETAIL)

    return await _issue_session_tokens(db, user)


@router.post(
    "/google",
    response_model=AuthResponse,
    operation_id="googleLogin",
    openapi_extra={
        "requestBody": {
            "required": True,
            "content": {"application/json": {"schema": GoogleLoginRequest.model_json_schema()}},
        }
    },
)
async def google_login(
    request: Request,
    db: Annotated[AsyncSession, Depends(get_db)],
    _rate_limit: Annotated[None, Depends(enforce_rate_limit)],
    verifier: Annotated[GoogleTokenVerifier, Depends(get_google_verifier)],
) -> AuthResponse:
    """Exchange a verified Google ID token for a session.

    A returning identity is matched by its Google subject, so a name edited in the
    Profile and an Administrator-assigned Role survive later sign-ins. A first
    sign-in provisions a passwordless Member. When no subject matches but the
    verified email belongs to a live User, the request is refused with
    ``email_taken``: password accounts are never auto-linked.
    """
    body = await _json_object(request)
    id_token = body.get("idToken")
    if not isinstance(id_token, str) or not id_token.strip():
        raise ProblemDetailError(400, ErrorCode.INVALID_REQUEST, _GOOGLE_ID_TOKEN_REQUIRED_DETAIL)

    try:
        identity = await verifier.verify(id_token)
    except InvalidGoogleTokenError:
        raise ProblemDetailError(
            401, ErrorCode.INVALID_GOOGLE_TOKEN, _INVALID_GOOGLE_TOKEN_DETAIL
        ) from None

    user = await db.scalar(select(User).where(User.google_sub == identity.subject, live(User)))
    if user is not None:
        return await _issue_session_tokens(db, user)

    email = normalize_email(identity.email)
    email_owner = await db.scalar(select(User).where(User.email == email, live(User)))
    if email_owner is not None:
        raise ProblemDetailError(409, ErrorCode.EMAIL_TAKEN, _GOOGLE_EMAIL_TAKEN_DETAIL)

    member_role = await get_live(db, Role, MEMBER_ROLE_ID)
    if member_role is None:
        raise ProblemDetailError(
            500,
            ErrorCode.INTERNAL_ERROR,
            "The Member System Role is not seeded.",
        )

    new_user = User(
        name=identity.name,
        email=email,
        hashed_password=None,
        google_sub=identity.subject,
        roles=[member_role],
    )
    db.add(new_user)
    try:
        await db.flush()
    except IntegrityError:
        # A concurrent first sign-in may have won the unique subject/email race.
        # Re-read by subject and reuse it; otherwise the email is already owned.
        await db.rollback()
        existing = await db.scalar(
            select(User).where(User.google_sub == identity.subject, live(User))
        )
        if existing is None:
            raise ProblemDetailError(
                409, ErrorCode.EMAIL_TAKEN, _GOOGLE_EMAIL_TAKEN_DETAIL
            ) from None
        return await _issue_session_tokens(db, existing)

    # Provisioning is the User's own first act, mirroring self-registration.
    stamp_creation(new_user, new_user.id)
    return await _issue_session_tokens(db, new_user)


@router.post("/refresh", response_model=RefreshResponse, operation_id="refresh")
async def refresh(
    payload: RefreshRequest,
    db: Annotated[AsyncSession, Depends(get_db)],
    _rate_limit: Annotated[None, Depends(enforce_rate_limit)],
) -> RefreshResponse:
    """Rotate a refresh token; presenting a stale (already-rotated) one revokes the session."""
    presented_hash = hash_refresh_token(payload.refreshToken)

    session = await db.scalar(
        select(Session).where(
            or_(
                Session.refresh_token_hash == presented_hash,
                Session.previous_refresh_token_hash == presented_hash,
            )
        )
    )
    if session is None:
        raise ProblemDetailError(401, ErrorCode.UNAUTHORIZED, _INVALID_REFRESH_TOKEN_DETAIL)

    now = utcnow()
    if session.revoked_at is not None or ensure_utc(session.expires_at) <= now:
        raise ProblemDetailError(401, ErrorCode.UNAUTHORIZED, _INVALID_REFRESH_TOKEN_DETAIL)

    if session.previous_refresh_token_hash == presented_hash:
        # Reuse of an already-rotated token: revoke the whole session. Commit before
        # raising so the revocation survives get_db's rollback-on-error.
        session.revoked_at = now
        await db.commit()
        raise ProblemDetailError(401, ErrorCode.UNAUTHORIZED, _REFRESH_REUSE_DETAIL)

    new_refresh_token = generate_refresh_token()
    session.previous_refresh_token_hash = session.refresh_token_hash
    session.refresh_token_hash = hash_refresh_token(new_refresh_token)
    session.expires_at = now + timedelta(days=get_settings().refresh_token_expire_days)

    user = await get_live(db, User, session.user_id)
    if user is None:
        raise ProblemDetailError(401, ErrorCode.UNAUTHORIZED, _INVALID_REFRESH_TOKEN_DETAIL)

    access_token = create_access_token(
        sub=session.user_id, session_id=session.id, password_version=user.password_version
    )

    return RefreshResponse(
        accessToken=access_token,
        refreshToken=new_refresh_token,
        user=UserOut.model_validate(user),
    )


@router.post(
    "/forgot-password",
    status_code=202,
    response_class=Response,
    operation_id="forgotPassword",
)
async def forgot_password(
    payload: ForgotPasswordRequest,
    background_tasks: BackgroundTasks,
    db: Annotated[AsyncSession, Depends(get_db)],
    _rate_limit: Annotated[None, Depends(enforce_rate_limit)],
    mailer: Annotated[Mailer, Depends(get_mailer)],
) -> Response:
    """Record a Reset token and email it, answering 202 for every well-formed address.

    Live, unknown, and Deleted accounts are indistinguishable: only a live User
    creates a token and receives an email.
    """
    email = _normalized_email_or_400(payload.email)

    user = await db.scalar(select(User).where(User.email == email, live(User)))
    if user is not None:
        settings = get_settings()
        token = generate_reset_token()
        now = utcnow()

        # Only the newest request may be redeemed.
        await db.execute(delete(PasswordResetToken).where(PasswordResetToken.user_id == user.id))
        db.add(
            PasswordResetToken(
                user_id=user.id,
                token_hash=hash_reset_token(token),
                created_at=now,
                expires_at=now + timedelta(minutes=settings.password_reset_token_expire_minutes),
            )
        )
        # Commit before delivery so a fast click cannot outrun the token row.
        await db.commit()

        background_tasks.add_task(
            _deliver_reset_email,
            mailer,
            to=user.email,
            reset_link=build_password_reset_link(token),
            expires_in_minutes=settings.password_reset_token_expire_minutes,
        )

    return Response(status_code=202)


@router.post(
    "/reset-password",
    status_code=204,
    response_class=Response,
    operation_id="resetPassword",
)
async def reset_password(
    payload: ResetPasswordRequest,
    db: Annotated[AsyncSession, Depends(get_db)],
    _rate_limit: Annotated[None, Depends(enforce_rate_limit)],
) -> Response:
    """Set a new password from a valid Reset token and consume it."""
    new_password = payload.newPassword
    if not new_password.strip():
        raise ProblemDetailError(400, ErrorCode.VALIDATION_ERROR, _BLANK_PASSWORD_DETAIL)
    if len(new_password) < MIN_PASSWORD_LENGTH:
        raise ProblemDetailError(
            400,
            ErrorCode.VALIDATION_ERROR,
            f"Password must be at least {MIN_PASSWORD_LENGTH} characters.",
        )

    now = utcnow()
    record = await db.scalar(
        select(PasswordResetToken).where(
            PasswordResetToken.token_hash == hash_reset_token(payload.token)
        )
    )
    if record is None or record.used_at is not None or ensure_utc(record.expires_at) <= now:
        raise ProblemDetailError(400, ErrorCode.INVALID_TOKEN, _INVALID_RESET_TOKEN_DETAIL)

    user = await get_live(db, User, record.user_id)
    if user is None:
        raise ProblemDetailError(400, ErrorCode.INVALID_TOKEN, _INVALID_RESET_TOKEN_DETAIL)

    # Consume atomically so two concurrent redemptions cannot both succeed.
    consumed = cast(
        CursorResult[Any],
        await db.execute(
            update(PasswordResetToken)
            .where(
                PasswordResetToken.id == record.id,
                PasswordResetToken.used_at.is_(None),
            )
            .values(used_at=now)
        ),
    )
    if consumed.rowcount != 1:
        raise ProblemDetailError(400, ErrorCode.INVALID_TOKEN, _INVALID_RESET_TOKEN_DETAIL)

    user.hashed_password = hash_password(new_password)
    user.password_version = (user.password_version or 0) + 1
    touch(user, user.id)

    # Every session issued before the reset stops working, including refresh.
    await db.execute(
        update(Session)
        .where(Session.user_id == user.id, Session.revoked_at.is_(None))
        .values(revoked_at=now)
    )

    return Response(status_code=204)


@router.post("/logout", status_code=204, operation_id="logout")
async def logout(
    session_id: Annotated[str, Depends(get_current_session_id)],
    _current_user: Annotated[User, Depends(get_current_user)],
    db: Annotated[AsyncSession, Depends(get_db)],
) -> Response:
    """Revoke the session identified by the access token (idempotent)."""
    session = await db.get(Session, session_id)
    if session is not None and session.revoked_at is None:
        session.revoked_at = utcnow()
    return Response(status_code=204)
