"""Stopping jobs."""

from __future__ import annotations

from neuroptra import clock
from neuroptra.db import Session
from neuroptra.jobs.handlers import after_end
from neuroptra.models import Job
from neuroptra.runtime import Runtime


def cancel(rt: Runtime, db: Session, job: Job) -> None:
    """Ends a waiting job at once and asks a running one to stop. The job must be locked."""
    if job.status not in ("queued", "running"):
        return
    job.cancel_requested = True
    job.updated_at = clock.utcnow()
    if job.status == "running":
        job.stage = "Stopping"
        return
    job.status, job.stage = "cancelled", "Cancelled"
    after_end(rt, db, job, "cancelled")
