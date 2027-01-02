"""Plans: revisions, conflicts between two people, branches, copies and history."""

from __future__ import annotations

import gzip
import json
from datetime import timedelta
from threading import Barrier, Thread

import pytest
from fake_imaging import cuboid
from sqlalchemy import func, select
from support import EMPTY_PLAN, plan_with

from neuroptra import clock
from neuroptra.jobs import maintenance
from neuroptra.models import Blob, MeshVersion, PlanVersion
from neuroptra.services.plans import STAGE_LISTS


def stage(number: int, *objects: tuple[dict, dict], **values) -> dict:
    shown = [
        {"mesh_id": mesh["id"], "version_id": version["id"], "visible": True} for mesh, version in objects
    ]
    return {"id": f"s{number}", "name": f"Step {number}", "objects": shown} | values


def save(browser, plan: dict, status: int = 200, **values) -> dict:
    return browser.put(f"/plans/{plan['id']}", {"revision": plan["revision"]} | values, status).json()


def read(browser, plan: dict) -> dict:
    return browser.get(f"/plans/{plan['id']}").json()


def test_a_plan_from_start_to_end(alice):
    case = alice.case()
    values = {"description": "First idea", "approach": "Pterional"}
    plan = alice.plan(case, plan_with(stage(1)), **values)
    assert (plan["revision"], plan["stage_count"], plan["is_preferred"]) == (1, 1, False)
    assert plan["created_by"]["full_name"] == "Dr. Alice" and plan["data"]["stages"][0]["id"] == "s1"
    data = plan_with(stage(1), stage(2), extra={"kept": "as it is", "é": [1.5, None]})
    saved = save(alice, plan, data=data, name="Better", description=None)
    assert (saved["revision"], saved["stage_count"], saved["name"]) == (2, 2, "Better")
    assert saved["data"] is None and saved["description"] is None and saved["approach"] == "Pterional"
    assert read(alice, plan)["data"] == data
    renamed = save(alice, saved, name="Only the name")  # leaves the document alone
    assert renamed["revision"] == 3 and read(alice, plan)["data"] == data
    [listed] = alice.get(f"/cases/{case}/plans").json()
    assert listed["data"] is None and listed["revision"] == 3
    versions = alice.get(f"/plans/{plan['id']}/versions").json()
    assert [(item["revision"], item["stage_count"]) for item in versions] == [(3, 2), (2, 2), (1, 1)]
    back = alice.post(f"/plans/{plan['id']}/restore", {"revision": 1}, 200).json()
    assert back["revision"] == 4 and back["data"] == plan["data"]
    alice.post(f"/plans/{plan['id']}/restore", {"revision": 9}, 404)
    alice.delete(f"/plans/{plan['id']}?revision=4")
    alice.get(f"/plans/{plan['id']}", 404)


def test_two_people_cannot_overwrite_each_other(alice, bob):
    case = alice.case()
    plan = alice.plan(case)
    alice.share(case, bob, "edit")
    save(bob, plan, data=plan_with(stage(1)))
    refusal = save(alice, plan, 409, data=plan_with(stage(2)))
    assert refusal["code"] == "revision_conflict" and refusal["current_revision"] == 2
    assert read(alice, plan)["data"]["stages"][0]["id"] == "s1"
    # A conflict matters more than what is wrong with the outdated document
    assert save(alice, plan, 409, data={"schema": 7})["code"] == "revision_conflict"


