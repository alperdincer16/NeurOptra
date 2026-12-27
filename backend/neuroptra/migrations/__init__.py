"""Creating and updating the database schema.

``python -m neuroptra.cli migrate`` or ``alembic upgrade head`` in the backend directory. A
development server does it by itself when it starts; a production server only reports that it is
not ready, because several of them may start at the same time.
"""

from __future__ import annotations

from collections.abc import Iterator
from contextlib import contextmanager
from functools import lru_cache
from pathlib import Path

from alembic import command
from alembic.config import Config
from alembic.migration import MigrationContext
from alembic.script import ScriptDirectory
from sqlalchemy import Connection

from neuroptra.db import Database, Session

_DIRECTORY = Path(__file__).resolve().parent
_LOCK = 0x4E4F5054  # "NOPT", so that only one process migrates at a time on PostgreSQL


def _config() -> Config:
    config = Config()
    config.set_main_option("script_location", str(_DIRECTORY).replace("%", "%%"))
    return config


@lru_cache(maxsize=1)
def _heads() -> frozenset[str]:
    return frozenset(ScriptDirectory.from_config(_config()).get_heads())


def is_current(db: Session) -> bool:
    """Whether the schema is the one this version of the program expects."""
    return set(MigrationContext.configure(db.connection()).get_current_heads()) == _heads()


@contextmanager
def exclusive(database: Database) -> Iterator[Connection]:
    """One transaction for all steps. Other processes that want to migrate wait for its end."""
    with database.engine.connect() as plain:
        connection = plain.execution_options(write_lock=True)  # has an effect on SQLite only
        with connection.begin():
            if connection.dialect.name == "postgresql":
                connection.exec_driver_sql(f"SELECT pg_advisory_xact_lock({_LOCK})")
            yield connection


def upgrade(database: Database, revision: str = "head") -> None:
    """Brings the schema up to date. Either everything is changed or nothing."""
    config = _config()
    with exclusive(database) as config.attributes["connection"]:
        command.upgrade(config, revision)


def downgrade(database: Database, revision: str = "base") -> None:
    config = _config()
    with exclusive(database) as config.attributes["connection"]:
        command.downgrade(config, revision)
