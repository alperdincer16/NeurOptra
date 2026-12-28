"""Sharing a case and talking about it."""

from __future__ import annotations

from datetime import timedelta

import pytest

from neuroptra import clock


def moment(**delta) -> str:
    return (clock.utcnow() + timedelta(**delta)).isoformat()


def test_sharing_changing_and_ending(alice, bob):
    case = alice.case(name="Shared")
    share = alice.share(case, bob)
    assert share["user"]["email"] == "bob@example.org" and share["permission"] == "view"
    assert share["expires_at"] is None
    assert bob.get(f"/cases/{case}").json()["permission"] == "view"
    assert bob.patch(f"/cases/{case}", {"name": "x"}, 403).json()["code"] == "view_only"
    assert bob.patch(f"/shares/{share['id']}", {"permission": "edit"}, 403).json()["code"] == "owner_only"

    alice.patch(f"/shares/{share['id']}", {"permission": "edit"})
    bob.patch(f"/cases/{case}", {"name": "Changed"})
    bob.delete(f"/cases/{case}", 403, params={"confirm": "C-1"})
    # Sharing again changes the share instead of adding one
    again = alice.share(case, bob, "view", expires_at=moment(days=1))
    assert again["id"] == share["id"] and again["permission"] == "view" and again["expires_at"]
    assert len(alice.get(f"/cases/{case}/shares").json()) == 1
    alice.patch(f"/shares/{share['id']}", {"expires_at": None})

    alice.delete(f"/shares/{share['id']}")
    bob.get(f"/cases/{case}", 404)
    assert [a for a in alice.audit(case) if a.startswith("share.")] == [
        "share.created",
        "share.updated",
        "share.created",
        "share.updated",
        "share.deleted",
    ]


def mails_to(world, address: str) -> list:
    return [mail for mail in world.outbox() if mail.to == address]


def test_a_new_share_is_told_by_email_without_a_word_about_the_case(alice, bob, world):
    case = alice.case(name="Left temporal mass", case_identifier="C-77", notes="Seizures since May")
    share = alice.share(case, bob)
    [mail] = world.outbox()
    assert mail.to == "bob@example.org" and mail.link.endswith("/cases") and share["notified"] is True
    assert "alice@example.org shared a case with you" in mail.body
    for told in ("Left temporal", "C-77", "Seizures", case, "Dr. Alice"):
        assert told not in mail.subject + mail.body + mail.link
    # Neither a changed right nor the end of the access is a reason to write
    assert alice.share(case, bob, "edit")["notified"] is False
    alice.patch(f"/shares/{share['id']}", {"permission": "view", "expires_at": moment(minutes=5)})
    alice.delete(f"/shares/{share['id']}")
    assert len(world.outbox()) == 1
    # Given once more on the same day, the person knows it already; later it is news again
    assert alice.share(case, bob, expires_at=moment(minutes=5))["notified"] is False
    clock.shift(timedelta(days=1, minutes=1))
    alice.sign_in("alice@example.org")
    assert alice.share(case, bob)["notified"] is True
    assert len(mails_to(world, "bob@example.org")) == 2


def test_shared_cases_do_not_fill_a_mailbox(alice, bob, world):
    told = [alice.share(alice.case(case_identifier=f"C-{n}"), bob)["notified"] for n in range(7)]
    assert told == [True] * 5 + [False] * 2 and len(mails_to(world, "bob@example.org")) == 5
    # Somebody else is still told, and somebody else can still tell
    carol = world.person("carol")
    assert alice.share(alice.case(case_identifier="C-8"), carol)["notified"] is True
    assert carol.share(carol.case(), bob)["notified"] is True


def test_sharing_works_without_a_mail_server(alice, bob, world, monkeypatch):
    monkeypatch.setattr(world.rt.mailer, "available", False, raising=False)
    case = alice.case()
    assert alice.share(case, bob)["notified"] is False and world.outbox() == []
    bob.get(f"/cases/{case}")


def test_an_expired_share_stops_at_once(alice, bob):
    case = alice.case()
    series = alice.series(case)
    share = alice.share(case, bob, "edit", expires_at=moment(minutes=10))
    bob.get(f"/series/{series['id']}/volume")
    clock.shift(timedelta(minutes=10, seconds=1))
    for path in (f"/cases/{case}", f"/series/{series['id']}/volume", f"/cases/{case}/series"):
        bob.get(path, 404)
    bob.patch(f"/series/{series['id']}", {"description": "x"}, 404)
    assert bob.get("/cases").json()["total"] == 0 and bob.get("/cases/facets").json()["modalities"] == []
    assert alice.get(f"/cases/{case}/shares").json()[0]["id"] == share["id"]  # so it can be renewed
    alice.patch(f"/shares/{share['id']}", {"expires_at": moment(days=1)})
    bob.get(f"/cases/{case}")


