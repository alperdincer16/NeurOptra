"""The command line, as an administrator of the server uses it."""

from __future__ import annotations

import io
import os
import re
import subprocess
import sys
from datetime import timedelta

import pytest
from fake_smtp import certificate, mail_server
from sqlalchemy import text
from support import PASSWORD, SECRETS, Browser, code_of, tamper, test_settings, turn_on_mfa

from neuroptra import audit, cli, clock, engine
from neuroptra.config import BACKEND_DIR, generate_master_key
from neuroptra.jobs.runner import InlineBackend
from neuroptra.models import AuditEntry, Institution, User
from neuroptra.runtime import Runtime


@pytest.fixture
def run(database_url, tmp_path, monkeypatch, capsys):
    """Runs a command on the database of the test. Returns its exit status and what it printed."""

    def call(*arguments: str, given: str = "", **changes) -> tuple[int, str, str]:
        settings = test_settings(changes.pop("database_url", database_url), tmp_path, **changes)
        monkeypatch.setattr(cli, "load_settings", lambda: settings)
        monkeypatch.setattr(sys, "stdin", io.StringIO(given))
        capsys.readouterr()
        status = cli.main(arguments)
        return status, *capsys.readouterr()

    return call


def new_admin(run, *place: str, email: str = "grace@example.org", password: str = PASSWORD):
    options = ["--email", email, "--name", "Dr. Grace", *place, "--password-stdin"]
    return run("create-admin", *options, given=f"{password}\n")


# ---------------------------------------------------------------------------------- accounts


def test_the_first_administrator(run, app, rt):
    status, output, _ = new_admin(run, "--institution", "General Hospital")
    assert status == 0 and "grace@example.org is now an administrator of General Hospital" in output
    assert PASSWORD not in output
    grace = Browser(app)
    state = grace.sign_in("grace@example.org")
    assert state["user"]["role"] == "admin" and state["user"]["institution"]["name"] == "General Hospital"
    entries = grace.get("/institution/audit").json()["items"]
    made = [entry for entry in entries if entry["detail"].get("by") == "command line"]
    assert {entry["action"] for entry in made} == {"institution.created", "institution.member_joined"}
    assert [entry["user"] for entry in made] == [None, None]
    assert grace.get("/institution/audit/verify").json()["ok"]


def test_a_second_administrator(run, world, app, rt):
    home = world.institution(name="General Hospital")
    status, _, problem = new_admin(run, "--institution", "general hospital")
    assert status == 1 and home in problem and "--institution-id" in problem
    assert new_admin(run, "--institution-id", home)[0] == 0
    grace = Browser(app)
    assert grace.sign_in("grace@example.org")["user"]["institution"]["id"] == home
    place = ("--institution", "General Hospital", "--same-name")
    assert new_admin(run, *place, email="other@example.org")[0] == 0
    with rt.db.read() as db:
        assert db.query(Institution).count() == 2


def test_an_administrator_that_cannot_be_created(run, world, rt):
    world.user("ada")
    place = ("--institution", "New Hospital")
    attempts = [
        (new_admin(run, *place, email="ada@example.org"), "already an account"),
        (new_admin(run, *place, email="grace"), "Email: Enter a valid email address."),
        (new_admin(run, *place, password="password1234"), "too common"),
        (new_admin(run, *place, password=""), "at least 12"),
        (new_admin(run, "--institution-id", "unknown"), "no institution with this id"),
        (new_admin(run, "--institution", " "), "Institution: "),
        (run("create-admin", "--email", "g@example.org", "--name", "G", *place), "--password-stdin"),
    ]
    for (status, output, problem), reason in attempts:
        assert status == 1 and output == "" and reason in problem, (reason, problem)
    with rt.db.read() as db:
        assert db.query(User).count() == 1 and db.query(Institution).count() == 0


def test_somebody_who_lost_the_second_factor(run, world, alice, app):
    turn_on_mfa(alice)
    credentials = {"email": "alice@example.org", "password": PASSWORD}
    assert Browser(app).post("/auth/login", credentials, 200).json()["status"] == "mfa_required"
    status, output, _ = run("reset-mfa", "Alice@Example.org")
    assert status == 0 and "turned off" in output
    alice.get("/cases", 401)  # every device is signed out
    assert alice.sign_in("alice@example.org")["status"] == "authenticated"
    assert "turned off" in world.outbox()[0].subject
    turn_on_mfa(alice)  # with another phone
    run("reset-mfa", "alice@example.org")
    assert "not turned on" in run("reset-mfa", "alice@example.org")[1]
    assert run("reset-mfa", "nobody@example.org")[0] == 1


