"""Models, their versions and plans when people work at the same time, and their part of the storage limit."""

from __future__ import annotations

from threading import Barrier, Thread
from typing import Any

import numpy as np
import pytest
from fake_imaging import box, cuboid
from sqlalchemy import func, select
from support import Browser, form, plan_with
from test_registration_results import OTHER_GRID, register, review, scaling

from neuroptra import engine
from neuroptra.config import Settings
from neuroptra.imaging.types import Deviation, ImagingError, MeshGeometry
from neuroptra.meshing.codec import encode_npmg
from neuroptra.models import Blob, PlanVersion
from neuroptra.runtime import Runtime
from neuroptra.services import plans, surfaces


@pytest.fixture
def modeled(alice) -> dict[str, Any]:
    """A case with a segmentation, the model built from it and an empty plan."""
    case = alice.case()
    series = alice.series(case, "T1C")
    body = {"series_id": series["id"], "structures": ["tumor"]}
    job = alice.job(alice.post(f"/cases/{case}/segmentations/auto", body, 202).json())
    [segmentation], [mesh] = job["result"]["segmentation_ids"], job["result"]["mesh_ids"]
    return {
        "case": case,
        "series": series,
        "segmentation": alice.get(f"/segmentations/{segmentation}").json(),
        "mesh": alice.get(f"/meshes/{mesh}").json(),
        "plan": alice.plan(case),
    }


def cube(size: float):
    return cuboid((0, 0, 0), (size, size, size))


def files_of(rt: Runtime) -> set[str]:
    """The stored files. Never one without its row or the other way round."""
    files = {key.rpartition("/")[2] for key, _ in rt.store.list("cases")}
    with rt.db.read() as db:
        assert files == set(db.scalars(select(Blob.id)))
    return files


# -------------------------------------- comparisons that take too long (new:security:6)


def too_long(*_: Any) -> Any:
    raise ImagingError("comparison_too_long", "The distance between these surfaces could not be measured.")


def test_a_correction_that_cannot_be_compared_in_time_has_an_unknown_deviation(alice, modeled):
    mesh = modeled["mesh"]
    engine.overrides["meshing.build:mesh_deviation"] = too_long
    version = alice.mesh_version(mesh, cube(5))
    assert version["kind"] == "edited" and version["deviation"] is None
    [note] = version["quality"]["notes"]
    assert "could not be measured" in note
    assert alice.get(f"/meshes/{mesh['id']}").json()["current_version"] == version

    # Only this one reason leads to a version without the number
    def broken(*_: Any) -> Any:
        raise ImagingError("something_else", "This surface cannot be compared at all.")

    engine.overrides["meshing.build:mesh_deviation"] = broken
    alice.mesh_version(mesh, cube(6), 422)


def test_a_rebuilt_model_that_cannot_be_compared_in_time_has_an_unknown_deviation(alice, modeled):
    """How far it is from its voxels is known, but that is not how far it is from the original."""
    segmentation, mesh = modeled["segmentation"], modeled["mesh"]
    assert mesh["original_version"]["deviation"] is not None
    alice.draw(segmentation, box(stop=(7, 6, 5)))
    engine.overrides["meshing.build:mesh_deviation"] = too_long
    alice.job(alice.post(f"/segmentations/{segmentation['id']}/mesh", {}, 202).json())
    version = alice.get(f"/meshes/{mesh['id']}").json()["current_version"]
    assert version["kind"] == "edited" and version["deviation"] is None
    first, second = version["quality"]["notes"]
    assert first == "Made by a test." and "could not be measured" in second


def test_a_model_that_was_built_at_the_same_time_was_not_compared_with_the_first(alice, modeled):
    """Its distance from the voxels must not pass for one from the original, which was not there yet."""
    address = f"/segmentations/{modeled['segmentation']['id']}/mesh"
    alice.delete(f"/meshes/{modeled['mesh']['id']}")
    build = engine.overrides["meshing.build:mesh_from_mask"]

    def build_after_another(*args: Any, **options: Any) -> Any:
        engine.overrides["meshing.build:mesh_from_mask"] = build
        alice.job(alice.post(address, {"smoothing": "light"}, 202).json())
        return build(*args, **options)

    engine.overrides["meshing.build:mesh_from_mask"] = build_after_another
    result = alice.job(alice.post(address, {}, 202).json())["result"]
    mesh = alice.get(f"/meshes/{result['mesh_id']}").json()
    first, second = mesh["original_version"], mesh["current_version"]
    assert (first["kind"], second["kind"], mesh["version_count"]) == ("original", "edited", 2)
    assert first["deviation"] is not None and second["deviation"] is None
    assert "could not be measured" in second["quality"]["notes"][-1]