@pytest.mark.parametrize(
    ("body", "status", "code"),
    [
        ({"email": "nobody@example.org", "permission": "view"}, 404, "no_such_user"),
        ({"email": "alice@example.org", "permission": "view"}, 422, "validation_error"),
        ({"email": "bob@example.org", "permission": "owner"}, 422, "validation_error"),
        ({"email": "bob", "permission": "view"}, 422, "validation_error"),
        (
            {"email": "bob@example.org", "permission": "view", "expires_at": "2020-01-01T00:00:00Z"},
            422,
            "validation_error",
        ),
        (
            {"email": "bob@example.org", "permission": "view", "expires_at": "2040-01-01T00:00:00"},
            422,
            "validation_error",
        ),
    ],
)
def test_wrong_shares(alice, bob, body, status, code):
    assert alice.post(f"/cases/{alice.case()}/shares", body, status).json()["code"] == code


def test_unconfirmed_accounts_cannot_get_a_case(alice, world):
    world.user("new")
    from neuroptra.models import User

    with world.rt.db.write() as db:
        db.query(User).filter_by(email="new@example.org").one().email_verified_at = None
    body = {"email": "new@example.org", "permission": "view"}
    assert alice.post(f"/cases/{alice.case()}/shares", body, 404).json()["code"] == "no_such_user"


def test_leaving_a_shared_case(alice, bob, world):
    case, carol = alice.case(), world.person("carol")
    own, other = alice.share(case, bob), alice.share(case, carol)
    bob.delete(f"/shares/{other['id']}", 403)
    bob.delete(f"/shares/{own['id']}")
    bob.get(f"/cases/{case}", 404)
    carol.get(f"/cases/{case}")


def test_a_read_only_role_stays_read_only(alice, world):
    """An edit share does not lift what the role forbids."""
    case, reader = alice.case(), world.person("reader", role="viewer")
    alice.share(case, reader, "edit")
    assert reader.get(f"/cases/{case}").json()["permission"] == "view"
    assert reader.patch(f"/cases/{case}", {"name": "x"}, 403).json()["code"] == "read_only_role"
    reader.post(f"/cases/{case}/comments", {"body": "x"}, 403)
    reader.post("/cases", {"case_identifier": "1", "name": "x"}, 403)
    reader.put(f"/cases/{case}/workspace", {"mine": 1}, 204)


# -------------------------------------------------------------------------------- comments


def test_comments(alice, bob, world):
    case = alice.case()
    plan = alice.plan(case)
    alice.share(case, bob)
    anchor = {"plan_id": plan["id"], "stage_id": "s1", "point": [1, 2.5, -3]}
    first = bob.post(f"/cases/{case}/comments", {"body": " Is this\nthe artery? ", "anchor": anchor}, 201)
    comment = first.json()
    assert comment["body"] == "Is this\nthe artery?" and comment["anchor"] == anchor
    assert comment["user"]["full_name"] == "Dr. Bob" and comment["resolved"] is False
    path = f"/comments/{comment['id']}"
    assert alice.patch(path, {"body": "changed"}, 403).json()["code"] == "not_the_author"
    assert alice.patch(path, {"resolved": True}).json()["resolved"] is True
    assert bob.patch(path, {"body": "Never mind"}).json()["body"] == "Never mind"
    second = alice.post(f"/cases/{case}/comments", {"body": "Yes"}, 201).json()
    assert second["anchor"] is None
    assert [item["body"] for item in bob.get(f"/cases/{case}/comments").json()] == ["Never mind", "Yes"]
    assert alice.get(f"/cases/{case}").json()["counts"]["comments"] == 2
    bob.delete(f"/comments/{second['id']}", 403)
    alice.delete(path)
    assert [item["body"] for item in bob.get(f"/cases/{case}/comments").json()] == ["Yes"]


def test_wrong_comments(alice, bob):
    case, foreign = alice.case(), bob.case()
    plan = bob.plan(foreign)
    for body in (
        {"body": "  "},
        {"body": "x" * 10_001},
        {"body": "x", "anchor": {"plan_id": plan["id"]}},
        {"body": "x", "anchor": {"point": [1, 2]}},
        {"body": "x", "anchor": {"point": [1, 2, "NaN"]}},
        {},
    ):
        alice.post(f"/cases/{case}/comments", body, 422)
