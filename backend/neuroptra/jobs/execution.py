"""Runs one job from claiming its row to publishing its result.

A handler works outside any transaction and returns a function that writes the rows. That
function runs in a single transaction together with the change of the job's status, so a
result is visible completely or not at all.
"""

from __future__ import annotations

import errno
import logging
import secrets
import threading
import time
from collections.abc import Callable, Iterable
from dataclasses import dataclass
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any, Protocol

from sqlalchemy import case as either
from sqlalchemy import update

from neuroptra import clock, logs
from neuroptra.db import Session, lock_row
from neuroptra.engine import EngineUnavailableError
from neuroptra.imaging.types import Cancelled, ImagingError
from neuroptra.models import Case, Job, User
from neuroptra.runtime import Runtime
from neuroptra.security.keys import SealError, UnknownKeyError
from neuroptra.storage.backends import BlobMissingError
from neuroptra.storage.crypto import CorruptBlobError
from neuroptra.storage.vault import CaseKeyDestroyedError, CaseVault, open_vault

log = logging.getLogger(__name__)

WRITE_INTERVAL = 0.5  # seconds between two progress updates of a job
LOOK_INTERVAL = 1.0  # seconds after which a job looks again whether somebody cancelled it
WAITING = "Waiting to start"

Finish = Callable[[Session, Case], dict[str, Any]]


class JobFailed(Exception):  # an outcome, not an accident
    """The job ran as intended but there is nothing to show for it. ``result`` says why in detail."""

    def __init__(self, message: str, result: dict[str, Any] | None = None) -> None:
        super().__init__(message)
        self.message = message
        self.result = result


class Interrupted(Cancelled):
    """This process has to stop, or the job was given to another one."""


class _TookTooLong(Cancelled):
    pass


class Handler(Protocol):
    def run(self, context: JobContext) -> Finish: ...


@dataclass(frozen=True, slots=True)
class Claim:
    """A job this process has taken. ``worker`` is unique, so a later owner can be told apart."""

    id: str
    case_id: str
    kind: str
    params: dict[str, Any]
    user_id: str | None
    worker: str


# --------------------------------------------------------------------------------- progress


class JobProgress:
    """Implements ``types.Progress`` on the row of the job, and sees a cancellation there."""

    def __init__(self, rt: Runtime, claim: Claim, stop: threading.Event) -> None:
        self._rt = rt
        self._claim = claim
        self._stop = stop
        self._lock = threading.Lock()
        self._fraction = 0.0
        self._unwritten: dict[str, Any] = {}
        self._written = 0.0
        self._looked = 0.0
        self._ending: type[Cancelled] | None = None
        self.deadline = time.monotonic() + rt.settings.job_max_minutes * 60

    def report(self, fraction: float, stage: str) -> None:
        with self._lock:
            self._fraction = max(self._fraction, min(max(fraction, 0.0), 1.0))
            self._unwritten = {"progress": round(self._fraction, 4), "stage": stage[:200]}
            due = time.monotonic() - self._written >= WRITE_INTERVAL
        if due:
            self.beat()
        self.check()

    def pulse(self) -> None:
        """For work in many small pieces that is too short to report a progress."""
        if time.monotonic() - self._looked >= LOOK_INTERVAL:
            self.beat()
        self.check()

    def check(self) -> None:
        """Raises when the job should not go on. Once it has, it does so every time."""
        if self._ending is None and self._stop.is_set():
            self._ending = Interrupted
        if self._ending is None and time.monotonic() > self.deadline:
            self._ending = _TookTooLong
        if self._ending is not None:
            raise self._ending

    def beat(self) -> None:
        """Shows that the job is alive and how far it is, and looks whether somebody cancelled it."""
        now = clock.utcnow()
        with self._lock:
            self._looked = time.monotonic()
            values = dict(self._unwritten)
            if values:
                self._written = time.monotonic()
                values["updated_at"] = now
                # "Stopping" stays on display until the job has stopped
                values["stage"] = either((Job.cancel_requested, Job.stage), else_=values["stage"])
            statement = (
                update(Job)
                .where(Job.id == self._claim.id, Job.worker == self._claim.worker, Job.status == "running")
                .values(heartbeat_at=now, **values)
                .returning(Job.cancel_requested)
                .execution_options(synchronize_session=False)
            )
            with self._rt.db.write() as db:
                cancel_requested = db.execute(statement).scalar_one_or_none()
            self._unwritten = {}
        if self._ending is None:
            if cancel_requested is None:
                self._ending = Interrupted
            elif cancel_requested:
                self._ending = Cancelled