def test_a_model_whose_predecessor_is_deleted_meanwhile_is_measured_against_its_voxels(alice, modeled):
    """That is what the deviation of an original says, whatever the surface was compared with before."""
    segmentation, mesh = modeled["segmentation"], modeled["mesh"]
    alice.draw(segmentation, box(stop=(7, 6, 5)))

    def compare_and_delete(a: Any, b: Any, tolerance_mm: float) -> Deviation:
        alice.delete(f"/meshes/{mesh['id']}")
        return Deviation(0.01, 0.01, tolerance_mm)

    engine.overrides["meshing.build:mesh_deviation"] = compare_and_delete
    job = alice.job(alice.post(f"/segmentations/{segmentation['id']}/mesh", {}, 202).json())
    made = alice.get(f"/meshes/{job['result']['mesh_id']}").json()
    assert made["id"] != mesh["id"] and made["original_version"] == made["current_version"]
    assert made["original_version"]["deviation"] == {"max_mm": 0.4, "mean_mm": 0.1, "tolerance_mm": 0.5}


# -------------------------------------------- two people correct one surface (collaboration-3)


@pytest.fixture
def colleague(bob, alice, modeled):
    alice.share(modeled["case"], bob, "edit")
    return bob


def refused_as_outdated(answer: dict[str, Any], current: dict[str, Any]) -> bool:
    return (answer["code"], answer["current_version_id"]) == ("version_conflict", current["id"])


def test_a_correction_does_not_silently_replace_that_of_a_colleague(rt, alice, colleague, modeled):
    mesh, original = modeled["mesh"], modeled["mesh"]["original_version"]
    first = alice.mesh_version(mesh, cube(5), base_version_id=original["id"])
    before = files_of(rt)

    # The colleague still sees the original, and corrects that
    refusal = colleague.mesh_version(mesh, cube(6), 409, base_version_id=original["id"])
    assert refused_as_outdated(refusal, first) and "in the meantime" in refusal["detail"]
    state = alice.get(f"/meshes/{mesh['id']}").json()
    assert state["current_version"] == first and state["version_count"] == 2 and files_of(rt) == before

    # Knowing the correction, they can replace it, whatever surface theirs was made from
    second = colleague.mesh_version(mesh, cube(6), base_version_id=first["id"])
    assert second["parent_version_id"] == original["id"]
    assert alice.get(f"/meshes/{mesh['id']}").json()["current_version"] == second
    # A geometry that is stored already becomes the current one again, so the same holds for it
    refusal = alice.mesh_version(mesh, cube(5), 409, base_version_id=first["id"])
    assert refused_as_outdated(refusal, second)
    assert alice.mesh_version(mesh, cube(5), 200, base_version_id=second["id"]) == first
    # Without the version that is known nothing can be compared
    assert alice.mesh_version(mesh, cube(7))["number"] == 4


def test_restoring_a_version_does_not_silently_undo_the_correction_of_a_colleague(alice, colleague, modeled):
    mesh, original = modeled["mesh"], modeled["mesh"]["original_version"]
    first = alice.mesh_version(mesh, cube(5))
    second = alice.mesh_version(mesh, cube(6))
    address = f"/meshes/{mesh['id']}/restore"
    outdated = {"version_id": original["id"], "base_version_id": first["id"]}
    assert refused_as_outdated(colleague.post(address, outdated, 409).json(), second)
    assert alice.get(f"/meshes/{mesh['id']}").json()["current_version"] == second
    known = {"version_id": original["id"], "base_version_id": second["id"]}
    assert colleague.post(address, known, 200).json()["current_version"] == original
    assert colleague.post(address, {"version_id": first["id"]}, 200).json()["current_version"] == first


