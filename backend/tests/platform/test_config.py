"""Starting: development works without configuration, production refuses to be unsafe."""

from __future__ import annotations

import json
import subprocess
import sys

import pytest

from neuroptra.config import (
    BACKEND_DIR,
    ConfigurationError,
    Settings,
    generate_master_key,
    generate_secret_key,
    load_settings,
)


def production(tmp_path, **changes):
    values = {
        "env": "production",
        "secret_key": generate_secret_key(),
        "master_key": generate_master_key(),
        "database_url": "postgresql://neuroptra:pw@db/neuroptra",
        "public_url": "https://plan.hospital.test",
        "storage_dir": tmp_path / "files",
        "var_dir": tmp_path / "var",
    } | changes
    return load_settings(**{name: value for name, value in values.items() if value is not None})


def test_production_starts_with_everything_it_needs(tmp_path):
    settings = production(tmp_path)
    assert settings.is_production and settings.secure_cookies and not settings.dev_outbox_enabled
    assert settings.sqlalchemy_url == "postgresql+psycopg://neuroptra:pw@db/neuroptra"
    assert not (tmp_path / "var").exists()  # it never creates keys by itself


@pytest.mark.parametrize(
    ("changes", "message"),
    [
        ({"secret_key": None}, "NEUROPTRA_SECRET_KEY is not set"),
        ({"secret_key": "short"}, "NEUROPTRA_SECRET_KEY must be at least 32"),
        ({"secret_key": "a" * 64}, "NEUROPTRA_SECRET_KEY must be at least 32"),
        ({"secret_key": "please-change-me-please-change-me-now"}, "still holds a placeholder"),
        ({"master_key": None}, "NEUROPTRA_MASTER_KEY is not set"),
        ({"master_key": "no base64!"}, "NEUROPTRA_MASTER_KEY"),
        ({"master_key": "c2hvcnQ="}, "32 bytes, not 5"),
        ({"master_key": "A" * 43 + "="}, "NEUROPTRA_MASTER_KEY is not random"),
        ({"database_url": None}, "NEUROPTRA_DATABASE_URL is not set"),
        ({"database_url": "sqlite:///x.db"}, "must point to PostgreSQL"),
        ({"public_url": None}, "NEUROPTRA_PUBLIC_URL is not set"),
        ({"public_url": "http://plan.hospital.test"}, "must start with https://"),
        ({"storage_dir": None}, "NEUROPTRA_STORAGE_DIR is not set"),
        ({"storage_backend": "s3"}, "NEUROPTRA_S3_BUCKET is not set"),
        ({"job_backend": "inline"}, "inline runs imaging jobs inside web requests"),
        ({"job_backend": "celery"}, "NEUROPTRA_REDIS_URL is not set"),
        ({"trusted_proxies": "proxy"}, "NEUROPTRA_TRUSTED_PROXIES"),
        ({"master_key_previous": "x"}, "NEUROPTRA_MASTER_KEY_PREVIOUS"),
        ({"session_idle_minutes": 500}, "NEUROPTRA_SESSION_IDLE_MINUTES"),
    ],
)
def test_production_refuses_an_unsafe_configuration(tmp_path, changes, message):
    with pytest.raises(ConfigurationError, match="cannot start") as refusal:
        production(tmp_path, **changes)
    assert message in str(refusal.value)


def test_all_problems_are_reported_at_once(tmp_path):
    with pytest.raises(ConfigurationError) as refusal:
        load_settings(env="production", var_dir=tmp_path)
    text = str(refusal.value)
    for name in ("SECRET_KEY", "MASTER_KEY", "DATABASE_URL", "PUBLIC_URL", "STORAGE_DIR"):
        assert f"NEUROPTRA_{name} is not set" in text


def test_the_keys_of_a_development_machine_do_not_work_in_production(tmp_path):
    keys = load_settings(env="development", var_dir=tmp_path / "var")
    with pytest.raises(ConfigurationError, match="development keys"):
        production(tmp_path, master_key=keys.master_key.get_secret_value())


def test_secrets_do_not_appear_in_messages_or_representations(tmp_path):
    settings = production(tmp_path)
    for name in ("secret_key", "master_key", "database_url"):
        assert getattr(settings, name).get_secret_value() not in repr(settings)
    with pytest.raises(ConfigurationError) as refusal:
        production(tmp_path, secret_key="hunter2", session_idle_minutes="hunter2")
    assert "hunter2" not in str(refusal.value)


def test_development_creates_its_keys_once(tmp_path):
    first = load_settings(env="development", var_dir=tmp_path)
    second = load_settings(env="development", var_dir=tmp_path)
    assert first.master_key == second.master_key and first.secret_key == second.secret_key
    path = tmp_path / "dev-keys.json"
    assert path.stat().st_mode & 0o777 == 0o600
    assert json.loads(path.read_text())["master_key"] == first.master_key.get_secret_value()
    assert first.sqlalchemy_url == f"sqlite:///{tmp_path / 'neuroptra.sqlite3'}"
    assert first.dev_outbox_enabled and not first.secure_cookies


def test_the_outbox_exists_only_without_a_mail_server_and_outside_production(tmp_path):
    assert not load_settings(env="development", var_dir=tmp_path, smtp_host="mail").dev_outbox_enabled


def test_the_real_server_process_stops_with_a_clear_message(tmp_path):
    environment = {"PATH": "/usr/bin", "NEUROPTRA_ENV": "production", "NEUROPTRA_ENV_FILE": ""}
    environment["NEUROPTRA_VAR_DIR"] = str(tmp_path)
    done = subprocess.run(
        [sys.executable, "-c", "import neuroptra.main; neuroptra.main.app"],
        env=environment | {"PYTHONPATH": str(BACKEND_DIR)},
        capture_output=True,
        text=True,
        check=False,
    )
    assert done.returncode != 0
    assert "NEUROPTRA_MASTER_KEY is not set" in done.stderr and "Traceback" not in done.stderr
    assert list(tmp_path.iterdir()) == []


def test_production_has_neither_an_outbox_nor_a_public_description(tmp_path):
    from neuroptra.api.protection import endpoints
    from neuroptra.main import create_app

    app = create_app(production(tmp_path, database_url="postgresql://nobody@127.0.0.1:1/none"))
    paths = {endpoint.path for endpoint in endpoints(app)}
    assert "/api/auth/login" in paths
    assert "/api/dev/outbox" not in paths and app.openapi_url is None and app.docs_url is None


def test_the_example_lists_every_variable():
    """A new setting needs an explanation there, and a renamed one must not leave a stale line."""
    text = (BACKEND_DIR.parent / ".env.example").read_text()
    listed = {line[1:].partition("=")[0]: line.partition("=")[2] for line in text.splitlines() if "=" in line}
    listed = {name: value for name, value in listed.items() if name.startswith("NEUROPTRA_")}
    fields = {f"NEUROPTRA_{name.upper()}": field for name, field in Settings.model_fields.items()}
    assert listed.keys() == fields.keys()
    required = {"ENV", "PUBLIC_URL", "DATABASE_URL", "STORAGE_DIR", "REDIS_URL"}  # shown with an example
    for name, value in listed.items():
        if value and name.removeprefix("NEUROPTRA_") not in required:
            assert str(fields[name].default).lower() == value.strip('"').lower(), name