def test_somebody_who_forgot_the_password(run, rt, world, alice, app):
    """On a server without mail there is no other way."""

    def new(email: str, password: str) -> tuple[int, str, str]:
        return run("reset-password", email, "--password-stdin", given=f"{password}\n")

    turn_on_mfa(alice)
    for _ in range(12):  # many wrong attempts lock the account
        Browser(app).post("/auth/login", {"email": "alice@example.org", "password": "wrong password"})
    status, output, _ = new("Alice@Example.org", "the lamp is on the left")
    assert status == 0 and "alice@example.org has a new password" in output
    alice.get("/cases", 401)  # every device is signed out
    again = {"email": "alice@example.org", "password": "the lamp is on the left"}
    assert Browser(app).post("/auth/login", again, 200).json()["status"] == "mfa_required"
    Browser(app).post("/auth/login", again | {"password": PASSWORD}, 401)
    assert "password" in world.outbox()[0].subject.lower()
    with rt.db.read() as db:
        entry = db.query(AuditEntry).filter_by(action="auth.password_reset").one()
        assert "command line" in entry.detail and "lamp" not in entry.detail

    assert "too common" in new("alice@example.org", "password1234")[2]
    assert "no account with this address" in new("nobody@example.org", "the lamp is on the left")[2]
    Browser(app).post("/auth/login", again, 200)  # both changed nothing
    assert "--password-stdin" in run("reset-password", "alice@example.org")[2]


# ------------------------------------------------------------------------------ patient data


def test_replacing_the_master_key(run, database_url, tmp_path, alice, bob, app):
    case, other = alice.case(), bob.case()
    series = alice.series(case)
    address = f"/series/{series['id']}/volume"
    voxels = alice.get(address).content
    secret, _ = turn_on_mfa(alice)
    bob.post("/account/mfa/setup", {"password": PASSWORD}, 200)  # begun, not confirmed

    old, new = SECRETS["master_key"], generate_master_key()
    status, _, problem = run("rotate-master-key", master_key=new)
    assert status == 1 and "NEUROPTRA_MASTER_KEY_PREVIOUS" in problem and old not in problem

    both = {"master_key": new, "master_key_previous": old}
    status, output, _ = run("rotate-master-key", **both)
    assert status == 0 and "Moved 2 cases and 2 second factors" in output
    assert "Moved 0 cases and 0 second factors" in run("rotate-master-key", **both)[1]

    alice.get(address, 500)  # a process that still has the old key only
    after = Runtime(test_settings(database_url, tmp_path, master_key=new))
    try:
        app.state.runtime = after
        assert alice.get(address).content == voxels
        browser = Browser(app)
        browser.take(browser.post("/auth/login", {"email": "alice@example.org", "password": PASSWORD}).json())
        browser.post("/auth/mfa", {"code": code_of(secret)}, 200)
        bob.series(other)
        assert audit.verify(after.db, after.signing_keys, audit.PLATFORM) == audit.Verification(True, 1, None)
    finally:
        after.close()


def test_retention(run, world, app):
    home = world.institution(archived_retention_days=30)
    owner = world.person("owner", institution=home)
    case = owner.case(case_identifier="Smith-1950")
    owner.patch(f"/cases/{case}", {"status": "archived"})
    assert "0 cases past" in run("retention")[1]
    clock.shift(timedelta(days=31))
    status, output, _ = run("retention", "--dry-run")
    assert status == 0 and f"would delete  {case}" in output and "1 case past" in output
    owner.sign_in("owner@example.org")
    owner.get(f"/cases/{case}")
    status, output, problem = run("retention")
    assert status == 0 and f"deleted  {case}" in output
    assert "Smith" not in output + problem  # an identifier may point to a patient
    owner.get(f"/cases/{case}", 404)


