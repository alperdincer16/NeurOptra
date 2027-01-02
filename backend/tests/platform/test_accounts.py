"""Registering, signing in and out, sessions and the second factor."""

from __future__ import annotations

import itertools
from datetime import timedelta
from http.cookies import SimpleCookie
from types import SimpleNamespace

import pytest
from sqlalchemy import select, text
from support import PASSWORD, code_of, next_step, token_of, turn_on_mfa

from neuroptra import clock
from neuroptra.models import RecoveryCode, User, UserSession

NEW = "a much longer passphrase"


def registration(email: str, **values) -> dict:
    return {
        "email": email,
        "password": PASSWORD,
        "full_name": "Dr. Ada Example",
        "account_type": "individual",
    } | values


# ----------------------------------------------------------------------------- registration


def test_registering_confirming_and_signing_in(world):
    browser = world.anonymous()
    browser.post("/auth/register", registration("Ada@Example.org"), 201)
    refusal = browser.post("/auth/login", {"email": "ada@example.org", "password": PASSWORD}, 401)
    assert refusal.json()["code"] == "invalid_credentials"  # the same as for an unknown address
    [email] = world.outbox()
    assert email.to == "ada@example.org"
    assert email.link.startswith("https://testserver/verify-email?token=")
    assert email.link in email.body

    browser.post("/auth/verify-email", {"token": token_of(email.link)}, 200)
    state = browser.sign_in("ada@example.org")
    assert state["status"] == "authenticated"
    assert state["user"]["role"] == "surgeon" and state["user"]["institution"] is None
    assert state["user"]["email_verified"] and not state["user"]["mfa_enabled"]
    assert browser.get("/auth/session").json() == state

    # Clicking twice is not an error
    browser.post("/auth/verify-email", {"token": token_of(email.link)}, 200)
    assert browser.post("/auth/verify-email", {"token": "x"}, 400).json()["code"] == "invalid_token"


def test_an_institution_is_created_with_its_first_administrator(world):
    browser = world.anonymous()
    body = registration("chief@example.org", account_type="institutional")
    problem = browser.post("/auth/register", body, 422).json()
    assert problem["errors"][0]["field"] == "institution_name"
    browser.post("/auth/register", body | {"institution_name": "City Hospital"}, 201)
    browser.post("/auth/verify-email", {"token": token_of(world.outbox()[0].link)}, 200)
    user = browser.sign_in("chief@example.org")["user"]
    assert user["role"] == "admin" and user["institution"]["name"] == "City Hospital"
    assert browser.get("/institution").json()["member_count"] == 1


def test_an_expired_link_can_be_replaced(world):
    browser = world.anonymous()
    browser.post("/auth/register", registration("ada@example.org"), 201)
    old = token_of(world.outbox()[0].link)
    clock.shift(timedelta(hours=49))
    browser.post("/auth/verify-email", {"token": old}, 400)
    browser.post("/auth/resend-verification", {"email": "ada@example.org"}, 202)
    browser.post("/auth/verify-email", {"token": token_of(world.outbox()[0].link)}, 200)
    browser.sign_in("ada@example.org")


def test_nobody_can_prepare_an_account_for_somebody_else(world):
    """The password that counts is the one entered with the link that was opened."""
    attacker, victim = world.anonymous(), world.anonymous()
    attacker.post("/auth/register", registration("v@example.org", password="attackers own choice"), 201)
    victim.post("/auth/register", registration("v@example.org", password=NEW, full_name="Victor"), 201)
    link = world.outbox()[0].link
    attacker.post("/auth/register", registration("v@example.org", password="attackers own choice"), 201)
    victim.post("/auth/verify-email", {"token": token_of(link)}, 200)
    attacker.post("/auth/login", {"email": "v@example.org", "password": "attackers own choice"}, 401)
    victim.sign_in("v@example.org", NEW)
    assert victim.user["full_name"] == "Victor"


