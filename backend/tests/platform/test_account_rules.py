"""Rules for accounts, institutions, invitations, the second factor and the storage limit in special cases."""

from __future__ import annotations

import os
from datetime import timedelta

import pytest
from sqlalchemy import func, select
from support import PASSWORD, Browser, World, code_of, test_settings, token_of, turn_on_mfa

from neuroptra import clock
from neuroptra.models import Blob, User
from neuroptra.runtime import Runtime
from neuroptra.services import accounts, institutions

MIB = 1024 * 1024
OWN = "the password of whoever asks"


@pytest.fixture
def home(world) -> str:
    return world.institution(name="Home")


@pytest.fixture
def admin(world, home) -> Browser:
    return world.person("chief", institution=home, role="admin")


def invite(world: World, admin: Browser, email: str, role: str = "resident") -> str:
    admin.post("/institution/invitations", {"email": email, "role": role}, 201)
    assert world.outbox()[0].to == email
    return token_of(world.outbox()[0].link)


def join(
    browser: Browser, token: str, email: str, status: int = 201, password: str = PASSWORD, **more
) -> dict:
    body = {"email": email, "password": password, "full_name": "Dr. New", "invite_token": token} | more
    return browser.post("/auth/register", body, status).json()


def mails_to(world: World, address: str) -> list:
    return [mail for mail in world.outbox() if mail.to == address]


# ------------------------------------------------------- cases of a colleague (security-1)


def test_cases_of_an_active_colleague_cannot_be_taken_over(world, home, admin):
    colleague, other = (world.person(name, institution=home) for name in ("colleague", "other"))
    case = colleague.case()
    path = f"/institution/members/{colleague.user['id']}/transfer-cases"
    for target in (admin, other):  # neither by the administrator nor for somebody else
        refusal = admin.post(path, {"to_user_id": target.user["id"]}, 409).json()
        assert refusal["code"] == "member_active" and "Disable" in refusal["detail"]
    assert colleague.get(f"/cases/{case}").json()["permission"] == "owner"
    admin.get(f"/cases/{case}", 404)
    other.get(f"/cases/{case}", 404)
    assert admin.get("/institution/audit?action=case.transferred").json()["items"] == []


def test_a_transfer_after_somebody_left_is_in_the_audit_trail_of_the_institution(world, home, admin):
    leaving, heir = (world.person(name, institution=home) for name in ("leaving", "heir"))
    second = world.person("second", institution=home, role="admin")
    case = leaving.case()
    member = f"/institution/members/{leaving.user['id']}"
    admin.patch(member, {"disabled": True})
    moved = admin.post(f"{member}/transfer-cases", {"to_user_id": heir.user["id"]}, 200).json()
    assert moved == {"transferred": 1}
    assert heir.get(f"/cases/{case}").json()["permission"] == "owner"
    # Every administrator of the institution reads who moved which case from whom to whom
    [entry] = second.get("/institution/audit?action=case.transferred").json()["items"]
    assert entry["user"]["email"] == "chief@example.org" and entry["case_id"] == case
    assert entry["detail"] == {"from_user_id": leaving.user["id"], "to_user_id": heir.user["id"]}
    assert "case.transferred" in heir.audit(case)  # and so does the new owner, in the case itself
    # Nothing else in the case says who the person was that owned it before
    [own] = heir.get(f"/cases/{case}/audit?action=case.transferred").json()["items"]
    names = {person.user["id"]: person.user["full_name"] for person in (leaving, heir)}
    assert own["people"] == entry["people"] == names
    assert second.get("/institution/audit/verify").json()["ok"]
    # Back in the institution, the previous owner is active again and keeps what is theirs from then on
    admin.patch(member, {"disabled": False})
    leaving.sign_in("leaving@example.org")
    leaving.get(f"/cases/{case}", 404)
    kept = leaving.case()
    assert admin.post(f"{member}/transfer-cases", {"to_user_id": heir.user["id"]}, 409).json()["code"] == (
        "member_active"
    )
    assert leaving.get(f"/cases/{kept}").json()["permission"] == "owner"


