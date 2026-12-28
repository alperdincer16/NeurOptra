"""Queues jobs and hands them to one of three backends.

* ``inline`` runs a job inside the request that started it. For tests.
* ``thread`` runs jobs in threads of the API process. For a single server without a broker.
* ``celery`` sends them to worker processes through Redis. For production.
"""

from __future__ import annotations

import logging
import queue
import threading
import time
from collections.abc import Iterable
from datetime import timedelta
from typing import Any, Protocol

from sqlalchemy.exc import SQLAlchemyError

from neuroptra import clock
from neuroptra.db import Session, new_id
from neuroptra.jobs.execution import WAITING, execute, release
from neuroptra.models import Job
from neuroptra.runtime import Runtime

log = logging.getLogger(__name__)

_SHUTDOWN_SECONDS = 20
# A message in a broker is probably waiting behind others. After this long it counts as lost.
HAND_OVER_AGAIN = timedelta(minutes=10)


class Backend(Protocol):
    name: str
    # Whether queued jobs are only known to this process and lost with it
    volatile: bool

    def start(self) -> None: ...

    def dispatch(self, job_id: str) -> None: ...

    def check(self) -> None:
        """Raises when jobs cannot be handed over."""

    def workers(self, *, limit: int | None = None) -> int | None:
        """How many workers answer. ``limit`` stops asking after that many, which is quicker. None
        when this process does the work itself."""

    def close(self) -> None: ...


class InlineBackend:
    name = "inline"
    volatile = True

    def __init__(self, rt: Runtime) -> None:
        self._rt = rt

    def start(self) -> None:
        return None

    def dispatch(self, job_id: str) -> None:
        execute(self._rt, job_id)

    def check(self) -> None:
        return None

    def workers(self, *, limit: int | None = None) -> None:
        return None

    def close(self) -> None:
        return None


class ThreadBackend:
    name = "thread"
    volatile = True

    def __init__(self, rt: Runtime, threads: int) -> None:
        self._rt = rt
        self._count = threads
        self._queue: queue.SimpleQueue[str | None] = queue.SimpleQueue()
        self._waiting: set[str] = set()
        self._lock = threading.Lock()
        self._stop = threading.Event()
        self._threads: list[threading.Thread] = []

    def start(self) -> None:
        with self._lock:
            if self._threads or self._stop.is_set():
                return
            # Daemons: a computation that does not listen must not keep the process from ending
            self._threads = [
                threading.Thread(target=self._work, name=f"job-{number}", daemon=True)
                for number in range(self._count)
            ]
        for thread in self._threads:
            thread.start()

    def dispatch(self, job_id: str) -> None:
        self.start()
        with self._lock:
            if job_id in self._waiting:
                return
            self._waiting.add(job_id)
        self._queue.put(job_id)

    def _work(self) -> None:
        while (job_id := self._queue.get()) is not None and not self._stop.is_set():
            with self._lock:
                self._waiting.discard(job_id)
            try:
                execute(self._rt, job_id, self._stop)
            except BaseException:  # whatever it is, the jobs that follow need this thread
                log.exception("Job %s could not be run", job_id)

    def check(self) -> None:
        if self._stop.is_set():
            raise RuntimeError("The job threads are shutting down")

    def workers(self, *, limit: int | None = None) -> None:
        return None

    def close(self) -> None:
        """Running jobs stop at their next report and go back to the queue."""
        self._stop.set()
        for _ in self._threads:
            self._queue.put(None)
        deadline = time.monotonic() + _SHUTDOWN_SECONDS
        for thread in self._threads:
            thread.join(max(0.0, deadline - time.monotonic()))
        if any(thread.is_alive() for thread in self._threads):
            log.warning("A job did not stop in time. It will be started again later.")
        with self._lock:
            waiting = list(self._waiting)
        if waiting:
            try:
                release(self._rt, waiting)
            except SQLAlchemyError as exc:
                log.warning("Waiting jobs could not be released: %s", type(exc).__name__)


class CeleryBackend:
    name = "celery"
    volatile = False

    def __init__(self, rt: Runtime) -> None:
        from neuroptra.jobs.worker import create_app

        self._app = create_app(rt.settings)

    def start(self) -> None:
        return None

    def dispatch(self, job_id: str) -> None:
        self._app.send_task("neuroptra.run_job", args=[job_id], retry=True, retry_policy={"max_retries": 2})

    def check(self) -> None:
        with self._app.connection_for_write() as connection:
            connection.ensure_connection(max_retries=1, timeout=3)

    def workers(self, *, limit: int | None = None) -> int:
        """They answer within milliseconds, also while they are busy."""
        self.check()  # fails sooner than the question itself when the broker is away
        return len(self._app.control.broadcast("ping", reply=True, timeout=1, limit=limit) or ())

    def close(self) -> None:
        self._app.close()


def _create_backend(rt: Runtime) -> Backend:
    if rt.settings.job_backend == "celery":
        return CeleryBackend(rt)
    if rt.settings.job_backend == "thread":
        return ThreadBackend(rt, rt.settings.job_threads)
    return InlineBackend(rt)


class JobRunner:
    def __init__(self, rt: Runtime, backend: Backend) -> None:
        self._rt = rt
        self.backend = backend

    def submit(
        self,
        db: Session,
        *,
        case_id: str,
        user_id: str | None,
        kind: str,
        params: dict[str, Any],
    ) -> Job:
        """Adds a job to the current transaction. It is handed over once that is committed."""
        now = clock.utcnow()
        job = Job(
            id=new_id(),
            case_id=case_id,
            created_by=user_id,
            kind=kind,
            status="queued",
            progress=0.0,
            stage=WAITING,
            params=params,
            cancel_requested=False,
            attempts=0,
            heartbeat_at=now,
            created_at=now,
            updated_at=now,
        )
        db.add(job)
        db.flush()
        db.after_commit(lambda: self.dispatch([job.id]))
        return job

    def dispatch(self, job_ids: Iterable[str]) -> None:
        for job_id in job_ids:
            try:
                self.backend.dispatch(job_id)
            except Exception:
                log.exception("Job %s could not be handed to the %s backend", job_id, self.backend.name)
                release(self._rt, [job_id])

    def start(self) -> None:
        self.backend.start()

    def close(self) -> None:
        self.backend.close()


def create_runner(rt: Runtime) -> JobRunner:
    return JobRunner(rt, _create_backend(rt))