@pytest.mark.parametrize(
    ("password", "part"),
    [
        ("short", "at least 12"),
        ("Password2026!!", "too common"),
        ("P@ssw0rd!!!!", "too common"),
        ("abcabcabcabcabc", "too common"),
        ("my-name-is-adalovelace", "email address"),
        ("x" * 300, "at most 256"),
    ],
)
def test_weak_passwords_are_refused_with_a_reason(world, password, part):
    answer = world.anonymous().post(
        "/auth/register", registration("adalovelace@example.org", password=password), 422
    )
    assert part in answer.json()["detail"] and password not in answer.text
    assert world.outbox() == []


def test_a_mailbox_cannot_be_flooded(world):
    browser = world.anonymous()
    for _ in range(6):
        browser.post("/auth/register", registration("ada@example.org"), 201)
        browser.post("/auth/resend-verification", {"email": "ada@example.org"}, 202)
        browser.post("/auth/forgot-password", {"email": "ada@example.org"}, 202)
    assert len(world.outbox()) == 6  # three links of each kind


def test_names_that_contain_web_addresses_are_refused(world):
    for name in ("Visit https://evil.example", "www.evil.example"):
        world.anonymous().post("/auth/register", registration("a@example.org", full_name=name), 422)


# ------------------------------------------------------------------------ nobody can find out


def test_answers_do_not_tell_whether_an_account_exists(world):
    world.user("known")
    browser = world.anonymous()
    for path, body in (
        ("/auth/register", registration("{}")),
        ("/auth/login", {"password": "not the right password"}),
        ("/auth/forgot-password", {}),
        ("/auth/resend-verification", {}),
    ):
        answers = [
            browser.post(path, body | {"email": f"{name}@example.org"}) for name in ("known", "unknown")
        ]
        assert answers[0].status_code == answers[1].status_code, path
        assert answers[0].json() == answers[1].json(), path
        assert answers[0].headers.keys() == answers[1].headers.keys(), path
    # Only the owner of the mailbox learns more
    subjects = {(email.to.partition("@")[0], email.subject) for email in world.outbox()}
    assert ("known", "You already have a NeurOptra account") in subjects
    assert ("unknown", "Confirm your email address for NeurOptra") in subjects


def test_unknown_accounts_cost_the_same_work(world, rt, monkeypatch):
    world.user("known")
    done = []

    class Counting:
        def __init__(self, hasher) -> None:
            self._hasher = hasher

        def __getattr__(self, name):
            done.append(name)
            return getattr(self._hasher, name)

    monkeypatch.setattr(rt.passwords, "_hasher", Counting(rt.passwords._hasher))
    for name in ("known", "unknown"):
        world.anonymous().post("/auth/login", {"email": f"{name}@example.org", "password": "x"}, 401)
        world.anonymous().post("/auth/register", registration(f"{name}@example.org"), 201)
    assert done == ["verify", "hash", "verify", "hash"]


@pytest.mark.parametrize(("took", "waits"), [(0.06, 0.09), (0.2, None)])
def test_answers_take_a_fixed_time(app, world, tmp_path, database_url, monkeypatch, took, waits):
    """By a clock that goes on by what an answer ``took`` whenever somebody looks at it: a busy machine can be
    slower than any limit."""
    from support import test_settings

    from neuroptra.api import auth
    from neuroptra.runtime import Runtime

    now, waited = itertools.count(0, took), []

    async def sleep(seconds: float) -> None:
        waited.append(round(seconds, 6))

    slow = Runtime(test_settings(database_url, tmp_path, auth_floor_ms=150))
    app.state.runtime = slow
    world.user("known")
    monkeypatch.setattr(auth, "time", SimpleNamespace(monotonic=lambda: next(now)))
    monkeypatch.setattr(auth, "asyncio", SimpleNamespace(sleep=sleep))
    try:
        for path, body in (
            ("/auth/login", {"password": "wrong"}),
            ("/auth/forgot-password", {}),
            ("/auth/resend-verification", {}),
            ("/auth/register", registration("")),
        ):
            for name in ("known", "unknown"):
                waited.clear()
                world.anonymous().post(path, body | {"email": f"{name}@example.org"})
                assert waited == ([waits] if waits else []), (path, name)
    finally:
        slow.close()


# -------------------------------------------------------------------------------- the session


