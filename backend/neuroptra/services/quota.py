"""How much an account may store.

What is in a case counts for its owner, whoever adds it: the files, and apart from them the documents
of plans, which are rows of the database. Only the owner can make room, so every refusal says whose storage
is full: that of the owner of the case, or with ``own`` that of whoever asks, for a case that they are about
to have.
"""

from __future__ import annotations

from sqlalchemy import func, select

from neuroptra.config import GIB, Settings
from neuroptra.db import Session, lock_row
from neuroptra.errors import ApiError
from neuroptra.models import Case, Plan, PlanVersion, User
from neuroptra.services import cases


def gigabytes(size: float) -> str:
    return f"{size / GIB:.1f} GB"


def _refusal(reason: str, own: bool, what: str = "cases") -> ApiError:
    """``reason`` has a gap for the person whose storage it is."""
    if own:
        whose, remedy = "this account", f"Delete {what} you no longer need, or ask your administrator"
    else:
        whose, remedy = "the owner of this case", f"The owner has to delete {what}, or ask the administrator"
    return ApiError(413, "quota_exceeded", f"{reason.format(whose)} {remedy} for more space.")


def _full(own: bool) -> ApiError:
    return _refusal("The storage of {} is full, so this could not be stored.", own)


def check_quota(settings: Settings, used: int, more: int, *, own: bool = False) -> None:
    """Before something is stored. ``more`` is 0 when nobody knows yet how large it will be."""
    free = settings.storage_quota_bytes - used
    if more <= free:
        return
    if free <= 0:
        raise _full(own)
    needs = f"This needs {gigabytes(more)}, but only {gigabytes(free)} of the storage of {{}} are free."
    raise _refusal(needs, own)


def require_room(
    db: Session, settings: Settings, owner_id: str, *, freed: int = 0, own: bool = False
) -> None:
    """Refuses what this transaction stored if the owner of the case has no space for it.

    Call it with the case locked, after everything was stored. What is refused here is removed from
    the storage when the transaction ends. ``freed`` is the size of files that are still counted but
    go away in the same transaction. An announcement checked before, with ``check_quota``, does not
    replace this: several can be made against the same free space.

    The documents of plans are looked at as well, because a copy of a case brings them along.
    """
    db.flush()
    # Requests for other cases of the same person wait here, so that each one counts the others
    lock_row(db, User, owner_id)
    if cases.used_bytes(db, owner_id) - freed > settings.storage_quota_bytes:
        raise _full(own)
    require_room_for_plans(db, settings, owner_id, own=own)


def require_room_for_plans(db: Session, settings: Settings, owner_id: str, *, own: bool = False) -> None:
    """The same limit once more, for the documents of plans. Call it after a revision was added.

    Every save is a revision with the whole document, so without a limit they could fill the database.
    They are not added to the files: a full storage must not keep anybody from saving a plan. And nobody
    waits here for others, so plans that are saved at the same moment do not count each other, and can go
    over the limit by their documents of that moment.
    """
    db.flush()
    sizes = select(func.sum(func.length(PlanVersion.data))).join(Plan, Plan.id == PlanVersion.plan_id)
    used = db.scalar(sizes.join(Case, Case.id == Plan.case_id).where(Case.owner_id == owner_id))
    if (used or 0) > settings.storage_quota_bytes:
        full = "The plans of {} take up all the space there is for them, so this could not be stored."
        raise _refusal(full, own, "plans")