def test_verifying_the_audit_trail(run, rt, world, alice):
    home = world.institution(name="General Hospital")
    world.person("owner", institution=home)
    status, output, _ = run("verify-audit")
    assert status == 0 and "intact  General Hospital: 1 entry" in output and "0 broken" in output
    tamper(rt, "UPDATE audit_entries SET ip = '10.0.0.1' WHERE chain = :chain AND seq = 1", chain=home)
    status, output, _ = run("verify-audit")
    assert status == 1 and f"BROKEN  General Hospital (chain {home})" in output and "1 broken" in output


def test_cleaning_up(run, rt, alice, monkeypatch):
    case = alice.case()
    alice.start_upload(case, {"a.nii": b"x" * 10})
    clock.shift(timedelta(hours=25))
    assert run("cleanup")[0] == 0
    assert list(rt.store.list(f"cases/{case}")) == []

    def broken(*_):
        raise OSError("away")

    monkeypatch.setattr(cli.maintenance.plans, "thin_history", broken)
    status, _, problem = run("cleanup")
    assert status == 1 and "These steps failed, see the log above: plan history." in problem


# ------------------------------------------------------------------------------ configuration


def test_the_state_of_the_server(run):
    status, output, _ = run("check-config", trusted_proxies="10.0.0.0/8")
    assert status == 0 and output.count("[ok]") == 3
    assert "Email            not sent" in output and "10.0.0.0/8" in output
    for secret in (*SECRETS.values(), "neuroptra:geheim"):
        assert secret not in output

    away = "postgresql://neuroptra:geheim@127.0.0.1:1/neuroptra"
    status, output, problem = run("check-config", database_url=away)
    assert status == 1 and "[unavailable]" in output and "The database cannot be used:" in problem
    assert "geheim" not in output + problem and "Traceback" not in problem
    status, _, problem = run("verify-audit", database_url=away)
    assert status == 1 and "The database refused:" in problem and "Traceback" not in problem


def test_the_number_of_workers(run, monkeypatch):
    """Without one every job waits forever, and nothing else would say so."""
    assert "Workers" not in run("check-config")[1]  # jobs run in the process of the API
    for answer, line, warned in ((lambda *_: 2, "2", False), (lambda *_: 0, "0", True)):
        monkeypatch.setattr(InlineBackend, "workers", answer)
        status, output, problem = run("check-config")
        assert status == 0 and f"\nWorkers          {line}\n" in output
        assert ("No background worker answers" in problem) is warned


def test_installed_models(run, tmp_path, monkeypatch):
    model = {
        "id": "a",
        "name": "Tumor regions",
        "version": "1.2",
        "structures": ["tumor"],
        "required_sequences": ["T1C", "FLAIR"],
        "available": True,
        "reason": "",
        "license": "Apache-2.0",
        "intended_use": "Research",
    }
    other = model | {"id": "b", "name": "Vessels", "version": "", "available": False, "reason": "No torch."}

    def check(models, **changes):
        monkeypatch.setitem(engine.overrides, "segmentation.auto:model_registry", models)
        status, output, problem = run("check-config", **changes)
        assert status == 0  # everything else works without them
        return output, problem

    output, problem = check(lambda: [model, other])
    assert "\nAI models        Tumor regions 1.2  [ok]\n" in output
    assert "\n                 Vessels  [not usable]  No torch.\n" in output
    assert "Warning: 1 of 2 AI models cannot be used." in problem
    output, problem = check(lambda: [model])
    assert "Tumor regions 1.2  [ok]" in output and not problem
    output, problem = check(lambda: [])
    assert "\nAI models        none installed\n" in output and not problem

    def missing():
        raise engine.EngineUnavailableError("segmentation.auto:model_registry")

    output, problem = check(missing)
    assert "\nAI models        unknown\n" in output and "Warning: The AI models cannot be listed" in problem
    output, problem = check(lambda: [], models_dir=tmp_path)
    assert f"\nAI models        none in {tmp_path}\n" in output and not problem


def test_an_empty_database(run, tmp_path):
    empty = f"sqlite:///{tmp_path / 'empty.sqlite3'}"
    status, output, problem = run("check-config", database_url=empty)
    assert status == 1 and "[migrations pending]" in output and "neuroptra.cli migrate" in problem
    status, _, problem = run("verify-audit", database_url=empty)
    assert status == 1 and "neuroptra.cli migrate" in problem
    assert run("migrate", database_url=empty)[0] == 0
    assert run("check-config", database_url=empty)[0] == 0