def test_the_cookie_and_what_is_stored(world, rt):
    world.user("ada")
    browser = world.anonymous()
    response = browser.post("/auth/login", {"email": "ada@example.org", "password": PASSWORD}, 200)
    cookie = SimpleCookie(response.headers["set-cookie"])["np_session"]
    assert cookie["httponly"] and cookie["secure"] and cookie["path"] == "/"
    assert cookie["samesite"] == "Strict" and not cookie["domain"]
    with rt.db.read() as db:
        assert cookie.value not in str(db.execute(text("SELECT * FROM sessions")).all())
        assert response.json()["csrf_token"] not in str(db.execute(text("SELECT * FROM sessions")).all())


def test_signing_in_always_starts_a_new_session(world, rt):
    world.user("ada")
    browser = world.anonymous()
    body = {"email": "ada@example.org", "password": PASSWORD}
    planted = {"Cookie": "np_session=chosen-by-somebody-else"}
    browser.take(browser.post("/auth/login", body, 200, headers=planted).json())
    first = browser.http.cookies["np_session"]
    assert first != "chosen-by-somebody-else"
    browser.sign_in("ada@example.org")
    assert browser.http.cookies["np_session"] != first
    with rt.db.read() as db:
        assert len(db.scalars(select(UserSession)).all()) == 1  # the previous one has ended


def test_signing_out(alice, world):
    token = alice.http.cookies["np_session"]
    response = alice.post("/auth/logout", status=204)
    assert "Max-Age=0" in response.headers["set-cookie"]
    thief = world.anonymous()
    thief.http.cookies.set("np_session", token)
    assert thief.get("/account", 401).json()["code"] == "session_expired"
    assert alice.get("/auth/session").json()["status"] == "anonymous"
    alice.post("/auth/logout", status=204)  # again, without a session


def test_changes_need_the_token_of_this_session(alice, bob, world):
    body = {"case_identifier": "1", "name": "x"}
    for headers in ({"X-CSRF-Token": ""}, {"X-CSRF-Token": bob.csrf}, {"X-CSRF-Token": b"\xe9"}):
        assert alice.post("/cases", body, 403, headers=headers).json()["code"] == "csrf_failed"
    alice.post("/cases", body, 201)
    assert alice.http.delete("/api/account/sessions").status_code == 403  # no token at all
    # Browsers say where a request comes from. Signing in from another website is not possible.
    foreign = {"Sec-Fetch-Site": "cross-site"}
    credentials = {"email": "alice@example.org", "password": PASSWORD}
    assert world.anonymous().post("/auth/login", credentials, 403, headers=foreign).json()["code"] == (
        "csrf_failed"
    )


def test_an_idle_session_ends(alice):
    clock.shift(timedelta(minutes=29))
    alice.get("/account")
    clock.shift(timedelta(minutes=29))
    alice.get("/account")  # it was used in between
    clock.shift(timedelta(minutes=31))
    refusal = alice.get("/account", 401)
    assert refusal.json()["code"] == "session_expired"
    assert "Max-Age=0" in refusal.headers["set-cookie"]


def test_background_requests_do_not_keep_a_session_alive(alice):
    for _ in range(3):
        clock.shift(timedelta(minutes=9))
        alice.get("/cases", headers={"X-Background": "1"})
    clock.shift(timedelta(minutes=9))
    alice.get("/cases", 401, headers={"X-Background": "1"})


def test_a_session_ends_after_twelve_hours_of_work(alice):
    end = alice.get("/auth/session").json()["expires_at"]
    for _ in range(35):
        clock.shift(timedelta(minutes=20))
        alice.get("/account")
    assert alice.get("/auth/session").json()["expires_at"] == end
    clock.shift(timedelta(minutes=21))
    alice.get("/account", 401)


def test_the_institution_sets_the_idle_time(world):
    home = world.institution(idle_timeout_minutes=5)
    person = world.person("ada", institution=home)
    assert person.get("/auth/session").json()["idle_timeout_seconds"] == 300
    clock.shift(timedelta(minutes=6))
    person.get("/account", 401)


