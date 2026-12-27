"""Private directories for the short time imaging libraries need plain files.

Every process owns one directory below the configured parent and holds a lock in it. A
directory whose lock is free belongs to a process that died; :meth:`WorkArea.sweep` removes it
with whatever plaintext was left behind.
"""

from __future__ import annotations

import fcntl
import logging
import os
import shutil
import tempfile
import threading
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path

log = logging.getLogger(__name__)

_LOCK = "lock"


class WorkArea:
    def __init__(self, parent: Path) -> None:
        self._parent = parent
        self._mutex = threading.Lock()
        self._own: Path | None = None
        self._lock_descriptor: int | None = None

    def _own_directory(self) -> Path:
        with self._mutex:
            while self._own is None:
                self._parent.mkdir(parents=True, exist_ok=True, mode=0o700)
                own = Path(tempfile.mkdtemp(prefix="process-", dir=self._parent))  # mode 0700
                descriptor = os.open(own / _LOCK, os.O_RDWR | os.O_CREAT, 0o600)
                fcntl.flock(descriptor, fcntl.LOCK_EX)
                if (own / _LOCK).exists():
                    self._own, self._lock_descriptor = own, descriptor
                else:  # swept by another process in the instant before the lock was taken
                    os.close(descriptor)
            return self._own

    @contextmanager
    def directory(self, label: str) -> Iterator[Path]:
        """A new directory only this user can enter. Removed on exit, whatever happened."""
        path = Path(tempfile.mkdtemp(prefix=f"{label}-", dir=self._own_directory()))
        try:
            yield path
        finally:
            _remove(path)

    def sweep(self) -> int:
        """Removes what processes that no longer run left behind."""
        removed = 0
        if not self._parent.is_dir():
            return removed
        for path in self._parent.glob("process-*"):
            if path == self._own:
                continue
            try:
                descriptor = os.open(path / _LOCK, os.O_RDWR)
            except FileNotFoundError:
                continue  # being created or removed by its owner right now
            try:
                fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                continue  # its owner is alive
            else:
                _remove(path)
                removed += 1
            finally:
                os.close(descriptor)
        if removed:
            log.warning("Removed %d work directories of processes that did not end properly", removed)
        return removed

    def close(self) -> None:
        with self._mutex:
            if self._own is not None:
                _remove(self._own)
                self._own = None
            if self._lock_descriptor is not None:
                os.close(self._lock_descriptor)
                self._lock_descriptor = None


def _remove(path: Path) -> None:
    # Unpacked archives may contain directories without write permission
    for root, directories, _ in os.walk(path):
        for name in directories:
            os.chmod(os.path.join(root, name), 0o700)
    shutil.rmtree(path)
