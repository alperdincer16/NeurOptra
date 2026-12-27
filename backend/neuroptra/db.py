"""Database access: engine, column types and the unit of work.

:class:`Session` extends SQLAlchemy's session with three hooks that keep the database and the
blob store consistent: work to do just before COMMIT (the audit chain), after a successful
COMMIT (delete replaced files, wake a worker) and after a rollback (delete new files).

SQLite needs one precaution. A transaction that starts with a read and writes later fails at
once when another connection wrote in between, whatever the busy timeout. Units of work that
may write therefore take the write lock up front with BEGIN IMMEDIATE.
"""

from __future__ import annotations

import json
import logging
from collections.abc import Callable, Iterator
from contextlib import AbstractContextManager, contextmanager
from datetime import UTC, datetime
from typing import Any, TypeVar
from uuid import uuid4

from sqlalchemy import JSON, Connection, DateTime, Dialect, Engine, MetaData, create_engine, event
from sqlalchemy.dialects import postgresql, sqlite
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.engine.interfaces import DBAPIConnection
from sqlalchemy.orm import DeclarativeBase
from sqlalchemy.orm import Session as OrmSession
from sqlalchemy.types import TypeDecorator

log = logging.getLogger(__name__)

NAMING = {
    "ix": "ix_%(table_name)s_%(column_0_N_name)s",
    "uq": "uq_%(table_name)s_%(column_0_N_name)s",
    "ck": "ck_%(table_name)s_%(constraint_name)s",
    "fk": "fk_%(table_name)s_%(column_0_name)s_%(referred_table_name)s",
    "pk": "pk_%(table_name)s",
}


class Base(DeclarativeBase):
    metadata = MetaData(naming_convention=NAMING)


class UtcDateTime(TypeDecorator[datetime]):
    """Timezone-aware UTC in Python on every database; SQLite has no timezone support."""

    impl = DateTime(timezone=True)
    cache_ok = True

    def process_bind_param(self, value: datetime | None, dialect: Dialect) -> datetime | None:
        if value is None:
            return None
        if value.tzinfo is None:
            raise ValueError("Naive datetimes are ambiguous; use clock.utcnow().")
        value = value.astimezone(UTC)
        return value.replace(tzinfo=None) if dialect.name == "sqlite" else value

    def process_result_value(self, value: datetime | None, dialect: Dialect) -> datetime | None:
        if value is None:
            return None
        return value.replace(tzinfo=UTC) if value.tzinfo is None else value.astimezone(UTC)


JsonColumn = JSON(none_as_null=True).with_variant(JSONB(none_as_null=True), "postgresql")


def new_id() -> str:
    return uuid4().hex


Hook = Callable[[], None]
M = TypeVar("M", bound="Base")


class Session(OrmSession):
    """A unit of work with hooks around its transaction. Always end it with commit or rollback."""

    def __init__(self, *args: Any, **kwargs: Any) -> None:
        super().__init__(*args, **kwargs)
        self._before_commit: list[Hook] = []
        self._after_commit: list[Hook] = []
        self._after_rollback: list[Hook] = []

    def before_commit(self, hook: Hook) -> None:
        """Runs inside the transaction as its last statements."""
        self._before_commit.append(hook)

    def after_commit(self, hook: Hook) -> None:
        self._after_commit.append(hook)

    def after_rollback(self, hook: Hook) -> None:
        self._after_rollback.append(hook)

    def commit(self) -> None:
        while self._before_commit:
            self._before_commit.pop(0)()
        super().commit()
        hooks = self._take_hooks(self._after_commit)
        for hook in hooks:
            _run(hook)

    def rollback(self) -> None:
        super().rollback()
        self._before_commit.clear()
        for hook in self._take_hooks(self._after_rollback):
            _run(hook)

    def close(self) -> None:
        if self._after_rollback or self._before_commit or self._after_commit:
            self.rollback()
        super().close()

    def _take_hooks(self, wanted: list[Hook]) -> list[Hook]:
        taken = list(wanted)
        self._after_commit.clear()
        self._after_rollback.clear()
        return taken


