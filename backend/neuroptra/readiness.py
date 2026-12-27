"""Whether everything NeurOptra depends on answers, for monitoring and for the command line."""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass

from sqlalchemy import text

from neuroptra import migrations
from neuroptra.runtime import Runtime

OK = "ok"
PENDING = "migrations pending"
UNAVAILABLE = "unavailable"


@dataclass(frozen=True, slots=True)
class State:
    word: str
    error: Exception | None = None


def _database(rt: Runtime) -> str:
    with rt.db.read() as db:
        db.execute(text("SELECT 1"))
        return OK if migrations.is_current(db) else PENDING


def check_services(rt: Runtime) -> dict[str, State]:
    checks: dict[str, Callable[[], object]] = {
        "database": lambda: _database(rt),
        "storage": rt.store.check,
        "queue": lambda: rt.runner.backend.check(),
    }
    states = {}
    for name, answers in checks.items():
        try:
            answer = answers()
        except Exception as exc:
            states[name] = State(UNAVAILABLE, exc)
        else:
            states[name] = State(answer if isinstance(answer, str) else OK)
    return states