def test_saving_at_the_same_moment(alice, rt):
    plan = alice.plan(alice.case())
    barrier, answers = Barrier(4), []

    def work(number: int) -> None:
        from support import Browser

        browser = Browser(alice.http.app)
        browser.http.cookies, browser.csrf = alice.http.cookies, alice.csrf
        barrier.wait()
        body = {"revision": 1, "data": plan_with(stage(number))}
        answers.append(browser.put(f"/plans/{plan['id']}", body).status_code)

    threads = [Thread(target=work, args=(number,)) for number in range(4)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    assert sorted(answers) == [200, 409, 409, 409]
    assert read(alice, plan)["revision"] == 2


def test_the_envelope_is_checked(alice):
    """The workstation could not open the case any more if one of these were stored."""
    case = alice.case()
    good = plan_with(stage(1))
    first = good["stages"][0]
    plan = alice.plan(case, good)
    bad = [{}, good | {"schema": 2}, good | {"stages": [first, first]}]
    bad += [good | {"stages": [first | {"id": value}]} for value in (None, 1, "", "x" * 101)]
    bad += [
        good | {name: value} for name in ("stages", "viewpoints") for value in (None, {}, "x", [None], ["x"])
    ]
    bad += [good | {"critical_mesh_ids": value} for value in (None, {}, "x", [None], [1])]
    bad += [
        good | {"stages": [first | {"id": "s0"}, first | {name: value}]}
        for name in STAGE_LISTS
        for value in (None, {}, "x", [None], ["x"])
    ]
    bad += [
        {key: value for key, value in good.items() if key != name}
        for name in good
        if name != "active_stage_id"
    ]
    bad += [
        good | {"stages": [{key: value for key, value in first.items() if key != name}]}
        for name in ("id", *STAGE_LISTS)
    ]
    for data in bad:
        refusal = alice.post(f"/cases/{case}/plans", {"name": "x", "data": data}, 422).json()
        assert refusal["code"] == save(alice, plan, 422, data=data)["code"] == "validation_error"
    assert len(alice.get(f"/cases/{case}/plans").json()) == 1 and read(alice, plan)["revision"] == 1


def test_what_the_server_does_not_know_is_kept(alice):
    """The workstation may add to its document without a change of the server."""
    adjusted = [{"mesh_id": "m1", "source": "hand"}]
    data = plan_with(
        stage(1, adjusted=adjusted, operations=[{"id": "o1", "hand": [{"mesh_id": "m1"}]}]), acpc=None
    )
    assert read(alice, alice.plan(alice.case(), data))["data"] == data


def test_only_geometry_of_the_case_can_be_used(alice, bob):
    case, other = alice.case(), alice.case()
    own, mesh, foreign = alice.mesh(case), alice.mesh(other), bob.mesh(bob.case())
    places = (
        lambda v: stage(1, (v, v["original_version"])),
        lambda v: stage(
            1,
            objects=[
                {"mesh_id": own["id"], "version_id": own["original_version"]["id"]}
                | {"flap": {"rest_version_id": v["original_version"]["id"]}}
            ],
        ),
        lambda v: stage(
            1, operations=[{"changes": [{"mesh_id": "x", "after_version_id": v["original_version"]["id"]}]}]
        ),
        lambda v: stage(1, measurements=[{"mesh_version_ids": [v["original_version"]["id"]]}]),
    )
    for target in (mesh, foreign, {"id": "x", "original_version": {"id": "does-not-exist"}}):
        for place in places:
            body = {"name": "x", "data": plan_with(place(target))}
            refusal = alice.post(f"/cases/{case}/plans", body, 422).json()
            assert refusal["code"] == "unknown_mesh_version"
            assert refusal["missing"] == [target["original_version"]["id"]]


def test_size_and_syntax(alice):
    case = alice.case()
    path = f"/cases/{case}/plans"
    big = {"name": "x", "data": EMPTY_PLAN | {"notes": "n" * (10 * 1024 * 1024 + 1)}}
    assert alice.post(path, big, 413).json()["code"] == "plan_too_large"
    big["data"]["notes"] = "n" * 12 * 1024 * 1024
    alice.post(path, big, 413)
    typed = {"Content-Type": "application/json"}
    for content in (
        b"{",
        b"[]",
        b'{"name": "x", "data": NaN}',
        b'{"name":"x","data":{"schema":NaN}}',
        b"\xff",
    ):
        alice.post(path, content=content, headers=typed, status=422)
    deep = b'{"name":"x","data":' + b'{"a":' * 5000 + b"1" + b"}" * 5000 + b"}"
    alice.post(path, content=deep, headers=typed, status=422)
    body = gzip.compress(json.dumps({"name": "x", "data": EMPTY_PLAN}).encode())
    alice.post(path, content=body, headers=typed | {"Content-Encoding": "gzip"}, status=201)


def test_large_plans_are_compressed(alice):
    data = plan_with(stage(1, notes="abc " * 20_000))
    plan = alice.plan(alice.case(), data)
    response = alice.get(f"/plans/{plan['id']}")
    assert response.headers["content-encoding"] == "gzip" and response.json()["data"] == data
    assert response.headers["cache-control"] == "private, no-store"


def test_one_preferred_plan(alice):
    case = alice.case()
    first, second = alice.plan(case), alice.plan(case, name="B")
    assert save(alice, first, is_preferred=True)["is_preferred"]
    assert save(alice, second, is_preferred=True)["is_preferred"]
    assert [plan["is_preferred"] for plan in alice.get(f"/cases/{case}/plans").json()] == [False, True]
    assert save(alice, {"id": second["id"], "revision": 2}, is_preferred=False)["is_preferred"] is False


# --------------------------------------------------------------------------------- branches


@pytest.fixture
def surgery(alice):
    """A plan with a resected model of the case and an object of its own."""
    case = alice.case()
    anatomy = alice.mesh(case)
    plan = alice.plan(case)
    resected = alice.mesh_version(anatomy, cuboid((0, 0, 0), (5, 5, 5)), kind="simulated", plan_id=plan["id"])
    flap = alice.mesh(
        case, cuboid((1, 1, 1), (2, 2, 2)), origin="simulation", plan_id=plan["id"], name="Flap"
    )
    data = plan_with(
        stage(1, (anatomy, anatomy["original_version"])),
        stage(2, (anatomy, resected), (flap, flap["original_version"])),
        stage(3, (anatomy, resected)),
        active_stage_id="s3",
        critical_mesh_ids=[flap["id"], anatomy["id"]],
    )
    saved = save(alice, plan, data=data)
    return case, anatomy, resected, flap, saved


def test_a_branch_departs_from_a_stage(alice, surgery):
    _, anatomy, resected, flap, plan = surgery
    body = {"name": "Other side", "from_stage_id": "s2"}
    branch = alice.post(f"/plans/{plan['id']}/branch", body, 201).json()
    assert (branch["parent_plan_id"], branch["parent_stage_id"], branch["revision"]) == (plan["id"], "s2", 1)
    data = branch["data"]
    assert [item["id"] for item in data["stages"]] == ["s1", "s2"] and data["active_stage_id"] == "s2"
    shown = data["stages"][1]["objects"]
    # Geometry of the case stays the same, objects of the plan are copied
    assert (shown[0]["mesh_id"], shown[0]["version_id"]) == (anatomy["id"], resected["id"])
    assert shown[1]["mesh_id"] not in ("", flap["id"]) and data["critical_mesh_ids"][0] == shown[1]["mesh_id"]
    copy = alice.get(f"/meshes/{shown[1]['mesh_id']}").json()
    assert copy["plan_id"] == branch["id"] and copy["name"] == "Flap"
    assert copy["original_version"]["sha256"] == flap["original_version"]["sha256"]
    alice.post(f"/plans/{plan['id']}/branch", {"name": "x", "from_stage_id": "s9"}, 422)

    twin = alice.post(f"/plans/{plan['id']}/duplicate", {"name": "Twin"}, 201).json()
    assert twin["parent_plan_id"] is None and len(twin["data"]["stages"]) == 3


def test_a_part_of_a_part_keeps_its_origin_in_a_copied_plan(alice, surgery):
    """Also when the part that it was cut from is in no step any more, and then goes with the first plan."""
    case, anatomy, resected, _, plan = surgery
    made = {"origin": "simulation", "plan_id": plan["id"]}
    half = alice.mesh(case, name="Half", parent_mesh_id=anatomy["id"], **made)
    quarter = alice.mesh(case, name="Quarter", parent_mesh_id=half["id"], **made)
    chip = alice.mesh(case, name="Chip", parent_mesh_id=quarter["id"], **made)
    shown = stage(2, *((item, item["original_version"]) for item in (quarter, chip)))
    plan = save(alice, plan, data=plan_with(stage(1, (anatomy, resected)), shown))
    twin = alice.post(f"/plans/{plan['id']}/duplicate", {"name": "Twin"}, 201).json()
    copies = [item["mesh_id"] for item in twin["data"]["stages"][1]["objects"]]
    alice.delete(f"/plans/{plan['id']}?revision={plan['revision']}")
    parents = [alice.get(f"/meshes/{mesh_id}").json()["parent_mesh_id"] for mesh_id in copies]
    assert parents == [anatomy["id"], copies[0]]


def test_deleting_a_plan_takes_its_objects_along(alice, surgery, rt):
    case, anatomy, resected, flap, plan = surgery
    branch = alice.post(f"/plans/{plan['id']}/branch", {"name": "Branch"}, 201).json()
    alice.delete(f"/plans/{plan['id']}?revision={plan['revision']}")
    alice.get(f"/meshes/{flap['id']}", 404)
    # What the branch shows is still there, also the files both have shared
    data = read(alice, branch)["data"]
    for item in data["stages"][1]["objects"]:
        alice.get(f"/mesh-versions/{item['version_id']}/geometry")
    assert read(alice, branch)["parent_plan_id"] is None
    alice.delete(f"/plans/{branch['id']}?revision=1")
    with rt.db.read() as db:
        assert db.scalars(select(MeshVersion.id)).all() == [anatomy["original_version"]["id"]]
        assert db.scalar(select(func.count()).select_from(Blob)) == 1
    alice.get(f"/mesh-versions/{resected['id']}/geometry", 404)
    assert len(list(rt.store.list("cases"))) == 1
    assert alice.get(f"/cases/{case}").json()["counts"]["plans"] == 0


# ---------------------------------------------------------------------------------- history


def test_a_stretch_of_work_is_one_entry_in_the_trail(alice, bob):
    case = alice.case()
    alice.share(case, bob, "edit")
    plan = alice.plan(case)
    for _ in range(5):
        plan = save(alice, plan, data=EMPTY_PLAN)
    assert "plan.updated" not in alice.audit(case)  # she has only just created it
    plan = save(bob, plan, data=EMPTY_PLAN)
    plan = save(bob, plan, data=EMPTY_PLAN)
    clock.shift(timedelta(minutes=11))
    save(bob, plan, data=EMPTY_PLAN)
    assert alice.audit(case).count("plan.updated") == 2


def test_the_history_gets_thinner_with_time(alice, rt):
    plan = alice.plan(alice.case())
    for _ in range(3):  # three hours of work, saved every ten minutes
        for _ in range(6):
            clock.shift(timedelta(minutes=10))
            plan = save(alice, plan, data=EMPTY_PLAN)

    def revisions() -> list[int]:
        with rt.db.read() as db:
            return list(db.scalars(select(PlanVersion.revision).order_by(PlanVersion.revision)))

    maintenance.cleanup(rt)
    assert revisions() == list(range(1, 20))  # everything of the last day is kept
    clock.shift(timedelta(days=2))
    maintenance.cleanup(rt)
    hourly = revisions()
    assert hourly[0] == 1 and hourly[-1] == 19 and 4 <= len(hourly) <= 6
    clock.shift(timedelta(days=29))
    maintenance.cleanup(rt)
    daily = revisions()
    assert daily[0] == 1 and daily[-1] == 19 and len(daily) <= 4 and set(daily) <= set(hourly)
    alice.sign_in("alice@example.org")
    assert read(alice, plan)["revision"] == 19
