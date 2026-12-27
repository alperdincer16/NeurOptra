"""What each kind of job does."""

from __future__ import annotations

from neuroptra.db import Session
from neuroptra.jobs.execution import Handler
from neuroptra.jobs.handlers import ingest, mesh, register, sample, segment
from neuroptra.models import Job
from neuroptra.runtime import Runtime

HANDLERS: dict[str, Handler] = {
    "ingest": ingest,
    "mesh": mesh,
    "register": register,
    "sample": sample,
    "segment": segment,
}


def after_end(rt: Runtime, db: Session, job: Job, ending: str) -> None:
    """Runs in the transaction that ends a job, however it ended.

    ``ending`` is ``done``, ``cancelled``, ``bad_data`` or ``server_problem``.
    """
    if job.kind == "ingest":
        ingest.after_end(rt, db, job, ending)