def test_a_surgical_step_is_never_outdated(alice, colleague, modeled):
    """It does not become current, so it takes nobody's work away."""
    mesh, plan = modeled["mesh"], modeled["plan"]
    alice.mesh_version(mesh, cube(5))
    known = mesh["original_version"]["id"]
    step = colleague.mesh_version(mesh, cube(6), kind="simulated", plan_id=plan["id"], base_version_id=known)
    assert step["kind"] == "simulated"


def test_a_correction_that_arrives_during_the_comparison_counts_as_well(rt, alice, colleague, modeled):
    """Nothing holds the model while two surfaces are compared, which can take a minute."""
    mesh = modeled["mesh"]
    known, arrived = mesh["original_version"]["id"], []

    def compare(a: Any, b: Any, tolerance_mm: float) -> Deviation:
        if not arrived:
            arrived.append(None)
            arrived[0] = alice.mesh_version(mesh, cube(5), base_version_id=known)
        return Deviation(1.0, 0.5, tolerance_mm)

    engine.overrides["meshing.build:mesh_deviation"] = compare
    refusal = colleague.mesh_version(mesh, cube(6), 409, base_version_id=known)
    assert refused_as_outdated(refusal, arrived[0])
    assert len(alice.get(f"/meshes/{mesh['id']}/versions").json()) == 2
    files_of(rt)  # what the refused one had stored is gone


def test_a_rebuilt_model_says_which_correction_it_does_not_contain(alice, colleague, modeled):
    """Building starts from the segmentation. Whoever asked for it may not know of the correction."""
    mesh, address = modeled["mesh"], f"/segmentations/{modeled['segmentation']['id']}"
    build = engine.overrides["meshing.build:mesh_from_mask"]

    def build_as_the_library(*args: Any, **options: Any) -> Any:
        built = build(*args, **options)
        built.metrics.extra["algorithm"] = {"name": "Test"}
        return built

    engine.overrides["meshing.build:mesh_from_mask"] = build_as_the_library

    def rebuilt() -> tuple[dict[str, Any], int | None]:
        result = alice.job(alice.post(f"{address}/mesh", {}, 202).json())["result"]
        current = alice.get(f"/meshes/{mesh['id']}").json()["current_version"]
        assert result["mesh_version_id"] == current["id"]
        return current, result["replaced_correction"]

    def drawn(*shape: int) -> tuple[dict[str, Any], int | None]:
        alice.draw(alice.get(address).json(), box(stop=shape))
        return rebuilt()

    first, replaced = drawn(7, 6, 5)  # in place of the original
    assert first["quality"]["notes"] == ["Made by a test."] and replaced is None
    correction = colleague.mesh_version(mesh, cube(5))
    second, replaced = drawn(7, 6, 6)
    assert (correction["number"], replaced, second["number"]) == (3, 3, 4)
    assert "does not contain the corrections of version 3" in second["quality"]["notes"][-1]
    assert correction in alice.get(f"/meshes/{mesh['id']}/versions").json()
    # The next one takes the place of a surface that was built, too, and is nobody's work
    third, replaced = drawn(7, 7, 6)
    assert third["quality"]["notes"] == ["Made by a test."] and replaced is None
    # The same surface again finds the version that is there. That one stays as it is, but the answer tells
    correction = colleague.mesh_version(mesh, cube(6))
    assert rebuilt() == (third, correction["number"])


def test_a_model_that_changes_gets_a_time_that_says_so(alice, modeled):
    """The workstation takes the older of two states of a model for an answer that was on its way. A model
    that was built again as it had been before kept its time, and the correction stayed on the screen."""
    model, known = modeled["mesh"], modeled["mesh"]
    for size in (8, 9):
        base = known["current_version"]["id"]
        correction = alice.mesh_version(model, cube(size), base_version_id=base)
        corrected = alice.get(f"/meshes/{model['id']}").json()
        assert corrected["updated_at"] == correction["created_at"] > known["updated_at"]
        alice.job(alice.post(f"/segmentations/{modeled['segmentation']['id']}/mesh", {}, 202).json())
        known = alice.get(f"/meshes/{model['id']}").json()
        assert known["current_version"]["id"] == model["original_version"]["id"]
        assert known["updated_at"] > corrected["updated_at"]


# ------------------------------------------- deleting a plan that has changed (plans-server-5)


