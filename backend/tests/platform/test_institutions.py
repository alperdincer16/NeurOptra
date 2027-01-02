"""Members, invitations and the policy of an institution."""

from __future__ import annotations

from datetime import datetime, timedelta

import pytest
from support import PASSWORD, Browser, World, token_of, turn_on_mfa

from neuroptra import clock
from neuroptra.jobs import maintenance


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


def join(browser: Browser, token: str, email: str, status: int = 201, password: str = PASSWORD) -> dict:
    body = {"email": email, "password": password, "full_name": "Dr. New", "invite_token": token}
    return browser.post("/auth/register", body, status).json()


# ----------------------------------------------------------------------------- invitations


def test_joining_by_invitation(world, admin):
    token = invite(world, admin, "new@example.org")
    link = world.outbox()[0].link
    assert link.startswith("https://testserver/accept-invite?token=")
    browser = world.anonymous()
    info = browser.get(f"/auth/invitations/{token}").json()
    assert (info["email"], info["institution_name"], info["role"]) == ("new@example.org", "Home", "resident")
    assert join(browser, token, "other@example.org", 422)["errors"][0]["field"] == "email"
    join(browser, token, "new@example.org")
    user = browser.sign_in("new@example.org")["user"]  # the invitation has confirmed the address
    assert user["institution"]["name"] == "Home" and user["role"] == "resident"
    browser.get(f"/auth/invitations/{token}", 404)
    join(browser, token, "new@example.org", 404)
    assert admin.get("/institution/invitations").json() == []
    assert len(admin.get("/institution/members").json()) == 2


def test_an_individual_account_can_move_to_an_institution(world, admin, alice):
    case = alice.case()
    token = invite(world, admin, "alice@example.org", "surgeon")
    browser = world.anonymous()
    refusal = join(browser, token, "alice@example.org", 409, password="a wrong password")
    assert refusal["code"] == "account_exists"
    join(browser, token, "alice@example.org")
    assert alice.get("/account").json()["institution"]["name"] == "Home"
    assert alice.get(f"/cases/{case}").json()["permission"] == "owner"
    members = {item["email"]: item for item in admin.get("/institution/members").json()}
    assert members["alice@example.org"]["case_count"] == 1
    admin.get(f"/cases/{case}", 404)


def test_invitations_can_be_withdrawn_replaced_and_expire(world, admin):
    first = invite(world, admin, "new@example.org")
    second = invite(world, admin, "new@example.org", "viewer")
    browser = world.anonymous()
    browser.get(f"/auth/invitations/{first}", 404)
    [listed] = admin.get("/institution/invitations").json()
    assert listed["role"] == "viewer" and first not in str(listed) and second not in str(listed)
    admin.delete(f"/institution/invitations/{listed['id']}")
    browser.get(f"/auth/invitations/{second}", 404)
    third = invite(world, admin, "new@example.org")
    clock.shift(timedelta(days=8))
    join(browser, third, "new@example.org", 404)


def test_nobody_joins_two_institutions(world, admin):
    away = world.institution(name="Away")
    other_admin = world.person("other", institution=away, role="admin")
    token = invite(world, other_admin, "chief@example.org")
    assert join(world.anonymous(), token, "chief@example.org", 409)["code"] == "other_institution"
    refusal = admin.post("/institution/invitations", {"email": "chief@example.org", "role": "admin"}, 409)
    assert refusal.json()["code"] == "already_member"


# --------------------------------------------------------------------------------- members


def test_only_administrators_manage(world, home, alice):
    member = world.person("member", institution=home)
    for person in (member, alice):
        for method, path in (
            ("GET", "/institution"),
            ("PATCH", "/institution/settings"),
            ("GET", "/institution/members"),
            ("GET", "/institution/invitations"),
            ("POST", "/institution/invitations"),
            ("GET", "/institution/audit"),
            ("GET", "/institution/audit/verify"),
            ("GET", "/institution/audit.csv"),
        ):
            body = {} if method != "GET" else None
            assert person.request(method, path, 403, json=body).json()["code"] == "admin_only"


def test_an_institution_always_keeps_an_active_administrator(world, home, admin):
    own = f"/institution/members/{admin.user['id']}"
    for change in ({"role": "surgeon"}, {"disabled": True}):
        assert admin.patch(own, change, 409).json()["code"] == "last_admin"
    second = world.person("second", institution=home, role="admin")
    second.patch(own, {"disabled": True})
    admin.get("/account", 401)
    assert second.patch(f"/institution/members/{second.user['id']}", {"role": "viewer"}, 409)
    second.patch(own, {"disabled": False, "role": "surgeon"})
    assert admin.sign_in("chief@example.org")["user"]["role"] == "surgeon"


