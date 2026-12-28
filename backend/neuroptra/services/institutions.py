"""What the administrators of an institution manage: policy, members, invitations and cases."""

from __future__ import annotations

from collections.abc import Iterable, Sequence
from datetime import timedelta
from typing import Any

from sqlalchemy import delete, func, select, update

from neuroptra import clock
from neuroptra.db import Session, lock_row, new_id
from neuroptra.errors import conflict, invalid
from neuroptra.models import Blob, Case, Institution, Invitation, Share, User
from neuroptra.runtime import Runtime
from neuroptra.schemas.accounts import (
    InstitutionOut,
    InstitutionSettings,
    InvitationOut,
    MemberOut,
    MemberPatch,
)
from neuroptra.security.tokens import hash_token, new_token
from neuroptra.services import accounts

SETTINGS = tuple(InstitutionSettings.model_fields)


# --------------------------------------------------------------------------------- responses


def present(db: Session, institution: Institution) -> InstitutionOut:
    members = select(User.id).where(User.institution_id == institution.id)
    cases = select(Case.id).where(Case.owner_id.in_(members), Case.deleted_at.is_(None))
    storage = select(func.sum(Blob.stored_size)).where(Blob.case_id.in_(cases))
    return InstitutionOut(
        id=institution.id,
        name=institution.name,
        created_at=institution.created_at,
        member_count=db.scalar(select(func.count()).select_from(members.subquery())) or 0,
        case_count=db.scalar(select(func.count()).select_from(cases.subquery())) or 0,
        storage_bytes=int(db.scalar(storage) or 0),
        settings=InstitutionSettings.model_validate(institution),
    )


def members_of(db: Session, institution_id: str) -> list[User]:
    query = select(User).where(User.institution_id == institution_id)
    return list(db.scalars(query.order_by(func.lower(User.full_name), User.id)))


def present_members(db: Session, members: Sequence[User]) -> list[MemberOut]:
    ids = [member.id for member in members]
    owned = select(Case.owner_id, func.count()).where(Case.owner_id.in_(ids), Case.deleted_at.is_(None))
    counts: dict[str, int] = {row[0]: row[1] for row in db.execute(owned.group_by(Case.owner_id))}
    return [
        MemberOut(
            **accounts.present(member).model_dump(),
            disabled=member.disabled_at is not None,
            last_login_at=member.last_login_at,
            case_count=counts.get(member.id, 0),
        )
        for member in members
    ]


# ------------------------------------------------------------------------------------ policy


def change_settings(db: Session, institution: Institution, changes: dict[str, Any]) -> dict[str, Any]:
    """Applies the given settings and returns those that really changed."""
    changed = {name: value for name, value in changes.items() if getattr(institution, name) != value}
    for name, value in changed.items():
        setattr(institution, name, value)
    db.flush()
    return changed


# ----------------------------------------------------------------------------------- members


def _keep_an_admin(db: Session, member: User) -> None:
    """The institution must be locked, or two administrators could remove each other."""
    others = select(func.count()).where(
        User.institution_id == member.institution_id,
        User.id != member.id,
        User.role == "admin",
        User.disabled_at.is_(None),
        User.email_verified_at.is_not(None),
    )
    if not db.scalar(others):
        raise conflict(
            "last_admin",
            "This is the only active administrator of the institution. Make another member an "
            "administrator first.",
        )


def change_member(
    rt: Runtime, db: Session, admin: User, member_id: str, patch: MemberPatch, ip: str | None
) -> User:
    assert admin.institution_id is not None
    lock_row(db, Institution, admin.institution_id)
    member = lock_row(db, User, member_id)
    assert member is not None
    loses_admin = member.role == "admin" and member.disabled_at is None
    loses_admin = loses_admin and ((patch.role or "admin") != "admin" or bool(patch.disabled))
    if loses_admin:
        _keep_an_admin(db, member)

    def audit(action: str, detail: dict[str, Any] | None = None) -> None:
        rt.audit(db, action, user=admin, resource_type="user", resource_id=member_id, ip=ip, detail=detail)

    if patch.role is not None and patch.role != member.role:
        audit("institution.member_role_changed", {"from": member.role, "to": patch.role})
        member.role = patch.role
    if patch.disabled is not None and patch.disabled != (member.disabled_at is not None):
        if patch.disabled:
            member.disabled_at = clock.utcnow()
            rt.sessions.end_all(db, member.id)
        else:
            member.disabled_at = None
        audit("institution.member_disabled" if patch.disabled else "institution.member_enabled")
    db.flush()
    return member