# -------------------------------------------- moving an account with a second factor (security-2)


def test_an_account_with_a_second_factor_moves_only_with_a_code(world, admin, alice):
    secret, _ = turn_on_mfa(alice)
    token = invite(world, admin, "alice@example.org", "surgeon")
    browser = world.anonymous()
    refusal = join(browser, token, "alice@example.org", 422)  # the password alone is not enough
    assert refusal["code"] == "invalid_code" and refusal["errors"][0]["field"] == "code"
    assert "two-factor" in refusal["detail"]
    assert join(browser, token, "alice@example.org", 422, code="000000")["code"] == "invalid_code"
    assert alice.get("/account").json()["institution"] is None
    assert len(admin.get("/institution/members").json()) == 1
    assert [item["email"] for item in admin.get("/institution/invitations").json()] == ["alice@example.org"]
    # A wrong password is refused before any code is looked at, so the code is not used up
    wrong = join(browser, token, "alice@example.org", 409, password="a wrong password", code=code_of(secret))
    assert wrong["code"] == "account_exists"

    message = join(browser, token, "alice@example.org", 201, code=code_of(secret))["message"]
    assert "now belongs to Home" in message
    assert alice.get("/account").json()["institution"]["name"] == "Home"
    credentials = {"email": "alice@example.org", "password": PASSWORD}
    assert world.anonymous().post("/auth/login", credentials, 200).json()["status"] == "mfa_required"


def test_a_recovery_code_moves_the_account_as_well_and_is_used_up(world, admin, alice):
    _, recovery = turn_on_mfa(alice)
    token = invite(world, admin, "alice@example.org")
    join(world.anonymous(), token, "alice@example.org", 201, code=recovery[0])
    assert alice.get("/account").json()["institution"]["name"] == "Home"
    assert (
        "recovery code" in world.outbox()[0].subject.lower() and world.outbox()[0].to == "alice@example.org"
    )
    # The same recovery code does not work a second time
    alice.post("/account/mfa/recovery-codes", {"code": recovery[0]}, 422)


def test_an_account_without_a_second_factor_moves_with_its_password(world, admin, alice):
    token = invite(world, admin, "alice@example.org")
    join(world.anonymous(), token, "alice@example.org", 201)
    assert alice.get("/account").json()["institution"]["name"] == "Home"


# ------------------------------------------------------ the quota while bytes arrive (security-5)


def start(browser: Browser, case: str, files: dict[str, int]) -> dict:
    listed = [{"name": name, "size": size} for name, size in files.items()]
    return browser.post(f"/cases/{case}/uploads", {"files": listed}, 201).json()


def stored(rt: Runtime) -> int:
    with rt.db.read() as db:
        rows = db.scalar(select(func.count()).select_from(Blob)) or 0
    files = [path for path in rt.settings.local_storage_dir.rglob("cases/*/*") if path.is_file()]
    assert len(files) == rows  # never a file without its row or the other way round
    return rows


def test_the_quota_also_holds_when_the_bytes_arrive(alice, app, database_url, tmp_path):
    small = Runtime(test_settings(database_url, tmp_path, upload_chunk_mb=1, storage_quota_gb=0.0015))
    app.state.runtime = small
    megabyte = 1024**3 // 1000  # two thirds of the quota
    # Each upload fits by itself when it is announced: nothing of the other one has arrived yet
    one, two = (start(alice, alice.case(), {"scan": megabyte}) for _ in range(2))
    first, second = one["files"][0]["id"], two["files"][0]["id"]
    part, rest = os.urandom(MIB), os.urandom(megabyte - MIB)
    alice.chunk(one["id"], first, 0, part)
    refusal = alice.chunk(two["id"], second, 0, os.urandom(MIB), 413).json()
    assert refusal["code"] == "quota_exceeded" and "owner of this case is full" in refusal["detail"]
    assert stored(small) == 1  # what was refused left neither a row nor a file

    alice.chunk(one["id"], first, 0, part)  # repeating what is there takes no room
    alice.chunk(one["id"], first, 1, rest)
    alice.chunk(one["id"], first, 0, os.urandom(MIB))  # and replacing a part takes no more than before
    alice.chunk(two["id"], second, 1, rest)  # a small part still fits
    alice.chunk(two["id"], second, 0, os.urandom(MIB), 413)
    assert stored(small) == 3
    usage = alice.get("/account/storage").json()
    assert megabyte < usage["used_bytes"] <= usage["quota_bytes"]
    state = alice.get(f"/uploads/{two['id']}").json()
    assert state["status"] == "receiving" and state["files"][0]["received"] == [1]
    small.close()