def test_people_can_see_and_end_their_sessions(world, bob):
    world.user("ada")
    laptop, phone = world.anonymous(), world.anonymous()
    laptop.sign_in("ada@example.org")
    phone.sign_in("ada@example.org")
    listed = laptop.get("/account/sessions").json()
    assert len(listed) == 2 and [item["current"] for item in listed].count(True) == 1
    assert all(item["ip"] == "203.0.113.7" for item in listed)
    other = next(item["id"] for item in listed if not item["current"])
    bob.delete(f"/account/sessions/{other}", 404)
    laptop.delete(f"/account/sessions/{other}")
    phone.get("/account", 401)
    phone.sign_in("ada@example.org")
    laptop.delete("/account/sessions")
    phone.get("/account", 401)
    laptop.get("/account")


def test_a_disabled_account_is_out_at_once(world, rt):
    person = world.person("ada")
    with rt.db.write() as db:
        db.scalars(select(User)).one().disabled_at = clock.utcnow()
    person.get("/account", 401)
    answer = world.anonymous().post("/auth/login", {"email": "ada@example.org", "password": PASSWORD}, 403)
    assert answer.json()["code"] == "account_disabled"
    world.anonymous().post("/auth/login", {"email": "ada@example.org", "password": "wrong"}, 401)


# ------------------------------------------------------------------------------------ guessing


def test_an_account_is_locked_after_five_failures(world):
    world.user("ada")
    browser = world.anonymous()
    for name in ("ada", "nobody"):
        wrong = {"email": f"{name}@example.org", "password": "wrong"}
        for _ in range(5):
            browser.post("/auth/login", wrong, 401)
        refusal = browser.post("/auth/login", wrong, 429)
        assert refusal.json()["code"] == "locked"
        assert refusal.json()["detail"].endswith("minutes, or reset your password.")
        assert 0 < int(refusal.headers["retry-after"]) <= 15 * 60 + 1
    # Not even the right password helps now, and trying does not make it longer
    browser.post("/auth/login", {"email": "ada@example.org", "password": PASSWORD}, 429)
    clock.shift(timedelta(minutes=16))
    browser.sign_in("ada@example.org")


def test_the_right_password_clears_earlier_failures(world):
    world.user("ada")
    browser = world.anonymous()
    for _ in range(3):
        for _ in range(4):
            browser.post("/auth/login", {"email": "ada@example.org", "password": "wrong"}, 401)
        browser.sign_in("ada@example.org")


def test_an_address_is_locked_after_trying_many_accounts(world):
    world.user("ada")
    browser = world.anonymous()
    for number in range(30):
        browser.post("/auth/login", {"email": f"p{number}@example.org", "password": "wrong"}, 401)
    refusal = browser.post("/auth/login", {"email": "ada@example.org", "password": PASSWORD}, 429)
    assert refusal.json()["detail"].endswith(" minutes.")  # another password would not help
    elsewhere = world.anonymous()
    elsewhere.http._transport.client = ("198.51.100.4", 1)
    elsewhere.sign_in("ada@example.org")


def test_all_addresses_of_one_ipv6_connection_count_as_one(world):
    world.user("ada")
    browser = world.anonymous()
    for number in range(30):
        browser.http._transport.client = (f"2001:db8:0:7::{number:x}", 1)
        browser.post("/auth/login", {"email": f"p{number}@example.org", "password": "wrong"}, 401)
    browser.http._transport.client = ("2001:db8:0:7:ffff::1", 1)
    browser.post("/auth/login", {"email": "ada@example.org", "password": PASSWORD}, 429)
    browser.http._transport.client = ("2001:db8:0:8::1", 1)  # a neighbor
    browser.sign_in("ada@example.org")


# ------------------------------------------------------------------------------ second factor