def test_a_database_of_a_later_version(run, rt):
    change = text("UPDATE alembic_version SET version_num = :number")
    with rt.db.write() as db:
        number = db.scalar(text("SELECT version_num FROM alembic_version"))
        db.execute(change, {"number": "9999"})
    try:
        status, _, problem = run("migrate")
        assert status == 1 and "newer version" in problem and "Traceback" not in problem
    finally:
        with rt.db.write() as db:  # the tests that follow can have the same database
            db.execute(change, {"number": number})


def test_a_test_message(run):
    assert run("test-email", "ada@example.org")[0] == 1
    with mail_server() as server:
        mail = {"smtp_host": "localhost", "smtp_port": server.port, "smtp_security": "none"}
        assert run("test-email", "ada@example.org", **mail)[0] == 0
        server.refuse = b"550 no such mailbox"
        status, _, problem = run("test-email", "nobody@example.org", **mail)
        assert status == 1 and "no such mailbox" in problem
    assert [message["To"] for message in server.messages] == ["ada@example.org"]


def test_why_a_test_message_was_not_taken(run, tmp_path):
    """Each says which setting to look at. Whoever reads it mostly sees such a message for the first time."""

    def tried(**mail: object) -> str:
        status, _, problem = run("test-email", "ada@example.org", **{"smtp_host": "localhost", **mail})
        assert status == 1 and "Traceback" not in problem and "Errno" not in problem
        return problem

    unknown = tried(smtp_host="mail.example.invalid", smtp_port=587, smtp_security="starttls")
    assert "No server with the name mail.example.invalid was found." in unknown
    with mail_server() as server:
        port = server.port
        problem = tried(smtp_port=port, smtp_security="starttls")
        assert f"localhost does not encrypt in the expected way on port {port}. Port 587 needs" in problem
        server.refuse_login = b"535 5.7.8 wrong"
        login = {"smtp_username": "ada@example.org", "smtp_password": "a wrong password"}
        problem = tried(smtp_port=port, smtp_security="none", **login)
        assert "localhost does not accept the user name or the password: 535 5.7.8 wrong" in problem
        assert "a wrong password" not in problem
    assert f"localhost does not answer on port {port}." in tried(smtp_port=port, smtp_security="none")
    with mail_server(certificate(tmp_path)) as server:
        problem = tried(smtp_port=server.port, smtp_security="starttls")
        assert "The certificate of localhost is not valid for this name: self-signed certificate" in problem


def test_with_nothing_but_environment_variables(tmp_path):
    """The whole way in processes of their own, as in the instructions for a first installation."""

    def execute(*arguments: str, given: str | None = None, **variables: str) -> subprocess.CompletedProcess:
        return subprocess.run(
            [sys.executable, "-m", "neuroptra.cli", *arguments],
            env={"PATH": os.environ["PATH"], "NEUROPTRA_ENV_FILE": "", **variables},
            input=given,
            capture_output=True,
            text=True,
            check=False,
            cwd=BACKEND_DIR,
        )

    done = execute("check-config", NEUROPTRA_ENV="production")
    assert done.returncode == 2 and "Traceback" not in done.stderr
    for name in ("SECRET_KEY", "MASTER_KEY", "DATABASE_URL", "PUBLIC_URL", "STORAGE_DIR"):
        assert f"NEUROPTRA_{name} is not set" in done.stderr
    keys = dict(line.split("=", 1) for line in execute("generate-keys").stdout.splitlines())
    assert set(keys) == {"NEUROPTRA_SECRET_KEY", "NEUROPTRA_MASTER_KEY"}

    here = {"NEUROPTRA_VAR_DIR": str(tmp_path), "NEUROPTRA_ARGON2_MEMORY_KIB": "1024", **keys}
    options = ["--email", "grace@example.org", "--name", "Dr. Grace", "--institution", "General Hospital"]
    done = execute("create-admin", *options, "--password-stdin", given=PASSWORD, **here)
    assert done.returncode == 0, done.stderr
    assert re.search(r"administrator of General Hospital \(id [0-9a-f]{32}\)", done.stdout)
    assert (tmp_path / "neuroptra.sqlite3").exists() and not (tmp_path / "dev-keys.json").exists()
