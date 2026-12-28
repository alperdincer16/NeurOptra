"""The audit trail: complete, append-only, and every manipulation is noticed."""

from __future__ import annotations

import csv
import io
from itertools import pairwise
from threading import Thread

import pytest
from sqlalchemy import select, text
from sqlalchemy.exc import DBAPIError
from support import POSTGRES, tamper

from neuroptra import audit
from neuroptra.models import AuditEntry


def write(rt, count: int = 1, chain: str = "one", **values) -> None:
    for _ in range(count):
        with rt.db.write() as db:
            audit.record(db, rt.signing_keys, "case.updated", chain=chain, resource_type="case", **values)


def verify(rt, chain: str = "one") -> audit.Verification:
    return audit.verify(rt.db, rt.signing_keys, chain)


def test_an_intact_chain(rt):
    assert verify(rt) == audit.Verification(True, 0, None)
    write(rt, 5, detail={"é": [1, 2.5, None]}, ip="::1")
    write(rt, 2, chain="two")
    assert verify(rt) == audit.Verification(True, 5, None)
    assert verify(rt, "two") == audit.Verification(True, 2, None)
    with rt.db.read() as db:
        entries = db.scalars(select(AuditEntry).where(AuditEntry.chain == "one").order_by(AuditEntry.seq))
        rows = list(entries)
    assert [row.seq for row in rows] == [1, 2, 3, 4, 5]
    assert all(b.previous_hash == a.hash for a, b in pairwise(rows))


@pytest.mark.parametrize(
    "change",
    [
        "UPDATE audit_entries SET action = 'case.deleted' WHERE chain = 'one' AND seq = 3",
        "UPDATE audit_entries SET detail = '{\"x\": 1}' WHERE chain = 'one' AND seq = 3",
        "UPDATE audit_entries SET user_id = 'somebody' WHERE chain = 'one' AND seq = 3",
        "UPDATE audit_entries SET ip = NULL WHERE chain = 'one' AND seq = 3",
        "UPDATE audit_entries SET hash = 'f' WHERE chain = 'one' AND seq = 3",
        "DELETE FROM audit_entries WHERE chain = 'one' AND seq = 3",
        "DELETE FROM audit_entries WHERE chain = 'one' AND seq = 5",
        "UPDATE audit_entries SET chain = 'two' WHERE chain = 'one' AND seq = 5",
        "UPDATE audit_chains SET length = 4 WHERE chain = 'one'",
        "DELETE FROM audit_chains WHERE chain = 'one'",
    ],
)
def test_every_change_is_noticed(rt, change):
    write(rt, 5, ip="203.0.113.7")
    tamper(rt, change)
    found = verify(rt)
    assert not found.ok and found.first_broken_id and found.problem


def test_the_end_cannot_be_cut_off_cleanly(rt):
    """Without the secret key nobody can seal a shorter chain again."""
    write(rt, 5)
    with rt.db.read() as db:
        fourth = db.scalars(select(AuditEntry.hash).where(AuditEntry.seq == 4)).one()
    tamper(rt, "DELETE FROM audit_entries WHERE chain = 'one' AND seq = 5")
    tamper(rt, "UPDATE audit_chains SET length = 4, last_hash = :h WHERE chain = 'one'", h=fourth)
    assert not verify(rt).ok


def test_the_database_refuses_changes(rt):
    write(rt, 2)
    statements = ["UPDATE audit_entries SET ip = 'x'", "DELETE FROM audit_entries"]
    if POSTGRES:
        statements.append("TRUNCATE audit_entries")
    for statement in statements:
        with pytest.raises(DBAPIError, match="audit trail cannot be changed"), rt.db.write() as db:
            db.execute(text(statement))
    assert verify(rt).checked == 2


def test_an_entry_exists_exactly_when_its_change_does(rt):
    with pytest.raises(RuntimeError), rt.db.write() as db:
        audit.record(db, rt.signing_keys, "case.updated", chain="one", resource_type="case")
        db.flush()
        raise RuntimeError
    assert verify(rt).checked == 0
    write(rt)
    assert verify(rt).checked == 1


def test_many_writers_at_once(rt):
    failures = []

    def work(own: str) -> None:
        try:
            for _ in range(10):
                with rt.db.write() as db:
                    for chain in (own, "shared"):
                        audit.record(db, rt.signing_keys, "case.updated", chain=chain, resource_type="case")
        except Exception as exc:
            failures.append(exc)

    threads = [Thread(target=work, args=(f"own-{number}",)) for number in range(6)]
    for thread in threads:
        thread.start()
    for _ in range(5):
        assert verify(rt, "shared").ok  # also while others write
    for thread in threads:
        thread.join()
    assert failures == []
    assert verify(rt, "shared") == audit.Verification(True, 60, None)
    assert verify(rt, "own-3").checked == 10


# ------------------------------------------------------------------------------- through the API


@pytest.fixture
def admin(world):
    return world.person("chief", institution=world.institution(), role="admin")


