"""Shares of a case and the policy of the institution about them."""

from __future__ import annotations

from datetime import datetime, timedelta

from sqlalchemy import select

from neuroptra import clock
from neuroptra.access import external_sharing_allowed
from neuroptra.db import Session, new_id
from neuroptra.errors import ApiError, forbidden, invalid
from neuroptra.models import Case, Share, User
from neuroptra.schemas.cases import ShareIn, ShareOut
from neuroptra.schemas.common import PersonWithEmail
from neuroptra.services import accounts


def present(share: Share) -> ShareOut:
    person = share.user
    return ShareOut(
        id=share.id,
        user=PersonWithEmail(id=person.id, email=person.email, full_name=person.full_name),
        permission=share.permission,  # type: ignore[arg-type]
        expires_at=share.expires_at,
        created_at=share.created_at,
    )


def list_of(db: Session, case_id: str) -> list[Share]:
    query = select(Share).where(Share.case_id == case_id)
    return list(db.scalars(query.order_by(Share.created_at, Share.id)))


def _end(case: Case, wanted: datetime | None) -> datetime | None:
    """The end of the access, not later than the policy of the owner's institution allows."""
    now = clock.utcnow()
    if wanted is not None:
        if wanted.tzinfo is None:
            raise invalid("Give the time with its time zone.", field="expires_at")
        if wanted <= now:
            raise invalid("The end of the access must be in the future.", field="expires_at")
    institution = case.owner.institution
    if institution is None or institution.max_share_days is None:
        return wanted
    latest = now + timedelta(days=institution.max_share_days)
    return latest if wanted is None else min(wanted, latest)


def _grantee(db: Session, case: Case, email: str) -> User:
    person = accounts.find(db, email)
    if person is None or not person.active:
        raise ApiError(
            404,
            "no_such_user",
            "Nobody with this address has a confirmed NeurOptra account. Ask them to register first.",
        )
    if person.id == case.owner_id:
        raise invalid("The case already belongs to this person.", field="email")
    if not external_sharing_allowed(case.owner, person):
        raise forbidden(
            "Your institution does not allow sharing cases with people outside of it.",
            "external_sharing_disabled",
        )
    return person


def grant(db: Session, case: Case, owner: User, wanted: ShareIn) -> Share:
    """Shares a locked case, or changes the share this person already has."""
    person = _grantee(db, case, wanted.email)
    expires_at = _end(case, wanted.expires_at)
    query = select(Share).where(Share.case_id == case.id, Share.user_id == person.id)
    share = db.scalars(query).first()
    if share is None:
        share = Share(
            id=new_id(),
            case_id=case.id,
            user_id=person.id,
            user=person,
            created_by=owner.id,
            created_at=clock.utcnow(),
        )
        db.add(share)
    share.permission, share.expires_at = wanted.permission, expires_at
    db.flush()
    return share


def change_end(share: Share, case: Case, wanted: datetime | None) -> None:
    share.expires_at = _end(case, wanted)
