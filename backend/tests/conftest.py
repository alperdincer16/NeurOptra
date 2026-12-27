"""Shared by all tests: no configuration of the machine they run on may leak into them."""

from __future__ import annotations

import os

import pytest

TEST_DATABASE = "NEUROPTRA_TEST_DATABASE_URL"  # a PostgreSQL database the platform tests may empty


@pytest.fixture(scope="session", autouse=True)
def _clean_environment():
    kept = {name: os.environ.pop(name) for name in list(os.environ) if name.startswith("NEUROPTRA_")}
    if TEST_DATABASE in kept:
        os.environ[TEST_DATABASE] = kept[TEST_DATABASE]
    os.environ["NEUROPTRA_ENV_FILE"] = ""
    yield
    del os.environ["NEUROPTRA_ENV_FILE"]
    os.environ.update(kept)