def test_what_is_recorded_and_what_is_not(world, rt, admin):
    home = admin.user["institution"]["id"]
    owner = world.person("owner", institution=home)
    case = owner.case(case_identifier="MRN-4711", name="Erika Mustermann", notes="lives in Bonn")
    owner.series(case, "FLAIR")
    owner.patch(f"/cases/{case}", {"name": "Erika M.", "tags": ["glioma"]})
    world.anonymous().post("/auth/login", {"email": "owner@example.org", "password": "secret-try"}, 401)
    owner.delete(f"/cases/{case}", params={"confirm": "MRN-4711"})

    items = admin.get("/institution/audit?limit=500").json()["items"]
    actions = [item["action"] for item in items][::-1]
    expected = ["case.created", "upload.started", "upload.completed", "upload.imported", "case.updated"]
    position = -1
    for action in [*expected, "auth.login_failed", "case.deleted"]:
        position = actions.index(action, position + 1)
    everything = str(items)
    for private in ("Erika", "Mustermann", "MRN-4711", "Bonn", "glioma", "FLAIR.npz", "secret-try"):
        assert private not in everything
    changed = next(item for item in items if item["action"] == "case.updated")
    assert changed["detail"] == {"fields": ["name", "tags"]}
    assert changed["user"]["full_name"] == "Dr. Owner" and changed["ip"] == "203.0.113.7"
    # The entries of a deleted case stay
    assert {item["case_id"] for item in items if item["action"].startswith("case.")} == {case}
    assert admin.get("/institution/audit/verify").json() == {
        "ok": True,
        "checked": len(items),
        "first_broken_id": None,
    }


def test_opening_a_case_is_recorded_once_per_visit(alice, bob):
    case = alice.case()
    alice.share(case, bob)
    for _ in range(3):
        bob.get(f"/cases/{case}")
    bob.get(f"/cases/{case}", headers={"X-Background": "1"})
    entries = alice.get(f"/cases/{case}/audit?action=case.accessed").json()["items"]
    assert [entry["user"]["email"] for entry in entries].count("bob@example.org") == 1


def test_seeing_the_list_of_cases_is_not_opening_them(alice, bob):
    cases = [alice.case(case_identifier=f"C-{number}") for number in range(2)]
    for case in cases:
        alice.series(case)
        alice.share(case, bob)

    def openings(case: str) -> int:
        entries = alice.get(f"/cases/{case}/audit?action=case.accessed").json()["items"]
        return [entry["user"]["email"] for entry in entries].count("bob@example.org")

    assert bob.get("/cases").json()["total"] == 2
    for case in cases:
        bob.get(f"/cases/{case}/thumbnail")
    assert [openings(case) for case in cases] == [0, 0]
    bob.get(f"/cases/{cases[0]}")
    assert [openings(case) for case in cases] == [1, 0]


def test_the_trail_names_who_got_access(alice, bob):
    case = alice.case()
    share = alice.share(case, bob)
    alice.patch(f"/shares/{share['id']}", {"permission": "edit"})
    alice.delete(f"/shares/{share['id']}")
    entries = alice.get(f"/cases/{case}/audit?action=share").json()["items"][::-1]
    assert [entry["action"] for entry in entries] == ["share.created", "share.updated", "share.deleted"]
    person = {"user_id": bob.user["id"], "email": "bob@example.org"}
    assert [entry["detail"] for entry in entries] == [
        {**person, "permission": "view", "expires_at": None},
        {**person, "permission": "edit", "expires_at": None},
        person,
    ]


def test_filtering_and_paging(admin, world):
    for number in range(7):
        world.anonymous().post("/auth/login", {"email": "chief@example.org", "password": f"{number}"})
        admin.sign_in("chief@example.org")
    seen, before = [], ""
    while True:
        query = f"/institution/audit?action=auth&limit=4{before}"
        page = admin.get(query).json()
        if not page["items"]:
            break
        seen += [item["id"] for item in page["items"]]
        before = f"&before={page['items'][-1]['created_at']}"
    assert len(seen) == len(set(seen)) == 15  # the first sign-in, then seven failures and sign-ins
    failed = admin.get("/institution/audit?action=auth.login_failed").json()
    assert failed["total"] == 7 and {item["action"] for item in failed["items"]} == {"auth.login_failed"}
    by_id = admin.get(f"/institution/audit?action=auth&before={seen[3]}&limit=1").json()["items"]
    assert by_id[0]["id"] == seen[4]
    assert admin.get("/institution/audit?user_id=nobody").json() == {"items": [], "total": 0}
    admin.get("/institution/audit?before=yesterday", 422)
    admin.get("/institution/audit?limit=501", 422)


def test_institutions_do_not_see_each_other(world, admin, alice):
    other = world.person("other", institution=world.institution(name="Other"), role="admin")
    alice.case()
    own = {item["id"] for item in admin.get("/institution/audit").json()["items"]}
    others = {item["id"] for item in other.get("/institution/audit").json()["items"]}
    assert own and others and not own & others
    assert not any("alice" in str(item) for item in admin.get("/institution/audit").json()["items"])


def test_the_download_is_safe_to_open(admin, world):
    home = admin.user["institution"]["id"]
    world.user("x", institution=home)
    person = world.anonymous()
    person.sign_in("x@example.org")
    person.patch("/account", {"full_name": "=SUM(A1:A9)"})
    response = admin.get("/institution/audit.csv")
    assert response.headers["content-type"].startswith("text/csv")
    assert "attachment" in response.headers["content-disposition"]
    assert response.content.startswith("\ufeff".encode())
    rows = list(csv.reader(io.StringIO(response.content.decode("utf-8-sig"))))
    assert rows[0][:4] == ["Time (UTC)", "Email", "Name", "Action"]
    assert not any(cell.startswith(("=", "+", "-", "@")) for row in rows for cell in row)
    assert any(cell == "'=SUM(A1:A9)" for row in rows for cell in row)
    assert rows[-1][3] == "institution.audit_exported"


def test_a_broken_chain_is_shown_to_the_administrator(admin, rt, world):
    admin.patch("/institution/settings", {"max_share_days": 3})
    with rt.db.read() as db:
        entry = db.scalars(select(AuditEntry).where(AuditEntry.action == "auth.login")).first()
    tamper(rt, "UPDATE audit_entries SET ip = '10.0.0.1' WHERE id = :id", id=entry.id)
    found = admin.get("/institution/audit/verify").json()
    assert found["ok"] is False and found["first_broken_id"] == entry.id
