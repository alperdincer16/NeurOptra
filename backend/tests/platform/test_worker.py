"""A real worker with a Redis of its own, started with the command that docker-compose.yml has."""

from __future__ import annotations

import os
import re
import shutil
import signal
import socket
import subprocess
import sys
import time
from collections.abc import Callable

import pytest

from neuroptra.config import BACKEND_DIR, generate_master_key

ROOT = BACKEND_DIR.parent
OPTIONS = ["--without-heartbeat", "--without-gossip", "--without-mingle"]


def _command() -> list[str]:
    """What the service "worker" runs, without the number of its processes."""
    compose = (ROOT / "deploy" / "docker-compose.yml").read_text()
    words = re.search(r"command: \[(celery,.*?)--concurrency", compose, re.DOTALL)
    assert words
    return [word.strip() for word in words[1].split(",") if word.strip()]


def _until(condition: Callable[[], bool], seconds: float, what: str) -> None:
    end = time.monotonic() + seconds
    while not condition():
        assert time.monotonic() < end, what
        time.sleep(0.1)


def test_the_guide_starts_the_worker_like_the_containers():
    guide = (ROOT / "docs" / "DEPLOYMENT.md").read_text()
    started = [line for line in guide.splitlines() if "neuroptra.jobs.worker worker" in line]
    assert len(started) == 2 and _command()[-3:] == OPTIONS
    assert all(" ".join(OPTIONS) in line for line in started)


@pytest.mark.slow
@pytest.mark.skipif(shutil.which("redis-server") is None, reason="needs the program redis-server")
def test_a_worker_ends_when_redis_was_stopped_before_it(tmp_path):
    """As when the whole server stops, and Docker stops everything at once. A worker that goes on trying to
    reach Redis keeps Docker from starting again for minutes."""
    with socket.socket() as free:
        free.bind(("127.0.0.1", 0))
        port = free.getsockname()[1]
    queue = [
        "redis-server",
        *("--bind", "127.0.0.1", "--port", str(port), "--save", "", "--dir", str(tmp_path)),
    ]
    environment = os.environ | {
        "NEUROPTRA_ENVIRONMENT": "development",
        "NEUROPTRA_JOB_BACKEND": "celery",
        "NEUROPTRA_REDIS_URL": f"redis://127.0.0.1:{port}/0",
        "NEUROPTRA_DATABASE_URL": f"sqlite:///{tmp_path}/neuroptra.db",
        "NEUROPTRA_STORAGE_DIR": str(tmp_path / "files"),
        "NEUROPTRA_WORK_DIR": str(tmp_path / "work"),
        "NEUROPTRA_MASTER_KEY": generate_master_key(),
        "NEUROPTRA_SECRET_KEY": "only for this test, " * 3,
    }
    log = tmp_path / "worker.log"
    with log.open("w") as output:
        redis = subprocess.Popen(queue, stdout=subprocess.DEVNULL)
        worker = subprocess.Popen(
            [sys.executable, "-m", *_command(), "--concurrency", "1"],
            cwd=BACKEND_DIR,
            env=environment,
            stdout=output,
            stderr=subprocess.STDOUT,
        )
        try:
            _until(lambda: " ready." in log.read_text(), 90, "The worker did not start.")
            # Redis says nothing any more, and everything that the worker sends now waits for an answer
            redis.send_signal(signal.SIGSTOP)
            time.sleep(4)
            worker.terminate()
            time.sleep(0.5)
            redis.kill()
            _until(lambda: worker.poll() is not None, 30, "The worker was told to stop and goes on running.")
            assert worker.returncode == 0
        finally:
            for program in (redis, worker):
                program.kill()
                program.wait()
