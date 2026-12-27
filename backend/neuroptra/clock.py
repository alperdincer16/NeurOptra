"""The current time. Everything that expires asks here, so tests can move time forward."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta

_offset = timedelta(0)


def utcnow() -> datetime:
    return datetime.now(UTC) + _offset


def timestamp() -> float:
    return utcnow().timestamp()


def shift(delta: timedelta) -> None:
    """Test helper: moves the clock relative to where it is now."""
    global _offset
    _offset += delta


def reset() -> None:
    global _offset
    _offset = timedelta(0)