class _Heartbeat:
    """Keeps a job alive through long computations that report nothing."""

    def __init__(self, progress: JobProgress, interval: float) -> None:
        self._progress = progress
        self._interval = interval
        self._done = threading.Event()
        self._thread = threading.Thread(target=self._run, name="heartbeat", daemon=True)

    def _run(self) -> None:
        # Stops at the deadline, so that a job that hangs is found and ended by the recovery
        while not self._done.wait(self._interval) and time.monotonic() < self._progress.deadline:
            try:
                self._progress.beat()
            except Exception as exc:  # the database may be restarting; the next beat tells
                log.warning("Heartbeat failed: %s", type(exc).__name__)

    def __enter__(self) -> None:
        self._thread.start()

    def __exit__(self, *_: object) -> None:
        self._done.set()
        self._thread.join()


# ---------------------------------------------------------------------------------- context


@dataclass(slots=True)
class JobContext:
    """What a handler gets to work with."""

    rt: Runtime
    claim: Claim
    vault: CaseVault
    progress: JobProgress
    workdir: Path  # private, removed when the job ends

    @property
    def params(self) -> dict[str, Any]:
        return self.claim.params

    @property
    def user_id(self) -> str | None:
        return self.claim.user_id

    def audit(self, db: Session, case: Case, action: str, resource_type: str, **values: Any) -> None:
        """Records something the job did in the name of the person who started it."""
        user = db.get(User, self.user_id) if self.user_id else None
        self.rt.audit(db, action, user=user, case=case, resource_type=resource_type, **values)


# -------------------------------------------------------------------------------- execution


def execute(rt: Runtime, job_id: str, stop: threading.Event | None = None) -> None:
    """Runs a queued job. Does nothing when it is running already, or done, or gone."""
    from neuroptra.jobs.handlers import HANDLERS  # imports the services

    token = logs.job_id.set(job_id)
    try:
        claim = _claim(rt, job_id)
        if claim is not None:
            _run(rt, claim, HANDLERS[claim.kind], stop or threading.Event())
    finally:
        logs.job_id.reset(token)


def _claim(rt: Runtime, job_id: str) -> Claim | None:
    now, worker = clock.utcnow(), f"{rt.process_id}-{secrets.token_hex(4)}"
    with rt.db.write() as db:
        taken = db.execute(
            update(Job)
            .where(Job.id == job_id, Job.status == "queued")
            .values(
                status="running",
                attempts=Job.attempts + 1,
                worker=worker,
                heartbeat_at=now,
                updated_at=now,
                progress=0.0,
                stage="Starting",
            )
            .execution_options(synchronize_session=False)
        )
        if taken.rowcount != 1:
            return None
        job = db.get_one(Job, job_id)
        return Claim(job.id, job.case_id, job.kind, job.params, job.created_by, worker)


def _run(rt: Runtime, claim: Claim, handler: Handler, stop: threading.Event) -> None:
    started = time.perf_counter()
    progress = JobProgress(rt, claim, stop)
    vault: CaseVault | None = None
    names = logs.private_names.set(frozenset())
    outcome = "done"
    try:
        with _Heartbeat(progress, rt.settings.job_heartbeat_seconds):
            progress.beat()  # it may have been cancelled while it was waiting
            progress.check()
            with rt.db.read() as db:
                vault = open_vault(db, rt.store, rt.master_keys, claim.case_id)
            vault.checkpoint = progress.pulse
            with rt.work.directory(claim.kind) as workdir:
                finish = handler.run(JobContext(rt, claim, vault, progress, workdir))
            vault.checkpoint = None  # from here on a transaction is open
            progress.check()
        _publish(rt, claim, vault, finish)
    except (KeyboardInterrupt, SystemExit):  # the process has to end; the job is started again later
        raise
    except BaseException as exc:  # a library written in Rust reports its faults outside of Exception
        if vault is not None:
            vault.discard()
        outcome = _conclude(rt, claim, exc)
    finally:
        logs.private_names.reset(names)
    seconds = round(time.perf_counter() - started, 2)
    log.info("Job %s: %s", claim.kind, outcome, extra={"seconds": seconds, "case_id": claim.case_id})


def _publish(rt: Runtime, claim: Claim, vault: CaseVault, finish: Finish) -> None:
    from neuroptra.jobs.handlers import after_end

    with rt.db.write() as db:
        # The case before the job, like everywhere else
        case = lock_row(db, Case, claim.case_id)
        job = lock_row(db, Job, claim.id)
        if job is None or job.status != "running" or job.worker != claim.worker:
            raise Interrupted
        if job.cancel_requested or case is None or case.deleted_at is not None:
            raise Cancelled
        job.result = finish(db, case)
        job.status, job.stage, job.progress, job.error = "done", "Finished", 1.0, None
        job.updated_at = case.updated_at = clock.utcnow()
        after_end(rt, db, job, "done")
        db.after_commit(vault.keep)


