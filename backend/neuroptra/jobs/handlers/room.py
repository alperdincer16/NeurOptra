"""The storage limit, for jobs that store files.

A job asks before it begins, so that nobody waits for minutes of work that cannot be stored, and once
more at its end, when the size of the result is known.
"""

from __future__ import annotations

from collections.abc import Iterator
from contextlib import contextmanager

from neuroptra.db import Session
from neuroptra.errors import ApiError
from neuroptra.jobs.execution import JobFailed
from neuroptra.models import Case
from neuroptra.runtime import Runtime
from neuroptra.services import cases, quota


@contextmanager
def _as_an_outcome() -> Iterator[None]:
    """A full storage is nothing unexpected: the job ends with the sentence that a request would get."""
    try:
        yield
    except ApiError as refusal:
        raise JobFailed(refusal.detail) from None


def check(rt: Runtime, db: Session, case: Case) -> None:
    with _as_an_outcome():
        quota.check_quota(rt.settings, cases.used_bytes(db, case.owner_id), 0)


def require(rt: Runtime, db: Session, case: Case) -> None:
    """Inside the transaction that adds the rows, after they were added."""
    with _as_an_outcome():
        quota.require_room(db, rt.settings, case.owner_id)
