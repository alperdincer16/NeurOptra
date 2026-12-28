"""A person's own account."""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Response
from sqlalchemy import select

from neuroptra.api import bodies
from neuroptra.db import lock_row
from neuroptra.deps import AnySession, DbSession, OwnSession, RuntimeDep, SignedIn, session_cookie
from neuroptra.errors import conflict
from neuroptra.models import Case, User
from neuroptra.schemas.accounts import (
    AccountPatch,
    CaseStorage,
    CodeIn,
    MfaConfirmed,
    MfaDisableIn,
    MfaSetup,
    MfaSetupIn,
    PasswordChange,
    RecoveryCodes,
    SessionOut,
    StorageUsage,
    UserOut,
)
from neuroptra.schemas.common import Message, checked_json
from neuroptra.security.totp import qr_svg
from neuroptra.services import accounts, cases

router = APIRouter(prefix="/account", tags=["Account"])

_PREFERENCES_BYTES = 64 * 1024


@router.get("")
def read_account(principal: SignedIn) -> UserOut:
    return accounts.present(principal.user)


@router.patch("")
def update_account(body: AccountPatch, rt: RuntimeDep, db: DbSession, principal: SignedIn) -> UserOut:
    values = bodies.sent(body, required=("full_name",))
    user = principal.user
    changed = [name for name, value in values.items() if getattr(user, name) != (value or None)]
    for name in changed:
        setattr(user, name, values[name] or None)
    if changed:
        rt.audit(
            db,
            "account.updated",
            user=user,
            resource_type="user",
            resource_id=user.id,
            ip=principal.ip,
            detail={"fields": sorted(changed)},
        )
    return accounts.present(user)


@router.post("/password")
def change_password(body: PasswordChange, rt: RuntimeDep, db: DbSession, principal: SignedIn) -> Message:
    accounts.change_password(
        rt,
        db,
        principal.user,
        principal.session,
        body.current_password,
        body.new_password,
        principal.ip,
    )
    return Message(message="Your password was changed. You were signed out everywhere else.")


# ---------------------------------------------------------------------------- second factor


@router.post("/mfa/setup")
def begin_mfa(
    rt: RuntimeDep, db: DbSession, principal: AnySession, body: MfaSetupIn | None = None
) -> MfaSetup:
    """Also open to sessions that cannot do anything else until this is done."""
    if principal.status == "mfa_required":
        raise conflict("mfa_already_enabled", "Two-factor authentication is on. Enter a code to continue.")
    password = body.password if body is not None else None
    secret, address = accounts.begin_mfa(rt, db, principal.user, principal.session, password, principal.ip)
    return MfaSetup(secret=secret, otpauth_uri=address, qr_svg=qr_svg(address))


@router.post("/mfa/confirm")
def confirm_mfa(
    body: CodeIn, response: Response, rt: RuntimeDep, db: DbSession, principal: AnySession
) -> MfaConfirmed:
    user, session = principal.user, principal.session
    codes, token = accounts.confirm_mfa(rt, db, user, session, body.code, principal.ip)
    response.headers.append("Set-Cookie", session_cookie(rt, token))
    return MfaConfirmed(recovery_codes=codes, auth=accounts.auth_state(rt, user, session, token))


@router.post("/mfa/disable")
def disable_mfa(body: MfaDisableIn, rt: RuntimeDep, db: DbSession, principal: SignedIn) -> Message:
    accounts.disable_mfa(rt, db, principal.user, body.password, body.code, principal.ip)
    return Message(message="Two-factor authentication is off. Your password alone is enough to sign in.")


@router.post("/mfa/recovery-codes")
def replace_recovery_codes(body: CodeIn, rt: RuntimeDep, db: DbSession, principal: SignedIn) -> RecoveryCodes:
    codes = accounts.replace_recovery_codes(rt, db, principal.user, body.code, principal.ip)
    return RecoveryCodes(recovery_codes=codes)


# --------------------------------------------------------------------------------- sessions


@router.get("/sessions")
def list_sessions(rt: RuntimeDep, db: DbSession, principal: SignedIn) -> list[SessionOut]:
    return [
        SessionOut(
            id=session.id,
            created_at=session.created_at,
            last_seen=session.last_seen,
            ip=session.ip,
            user_agent=session.user_agent,
            current=session.id == principal.session.id,
        )
        for session in rt.sessions.list_active(db, principal.user)
    ]


def _log_revocation(rt: RuntimeDep, db: DbSession, principal: SignedIn, count: int) -> None:
    rt.audit(
        db,
        "auth.session_revoked",
        user=principal.user,
        resource_type="user",
        resource_id=principal.user.id,
        ip=principal.ip,
        detail={"sessions_ended": count},
    )


@router.delete("/sessions/{session_id}", status_code=204)
def revoke_session(session: OwnSession, rt: RuntimeDep, db: DbSession, principal: SignedIn) -> None:
    rt.sessions.end(db, session.id)
    _log_revocation(rt, db, principal, 1)


@router.delete("/sessions", status_code=204)
def revoke_other_sessions(rt: RuntimeDep, db: DbSession, principal: SignedIn) -> None:
    if count := rt.sessions.end_all(db, principal.user.id, keep=principal.session.id):
        _log_revocation(rt, db, principal, count)


# -------------------------------------------------------------------- preferences and storage


@router.get("/preferences")
def read_preferences(principal: SignedIn) -> dict[str, Any]:
    return principal.user.preferences


@router.put("/preferences")
def save_preferences(body: dict[str, Any], db: DbSession, principal: SignedIn) -> dict[str, Any]:
    preferences: dict[str, Any] = checked_json(body, limit=_PREFERENCES_BYTES, what="preferences")
    user = lock_row(db, User, principal.user.id)
    assert user is not None
    user.preferences = preferences
    return preferences


@router.get("/storage")
def read_storage(rt: RuntimeDep, db: DbSession, principal: SignedIn) -> StorageUsage:
    owned = db.execute(
        select(Case.id, Case.name).where(Case.owner_id == principal.user.id, Case.deleted_at.is_(None))
    ).all()
    sizes = cases.storage_by_case(db, [row[0] for row in owned])
    usage = [CaseStorage(case_id=row[0], name=row[1], bytes=sizes.get(row[0], 0)) for row in owned]
    return StorageUsage(
        used_bytes=cases.used_bytes(db, principal.user.id),
        quota_bytes=rt.settings.storage_quota_bytes,
        by_case=sorted(usage, key=lambda entry: -entry.bytes),
    )