def test_a_plan_that_a_colleague_has_saved_is_not_deleted_unseen(rt, alice, colleague, modeled):
    case, mesh, plan = modeled["case"], modeled["mesh"], modeled["plan"]
    address = f"/plans/{plan['id']}"
    step = alice.mesh_version(mesh, cube(5), kind="simulated", plan_id=plan["id"])
    shown = {"mesh_id": mesh["id"], "version_id": step["id"], "visible": True}
    data = plan_with({"id": "a", "name": "Resection", "objects": [shown]})
    saved = alice.put(address, {"revision": 1, "data": data}, 200).json()
    assert saved["revision"] == 2
    before = files_of(rt)

    # The colleague's list is from before that
    refusal = colleague.delete(f"{address}?revision=1", 409).json()
    assert (refusal["code"], refusal["current_revision"]) == ("revision_conflict", 2)
    assert "before you delete it" in refusal["detail"]
    assert alice.get(address).json()["data"] == data and files_of(rt) == before
    assert "plan.deleted" not in alice.audit(case)
    # Without saying what they have seen, nobody can delete a plan
    for wrong in ("", "?revision=", "?revision=0", "?revision=x", f"?revision={2**31}"):
        assert colleague.delete(address + wrong, 422).json()["code"] == "validation_error"

    colleague.delete(f"{address}?revision=2")
    alice.get(address, 404)
    assert len(files_of(rt)) == len(before) - 1 and alice.audit(case).count("plan.deleted") == 1


# ------------------------------------------ the storage limit (plans-server-6, new:security:2)


def used_by(person: Browser) -> int:
    return person.get("/account/storage").json()["used_bytes"]


def limit_storage(patch: pytest.MonkeyPatch, size: int) -> None:
    patch.setattr(Settings, "storage_quota_bytes", property(lambda _: size))


def test_nothing_more_is_stored_when_the_storage_is_full(rt, alice, colleague, modeled, monkeypatch):
    """Whatever a person can save, and whoever does it: the files count for the owner of the case."""
    case, mesh, plan = modeled["case"], modeled["mesh"], modeled["plan"]
    step = {"kind": "simulated", "plan_id": plan["id"]}
    alice.mesh_version(mesh, cube(4), **step)
    limit_storage(monkeypatch, used_by(alice))
    before, state = files_of(rt), alice.get(f"/meshes/{mesh['id']}").json()
    meshes = [item["id"] for item in alice.get(f"/cases/{case}/meshes").json()]
    trail = alice.audit(case)
    body = {"series_id": modeled["series"]["id"], "name": "From a model"}
    for person in (alice, colleague):
        refusals = [
            person.mesh(case, cube(5), 413),
            person.mesh(case, cube(5), 413, origin="simulation", plan_id=plan["id"]),
            person.mesh_version(mesh, cube(5), 413, **step),
            person.mesh_version(mesh, cube(5), 413),
            person.post(f"/meshes/{mesh['id']}/voxelize", body, 413).json(),
        ]
        for refusal in refusals:
            assert refusal["code"] == "quota_exceeded" and "storage of the owner" in refusal["detail"]
    assert files_of(rt) == before and used_by(alice) == Settings.storage_quota_bytes.fget(None)
    assert alice.get(f"/meshes/{mesh['id']}").json() == state
    assert [item["id"] for item in alice.get(f"/cases/{case}/meshes").json()] == meshes
    assert len(alice.get(f"/cases/{case}/segmentations").json()) == 1
    assert [action for action in alice.audit(case) if not action.startswith("case.")] == [
        action for action in trail if not action.startswith("case.")
    ]
    # What needs no more room still works
    assert alice.mesh_version(mesh, cube(4), 200, **step)["number"] == 2
    alice.post(f"/meshes/{mesh['id']}/restore", {"version_id": state["original_version"]["id"]}, 200)


def test_a_model_counts_with_its_stored_size(rt, alice, modeled, monkeypatch):
    """Not with the unpacked one, which can be ten times as large."""
    case, x = modeled["case"], np.arange(60, dtype=np.float32)
    vertices = np.stack(np.meshgrid(x, x, [0.0], indexing="ij"), axis=-1).reshape(-1, 3)
    corner = (np.arange(59)[:, None] * 60 + np.arange(59)).ravel()
    faces = np.stack([corner, corner + 60, corner + 1], axis=1).astype(np.uint32)
    flat = MeshGeometry(vertices.astype(np.float32), faces)
    used, room = used_by(alice), len(encode_npmg(flat)) // 2
    limit_storage(monkeypatch, used + room)
    alice.mesh(case, flat)
    assert used < used_by(alice) <= used + room


