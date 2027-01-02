"""Shares of a case and the policy of the institution about them."""

from __future__ import annotations

from datetime import datetime, timedelta

from sqlalchemy import select

from neuroptra import audit, clock
from neuroptra.access import external_sharing_allowed
from neuroptra.db import Session, lock_row, new_id
from neuroptra.errors import ApiError, forbidden, invalid
from neuroptra.models import AuditEntry, Case, Share, User
from neuroptra.runtime import Runtime
from neuroptra.schemas.cases import ShareIn, ShareOut
from neuroptra.schemas.common import PersonWithEmail
from neuroptra.services import accounts

# How many addresses somebody may enter within an hour that their cases cannot be shared with.
# Enough for typing mistakes, too few to find out who has an account.
REFUSALS_PER_HOUR = 20
# How many emails about shared cases one person may cause for another within a day. Whoever gets more
# cases finds them in the same list as the first ones.
MAILS_PER_DAY = 5


def present(share: Share, owner: User) -> ShareOut:
    person = share.user
    return ShareOut(
        id=share.id,
        user=PersonWithEmail(id=person.id, email=person.email, full_name=person.full_name),
        permission=share.permission,  # type: ignore[arg-type]
        expires_at=share.expires_at,
        blocked=not external_sharing_allowed(owner, person),
        created_at=share.created_at,
    )


def list_of(db: Session, case_id: str) -> list[Share]:
    query = select(Share).where(Share.case_id == case_id)
    return list(db.scalars(query.order_by(Share.created_at, Share.id)))


def _latest(case: Case) -> datetime | None:
    """When an access that is given now has to end, if the owner's institution has a limit."""
    institution = case.owner.institution
    if institution is None or institution.max_share_days is None:
        return None
    return clock.utcnow() + timedelta(days=institution.max_share_days)


def _end(case: Case, wanted: datetime | None) -> datetime | None:
    """The end of the access, not later than the policy of the owner's institution allows."""
    if wanted is not None:
        if wanted.tzinfo is None:
            raise invalid("Give the time with its time zone.", field="expires_at")
        if wanted <= clock.utcnow():
            raise invalid("The end of the access must be in the future.", field="expires_at")
    return min((end for end in (wanted, _latest(case)) if end is not None), default=None)


def _refusal(case: Case, person: User | None) -> ApiError | None:
    """Why the case cannot be shared with this person. Both answers tell something about the address."""
    if person is None or not person.active:
        return ApiError(
            404,
            "no_such_user",
            "Nobody with this address has a confirmed NeurOptra account. Ask them to register first.",
        )
    if not external_sharing_allowed(case.owner, person):
        return forbidden(
            "Your institution does not allow sharing cases with people outside of it.",
            "external_sharing_disabled",
        )
    return None


def _check_refusals(db: Session, owner: User) -> None:
    now = clock.utcnow()
    refused = db.scalars(
        select(AuditEntry.created_at)
        .where(
            AuditEntry.chain == audit.chain_of(owner),
            AuditEntry.action == "share.refused",
            AuditEntry.user_id == owner.id,
            AuditEntry.created_at > now - timedelta(hours=1),
        )
        .order_by(AuditEntry.seq.desc())
        .limit(REFUSALS_PER_HOUR)
    ).all()
    if len(refused) >= REFUSALS_PER_HOUR:
        seconds = max(1, int((refused[-1] + timedelta(hours=1) - now).total_seconds()) + 1)
        raise ApiError(
            429,
            "too_many_attempts",
            "Within the last hour you entered many addresses that cases cannot be shared with. Try again "
            "later.",
            headers={"Retry-After": str(seconds)},
        )


def find_grantee(rt: Runtime, case: Case, wanted: ShareIn, ip: str | None) -> str:
    """The id of the person whom the owner wants to share the case with.

    A refusal tells whether an address has an account, so there are only so many of them. After
    that no address is looked up: the answer would still differ for one that has an account.

    Call it before the case is locked. It has a transaction of its own, because a refusal is
    counted although the one of the request is rolled back.
    """
    _end(case, wanted.expires_at)  # a mistake in the request must not tell anything about the address
    with rt.db.write() as db:
        lock_row(db, User, case.owner_id)  # requests at the same moment are counted one by one
        _check_refusals(db, case.owner)
        person = accounts.find(db, wanted.email)
        if person is not None and person.id == case.owner_id:
            raise invalid("The case already belongs to this person.", field="email")
        if (refusal := _refusal(case, person)) is not None:
            rt.audit(
                db,
                "share.refused",
                user=case.owner,
                case=case,
                resource_type="case",
                resource_id=case.id,
                ip=ip,
                detail={"reason": refusal.code},
            )
    if refusal is not None:
        raise refusal
    assert person is not None
    return person.id


def grant(db: Session, case: Case, owner: User, person_id: str, wanted: ShareIn) -> tuple[Share, bool]:
    """Shares a locked case, or changes the share this person already has.

    Also says whether the person could not open the case until now.
    """
    person = db.get_one(User, person_id)
    expires_at = _end(case, wanted.expires_at)
    query = select(Share).where(Share.case_id == case.id, Share.user_id == person.id)
    share = db.scalars(query).first()
    new = share is None or (share.expires_at is not None and share.expires_at <= clock.utcnow())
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
    return share, new


def tell(rt: Runtime, db: Session, case: Case, share: Share) -> bool:
    """Sends an email about a new share, and says whether it did. Call it before the share is recorded.

    A case that is shared, taken back and shared again must not fill the mailbox of a person who may
    not know the owner, and neither must a row of cases. So the shares of the last day are counted.
    """
    if not rt.mailer.available:
        return False
    given = db.scalars(
        select(AuditEntry.case_id).where(
            AuditEntry.chain == audit.chain_of(case.owner),
            AuditEntry.action == "share.created",
            AuditEntry.user_id == case.owner_id,
            AuditEntry.created_at > clock.utcnow() - timedelta(days=1),
            AuditEntry.detail.contains(share.user_id),
        )
    ).all()
    if case.id in given or len(given) >= MAILS_PER_DAY:
        return False
    rt.send_after_commit(db, rt.messages.case_shared(share.user.email, case.owner.email))
    return True


def change_end(share: Share, case: Case, wanted: datetime | None) -> None:
    share.expires_at = _end(case, wanted)


def limit_end(share: Share, case: Case) -> None:
    """Brings a share that is changed otherwise within the policy. One that has ended stays as it is."""
    latest = _latest(case)
    if latest is not None and (share.expires_at is None or share.expires_at > latest):
        share.expires_at = latest