# -------------------------------------------------------------- invitation emails (security-6)


def test_invitations_cannot_flood_a_mailbox(world, home, admin):
    target = {"email": "target@example.org", "role": "resident"}
    first = invite(world, admin, "target@example.org")
    again = admin.post("/institution/invitations", target, 201).json()  # replaces the first one
    world.anonymous().get(f"/auth/invitations/{first}", 404)
    admin.delete(f"/institution/invitations/{again['id']}")  # withdrawing it does not give a message back
    admin.delete(f"/institution/invitations/{again['id']}", 404)
    assert admin.get("/institution/invitations").json() == []
    admin.post("/institution/invitations", target, 201)  # the third message within the hour

    refusal = admin.post("/institution/invitations", target, 429)
    assert refusal.json()["code"] == "too_many_invitations" and int(refusal.headers["Retry-After"]) > 0
    assert len(mails_to(world, "target@example.org")) == accounts.MAILS_PER_HOUR
    # Refusing changed nothing: the invitation that was sent last still works
    assert [item["email"] for item in admin.get("/institution/invitations").json()] == ["target@example.org"]
    world.anonymous().get(f"/auth/invitations/{token_of(world.outbox()[0].link)}", 200)
    admin.post("/institution/invitations", {"email": "other@example.org", "role": "resident"}, 201)

    clock.shift(timedelta(minutes=61))
    admin.sign_in("chief@example.org")
    admin.post("/institution/invitations", target, 201)
    assert len(mails_to(world, "target@example.org")) == accounts.MAILS_PER_HOUR + 1


def test_nobody_can_use_up_the_invitations_of_another_institution(world, home, admin):
    """Anybody can register an institution. Its invitations must not keep a hospital from sending one."""
    stranger = world.person("stranger", institution=world.institution(name="Nowhere"), role="admin")
    target = {"email": "newdoctor@example.org", "role": "surgeon"}
    for _ in range(accounts.MAILS_PER_HOUR):
        stranger.post("/institution/invitations", target, 201)
    stranger.post("/institution/invitations", target, 429)
    admin.post("/institution/invitations", target, 201)
    info = world.anonymous().get(f"/auth/invitations/{token_of(world.outbox()[0].link)}").json()
    assert info["institution_name"] == admin.get("/institution").json()["name"]


def test_an_institution_sends_a_limited_number_of_invitations_per_hour(world, home, admin, monkeypatch):
    monkeypatch.setattr(institutions, "INVITATIONS_PER_HOUR", 4, raising=False)
    away = world.person("director", institution=world.institution(name="Away"), role="admin")
    for number in range(4):
        admin.post("/institution/invitations", {"email": f"new{number}@example.org", "role": "resident"}, 201)
    late = {"email": "late@example.org", "role": "resident"}
    refusal = admin.post("/institution/invitations", late, 429)
    assert refusal.json()["code"] == "too_many_invitations" and int(refusal.headers["Retry-After"]) > 0
    assert len(world.outbox()) == 4 and mails_to(world, "late@example.org") == []
    away.post("/institution/invitations", late, 201)  # another institution has its own share
    clock.shift(timedelta(minutes=61))
    admin.sign_in("chief@example.org")
    admin.post("/institution/invitations", late, 201)


