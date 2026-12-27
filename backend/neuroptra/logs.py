"""Structured logs without patient data.

Log lines carry identifiers, durations and error types. Request paths are logged as route
templates and query strings not at all, because a search box may contain a patient's name.
"""

from __future__ import annotations

import json
import logging
import sys
from collections.abc import Iterable
from contextvars import ContextVar
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from neuroptra.config import Settings

request_id: ContextVar[str | None] = ContextVar("request_id", default=None)
job_id: ContextVar[str | None] = ContextVar("job_id", default=None)
# File names of the current job. They often contain a patient's name and tend to appear in the
# messages of file errors.
private_names: ContextVar[frozenset[str]] = ContextVar("private_names", default=frozenset())

_STANDARD = frozenset(logging.LogRecord("", 0, "", 0, "", None, None).__dict__) | {
    "message",
    "asctime",
    "taskName",
    "color_message",
}


def _context(record: logging.LogRecord) -> dict[str, Any]:
    extra = {key: value for key, value in record.__dict__.items() if key not in _STANDARD}
    if (current := request_id.get()) is not None:
        extra.setdefault("request_id", current)
    if (job := job_id.get()) is not None:
        extra.setdefault("job_id", job)
    return extra


class _Formatter(logging.Formatter):
    def traceback(self, record: logging.LogRecord) -> str:
        text = self.formatException(record.exc_info) if record.exc_info else ""
        for name in sorted(private_names.get(), key=len, reverse=True):
            text = text.replace(name, "[file]")
        return text


class JsonFormatter(_Formatter):
    def format(self, record: logging.LogRecord) -> str:
        entry: dict[str, Any] = {
            "time": datetime.fromtimestamp(record.created, UTC).isoformat(timespec="milliseconds"),
            "level": record.levelname.lower(),
            "logger": record.name,
            "message": record.getMessage(),
            **_context(record),
        }
        if record.exc_info:
            entry["traceback"] = self.traceback(record)
        return json.dumps(entry, ensure_ascii=False, default=str)


class TextFormatter(_Formatter):
    def format(self, record: logging.LogRecord) -> str:
        time = datetime.fromtimestamp(record.created).strftime("%H:%M:%S")
        extra = " ".join(f"{key}={value}" for key, value in _context(record).items())
        line = f"{time} {record.levelname[0]} {record.name}: {record.getMessage()} {extra}".rstrip()
        return f"{line}\n{self.traceback(record)}" if record.exc_info else line


def names_in(paths: Iterable[Path]) -> frozenset[str]:
    """What must not appear in the log when one of these files causes an error."""
    parts = {part for path in paths for part in path.parts}
    return frozenset(part for part in parts if len(part) >= 3)


def _only_steps(record: logging.LogRecord) -> bool:
    """Alembic describes the database each time somebody asks whether the schema is up to date."""
    return record.levelno > logging.INFO or str(record.msg).startswith("Running")


def configure(settings: Settings) -> None:
    """One handler for everything, including the web server and the worker."""
    as_json = settings.log_format == "json" or (settings.log_format == "auto" and settings.is_production)
    handler = logging.StreamHandler(sys.stderr)
    handler.setFormatter(JsonFormatter() if as_json else TextFormatter())
    root = logging.getLogger()
    root.handlers[:] = [handler]
    root.setLevel(settings.log_level)
    for name in ("uvicorn", "uvicorn.error", "celery"):
        logger = logging.getLogger(name)
        logger.handlers.clear()
        logger.propagate = True
    # Replaced by our own access log: uvicorn's contains full URLs
    access = logging.getLogger("uvicorn.access")
    access.handlers.clear()
    access.propagate = False
    # Talkative libraries. Those that send requests log full addresses.
    for name in (
        *("botocore", "boto3", "s3transfer", "urllib3", "httpx", "httpx2", "httpcore"),
        *("fontTools", "PIL", "nibabel", "trimesh"),
    ):
        logging.getLogger(name).setLevel(logging.WARNING)
    logging.getLogger("alembic.runtime.migration").addFilter(_only_steps)
    # Its messages can quote patient names from malformed headers
    logging.getLogger("pydicom").setLevel(logging.CRITICAL)