def test_moving_cases_to_another_member(world, home, admin):
    leaving, staying = (world.person(name, institution=home) for name in ("leaving", "staying"))
    reader = world.person("reader", institution=home, role="viewer")
    stranger = world.person("stranger")
    cases = [leaving.case(case_identifier=f"C-{number}") for number in range(3)]
    leaving.share(cases[0], staying)
    leaving.share(cases[1], reader)
    member = f"/institution/members/{leaving.user['id']}"
    path = f"{member}/transfer-cases"
    assert admin.post(path, {"to_user_id": staying.user["id"]}, 409).json()["code"] == "member_active"
    admin.patch(member, {"disabled": True})  # cases move only when somebody has left
    for target in (stranger, reader, leaving):
        admin.post(path, {"to_user_id": target.user["id"]}, 422)
    assert admin.post(path, {"to_user_id": staying.user["id"]}, 200).json() == {"transferred": 3}
    admin.patch(member, {"disabled": False})
    leaving.sign_in("leaving@example.org")
    for case in cases:
        leaving.get(f"/cases/{case}", 404)
        assert staying.get(f"/cases/{case}").json()["permission"] == "owner"
    assert staying.get(f"/cases/{cases[0]}/shares").json() == []
    assert reader.get(f"/cases/{cases[1]}").json()["permission"] == "view"
    assert "case.transferred" in staying.audit(cases[0])
    admin.get(f"/cases/{cases[0]}", 404)


def test_a_member_who_lost_the_second_factor(world, home, admin, alice):
    member = world.person("member", institution=home)
    path = f"/institution/members/{member.user['id']}/reset-mfa"
    assert admin.post(path, status=409).json()["code"] == "mfa_not_enabled"
    turn_on_mfa(member)
    credentials = {"email": "member@example.org", "password": PASSWORD}
    assert world.anonymous().post("/auth/login", credentials, 200).json()["status"] == "mfa_required"

    member.post(path, status=404)  # only administrators, and only for their own members
    alice.post(path, status=404)
    world.person("other", institution=world.institution(name="Away"), role="admin").post(path, status=404)
    assert member.get("/account").json()["mfa_enabled"]

    changed = admin.post(path, status=200).json()
    assert changed["email"] == "member@example.org" and changed["mfa_enabled"] is False
    member.get("/account", 401)  # signed out everywhere
    assert member.sign_in("member@example.org")["status"] == "authenticated"
    assert world.outbox()[0].to == "member@example.org" and "turned off" in world.outbox()[0].subject
    [entry] = admin.get("/institution/audit?action=institution.member_second_factor_reset").json()["items"]
    assert entry["user"]["email"] == "chief@example.org" and entry["resource_id"] == member.user["id"]


def test_whoever_requires_a_second_factor_has_one(world, home, admin):
    """Otherwise the rule would open the setup without a password at an unattended screen."""
    refusal = admin.patch(
        "/institution/settings", admin.get("/institution").json()["settings"] | {"require_mfa": True}, 409
    )
    assert refusal.json()["code"] == "mfa_not_enabled" and "Security" in refusal.json()["detail"]
    assert admin.get("/institution").json()["settings"]["require_mfa"] is False
    assert admin.post("/account/mfa/setup", status=422).json()["errors"][0]["field"] == "password"
    settings_of(admin, idle_timeout_minutes=45)  # the other rules need none
    turn_on_mfa(admin)
    settings_of(admin, require_mfa=True)
    assert admin.get("/institution").json()["settings"]["require_mfa"] is True


def test_a_new_second_factor_is_required_where_the_policy_says_so(world, home, admin):
    member = world.person("member", institution=home)
    turn_on_mfa(member)
    turn_on_mfa(admin)
    settings_of(admin, require_mfa=True)
    admin.post(f"/institution/members/{member.user['id']}/reset-mfa", status=200)
    assert member.sign_in("member@example.org")["status"] == "mfa_enrollment_required"
    assert member.get("/cases", 401).json()["code"] == "mfa_enrollment_required"


def test_administrators_cannot_reset_their_own_second_factor(world, home, admin):
    """An unattended screen must not be enough to turn it off."""
    turn_on_mfa(admin)
    path = f"/institution/members/{admin.user['id']}/reset-mfa"
    assert admin.post(path, status=409).json()["code"] == "own_account"
    assert admin.get("/account").json()["mfa_enabled"]
    second = world.person("second", institution=home, role="admin")
    second.post(path, status=200)
    admin.get("/account", 401)