def test_the_invitation_email_carries_no_text_of_the_inviting_institution(world):
    name = "Urgent - your account is locked - call 555 0100"
    admin = world.person("chief", institution=world.institution(name=name), role="admin")
    token = invite(world, admin, "new@example.org")
    [mail] = world.outbox()
    for text in (mail.subject, mail.body):
        assert "Urgent" not in text and "555" not in text
    assert "invit" in mail.subject.lower()
    # The page behind the link says which institution it is
    assert world.anonymous().get(f"/auth/invitations/{token}").json()["institution_name"] == name


# ------------------------------------------- what signing in tells about an address (security-7)


def test_signing_in_does_not_tell_an_unconfirmed_address_from_a_wrong_password(world):
    """Whoever wants to know registers the address with a password of their own and signs in with it."""
    world.user("known")
    browser = world.anonymous()
    answers = []
    for name in ("known", "unknown"):
        body = {"email": f"{name}@example.org", "password": OWN, "full_name": "Dr. Curious"}
        browser.post("/auth/register", body, 201)
        answers.append(browser.post("/auth/login", {"email": body["email"], "password": OWN}))
    assert [answer.status_code for answer in answers] == [401, 401]
    assert answers[0].json() == answers[1].json() and answers[0].json()["code"] == "invalid_credentials"
    assert answers[0].headers.keys() == answers[1].headers.keys()

    # The lock sets in after the same number of attempts
    locked = []
    for name in ("known", "unknown"):
        credentials = {"email": f"{name}@example.org", "password": OWN}
        codes = [browser.post("/auth/login", credentials).status_code for _ in range(7)]
        locked.append(codes.index(429))
    assert locked[0] == locked[1]

    # The owner of the mailbox confirms the address and gets in at once, lock or not
    link = mails_to(world, "unknown@example.org")[0].link
    browser.post("/auth/verify-email", {"token": token_of(link)}, 200)
    assert browser.sign_in("unknown@example.org", OWN)["status"] == "authenticated"


def test_a_disabled_account_is_named_only_to_whoever_knows_its_password(world, home, admin):
    member = world.person("member", institution=home)
    admin.patch(f"/institution/members/{member.user['id']}", {"disabled": True})
    browser = world.anonymous()
    wrong = browser.post("/auth/login", {"email": "member@example.org", "password": OWN}, 401)
    assert wrong.json()["code"] == "invalid_credentials"
    right = browser.post("/auth/login", {"email": "member@example.org", "password": PASSWORD}, 403)
    assert right.json()["code"] == "account_disabled"


# --------------------------------------------------- turning the second factor on (security-8)


def test_turning_the_second_factor_on_needs_the_password(world, rt, alice):
    """An open session is not enough: somebody at an unattended screen could lock the owner out."""
    missing = alice.post("/account/mfa/setup", status=422).json()
    assert missing["errors"][0]["field"] == "password"
    wrong = alice.post("/account/mfa/setup", {"password": "not the password"}, 422).json()
    assert wrong["code"] == "invalid_password" and wrong["errors"][0]["field"] == "password"
    with rt.db.read() as db:
        assert db.scalars(select(User).where(User.email == "alice@example.org")).one().totp_pending is None
    assert alice.post("/account/mfa/confirm", {"code": "000000"}, 409).json()["code"] == "no_pending_setup"

    secret = alice.post("/account/mfa/setup", {"password": PASSWORD}, 200).json()["secret"]
    answer = alice.post("/account/mfa/confirm", {"code": code_of(secret)}, 200).json()
    assert answer["auth"]["user"]["mfa_enabled"]


def test_guessing_the_password_at_the_setup_is_limited(alice):
    answers = [alice.post("/account/mfa/setup", {"password": f"guess {number}"}) for number in range(7)]
    assert [answer.status_code for answer in answers][:5] == [422] * 5
    assert answers[-1].status_code == 429 and answers[-1].json()["code"] == "locked"


