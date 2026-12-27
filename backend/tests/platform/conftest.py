"""A complete application for every test: its own database, file storage and keys."""

from __future__ import annotations

import os
import shutil
from collections.abc import Iterator

import fake_imaging
import pytest
from sqlalchemy import create_engine, make_url, text
from support import Browser, World

from neuroptra import clock, engine, migrations
from neuroptra.config import Settings, generate_master_key, generate_secret_key, load_settings
from neuroptra.db import Base, Database
from neuroptra.runtime import Runtime

POSTGRES = os.environ.get("NEUROPTRA_TEST_DATABASE_URL")
SECRETS = {"secret_key": generate_secret_key(), "master_key": generate_master_key()}


def _postgres(address: str) -> str:
    """The given database, or one next to it for each of several test processes."""
    url = make_url(address.replace("postgresql://", "postgresql+psycopg://"))
    if worker := os.environ.get("PYTEST_XDIST_WORKER"):
        name = f"{url.database}_{worker}"
        server = create_engine(url, isolation_level="AUTOCOMMIT")
        with server.connect() as connection:
            known = text("SELECT count(*) FROM pg_database WHERE datname = :name")
            if not connection.scalar(known, {"name": name}):
                connection.execute(text(f'CREATE DATABASE "{name}"'))
        server.dispose()
        url = url.set(database=name)
    return url.render_as_string(hide_password=False)


@pytest.fixture(scope="session")
def _migrated(tmp_path_factory) -> Iterator[str]:
    """A database with the schema and without rows. Creating it once saves a second per test."""
    if POSTGRES:
        url = _postgres(POSTGRES)
    else:
        url = f"sqlite:///{tmp_path_factory.mktemp('database') / 'empty.sqlite3'}"
    database = Database(url)
    migrations.upgrade(database)
    database.dispose()
    yield url


@pytest.fixture
def database_url(_migrated, tmp_path) -> str:
    if not POSTGRES:
        shutil.copyfile(_migrated.removeprefix("sqlite:///"), tmp_path / "test.sqlite3")
        return f"sqlite:///{tmp_path / 'test.sqlite3'}"
    database = Database(_migrated)
    tables = ", ".join(f'"{name}"' for name in Base.metadata.tables)
    with database.write() as db:
        db.execute(text("SET LOCAL session_replication_role = replica"))  # the audit trail refuses it
        db.execute(text(f"TRUNCATE {tables}"))
    database.dispose()
    return _migrated


@pytest.fixture
def settings(database_url, tmp_path) -> Settings:
    return test_settings(database_url, tmp_path)


def test_settings(database_url: str, directory, **values) -> Settings:
    return load_settings(
        **{
            "env": "test",
            "var_dir": directory / "var",
            "database_url": database_url,
            "public_url": "https://testserver",
            "job_backend": "inline",
            "auth_floor_ms": 0,
            "argon2_time_cost": 1,
            "argon2_memory_kib": 8,
            "argon2_parallelism": 1,
            "log_level": "WARNING",
            **SECRETS,
            **values,
        }
    )


test_settings.__test__ = False  # not a test, whatever its name says


@pytest.fixture(scope="session")
def _application(_migrated, tmp_path_factory):
    from neuroptra.main import create_app

    return create_app(test_settings(_migrated, tmp_path_factory.mktemp("application")))


@pytest.fixture
def rt(settings) -> Iterator[Runtime]:
    runtime = Runtime(settings)
    yield runtime
    runtime.close()


@pytest.fixture
def app(_application, rt):
    """The application is built once; every test gives it a runtime of its own."""
    _application.state.runtime = rt
    return _application


@pytest.fixture
def world(app, rt) -> World:
    return World(app, rt)


@pytest.fixture
def alice(world) -> Browser:
    return world.person("alice")


@pytest.fixture
def bob(world) -> Browser:
    return world.person("bob")


@pytest.fixture(autouse=True)
def _present_time():
    yield
    clock.reset()


@pytest.fixture(autouse=True)
def _fake_library(request):
    """Tests marked ``real_library`` use the imaging library itself."""
    if request.node.get_closest_marker("real_library") is None:
        engine.overrides.update(fake_imaging.OVERRIDES)
    yield
    engine.overrides.clear()
