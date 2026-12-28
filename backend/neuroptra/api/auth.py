"""Registering, signing in and out (docs/API.md section 3)."""

from __future__ import annotations

import asyncio
import logging
import time
from collections.abc import AsyncIterator, Callable
from typing import Any

from fastapi import APIRouter, BackgroundTasks, Depends, Request, Response

from neuroptra.db import Session
from neuroptra.deps import (
    AnySession,
    DbSession,
    MaybePrincipal,
    RuntimeDep,
    client_ip,
    expired_cookie,
    session_cookie,
)
from neuroptra.errors import conflict
from neuroptra.runtime import Runtime
from neuroptra.schemas.accounts import (
    AuthState,
    CodeIn,
    EmailIn,
    InvitationInfo,
    LoginIn,
    RegisterIn,
    ResetPasswordIn,
    TokenIn,
)
from neuroptra.schemas.common import Message
from neuroptra.security.sessions import COOKIE
from neuroptra.services import accounts

log = logging.getLogger(__name__)
router = APIRouter(prefix="/auth", tags=["Signing in"])


async def _steady_duration(rt: RuntimeDep) -> AsyncIterator[None]:
    """Holds answers back until a fixed time has passed, whether or not an account exists."""
    started = time.monotonic()
    try:
        yield
    finally:
        rest = rt.settings.auth_floor_ms / 1000 - (time.monotonic() - started)
        if rest > 0:
            await asyncio.sleep(rest)


# Declared on the route, it is entered first and left last, after the transaction was committed
steady = Depends(_steady_duration, scope="function")


def _quietly(task: Callable[..., None], *arguments: Any) -> None:
    """Runs after the response was sent, when nobody is left to receive an error."""
    try:
        task(*arguments)
    except Exception:
        log.exception("%s failed after the response was sent", task.__name__)


@router.post("/register", status_code=201, dependencies=[steady])
def register(body: RegisterIn, request: Request, rt: RuntimeDep, db: DbSession) -> Message:
    ip = client_ip(request, rt)
    if body.invite_token is not None:
        return Message(message=accounts.accept_invitation(rt, db, body, ip))
    return Message(message=accounts.register(rt, db, body, ip))


@router.post("/verify-email", dependencies=[steady])
def verify_email(body: TokenIn, request: Request, rt: RuntimeDep, db: DbSession) -> Message:
    return Message(message=accounts.verify_address(rt, db, body.token, client_ip(request, rt)))


@router.post("/resend-verification", status_code=202, dependencies=[steady])
def resend_verification(body: EmailIn, rt: RuntimeDep, tasks: BackgroundTasks) -> Message:
    accounts.require_mail(rt)
    tasks.add_task(_quietly, accounts.resend_verification, rt, body.email)
    return Message(message=accounts.MAIL_ON_ITS_WAY)


def _end_previous(rt: Runtime, db: Session, request: Request) -> None:
    """Signing in replaces the session the browser had, instead of leaving it open."""
    if (token := request.cookies.get(COOKIE)) and (found := rt.sessions.find(db, token)):
        rt.sessions.end(db, found[0].id)


@router.post("/login", dependencies=[steady])
def login(body: LoginIn, request: Request, response: Response, rt: RuntimeDep, db: DbSession) -> AuthState:
    signed_in = accounts.sign_in(
        rt,
        db,
        body.email,
        body.password,
        ip=client_ip(request, rt),
        user_agent=request.headers.get("user-agent"),
    )
    _end_previous(rt, db, request)
    db.flush()
    response.headers.append("Set-Cookie", session_cookie(rt, signed_in.token))
    return accounts.auth_state(rt, signed_in.user, signed_in.session, signed_in.token)


@router.post("/mfa", dependencies=[steady])
def second_factor(
    body: CodeIn, response: Response, rt: RuntimeDep, db: DbSession, principal: AnySession
) -> AuthState:
    if principal.status != "mfa_required":
        raise conflict("no_code_needed", "This session does not wait for a code. Reload the page.")
    token = accounts.pass_second_factor(rt, db, principal.user, principal.session, body.code, principal.ip)
    response.headers.append("Set-Cookie", session_cookie(rt, token))
    return accounts.auth_state(rt, principal.user, principal.session, token)


@router.post("/logout", status_code=204)
def logout(rt: RuntimeDep, db: DbSession, principal: MaybePrincipal) -> Response:
    if principal is not None:
        rt.sessions.end(db, principal.session.id)
        rt.audit(
            db,
            "auth.logout",
            user=principal.user,
            resource_type="user",
            resource_id=principal.user.id,
            ip=principal.ip,
        )
    return Response(status_code=204, headers={"Set-Cookie": expired_cookie(rt)})


@router.get("/session")
def session(request: Request, response: Response, rt: RuntimeDep, principal: MaybePrincipal) -> AuthState:
    if principal is not None:
        return accounts.auth_state(rt, principal.user, principal.session, principal.token)
    if COOKIE in request.cookies:
        response.headers.append("Set-Cookie", expired_cookie(rt))
    return accounts.anonymous(rt)


@router.post("/forgot-password", status_code=202, dependencies=[steady])
def forgot_password(body: EmailIn, request: Request, rt: RuntimeDep, tasks: BackgroundTasks) -> Message:
    accounts.require_mail(rt)
    tasks.add_task(_quietly, accounts.request_reset, rt, body.email, client_ip(request, rt))
    return Message(message=accounts.RESET_ON_ITS_WAY)


@router.post("/reset-password", dependencies=[steady])
def reset_password(body: ResetPasswordIn, request: Request, rt: RuntimeDep, db: DbSession) -> Message:
    accounts.reset_password(rt, db, body.token, body.password, client_ip(request, rt))
    return Message(message="Your password was changed. Sign in with the new one.")


@router.get("/invitations/{token}", dependencies=[steady])
def invitation(token: str, db: DbSession) -> InvitationInfo:
    found = accounts.find_invitation(db, token)
    return InvitationInfo(
        email=found.email,
        institution_name=found.institution.name,
        role=found.role,  # type: ignore[arg-type]
        expires_at=found.expires_at,
        archived_retention_days=found.institution.archived_retention_days,
    )