# ---------------------------------------------------------------------------------- policy


def settings_of(admin: Browser, **changes) -> dict:
    current = admin.get("/institution").json()["settings"]
    return admin.patch("/institution/settings", current | changes).json()["settings"]


def test_settings_are_checked(admin):
    assert settings_of(admin, idle_timeout_minutes=15, max_share_days=30)["max_share_days"] == 30
    for wrong in ({"idle_timeout_minutes": 4}, {"idle_timeout_minutes": 241}, {"max_share_days": 0}):
        problem = admin.patch("/institution/settings", wrong, 422).json()
        assert problem["errors"][0]["field"] == next(iter(wrong))
    assert admin.get("/institution").json()["settings"]["idle_timeout_minutes"] == 15


def test_sharing_outside_the_institution(world, home, admin, bob):
    owner = world.person("owner", institution=home)
    colleague = world.person("colleague", institution=home)
    case = owner.case()
    owner.share(case, colleague)
    body = {"email": "bob@example.org", "permission": "view"}
    refusal = owner.post(f"/cases/{case}/shares", body, 403).json()
    assert refusal["code"] == "external_sharing_disabled"
    settings_of(admin, allow_external_sharing=True)
    assert not owner.share(case, bob)["blocked"]
    bob.get(f"/cases/{case}")
    # The policy applies to shares that exist already
    settings_of(admin, allow_external_sharing=False)
    bob.get(f"/cases/{case}", 404)
    assert bob.get("/cases").json()["total"] == 0
    colleague.get(f"/cases/{case}")
    # The list of the people with access says so, to everybody who sees it
    for reader in (owner, colleague):
        found = {
            item["user"]["email"]: item["blocked"] for item in reader.get(f"/cases/{case}/shares").json()
        }
        assert found == {"colleague@example.org": False, "bob@example.org": True}


def test_shares_end_within_the_limit(world, home, admin):
    owner = world.person("owner", institution=home)
    colleague = world.person("colleague", institution=home)
    case = owner.case()
    settings_of(admin, max_share_days=10)
    limit = clock.utcnow() + timedelta(days=10)
    share = owner.share(case, colleague)
    assert abs(datetime.fromisoformat(share["expires_at"]) - limit) < timedelta(minutes=1)
    later = (clock.utcnow() + timedelta(days=99)).isoformat()
    changed = owner.patch(f"/shares/{share['id']}", {"expires_at": later}).json()
    assert abs(datetime.fromisoformat(changed["expires_at"]) - limit) < timedelta(minutes=1)
    sooner = (clock.utcnow() + timedelta(days=2)).isoformat()
    assert (
        owner.patch(f"/shares/{share['id']}", {"expires_at": sooner}).json()["expires_at"][:10] == sooner[:10]
    )


def test_deidentification_can_be_enforced(world, home, admin):
    owner = world.person("owner", institution=home)
    settings_of(admin, force_deidentification=True)
    case = owner.case()
    series = owner.series(case)
    assert series["deidentified"]
    upload = owner.start_upload(case, {"a.npz": b"x"}, deidentify=False)
    assert upload["options"]["deidentify"] is True
    assert owner.get(f"/cases/{case}").json()["contains_phi"] is False


def test_archived_cases_are_deleted_when_their_time_is_over(world, rt, home, admin):
    owner = world.person("owner", institution=home)
    old, recent, active = (owner.case(case_identifier=name) for name in ("old", "recent", "active"))
    owner.series(old)
    owner.patch(f"/cases/{old}", {"status": "archived"})
    clock.shift(timedelta(days=20))
    owner.sign_in("owner@example.org")
    owner.patch(f"/cases/{recent}", {"status": "archived"})
    clock.shift(timedelta(days=11))
    assert maintenance.retention(rt, dry_run=False) == []  # no period was set
    admin.sign_in("chief@example.org")
    settings_of(admin, archived_retention_days=30)
    assert [item[1] for item in maintenance.retention(rt, dry_run=True)] == ["old"]
    owner.sign_in("owner@example.org")
    owner.get(f"/cases/{old}")
    maintenance.cleanup(rt)
    owner.get(f"/cases/{old}", 404)
    owner.get(f"/cases/{recent}")
    owner.get(f"/cases/{active}")
    assert list(rt.store.list(f"cases/{old}")) == []
    deletions = admin.get("/institution/audit?action=case.deleted").json()["items"]
    assert [item["detail"]["reason"] for item in deletions] == ["retention period of 30 days"]
    assert deletions[0]["user"] is None