def reset_second_factor(rt: Runtime, db: Session, admin: User, member_id: str, ip: str | None) -> User:
    """For a member who lost phone and recovery codes. Their password alone is enough after this, so
    they get an email about it, and an institution that requires a second factor has them set up a
    new one the next time they sign in."""
    if member_id == admin.id:
        # Otherwise an unattended screen would be enough to turn it off without a code
        raise conflict(
            "own_account",
            "You cannot reset your own second factor. Use your account settings, or ask another "
            "administrator.",
        )
    member = lock_row(db, User, member_id)
    assert member is not None
    if not member.mfa_enabled:
        raise conflict("mfa_not_enabled", "This member does not use two-factor authentication.")
    accounts.remove_second_factor(rt, db, member)
    rt.audit(
        db,
        "institution.member_second_factor_reset",
        user=admin,
        resource_type="user",
        resource_id=member.id,
        ip=ip,
    )
    db.flush()
    return member


def transfer_cases(
    rt: Runtime, db: Session, admin: User, member: User, target_id: str, ip: str | None
) -> int:
    """Gives all cases of a member a new owner. Shares stay, except the new owner's own."""
    target = db.get(User, target_id)
    if target is None or target.institution_id != admin.institution_id:
        raise invalid("Choose a member of your institution.", field="to_user_id")
    if target.id == member.id:
        raise invalid("These cases already belong to this person. Choose somebody else.", field="to_user_id")
    if not target.active:
        raise invalid("This account is disabled. Choose an active member.", field="to_user_id")
    if target.role == "viewer":
        raise invalid(
            "A viewer cannot change cases, so they cannot own them. Choose somebody else or change the role.",
            field="to_user_id",
        )
    cases = db.scalars(select(Case).where(Case.owner_id == member.id, Case.deleted_at.is_(None))).all()
    ids = [case.id for case in cases]
    for start in range(0, len(ids), 500):
        part = ids[start : start + 500]
        db.execute(update(Case).where(Case.id.in_(part)).values(owner_id=target.id))
        db.execute(delete(Share).where(Share.case_id.in_(part), Share.user_id == target.id))
    for case in cases:
        rt.audit(
            db,
            "case.transferred",
            user=admin,
            case=case,
            resource_type="case",
            resource_id=case.id,
            ip=ip,
            detail={"from_user_id": member.id, "to_user_id": target.id},
        )
    return len(ids)


# ------------------------------------------------------------------------------- invitations


def invite(rt: Runtime, db: Session, admin: User, email: str, role: str, ip: str | None) -> Invitation:
    """Sends an invitation. An older one for the same address stops working."""
    accounts.require_mail(rt)
    assert admin.institution is not None
    known = accounts.find(db, email)
    if known is not None and known.institution_id == admin.institution_id:
        raise conflict("already_member", "This person is already a member of your institution.")
    db.execute(
        delete(Invitation).where(
            Invitation.institution_id == admin.institution_id,
            Invitation.email == email,
            Invitation.accepted_at.is_(None),
        )
    )
    token, now = new_token(), clock.utcnow()
    invitation = Invitation(
        id=new_id(),
        institution_id=admin.institution_id,
        email=email,
        role=role,
        token_hash=hash_token(token),
        created_by=admin.id,
        created_at=now,
        expires_at=now + timedelta(days=accounts.INVITATION_DAYS),
    )
    db.add(invitation)
    rt.audit(
        db,
        "institution.member_invited",
        user=admin,
        resource_type="invitation",
        resource_id=invitation.id,
        ip=ip,
        detail={"role": role},
    )
    rt.send_after_commit(
        db, rt.messages.invitation(email, admin.institution.name, token, accounts.INVITATION_DAYS)
    )
    return invitation


def open_invitations(db: Session, institution_id: str) -> list[Invitation]:
    query = select(Invitation).where(
        Invitation.institution_id == institution_id, Invitation.accepted_at.is_(None)
    )
    return list(db.scalars(query.order_by(Invitation.created_at.desc())))


def present_invitations(invitations: Iterable[Invitation]) -> list[InvitationOut]:
    return [InvitationOut.model_validate(invitation) for invitation in invitations]