def test_a_rebuilt_model_needs_room_as_well(rt, alice, modeled, monkeypatch):
    segmentation, mesh = modeled["segmentation"], modeled["mesh"]
    alice.draw(segmentation, box(stop=(7, 6, 5)))
    address = f"/segmentations/{segmentation['id']}/mesh"
    used, before = used_by(alice), files_of(rt)
    build = engine.overrides["meshing.build:mesh_from_mask"]
    built = []

    def watched(*args: Any, **options: Any) -> Any:
        built.append(None)
        return build(*args, **options)

    engine.overrides["meshing.build:mesh_from_mask"] = watched
    for quota, tries in ((used - 1, 0), (used, 1)):  # full from the start, and by the model itself
        built.clear()
        with monkeypatch.context() as patch:
            limit_storage(patch, quota)
            job = alice.job(alice.post(address, {}, 202).json(), "failed")
        assert "owner of this case is full" in job["error"] and "administrator" in job["error"]
        assert len(built) == tries and files_of(rt) == before
        left = alice.get(f"/meshes/{mesh['id']}").json()
        assert left == mesh | {"outdated": True, "review_status": "unreviewed"}
    alice.job(alice.post(address, {}, 202).json())
    # The same surface again finds the one that is there, so it takes no room
    used, before = used_by(alice), files_of(rt)
    with monkeypatch.context() as patch:
        limit_storage(patch, used)
        alice.job(alice.post(address, {}, 202).json())
    assert files_of(rt) == before


