"""Administration of an institution. Every route requires the role ``admin``."""

from __future__ import annotations

from typing import Annotated, Any

from fastapi import APIRouter, Query, Response
from pydantic import ValidationError

from neuroptra import audit, clock
from neuroptra.api import bodies
from neuroptra.api.responses import download
from neuroptra.db import Session, lock_row
from neuroptra.deps import Administrator, DbSession, Member, OwnInvitation, Principal, RuntimeDep
from neuroptra.errors import conflict, not_found
from neuroptra.models import AuditEntry, Institution, Invitation
from neuroptra.runtime import Runtime
from neuroptra.schemas.accounts import (
    AuditEntryOut,
    AuditVerification,
    InstitutionOut,
    InstitutionSettings,
    InvitationIn,
    InvitationOut,
    MemberOut,
    MemberPatch,
    TransferIn,
    Transferred,
)
from neuroptra.schemas.common import Page
from neuroptra.services import institutions, journal
from neuroptra.services.exports import Download
from neuroptra.services.values import file_name

router = APIRouter(prefix="/institution", tags=["Institution"])

Limit = Annotated[int, Query(ge=1, le=500)]


def _institution(principal: Principal) -> Institution:
    institution = principal.user.institution
    assert institution is not None  # Administrator makes sure of it
    return institution


def _log(rt: Runtime, db: Session, principal: Principal, action: str, **detail: Any) -> None:
    institution = _institution(principal)
    rt.audit(
        db,
        action,
        user=principal.user,
        resource_type="institution",
        resource_id=institution.id,
        ip=principal.ip,
        detail=detail,
    )


@router.get("")
def read_institution(db: DbSession, principal: Administrator) -> InstitutionOut:
    return institutions.present(db, _institution(principal))


@router.patch("/settings")
def update_settings(
    body: dict[str, Any], rt: RuntimeDep, db: DbSession, principal: Administrator
) -> InstitutionOut:
    """Takes all settings or only some of them."""
    institution = lock_row(db, Institution, _institution(principal).id)
    assert institution is not None
    current = InstitutionSettings.model_validate(institution).model_dump()
    try:
        wanted = InstitutionSettings.model_validate(current | body)
    except ValidationError as exc:
        raise bodies.refusal(exc) from None
    if wanted.require_mfa and not institution.require_mfa and not principal.user.mfa_enabled:
        # A session that is told to set one up right after signing in is not asked for the password.
        # At a screen that was left alone, the rule would open that way to somebody else's phone.
        raise conflict(
            "mfa_not_enabled",
            "Set up your own second factor first, under Settings, Security. Then you can require one from "
            "every member.",
        )
    if changed := institutions.change_settings(db, institution, wanted.model_dump()):
        _log(rt, db, principal, "institution.settings_changed", **changed)
    return institutions.present(db, institution)


# ---------------------------------------------------------------------------------- members


@router.get("/members")
def list_members(db: DbSession, principal: Administrator) -> list[MemberOut]:
    members = institutions.members_of(db, _institution(principal).id)
    return institutions.present_members(db, members)


@router.patch("/members/{user_id}")
def update_member(
    body: MemberPatch, member: Member, rt: RuntimeDep, db: DbSession, principal: Administrator
) -> MemberOut:
    changed = institutions.change_member(rt, db, principal.user, member.id, body, principal.ip)
    return institutions.present_members(db, [changed])[0]


@router.post("/members/{user_id}/reset-mfa")
def reset_second_factor(member: Member, rt: RuntimeDep, db: DbSession, principal: Administrator) -> MemberOut:
    changed = institutions.reset_second_factor(rt, db, principal.user, member.id, principal.ip)
    return institutions.present_members(db, [changed])[0]


@router.post("/members/{user_id}/transfer-cases")
def transfer_cases(
    body: TransferIn, member: Member, rt: RuntimeDep, db: DbSession, principal: Administrator
) -> Transferred:
    count = institutions.transfer_cases(rt, db, principal.user, member, body.to_user_id, principal.ip)
    return Transferred(transferred=count)


# ------------------------------------------------------------------------------ invitations


@router.get("/invitations")
def list_invitations(db: DbSession, principal: Administrator) -> list[InvitationOut]:
    found = institutions.open_invitations(db, _institution(principal).id)
    return institutions.present_invitations(found)


@router.post("/invitations", status_code=201)
def invite(body: InvitationIn, rt: RuntimeDep, db: DbSession, principal: Administrator) -> InvitationOut:
    invitation = institutions.invite(rt, db, principal.user, body.email, body.role, principal.ip)
    return institutions.present_invitations([invitation])[0]


@router.delete("/invitations/{invitation_id}", status_code=204)
def revoke_invitation(
    invitation: OwnInvitation, rt: RuntimeDep, db: DbSession, principal: Administrator
) -> None:
    current = lock_row(db, Invitation, invitation.id)
    if current is None or not institutions.is_open(current):
        raise not_found("invitation")
    institutions.withdraw(current)
    _log(rt, db, principal, "institution.invitation_revoked", role=current.role)


# ------------------------------------------------------------------------------ audit trail


@router.get("/audit")
def read_audit(
    db: DbSession,
    principal: Administrator,
    action: Annotated[str | None, Query(max_length=60)] = None,
    user_id: Annotated[str | None, Query(max_length=64)] = None,
    before: Annotated[str | None, Query(max_length=64)] = None,
    limit: Limit = 100,
) -> Page[AuditEntryOut]:
    own = AuditEntry.chain == audit.chain_of(principal.user)
    return journal.page(db, own, action=action, user_id=user_id, before=before, limit=limit)


@router.get("/audit/verify")
def verify_audit(rt: RuntimeDep, principal: Administrator) -> AuditVerification:
    found = audit.verify(rt.db, rt.signing_keys, audit.chain_of(principal.user))
    return AuditVerification(ok=found.ok, checked=found.checked, first_broken_id=found.first_broken_id)


@router.get("/audit.csv")
def export_audit(rt: RuntimeDep, principal: Administrator) -> Response:
    with rt.db.write() as db:
        _log(rt, db, principal, "institution.audit_exported")
    name = file_name(_institution(principal).name, f"audit log {clock.utcnow():%Y-%m-%d}", extension="csv")
    return download(Download(name, journal.as_csv(rt.db, audit.chain_of(principal.user))))