def test_signing_in_with_a_second_factor(world, rt):
    browser = world.person("ada")
    before = browser.http.cookies["np_session"]
    wrong = browser.post("/account/mfa/confirm", {"code": "000000"}, 409)
    assert wrong.json()["code"] == "no_pending_setup"
    setup = browser.post("/account/mfa/setup", {"password": PASSWORD}, 200).json()
    assert setup["otpauth_uri"].startswith("otpauth://totp/NeurOptra:ada%40example.org?secret=")
    assert setup["qr_svg"].startswith("<svg")
    browser.post("/account/mfa/confirm", {"code": "12345"}, 422)
    used = code_of(setup["secret"])
    answer = browser.post("/account/mfa/confirm", {"code": used}, 200).json()
    assert len(set(answer["recovery_codes"])) == 10
    assert answer["auth"]["status"] == "authenticated" and answer["auth"]["user"]["mfa_enabled"]
    assert browser.http.cookies["np_session"] != before  # a new token for a session with more rights
    browser.take(answer["auth"])
    browser.get("/account")

    # Nothing in the database helps somebody who reads it
    with rt.db.read() as db:
        user = db.scalars(select(User)).one()
        assert setup["secret"].encode() not in user.totp_secret
        stored = {row.code_hash for row in db.scalars(select(RecoveryCode))}
        assert stored.isdisjoint(answer["recovery_codes"]) and len(stored) == 10

    login = world.anonymous()
    state = login.sign_in("ada@example.org")
    assert state["status"] == "mfa_required" and state["user"] is None
    half = login.http.cookies["np_session"]
    for path in ("/account", "/cases", "/account/sessions", "/system/structures"):
        assert login.get(path, 401).json()["code"] == "mfa_required"
    login.post("/cases", {"case_identifier": "1", "name": "x"}, 401)
    assert login.post("/account/mfa/setup", status=409).json()["code"] == "mfa_already_enabled"
    login.post("/account/mfa/confirm", {"code": "123456"}, 409)

    refusal = login.post("/auth/mfa", {"code": used}, 422).json()
    assert refusal["code"] == "invalid_code" and refusal["errors"][0]["field"] == "code"
    next_step()
    fresh = code_of(setup["secret"])
    state = login.post("/auth/mfa", {"code": f"{fresh[:3]} {fresh[3:]}"}, 200).json()
    assert state["status"] == "authenticated" and state["user"]["email"] == "ada@example.org"
    assert login.http.cookies["np_session"] != half
    login.take(state)
    login.get("/account")
    login.post("/auth/mfa", {"code": fresh}, 409)

    # The same code does not work a second time, not even in another browser
    other = world.anonymous()
    other.sign_in("ada@example.org")
    other.post("/auth/mfa", {"code": fresh}, 422)


def test_the_token_from_before_the_second_factor_is_worthless(world):
    secret, _ = turn_on_mfa(world.person("ada"))
    browser = world.anonymous()
    browser.sign_in("ada@example.org")
    half = browser.http.cookies["np_session"]
    browser.take(browser.post("/auth/mfa", {"code": code_of(secret)}, 200).json())
    thief = world.anonymous()
    thief.http.cookies.set("np_session", half)
    thief.get("/account", 401)


def test_recovery_codes_work_once(world):
    _, codes = turn_on_mfa(world.person("ada"))
    first = world.anonymous()
    first.sign_in("ada@example.org")
    first.take(first.post("/auth/mfa", {"code": codes[0].lower().replace("-", " ")}, 200).json())
    assert "recovery code" in world.outbox()[0].subject and "9 of them" in world.outbox()[0].body
    second = world.anonymous()
    second.sign_in("ada@example.org")
    second.post("/auth/mfa", {"code": codes[0]}, 422)
    second.post("/auth/mfa", {"code": codes[1]}, 200)


def test_new_recovery_codes_replace_the_old_ones(world):
    browser = world.person("ada")
    secret, codes = turn_on_mfa(browser)
    fresh = browser.post("/account/mfa/recovery-codes", {"code": code_of(secret)}, 200).json()
    assert set(fresh["recovery_codes"]).isdisjoint(codes)
    login = world.anonymous()
    login.sign_in("ada@example.org")
    login.post("/auth/mfa", {"code": codes[0]}, 422)
    login.post("/auth/mfa", {"code": fresh["recovery_codes"][0]}, 200)


def test_codes_cannot_be_guessed(world):
    secret, _ = turn_on_mfa(world.person("ada"))
    browser = world.anonymous()
    browser.sign_in("ada@example.org")
    for _ in range(5):
        browser.post("/auth/mfa", {"code": "000000"}, 422)
    refusal = browser.post("/auth/mfa", {"code": code_of(secret)}, 429).json()
    assert refusal["code"] == "locked"
    # A new password does not end this, so it is not recommended
    assert refusal["detail"].startswith("Too many failed attempts. Try again in 15 minute")
    assert "password" not in refusal["detail"]