def test_models_that_are_sent_at_the_same_time_count_together(app, rt, alice, modeled, monkeypatch):
    """Each of them would fit alone."""
    case, count = modeled["case"], 6
    used = used_by(alice)
    alice.mesh(case, cube(3))
    size = used_by(alice) - used
    limit_storage(monkeypatch, used_by(alice) + 2 * size + size // 2)
    ready, answers = Barrier(count), []
    store = surfaces.store

    def store_together(*args: Any, **options: Any) -> Any:
        stored = store(*args, **options)
        ready.wait(20)  # now every request has stored its files, and none has added them up
        return stored

    monkeypatch.setattr(surfaces, "store", store_together)
    meta = {"name": "Model", "structure": "tumor", "origin": "imported", "color": "#c05050"}

    def send(number: int) -> None:
        browser = Browser(app)
        browser.http.cookies.update(alice.http.cookies)
        browser.csrf = alice.csrf
        answer = browser.post(f"/cases/{case}/meshes", files=form(meta, cube(3 + number / 10)))
        answers.append(answer.status_code)

    threads = [Thread(target=send, args=(number,)) for number in range(count)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(60)
    assert sorted(answers) == [201, 201, 413, 413, 413, 413]
    assert used_by(alice) <= Settings.storage_quota_bytes.fget(None)
    files_of(rt)


def test_a_full_storage_keeps_nobody_from_saving_a_plan(alice, colleague, modeled, monkeypatch):
    plan = modeled["plan"]
    limit_storage(monkeypatch, used_by(alice))
    saved = colleague.put(f"/plans/{plan['id']}", {"revision": 1, "data": plan_with({"id": "a"})}, 200)
    assert saved.json()["revision"] == 2


def test_the_documents_of_plans_have_a_limit_of_their_own(rt, alice, colleague, monkeypatch):
    """Every save is a revision with the whole document, in the database and not among the files."""
    case = alice.case()
    data = plan_with({"id": "a", "notes": np.random.default_rng(5).bytes(30_000).hex()})
    size = len(plans.pack(data))  # compressed, as it is stored
    plan = alice.plan(case, data)
    alice.put(f"/plans/{plan['id']}", {"revision": 1, "data": data}, 200)
    limit_storage(monkeypatch, 3 * size + size // 2)
    alice.put(f"/plans/{plan['id']}", {"revision": 2, "data": data}, 200)

    def rows() -> int:
        with rt.db.read() as db:
            return db.scalar(select(func.count()).select_from(PlanVersion))

    alice.share(case, colleague, "edit")
    before = rows()
    refusals = [
        alice.put(f"/plans/{plan['id']}", {"revision": 3, "data": data}, 413),
        alice.put(f"/plans/{plan['id']}", {"revision": 3, "name": "Every revision has the document"}, 413),
        alice.post(f"/cases/{case}/plans", {"name": "Another", "data": data}, 413),
        alice.post(f"/plans/{plan['id']}/branch", {"name": "A branch"}, 413),
        alice.post(f"/plans/{plan['id']}/duplicate", {"name": "A copy"}, 413),
        alice.post(f"/plans/{plan['id']}/restore", {"revision": 1}, 413),
        colleague.put(f"/plans/{plan['id']}", {"revision": 3, "data": data}, 413),  # counts for the owner
    ]
    for refusal in refusals:
        said = refusal.json()
        assert said["code"] == "quota_exceeded" and "has to delete plans" in said["detail"]
    [left] = alice.get(f"/cases/{case}/plans").json()
    assert (left["name"], left["revision"], rows()) == ("Plan A", 3, before)
    # Everybody has a limit of their own, and deleting a plan makes room again
    colleague.plan(colleague.case(), data)
    alice.delete(f"/plans/{plan['id']}?revision=3")
    alice.plan(case, data)


def test_a_copy_of_a_case_needs_room_for_its_plans_as_well(rt, alice, colleague, monkeypatch):
    """They come along with it, however little room its files take."""
    case = alice.case()
    alice.series(case, "T1C")
    data = plan_with({"id": "a", "notes": np.random.default_rng(5).bytes(200_000).hex()})
    alice.plan(case, data)
    size = len(plans.pack(data))
    address, with_plans = f"/cases/{case}/duplicate", {"include_plans": True}
    limit_storage(monkeypatch, 2 * size + size // 2)
    alice.post(address, with_plans, 201)
    before, cases = files_of(rt), alice.get("/cases").json()
    refusal = alice.post(address, with_plans, 413).json()
    assert refusal["code"] == "quota_exceeded" and "Delete plans" in refusal["detail"]
    assert files_of(rt) == before and alice.get("/cases").json() == cases
    alice.post(address, {}, 201)  # the files have room
    # The copy belongs to whoever makes it, and counts for them
    alice.share(case, colleague, "view")
    colleague.post(address, with_plans, 201)


# ---------------------------------------------- what a model says about itself (geometry-backend-2)


def test_a_model_says_when_the_size_of_its_series_was_changed(alice):
    """In the same words as the segmentation. Both give the volume in the case, not in the scan."""
    case = alice.case()
    fixed = alice.series(case, "T1C", frame="1.1")["id"]
    moving = alice.series(case, "FLAIR", seed=1, frame="2.2", affine=OTHER_GRID)["id"]
    address = f"/segmentations/{alice.draw(alice.segmentation(case, moving), box()).json()['id']}"

    def notes() -> list[str]:
        job = alice.job(alice.post(f"{address}/mesh", {}, 202).json())
        model = alice.get(f"/meshes/{job['result']['mesh_id']}").json()
        return model["current_version"]["quality"]["notes"]

    assert notes() == ["Made by a test."]
    engine.overrides["imaging.registration:register"] = scaling
    review(alice, register(alice, moving, fixed, "affine"), "accepted")
    [resized] = alice.get(address).json()["limitations"]
    assert "12.5% larger than in the scan itself" in resized
    assert notes() == ["Made by a test.", resized]

    # What a person makes of that surface is measured in the same coordinates, also after a step in between
    [mesh] = alice.get(f"/cases/{case}/meshes").json()
    plan, built = alice.plan(case)["id"], mesh["current_version"]
    step = {"kind": "simulated", "plan_id": plan, "parent_version_id": built["id"]}
    for size, parent in ((5, built), (6, alice.mesh_version(mesh, cube(4), **step))):
        correction = alice.mesh_version(mesh, cube(size), parent_version_id=parent["id"])
        assert correction["kind"] == "edited" and correction["quality"]["notes"] == [resized]
    # The first surface was built before the size was changed
    correction = alice.mesh_version(mesh, cube(7), parent_version_id=mesh["original_version"]["id"])
    assert "notes" not in correction["quality"]
