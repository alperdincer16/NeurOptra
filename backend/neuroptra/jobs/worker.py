"""The Celery worker: ``celery -A neuroptra.jobs.worker worker``.

Messages carry nothing but the id of a job. A message that is lost or delivered twice does no
harm, because the database decides which jobs are waiting (see ``maintenance.recover``).
"""

from __future__ import annotations

import logging
from typing import Any

from celery import Celery
from celery.signals import setup_logging, worker_process_init, worker_process_shutdown, worker_ready

from neuroptra import logs
from neuroptra.config import ConfigurationError, Settings, load_settings
from neuroptra.runtime import Runtime

log = logging.getLogger(__name__)

TASK = "neuroptra.run_job"


def create_app(settings: Settings) -> Celery:
    application = Celery("neuroptra", broker=settings.redis_url.get_secret_value() or None)
    seconds = int(settings.job_max_minutes * 60)
    application.conf.update(
        task_serializer="json",
        accept_content=["json"],
        task_ignore_result=True,
        task_default_queue="neuroptra",
        # A message is only gone once its job has ended, and one process takes one job at a time
        task_acks_late=True,
        task_reject_on_worker_lost=True,
        worker_prefetch_multiplier=1,
        # The job ends itself at its deadline. This is for computations that do not listen.
        task_time_limit=seconds + 300,
        # Imaging libraries keep memory; a fresh process now and then gives it back
        worker_max_tasks_per_child=50,
        worker_hijack_root_logger=False,
        broker_connection_timeout=5,
        broker_connection_retry_on_startup=True,
        broker_transport_options={
            "visibility_timeout": seconds + 600,
            "socket_connect_timeout": 5,
            "socket_timeout": 30,
            "socket_keepalive": True,
        },
    )
    return application


_runtime: Runtime | None = None


def _get_runtime() -> Runtime:
    """One per process, created after the fork: connections must not be shared between processes."""
    global _runtime
    if _runtime is None:
        _runtime = Runtime(load_settings())
    return _runtime


@setup_logging.connect
def _setup_logging(**_: Any) -> None:
    logs.configure(load_settings())


@worker_ready.connect
def _sweep(**_: Any) -> None:
    from neuroptra.storage.workdir import WorkArea

    WorkArea(load_settings().private_work_dir).sweep()


@worker_process_init.connect
def _start_process(**_: Any) -> None:
    # Also when it replaces a process that was killed, whose decrypted files must not stay
    _get_runtime().work.sweep()


@worker_process_shutdown.connect
def _stop_process(**_: Any) -> None:
    global _runtime
    if _runtime is not None:
        _runtime.close()
        _runtime = None


def _run_job(job_id: str) -> None:
    from neuroptra.jobs.execution import execute

    execute(_get_runtime(), job_id)


def _create_worker_app() -> Celery:
    application = create_app(load_settings(worker=True))
    application.task(name=TASK)(_run_job)
    return application


def __getattr__(name: str) -> Any:
    """``app`` is what the celery command looks for. The API imports this module as well and must
    not read the configuration of a worker while doing so."""
    if name not in ("app", "celery"):
        raise AttributeError(name)
    try:
        application = globals()["app"] = _create_worker_app()
    except ConfigurationError as exc:
        raise SystemExit(str(exc)) from None
    return application
