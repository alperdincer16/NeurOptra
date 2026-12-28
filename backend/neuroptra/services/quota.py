"""How much an account may store.

The files of a case count for its owner, whoever adds them.
"""

from __future__ import annotations

from neuroptra.config import GIB, Settings
from neuroptra.db import Session, lock_row
from neuroptra.errors import ApiError
from neuroptra.models import User
from neuroptra.services import cases


def gigabytes(size: float) -> str:
    return f"{size / GIB:.1f} GB"


def check_quota(settings: Settings, used: int, more: int) -> None:
    if used + more > settings.storage_quota_bytes:
        free = max(settings.storage_quota_bytes - used, 0)
        raise ApiError(
            413,
            "quota_exceeded",
            f"This needs {gigabytes(more)}, but only {gigabytes(free)} of the storage of this account "
            "are free. Delete cases you no longer need, or ask your administrator for more space.",
        )


def require_room(db: Session, settings: Settings, owner_id: str, *, freed: int = 0) -> None:
    """Refuses what this transaction stored if the owner of the case has no space for it.

    Call it with the case locked, after everything was stored. What is refused here is removed from
    the storage when the transaction ends. ``freed`` is the size of files that are still counted but
    go away in the same transaction. An announcement checked before, with ``check_quota``, does not
    replace this: several can be made against the same free space.
    """
    db.flush()
    # Requests for other cases of the same person wait here, so that each one counts the others
    lock_row(db, User, owner_id)
    if cases.used_bytes(db, owner_id) - freed > settings.storage_quota_bytes:
        raise ApiError(
            413,
            "quota_exceeded",
            "The storage of this account is full, so this could not be stored. Delete cases you no "
            "longer need, or ask your administrator for more space.",
        )