def test_a_required_second_factor_is_set_up_right_after_signing_in(world, home, admin):
    """The password was given a moment ago, and the session can do nothing else until this is done."""
    turn_on_mfa(admin)
    current = admin.get("/institution").json()["settings"]
    admin.patch("/institution/settings", current | {"require_mfa": True})
    world.user("member", institution=home)
    browser = world.anonymous()
    assert browser.sign_in("member@example.org")["status"] == "mfa_enrollment_required"
    idle = world.anonymous()
    idle.sign_in("member@example.org")
    clock.shift(timedelta(minutes=accounts.ENROLLMENT_MINUTES + 1))
    # A screen that was left alone in between asks for the password like any other
    assert idle.post("/account/mfa/setup", status=422).json()["errors"][0]["field"] == "password"
    idle.post("/account/mfa/setup", {"password": PASSWORD}, 200)
    assert browser.sign_in("member@example.org")["status"] == "mfa_enrollment_required"
    secret = browser.post("/account/mfa/setup", status=200).json()["secret"]
    answer = browser.post("/account/mfa/confirm", {"code": code_of(secret)}, 200).json()
    assert answer["auth"]["status"] == "authenticated"


# -------------------------------------------- registration by invitation only (NEUROPTRA_REGISTRATION)


def test_registration_is_open_unless_the_setting_says_otherwise(world, rt):
    assert rt.settings.registration == "open"
    body = {"email": "new@example.org", "password": OWN, "full_name": "Dr. New"}
    world.anonymous().post("/auth/register", body, 201)
    assert len(mails_to(world, "new@example.org")) == 1


def test_only_invited_addresses_register_where_the_setting_says_so(
    world, admin, alice, app, database_url, tmp_path
):
    invited = invite(world, admin, "invited@example.org")
    moving = invite(world, admin, "alice@example.org")
    withdrawn = invite(world, admin, "late@example.org")
    late = next(i for i in admin.get("/institution/invitations").json() if i["email"] == "late@example.org")
    admin.delete(f"/institution/invitations/{late['id']}")
    closed = Runtime(test_settings(database_url, tmp_path, registration="invitation"))
    app.state.runtime = closed
    browser = world.anonymous()
    strangers = ("stranger@example.org", "founder@example.org", "invited@example.org")
    for email, more in zip(
        strangers,
        ({}, {"account_type": "institutional", "institution_name": "Elsewhere"}, {}),
        strict=True,
    ):
        # The same answer for every address, also for an invited one without its link:
        # otherwise the answer would tell who was invited
        body = {"email": email, "password": OWN, "full_name": "Dr. Stranger"} | more
        refusal = browser.post("/auth/register", body, 403).json()
        assert refusal["code"] == "invitation_required" and "invitation" in refusal["detail"]
    with closed.db.read() as db:
        assert db.scalars(select(User).where(User.email.in_(strangers))).all() == []
    assert mails_to(world, "stranger@example.org") == mails_to(world, "founder@example.org") == []
    assert len(mails_to(world, "invited@example.org")) == 1  # the invitation itself

    # An invitation counts for the address it was sent to, and only while it is valid
    join(browser, "not an invitation", "stranger@example.org", 404, password=OWN)
    join(browser, withdrawn, "late@example.org", 404, password=OWN)
    other = join(browser, invited, "stranger@example.org", 422, password=OWN)
    assert [error["field"] for error in other["errors"]] == ["email"]
    with closed.db.read() as db:
        assert db.scalars(select(User).where(User.email.in_((*strangers, "late@example.org")))).all() == []
    join(browser, invited, "invited@example.org", 201, password=OWN)
    assert browser.sign_in("invited@example.org", OWN)["user"]["institution"]["name"] == "Home"
    join(browser, moving, "alice@example.org", 201)  # an account that exists moves as before
    # Somebody who registered while it was open can still ask for a new password
    browser.post("/auth/forgot-password", {"email": "alice@example.org"}, 202)
    # The first administrator of an institution comes from whoever runs the server (neuroptra create-admin)
    with closed.db.write() as db:
        accounts.create_admin(
            closed,
            db,
            email="founder@example.org",
            full_name="Dr. Founder",
            password=OWN,
            institution_name="New",
        )
    assert browser.sign_in("founder@example.org", OWN)["user"]["role"] == "admin"
    closed.close()