def _conclude(rt: Runtime, claim: Claim, exc: BaseException) -> str:
    """Writes down how a job ended that did not finish."""
    from neuroptra.jobs.handlers import after_end

    if isinstance(exc, Interrupted):
        requeue(rt, claim)
        return "interrupted"
    result: dict[str, Any] | None = None
    status, error, ending = "cancelled", None, "cancelled"
    if not isinstance(exc, Cancelled) or isinstance(exc, _TookTooLong):
        status = "failed"
        error, ending = explain(rt, claim, exc)
        result = exc.result if isinstance(exc, JobFailed) else None
    with rt.db.write() as db:
        job = lock_row(db, Job, claim.id)
        if job is None or job.status != "running" or job.worker != claim.worker:
            return "taken over"
        job.status, job.error, job.result = status, error, result
        job.stage = "Cancelled" if status == "cancelled" else "Stopped"
        job.updated_at = clock.utcnow()
        after_end(rt, db, job, ending)
    return status


def _long_ago() -> datetime:
    """As ``heartbeat_at`` of a waiting job: it is in nobody's queue, so the next recovery takes it."""
    return clock.utcnow() - timedelta(days=1)


def release(rt: Runtime, job_ids: Iterable[str]) -> None:
    """For waiting jobs that no process is going to start. Otherwise the recovery would leave them
    alone for a while, because they could still be in the queue of a process that is busy."""
    with rt.db.write() as db:
        db.execute(
            update(Job)
            .where(Job.id.in_(list(job_ids)), Job.status == "queued")
            .values(heartbeat_at=_long_ago())
            .execution_options(synchronize_session=False)
        )


def requeue(rt: Runtime, claim: Claim) -> None:
    """Gives a job back that this process cannot finish. It does not count as an attempt."""
    with rt.db.write() as db:
        db.execute(
            update(Job)
            .where(Job.id == claim.id, Job.worker == claim.worker, Job.status == "running")
            .values(
                status="queued",
                worker=None,
                attempts=Job.attempts - 1,
                progress=0.0,
                stage=WAITING,
                heartbeat_at=_long_ago(),
                updated_at=clock.utcnow(),
            )
            .execution_options(synchronize_session=False)
        )


def explain(rt: Runtime, claim: Claim, exc: BaseException) -> tuple[str, str]:
    """A message fit for the user, and whether the data or the server was the problem."""
    if isinstance(exc, JobFailed):
        return exc.message, "bad_data"
    if isinstance(exc, ImagingError) and not isinstance(exc, EngineUnavailableError):
        log.info("Job %s stopped: %s", claim.kind, exc.code)
        return exc.message, "bad_data"
    # Everything else is not the fault of the data, so trying again makes sense
    if isinstance(exc, EngineUnavailableError):
        return exc.message, "server_problem"
    if isinstance(exc, _TookTooLong):
        minutes = f"{rt.settings.job_max_minutes:g}"
        return (
            f"This took longer than the limit of {minutes} minutes and was stopped. Try it with a smaller "
            "image, or ask your administrator to raise the limit.",
            "server_problem",
        )
    if isinstance(exc, CaseKeyDestroyedError):
        return "The case was deleted.", "bad_data"
    log.error("Job %s failed", claim.kind, exc_info=exc)
    if isinstance(exc, MemoryError) or (isinstance(exc, OSError) and exc.errno == errno.ENOMEM):
        return (
            "The server does not have enough memory for this image. Try again when fewer jobs are "
            "running, or use an image with fewer voxels.",
            "server_problem",
        )
    if isinstance(exc, OSError) and exc.errno in (errno.ENOSPC, errno.EDQUOT):
        return (
            "The disk of the server is full. Ask your administrator to free some space, then try again.",
            "server_problem",
        )
    if isinstance(exc, (BlobMissingError, CorruptBlobError, SealError, UnknownKeyError)):
        return (
            "A stored file of this case is missing, damaged or cannot be decrypted. Ask your administrator "
            f"to restore it from a backup, and mention job {claim.id}.",
            "server_problem",
        )
    return (
        "The server ran into an unexpected problem. Try again. If it keeps failing, report job "
        f"{claim.id} to your administrator.",
        "server_problem",
    )
