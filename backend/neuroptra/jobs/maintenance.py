"""Keeps jobs moving and removes what has expired.

Every step can run in several processes at once and be interrupted at any point.
"""

from __future__ import annotations

import logging
import threading
import time
from datetime import timedelta

from sqlalchemy import select

from neuroptra import clock
from neuroptra.db import lock_row
from neuroptra.jobs.execution import WAITING
from neuroptra.jobs.runner import HAND_OVER_AGAIN
from neuroptra.models import Blob, Job, Upload
from neuroptra.runtime import Runtime
from neuroptra.services import accounts, cases, plans, removal, uploads

log = logging.getLogger(__name__)

RECOVERY_SECONDS = 60
CLEANUP_SECONDS = 3600
_ORPHAN_AGE = timedelta(hours=24)


# ------------------------------------------------------------------------------------- jobs


def recover(rt: Runtime) -> int:
    """Finds jobs whose process died or whose message was lost. Returns how many were started again."""
    from neuroptra.jobs.handlers import after_end

    now = clock.utcnow()
    stale = now - timedelta(seconds=rt.settings.job_stale_seconds)
    with rt.db.read() as db:
        abandoned = db.scalars(select(Job.id).where(Job.status == "running", Job.heartbeat_at < stale)).all()
    again: list[str] = []
    for job_id in abandoned:
        with rt.db.write() as db:
            job = lock_row(db, Job, job_id)
            if job is None or job.status != "running" or not job.heartbeat_at or job.heartbeat_at >= stale:
                continue  # it is alive after all, or somebody else took care of it
            job.worker, job.updated_at = None, now
            if job.cancel_requested:
                job.status, job.stage = "cancelled", "Cancelled"
                after_end(rt, db, job, "cancelled")
            elif job.attempts < rt.settings.job_max_attempts:
                job.status, job.stage, job.progress, job.heartbeat_at = "queued", WAITING, 0.0, now
                again.append(job.id)
                log.warning("Job %s (%s) lost its process and will be started again", job.id, job.kind)
            else:
                job.status, job.stage = "failed", "Stopped"
                job.error = (
                    f"The server was interrupted {job.attempts} times while working on this, most likely "
                    "because it ran out of memory. Try again with a smaller image, or ask your "
                    "administrator to check the server."
                )
                after_end(rt, db, job, "server_problem")
                log.error("Job %s (%s) was given up after %d attempts", job.id, job.kind, job.attempts)
    # A queue inside a process knows nothing of jobs that another process left behind
    patience = timedelta(seconds=15) if rt.runner.backend.volatile else HAND_OVER_AGAIN
    with rt.db.write() as db:
        waiting = select(Job).where(Job.status == "queued", Job.heartbeat_at < now - patience)
        for job in db.scalars(waiting.order_by(Job.created_at).with_for_update(of=Job, skip_locked=True)):
            job.heartbeat_at = now
            again.append(job.id)
    rt.runner.dispatch(again)
    return len(again)


# ---------------------------------------------------------------------------------- cleanup


def cleanup(rt: Runtime) -> list[str]:
    """Removes expired uploads, sessions and links, deleted models, and files that belong to nothing.

    One problem does not keep the other steps from running. Returns the steps that failed.
    """
    steps = [
        _expired_uploads,
        _accounts,
        _deletions,
        _plan_history,
        _deleted_models,
        _orphan_files,
        _work_area,
    ]
    if rt.settings.retention_automatic:
        steps.append(_retention)
    failed = []
    for step in steps:
        try:
            step(rt)
        except Exception:
            name = step.__name__.strip("_").replace("_", " ")
            log.exception("Cleanup step '%s' failed and will be repeated later", name)
            failed.append(name)
    return failed


def _expired_uploads(rt: Runtime) -> None:
    now = clock.utcnow()
    while True:
        with rt.db.read() as db:
            ids = uploads.expired(db, now)
        for upload_id in ids:
            with rt.db.write() as db:
                upload = lock_row(db, Upload, upload_id)
                if upload is not None and uploads.is_expired(upload, now):
                    uploads.discard_chunks(db, rt.store, upload)
                    db.delete(upload)
        if not ids:
            return


def _accounts(rt: Runtime) -> None:
    with rt.db.write() as db:
        rt.sessions.purge(db)
        accounts.purge(db)


def _deletions(rt: Runtime) -> None:
    if count := cases.finish_deletions(rt):
        log.warning("Completed the interrupted deletion of %d cases", count)


def _plan_history(rt: Runtime) -> None:
    with rt.db.write() as db:
        plans.thin_history(db)
    removal.forget_dropped_revisions(rt)


def _deleted_models(rt: Runtime) -> None:
    if count := removal.leftover_meshes(rt):
        log.info("Removed %d deleted models that no plan shows any more", count)


def _orphan_files(rt: Runtime) -> None:
    """Files without a row, left by processes that died while writing a file or before writing its row."""
    limit = clock.utcnow() - _ORPHAN_AGE
    batch: list[tuple[str, str]] = []

    def sweep() -> None:
        with rt.db.read() as db:
            ids = [blob_id for _, blob_id in batch]
            known = set(db.scalars(select(Blob.id).where(Blob.id.in_(ids))))
        for key, blob_id in batch:
            if blob_id not in known:
                rt.store.delete(key)
        batch.clear()

    for key, written in rt.store.list("cases"):
        if written < limit:
            batch.append((key, key.rpartition("/")[2]))
        if len(batch) >= 500:
            sweep()
    if batch:
        sweep()
    rt.store.discard_drafts(limit)


def _work_area(rt: Runtime) -> None:
    rt.work.sweep()


def _retention(rt: Runtime) -> None:
    if deleted := retention(rt, dry_run=False):
        log.warning("Deleted %d archived cases whose retention period is over", len(deleted))


def retention(rt: Runtime, *, dry_run: bool) -> list[tuple[str, str, int]]:
    """Deletes archived cases past the period their institution has set, and returns them."""
    with rt.db.read() as db:
        due = [(case.id, case.case_identifier, days) for case, days in cases.expired(db)]
    if dry_run:
        return due

    def destroy(case_id: str, days: int) -> bool:
        reason = f"retention period of {days} days"
        return cases.destroy(rt, case_id, user=None, ip=None, reason=reason, only_expired=True)

    return [item for item in due if destroy(item[0], item[2])]


# ----------------------------------------------------------------------------------- thread


class Maintenance:
    """A thread of the API process that does the above now and then."""

    def __init__(self, rt: Runtime) -> None:
        self._rt = rt
        self._stop = threading.Event()
        self._thread = threading.Thread(target=self._run, name="maintenance", daemon=True)

    def start(self) -> None:
        self._thread.start()

    def _run(self) -> None:
        next_cleanup = time.monotonic()
        while True:
            try:
                recover(self._rt)
                if time.monotonic() >= next_cleanup:
                    next_cleanup = time.monotonic() + CLEANUP_SECONDS
                    cleanup(self._rt)
            except Exception:
                log.exception("Maintenance failed and will be repeated")
            if self._stop.wait(RECOVERY_SECONDS):
                return

    def close(self) -> None:
        self._stop.set()
        self._thread.join(timeout=10)