def test_turning_the_second_factor_off(world):
    browser = world.person("ada")
    secret, _ = turn_on_mfa(browser)
    code = code_of(secret)
    wrong = browser.post("/account/mfa/disable", {"password": "wrong", "code": code}, 422).json()
    assert wrong["code"] == "invalid_password"
    browser.post("/account/mfa/disable", {"password": PASSWORD, "code": "000000"}, 422)
    browser.post("/account/mfa/disable", {"password": PASSWORD, "code": code}, 200)
    assert world.anonymous().sign_in("ada@example.org")["status"] == "authenticated"


def test_the_owner_hears_that_a_second_factor_was_turned_on(world):
    """Whoever did it at an open session with a phone of their own locks the owner out."""
    browser = world.person("ada")
    before = len(world.outbox())
    secret = browser.post("/account/mfa/setup", {"password": PASSWORD}, 200).json()["secret"]
    browser.post("/account/mfa/confirm", {"code": "000000"}, 422)
    assert len(world.outbox()) == before  # nothing was turned on so far
    browser.post("/account/mfa/confirm", {"code": code_of(secret)}, 200)
    mail = world.outbox()[0]
    assert len(world.outbox()) == before + 1 and mail.to == "ada@example.org"
    assert "turned on" in mail.subject and "/forgot-password" in mail.body
    assert secret not in mail.body


def test_an_institution_can_require_the_second_factor(world):
    home = world.institution(require_mfa=True)
    browser = world.person("ada", institution=home)
    assert browser.get("/auth/session").json()["status"] == "mfa_enrollment_required"
    assert browser.get("/cases", 401).json()["code"] == "mfa_enrollment_required"
    secret, _ = turn_on_mfa(browser)
    browser.get("/cases")
    refusal = browser.post("/account/mfa/disable", {"password": PASSWORD, "code": code_of(secret)}, 403)
    assert refusal.json()["code"] == "mfa_required_by_institution"


# ---------------------------------------------------------------------------------- passwords


def test_changing_the_password(world):
    world.user("ada")
    here, there = world.anonymous(), world.anonymous()
    here.sign_in("ada@example.org")
    there.sign_in("ada@example.org")
    wrong = here.post("/account/password", {"current_password": "no", "new_password": NEW}, 422).json()
    assert wrong["errors"][0]["field"] == "current_password"
    weak = here.post("/account/password", {"current_password": PASSWORD, "new_password": "x"}, 422).json()
    assert weak["errors"][0]["field"] == "new_password"
    here.post("/account/password", {"current_password": PASSWORD, "new_password": NEW}, 200)
    here.get("/account")
    there.get("/account", 401)
    world.anonymous().post("/auth/login", {"email": "ada@example.org", "password": PASSWORD}, 401)
    world.anonymous().sign_in("ada@example.org", NEW)
    assert "password was changed" in world.outbox()[0].subject


def test_resetting_a_forgotten_password(world):
    signed_in = world.person("ada")
    browser = world.anonymous()
    browser.post("/auth/forgot-password", {"email": "ADA@example.org"}, 202)
    link = world.outbox()[0].link
    assert link.startswith("https://testserver/reset-password?token=")
    body = {"token": token_of(link), "password": "short"}
    browser.post("/auth/reset-password", body, 422)  # does not use up the link
    browser.post("/auth/reset-password", body | {"password": NEW}, 200)
    signed_in.get("/account", 401)
    browser.post("/auth/reset-password", body | {"password": NEW}, 400)
    browser.sign_in("ada@example.org", NEW)


def test_a_reset_link_expires_and_newer_ones_do_not_break_older_ones(world):
    world.user("ada")
    browser = world.anonymous()
    browser.post("/auth/forgot-password", {"email": "ada@example.org"}, 202)
    old = token_of(world.outbox()[0].link)
    clock.shift(timedelta(minutes=61))
    browser.post("/auth/reset-password", {"token": old, "password": NEW}, 400)
    links = []
    for _ in range(2):
        browser.post("/auth/forgot-password", {"email": "ada@example.org"}, 202)
        links.append(token_of(world.outbox()[0].link))
    browser.post("/auth/reset-password", {"token": links[0], "password": NEW}, 200)
    browser.post("/auth/reset-password", {"token": links[1], "password": "another long passphrase"}, 400)


