"""The migrations produce the schema that the models describe, on both databases."""

from __future__ import annotations

import pytest
from alembic.autogenerate import compare_metadata
from alembic.migration import MigrationContext
from conftest import POSTGRES
from sqlalchemy import inspect, text
from sqlalchemy.exc import DBAPIError

from neuroptra import clock, migrations
from neuroptra.db import Base, Database
from neuroptra.models import AuditEntry


@pytest.fixture
def database(tmp_path, _migrated):
    """An empty database. On PostgreSQL that is a schema of its own next to the one of other tests."""
    if not POSTGRES:
        database = Database(f"sqlite:///{tmp_path / 'fresh.sqlite3'}")
        yield database
        database.dispose()
        return
    server = Database(_migrated)
    with server.write() as db:
        db.execute(text("DROP SCHEMA IF EXISTS fresh CASCADE"))
        db.execute(text("CREATE SCHEMA fresh"))
    database = Database(f"{_migrated}?options=-csearch_path%3Dfresh")
    yield database
    database.dispose()
    with server.write() as db:
        db.execute(text("DROP SCHEMA fresh CASCADE"))
    server.dispose()


def is_current(database: Database) -> bool:
    with database.read() as db:
        return migrations.is_current(db)


def differences(database: Database) -> list:
    with database.engine.connect() as connection:
        options = {"compare_type": True, "compare_server_default": True, "target_metadata": Base.metadata}
        return compare_metadata(MigrationContext.configure(connection, opts=options), Base.metadata)


def test_models_and_migrations_agree(database):
    assert not is_current(database)
    migrations.upgrade(database)
    assert is_current(database)
    assert differences(database) == []


def test_this_comparison_notices_a_change(database):
    migrations.upgrade(database)
    with database.write() as db:
        db.execute(text("ALTER TABLE cases DROP COLUMN pathology"))
        db.execute(text("ALTER TABLE comments ADD COLUMN mood VARCHAR(20)"))
    assert len(differences(database)) == 2


def test_migrating_again_changes_nothing_and_back_removes_everything(database):
    migrations.upgrade(database)
    migrations.upgrade(database)
    assert is_current(database)
    migrations.downgrade(database)
    assert not is_current(database)
    assert set(inspect(database.engine).get_table_names()) <= {"alembic_version"}
    migrations.upgrade(database)
    assert is_current(database) and differences(database) == []


def test_the_database_itself_protects_the_audit_trail(database):
    migrations.upgrade(database)
    with database.write() as db:
        values = {"chain": "x", "seq": 1, "action": "a", "resource_type": "t", "detail": "{}"}
        hashes = {"key_id": "k", "previous_hash": "", "hash": "h"}
        db.add(AuditEntry(id="a" * 32, created_at=clock.utcnow(), **values, **hashes))
    attempts = ["UPDATE audit_entries SET action = 'b'", "DELETE FROM audit_entries"]
    if POSTGRES:
        attempts.append("TRUNCATE audit_entries")
    for attempt in attempts:
        with pytest.raises(DBAPIError, match="cannot be changed"), database.write() as db:
            db.execute(text(attempt))
