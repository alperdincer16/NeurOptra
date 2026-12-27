"""Run by Alembic, either through ``neuroptra.migrations`` or through the ``alembic`` command."""

from __future__ import annotations

from typing import Any, Literal

from alembic import context
from alembic.autogenerate.api import AutogenContext
from sqlalchemy import JSON, Connection

from neuroptra import models  # noqa: F401  (fills the metadata)
from neuroptra.db import Base, Database, UtcDateTime
from neuroptra.migrations import exclusive


def _render(kind: str, item: Any, autogen: AutogenContext) -> str | Literal[False]:
    """Migrations describe the past, so they must not use types that the program may change."""
    if kind == "type" and isinstance(item, UtcDateTime):
        return "sa.DateTime(timezone=True)"
    if kind == "type" and isinstance(item, JSON):
        autogen.imports.add("from sqlalchemy.dialects import postgresql")
        return 'sa.JSON().with_variant(postgresql.JSONB(), "postgresql")'
    return False


def _run(connection: Connection) -> None:
    context.configure(
        connection=connection,
        target_metadata=Base.metadata,
        render_item=_render,
        # SQLite cannot change a table in place. Later migrations get a copy-and-move there.
        render_as_batch=connection.dialect.name == "sqlite",
    )
    with context.begin_transaction():
        context.run_migrations()


def _run_online() -> None:
    given = context.config.attributes.get("connection")
    if given is not None:
        _run(given)
        return
    from neuroptra.config import load_settings

    database = Database(load_settings().sqlalchemy_url, pool_size=1)
    try:
        with exclusive(database) as connection:
            _run(connection)
    finally:
        database.dispose()


def _run_offline() -> None:
    """``alembic upgrade head --sql`` prints the statements instead of running them."""
    from neuroptra.config import load_settings

    context.configure(
        url=load_settings().sqlalchemy_url,
        target_metadata=Base.metadata,
        literal_binds=True,
        dialect_opts={"paramstyle": "named"},
    )
    with context.begin_transaction():
        context.run_migrations()


if context.is_offline_mode():
    _run_offline()
else:
    _run_online()