def _run(hook: Hook) -> None:
    """The transaction is already decided, so a failing hook must not look like a failed request."""
    try:
        hook()
    except Exception:
        log.exception("A step after the end of a transaction failed")


def lock_row(db: OrmSession, model: type[M], key: Any) -> M | None:
    """Reads the current state of a row and holds it until the transaction ends."""
    # "of" leaves joined tables alone; PostgreSQL cannot lock the optional side of a join. With
    # "key_share" others can still add rows that refer to this one.
    return db.get(model, key, populate_existing=True, with_for_update={"of": model, "key_share": True})


def insert_if_absent(db: OrmSession, model: type[Base], **values: Any) -> None:
    """INSERT ... ON CONFLICT DO NOTHING, for rows that parallel requests may create together."""
    dialect = postgresql if db.get_bind().dialect.name == "postgresql" else sqlite
    db.execute(dialect.insert(model).values(**values).on_conflict_do_nothing())


def _dump_json(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), allow_nan=False)


def _setup_sqlite(engine: Engine) -> None:
    @event.listens_for(engine, "connect")
    def on_connect(connection: DBAPIConnection, _: object) -> None:
        connection.isolation_level = None  # type: ignore[attr-defined]  # BEGIN is ours, see below
        # The built-in lower() only knows ASCII, which would make search case-sensitive for "É"
        connection.create_function(  # type: ignore[attr-defined]
            "lower", 1, lambda text: text.lower() if isinstance(text, str) else text, deterministic=True
        )
        cursor = connection.cursor()
        cursor.execute("PRAGMA journal_mode=WAL")
        cursor.execute("PRAGMA synchronous=NORMAL")
        cursor.execute("PRAGMA foreign_keys=ON")
        cursor.execute("PRAGMA secure_delete=ON")
        cursor.close()

    @event.listens_for(engine, "begin")
    def on_begin(connection: Connection) -> None:
        immediate = connection.get_execution_options().get("write_lock", False)
        connection.exec_driver_sql("BEGIN IMMEDIATE" if immediate else "BEGIN")


class Database:
    def __init__(self, url: str, *, pool_size: int = 10) -> None:
        self.url = url
        self.is_sqlite = url.startswith("sqlite")
        options: dict[str, Any] = {
            "json_serializer": _dump_json,
            # Statement parameters contain case names and notes; keep them out of error messages.
            "hide_parameters": True,
        }
        if self.is_sqlite:
            options["connect_args"] = {"timeout": 30}
        else:
            options |= {"pool_size": pool_size, "max_overflow": pool_size, "pool_pre_ping": True}
        self.engine = create_engine(url, **options)
        if self.is_sqlite:
            _setup_sqlite(self.engine)
        self._writer = self.engine.execution_options(write_lock=True)

    def session(self, *, write: bool) -> Session:
        # Objects stay readable after commit: responses are built from them, and request bodies
        # are received while no transaction is open.
        return Session(bind=self._writer if write else self.engine, expire_on_commit=False)

    @contextmanager
    def _unit(self, *, write: bool) -> Iterator[Session]:
        session = self.session(write=write)
        try:
            yield session
            session.commit()
        except BaseException:
            session.rollback()
            raise
        finally:
            session.close()

    def read(self) -> AbstractContextManager[Session]:
        """``with db.read() as session`` for queries."""
        return self._unit(write=False)

    @contextmanager
    def snapshot(self) -> Iterator[Session]:
        """Like ``read``, but all queries see the database as it was at the first one."""
        with self.read() as session:
            if not self.is_sqlite:  # where every transaction works like this
                session.connection(execution_options={"isolation_level": "REPEATABLE READ"})
            yield session

    def write(self) -> AbstractContextManager[Session]:
        """``with db.write() as session``: commits at the end, rolls back on any exception."""
        return self._unit(write=True)

    def dispose(self) -> None:
        self.engine.dispose()