def test_a_reset_unlocks_the_account_and_keeps_the_second_factor(world):
    secret, _ = turn_on_mfa(world.person("ada"))
    browser = world.anonymous()
    for _ in range(5):
        browser.post("/auth/login", {"email": "ada@example.org", "password": "wrong"}, 401)
    browser.post("/auth/forgot-password", {"email": "ada@example.org"}, 202)
    browser.post("/auth/reset-password", {"token": token_of(world.outbox()[0].link), "password": NEW}, 200)
    assert browser.sign_in("ada@example.org", NEW)["status"] == "mfa_required"
    browser.post("/auth/mfa", {"code": code_of(secret)}, 200)


def test_a_verification_link_is_not_a_reset_link(world):
    browser = world.anonymous()
    browser.post("/auth/register", registration("ada@example.org"), 201)
    token = token_of(world.outbox()[0].link)
    browser.post("/auth/reset-password", {"token": token, "password": NEW}, 400)


# -------------------------------------------------------------------------------- the account


def test_the_profile(alice):
    changed = alice.patch("/account", {"title": " Prof. ", "specialty": "Skull base"}).json()
    assert (changed["title"], changed["specialty"], changed["full_name"]) == (
        "Prof.",
        "Skull base",
        "Dr. Alice",
    )
    assert alice.patch("/account", {"title": None}).json()["title"] is None
    problem = alice.patch("/account", {"full_name": "  "}, 422).json()
    assert problem["errors"] == [{"field": "full_name", "message": "This field is required."}]
    alice.patch("/account", {"full_name": None}, 422)
    # Everything else is not up to the person
    alice.patch("/account", {"role": "admin", "email": "x@example.org", "institution_id": "1"})
    account = alice.get("/account").json()
    assert (account["role"], account["email"]) == ("surgeon", "alice@example.org")


def test_a_person_says_where_they_work(alice, bob, world):
    """In the specification: the profile has an institutional affiliation. It gives no access."""
    assert alice.get("/account").json()["affiliation"] is None
    where = "Department of Neurosurgery, Example University Hospital"
    changed = alice.patch("/account", {"affiliation": f" {where} "}).json()
    assert changed["affiliation"] == where and changed["institution"] is None
    assert alice.get("/account").json() == changed
    # Whoever names the same place is no colleague because of that
    case = alice.case()
    bob.patch("/account", {"affiliation": where})
    bob.get(f"/cases/{case}", 404)
    alice.patch("/account", {"affiliation": "x" * 201}, 422)
    assert alice.patch("/account", {"affiliation": ""}).json()["affiliation"] is None
    # A member of an institution can say more precisely where
    member = world.person("member", institution=world.institution(name="Example Hospital"))
    account = member.patch("/account", {"affiliation": "Skull base unit"}).json()
    assert (account["affiliation"], account["institution"]["name"]) == ("Skull base unit", "Example Hospital")


def test_preferences(alice, bob):
    assert alice.get("/account/preferences").json() == {}
    wanted = {"layout": {"left": 0.4}, "name": "é☃", "list": [1, None, True]}
    assert alice.put("/account/preferences", wanted, 200).json() == wanted
    assert alice.get("/account/preferences").json() == wanted
    assert bob.get("/account/preferences").json() == {}
    assert alice.put("/account/preferences", {"x": "y" * 70_000}, 413).json()["code"] == "payload_too_large"
    alice.put("/account/preferences", {"x": "\x00"}, 422)
    alice.put(
        "/account/preferences", status=422, content=b"[1]", headers={"Content-Type": "application/json"}
    )


def test_storage(alice):
    case = alice.case(name="Images")
    alice.case(name="Empty")
    empty = alice.get("/account/storage").json()
    assert empty["used_bytes"] == 0 and empty["quota_bytes"] == 100 * 1024**3
    alice.series(case)
    usage = alice.get("/account/storage").json()
    assert [entry["name"] for entry in usage["by_case"]] == ["Images", "Empty"]
    assert usage["used_bytes"] == usage["by_case"][0]["bytes"] > 0
    assert alice.get(f"/cases/{case}").json()["storage_bytes"] == usage["used_bytes"]
