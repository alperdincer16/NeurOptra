"""What a version of a surface was built from, and what follows from it.

Its method, its review, its mark "out of date" and the mask that is made from it belong to the version that is
looked at, not to the last time the surface was built. And what shows the result of a surgical step stays
recognizable as simulated, whichever way it takes.
"""

from __future__ import annotations

import hashlib
from contextlib import contextmanager
from typing import Any

import numpy as np
import pytest
from fake_imaging import AFFINE, box, cuboid
from sqlalchemy import event
from support import empty_mask
from test_followup_exports import built, current, manifest_of, report_of, showing
from test_followup_plans import limit_storage, used_by
from test_review_exports_reports import export, file_name_of
from test_review_geo_backend import register, review
from test_review_seg_backend import LIMITS, estimate, mask_of, read, share

from neuroptra import engine
from neuroptra.meshing import overlap
from neuroptra.models import Mesh, MeshVersion

__all__ = ["estimate"]  # a fixture

IDENTITY = np.eye(4).tolist()
APART = AFFINE + np.array([[0, 0, 0, 4.0], [0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0]])  # by two voxels
SIMULATED = (
    "Made from a simulated surface. It shows the result of a surgical step, not the anatomy in the images."
)
LARGE = box(stop=(7, 6, 5))  # box() and 44 voxels more, 55% of all
SMALL = cuboid((-2, -2, -5), (2, 2, 1))


def mask(browser: Any, case: str, series: str, voxels: Any = None, **values: Any) -> dict[str, Any]:
    """A segmentation with something in it."""
    drawn = box() if voxels is None else voxels
    return browser.draw(browser.segmentation(case, series, **values), drawn).json()


def model(browser: Any, mesh: dict[str, Any] | str) -> dict[str, Any]:
    """A model as it is now. All places that show it have to agree."""
    mesh_id = mesh if isinstance(mesh, str) else mesh["id"]
    found = browser.get(f"/meshes/{mesh_id}").json()
    listed = browser.get(f"/cases/{found['case_id']}/meshes").json()
    assert found in listed or found["plan_id"] is not None
    return found


def restore(browser: Any, mesh: dict[str, Any], version: dict[str, Any]) -> dict[str, Any]:
    answer = browser.post(f"/meshes/{mesh['id']}/restore", {"version_id": version["id"]}, 200).json()
    assert answer == model(browser, mesh)
    return answer


def corrected(browser: Any, mesh: dict[str, Any], geometry: Any = SMALL) -> dict[str, Any]:
    """The model after somebody has corrected its current surface by hand."""
    browser.mesh_version(mesh, geometry, parent_version_id=mesh["current_version"]["id"])
    return model(browser, mesh)


def step(browser: Any, mesh: dict[str, Any], geometry: Any = SMALL, **values: Any) -> dict[str, Any]:
    """What a step of a plan has made of the current surface."""
    plan = values.pop("plan_id", None) or browser.plan(mesh["case_id"])["id"]
    parent = mesh["current_version"]["id"]
    return browser.mesh_version(
        mesh, geometry, kind="simulated", plan_id=plan, parent_version_id=parent, **values
    )


def voxelize(
    browser: Any, mesh: dict[str, Any], series: str, version: dict[str, Any] | None = None, status: int = 201
) -> dict[str, Any]:
    body = {"series_id": series, "name": "From the surface"}
    if version is not None:
        body["version_id"] = version["id"]
    return browser.post(f"/meshes/{mesh['id']}/voxelize", body, status).json()


@pytest.fixture
def tumor(alice):
    """A case with one series and the model of a tumor that was drawn on it."""
    case = alice.case()
    series = alice.series(case, "T1C", frame="1.1")["id"]
    segmentation = mask(alice, case, series)
    return case, series, segmentation, built(alice, segmentation)


# ----------------------------------------------------------------- what a version was built from


def test_every_built_version_keeps_what_it_was_built_from(alice, tumor):
    _, series, segmentation, mesh = tumor

    def source(version: int, voxels: Any) -> dict[str, Any]:
        digest = hashlib.sha256(np.asarray(voxels).tobytes(order="F")).hexdigest()
        described = {"segmentation_version": version, "mask_sha256": digest, "method": "manual"}
        return described | {"series_id": series, "to_world": IDENTITY}

    assert mesh["current_version"]["quality"]["built_from"] == source(2, box())
    other = alice.draw(segmentation, LARGE).json()
    again = built(alice, segmentation)
    assert again["original_version"]["quality"]["built_from"] == source(2, box())
    assert again["current_version"]["quality"]["built_from"] == source(3, LARGE)
    # A person or a step makes a surface from a surface
    assert "built_from" not in corrected(alice, again)["current_version"]["quality"]
    assert "built_from" not in step(alice, again, cuboid())["quality"]

    # The voxels are as they were, and so is their surface: the first version, built from the newest mask
    alice.draw(other, box())
    back = built(alice, segmentation)
    assert back["current_version"]["id"] == mesh["current_version"]["id"]
    assert back["current_version"]["quality"]["built_from"] == source(4, box())
    assert back["current_version"]["quality"] == back["original_version"]["quality"]


def test_models_that_come_with_a_job_keep_it_as_well(alice, estimate):
    _, _, mesh_id = estimate
    assert model(alice, mesh_id)["current_version"]["quality"]["built_from"]["method"] == "estimated"
    sample = alice.post("/cases/sample", {"sample": "cranial"}, 202).json()["case"]["id"]
    [mesh] = alice.get(f"/cases/{sample}/meshes").json()
    assert mesh["current_version"]["quality"]["built_from"]["segmentation_version"] == 1


def test_an_earlier_version_is_out_of_date_when_it_is_restored(alice, tumor):
    """It shows the voxels from before the correction, whatever the surface was built from last."""
    _, _, segmentation, mesh = tumor
    first = mesh["current_version"]
    drawn = alice.draw(segmentation, LARGE).json()
    assert model(alice, mesh)["outdated"] is True
    again = built(alice, segmentation)
    second = again["current_version"]
    assert again["outdated"] is False
    assert restore(alice, mesh, first)["outdated"] is True
    assert corrected(alice, model(alice, mesh))["outdated"] is True  # it is made of the first one
    assert restore(alice, mesh, second)["outdated"] is False
    assert corrected(alice, model(alice, mesh), cuboid())["outdated"] is False
    # With the first voxels it is the other way round
    alice.draw(drawn, box())
    assert restore(alice, mesh, second)["outdated"] is True
    assert restore(alice, mesh, first)["outdated"] is False


def test_an_earlier_version_can_have_another_method(alice, estimate):
    """Nothing is left of the estimate in the mask, but the first surface still shows it."""
    _, segmentation, mesh_id = estimate
    first = model(alice, mesh_id)["current_version"]
    elsewhere = empty_mask()
    elsewhere[0, 0, 0] = 1
    assert alice.draw(segmentation, elsewhere).json()["method"] == "edited"
    mesh = built(alice, segmentation)
    assert (mesh["source_method"], mesh["outdated"]) == ("edited", False)
    mesh = restore(alice, mesh, first)
    assert (mesh["source_method"], mesh["outdated"]) == ("estimated", True)
    # And so does a mask that is made from it, also after the other one was chosen again
    made = voxelize(alice, mesh, segmentation["series_id"])
    assert made["method"] == "estimated"
    mesh = restore(alice, mesh, built(alice, segmentation)["current_version"])
    assert voxelize(alice, mesh, segmentation["series_id"], first)["method"] == "estimated"
    assert voxelize(alice, mesh, segmentation["series_id"])["method"] == "edited"


def forget(rt: Any, *versions: dict[str, Any]) -> None:
    """As if they had been stored before versions kept what they were built from."""
    with rt.db.write() as db:
        for version in versions:
            row = db.get_one(MeshVersion, version["id"])
            how = {"name": "Surface", "version": "1"}  # they said that much, except the test's own surfaces
            kept = {name: value for name, value in row.quality.items() if name != "built_from"}
            row.quality = kept | {"algorithm": how}


def test_a_surface_from_before_versions_kept_it_says_what_is_known(alice, estimate, rt):
    _, segmentation, mesh_id = estimate
    series = segmentation["series_id"]

    def told(mesh: dict[str, Any]) -> tuple[Any, ...]:
        return mesh["source_method"], mesh["outdated"], mesh["source_edited_fraction"]

    mesh = model(alice, mesh_id)
    first = mesh["current_version"]
    forget(rt, first)
    assert told(model(alice, mesh)) == ("estimated", False, None)
    assert voxelize(alice, mesh, series)["limitations"] == LIMITS
    changed = alice.draw(segmentation, LARGE).json()
    assert told(model(alice, mesh)) == ("estimated", True, None)

    # Built twice, both before: what the model remembers is that of the second time
    second = built(alice, segmentation)["current_version"]
    forget(rt, second)
    assert told(model(alice, mesh)) == ("estimated", False, changed["edited_fraction"])
    # Nothing tells what the first one was built from. It is not said to be up to date, nor to be more than
    # an estimate, nor to lie where the images do
    assert told(restore(alice, mesh, first)) == ("estimated", True, None)
    made = voxelize(alice, mesh, series)
    assert made["method"] == "estimated" and made["limitations"][:-1] == LIMITS
    assert "not known whether the images were moved" in made["limitations"][-1]

    # Built once more since: now the model remembers that, and the newest of the old ones is not known either
    third = alice.draw(changed, box(stop=(6, 5, 5))).json()
    assert told(built(alice, segmentation)) == ("estimated", False, third["edited_fraction"])
    assert told(restore(alice, mesh, second)) == ("estimated", True, None)


# ------------------------------------------------------- how much of its mask a person has changed


def test_a_model_says_how_much_of_its_mask_was_changed(alice, estimate):
    """Its first version is the "original", but not exactly what the algorithm has found."""
    _, segmentation, mesh_id = estimate
    assert model(alice, mesh_id)["source_edited_fraction"] is None  # nobody has touched it
    alice.delete(f"/meshes/{mesh_id}")
    changed = alice.draw(segmentation, LARGE).json()
    mesh = built(alice, segmentation)
    assert (mesh["current_version"]["kind"], mesh["source_method"]) == ("original", "estimated")
    assert mesh["source_edited_fraction"] == changed["edited_fraction"] == pytest.approx(0.55)
    first = mesh["current_version"]
    # The same for whatever is made of it, and for a mesh that was built again
    assert corrected(alice, mesh)["source_edited_fraction"] == pytest.approx(0.55)
    less = alice.draw(changed, box(stop=(6, 5, 5))).json()
    assert model(alice, mesh)["source_edited_fraction"] == pytest.approx(0.55)  # not that of the new mask
    assert built(alice, segmentation)["source_edited_fraction"] == pytest.approx(share(box(stop=(6, 5, 5))))
    assert restore(alice, mesh, first)["source_edited_fraction"] == pytest.approx(0.55)
    # Every change is taken back
    alice.draw(less, box())
    assert built(alice, segmentation)["source_edited_fraction"] is None
    # And without the mask, nothing says it
    assert restore(alice, mesh, first)["source_edited_fraction"] == pytest.approx(0.55)
    alice.delete(f"/segmentations/{segmentation['id']}")
    mesh = model(alice, mesh)
    assert (mesh["source_method"], mesh["source_edited_fraction"]) == ("estimated", None)


# ------------------------------------------------------------------ which versions are reconstructions


@contextmanager
def statements(rt: Any):
    """Counts what is asked of the database."""
    counted: list[str] = []

    def count(connection: Any, cursor: Any, statement: str, *_: Any) -> None:
        counted.append(statement)

    event.listen(rt.db.engine, "before_cursor_execute", count)
    try:
        yield counted
    finally:
        event.remove(rt.db.engine, "before_cursor_execute", count)


def test_a_model_lists_its_reconstructions(alice, tumor, rt):
    case, _, segmentation, mesh = tumor
    first = mesh["current_version"]["id"]
    assert mesh["reconstruction_ids"] == [first]
    second = corrected(alice, mesh)["current_version"]["id"]
    made = step(alice, model(alice, mesh), cuboid())
    alice.draw(segmentation, LARGE)
    mesh = built(alice, segmentation)
    third = mesh["current_version"]["id"]
    assert mesh["reconstruction_ids"] == [first, second, third] and mesh["version_count"] == 4
    assert restore(alice, mesh, {"id": first})["reconstruction_ids"] == [first, second, third]
    # What a plan has made is none, from its first version on
    piece = alice.mesh(case, origin="simulation", plan_id=made["plan_id"], parent_mesh_id=mesh["id"])
    assert piece["reconstruction_ids"] == []

    with statements(rt) as few:
        assert len(alice.get(f"/cases/{case}/meshes").json()) == 1
    for name in "ABC":
        other = mask(alice, case, segmentation["series_id"], name=name)
        corrected(alice, built(alice, other))
    with statements(rt) as many:
        listed = alice.get(f"/cases/{case}/meshes").json()
    assert [len(item["reconstruction_ids"]) for item in listed] == [3, 2, 2, 2]
    assert len(many) == len(few)


# ------------------------------------------------------------------ a simulated surface stays simulated


@pytest.fixture
def resected(alice, tumor):
    """The rest of the tumor after a step of a plan, as a mask, and the model that is built from it."""
    case, series, _, mesh = tumor
    rest = step(alice, mesh)
    made = voxelize(alice, mesh, series, rest)
    assert made["limitations"] == [SIMULATED]
    return case, made, built(alice, made)


def test_a_surface_built_from_a_simulated_one_stays_simulated(alice, resected):
    case, made, mesh = resected
    version = mesh["current_version"]
    assert (mesh["origin"], version["kind"], mesh["plan_id"]) == ("simulation", "simulated", None)
    assert SIMULATED in version["quality"]["notes"] and "simulated" in version["label"]
    assert version["quality"]["built_from"]["simulated"] is True
    assert mesh["segmentation_id"] == made["id"] and mesh["reconstruction_ids"] == []

    # The file of it
    alone = export(alice, case, current(mesh), format="ply")
    assert file_name_of(alone) == "C-1 From_the_surface_simulated_v1.ply"
    assert b"KIND=simulated; SOURCE=simulation" in alone.content[:400]
    # The report: not one of the structures from the images
    text = report_of(showing(alice, case, version))
    assert "Created by the simulation" in text and "Simulated surgical plan. picture of it" in text
    assert "Reconstruction from medical images" not in text


def test_a_simulated_surface_stays_simulated_when_it_is_built_again(alice, resected, rt):
    case, made, mesh = resected
    first = mesh["current_version"]
    alice.draw(made, box(stop=(4, 4, 3)))
    assert model(alice, mesh)["outdated"] is True
    mesh = built(alice, made)
    second = mesh["current_version"]
    assert (second["number"], second["kind"], mesh["origin"]) == (2, "simulated", "simulation")
    assert SIMULATED in second["quality"]["notes"] and not mesh["outdated"]
    assert mesh["reconstruction_ids"] == []
    # Its versions belong to the case, not to a plan: each of them can be used, and comes along with a copy
    assert restore(alice, mesh, first)["current_version"]["id"] == first["id"]
    assert model(alice, mesh)["outdated"] is True
    assert built(alice, made)["current_version"]["id"] == second["id"]  # the same voxels once more
    copy = alice.post(f"/cases/{case}/duplicate", {}, 201).json()["id"]
    [other] = [item for item in alice.get(f"/cases/{copy}/meshes").json() if item["origin"] == "simulation"]
    assert other["version_count"] == 2 and other["current_version"]["kind"] == "simulated"
    assert not other["outdated"]


def test_a_mask_of_such_a_surface_is_marked_again(alice, resected, tumor):
    _, series, _, _ = tumor
    _, _, mesh = resected
    again = voxelize(alice, mesh, series)
    assert again["limitations"] == [SIMULATED]
    assert built(alice, again)["origin"] == "simulation"
    # Copying the mask or painting in it changes nothing
    copy = alice.post(f"/segmentations/{again['id']}/duplicate", status=201).json()
    painted = alice.draw(copy, LARGE).json()
    assert built(alice, painted)["origin"] == "simulation"


def test_a_step_of_a_plan_still_cannot_be_made_current(alice, tumor, resected):
    _, _, _, mesh = tumor
    [*_, rest] = alice.get(f"/meshes/{mesh['id']}/versions").json()[:1]
    assert rest["kind"] == "simulated"
    refusal = alice.post(f"/meshes/{mesh['id']}/restore", {"version_id": rest["id"]}, 409).json()
    assert refusal["code"] == "simulated_version"


# --------------------------------------------------------------------- where a mask of a surface lies


@pytest.fixture
def apart(alice, tumor):
    """The same case with a CT of another examination. Nothing says how the two lie to each other."""
    case, series, _, mesh = tumor
    other = alice.series(case, "CT", seed=1, frame="2.2", affine=APART)["id"]
    clot = built(alice, mask(alice, case, other, structure="hematoma", name="Clot"))
    return case, series, other, mesh, clot


def test_no_mask_is_made_on_images_that_are_not_aligned_with_the_surface(alice, apart):
    case, series, other, mesh, clot = apart
    before = len(alice.get(f"/cases/{case}/segmentations").json())
    for surface, images in ((mesh, other), (clot, series)):
        refusal = voxelize(alice, surface, images, status=409)
        assert refusal["code"] == "not_aligned" and "Register" in refusal["detail"]
    assert len(alice.get(f"/cases/{case}/segmentations").json()) == before
    # On its own images each of them lies right, also where these are not aligned with the reference
    for surface, images in ((mesh, series), (clot, other)):
        assert np.array_equal(mask_of(alice, voxelize(alice, surface, images)["id"]), box())
    # A surface that came with a file lies in the coordinates of the case, and so does what a plan has made
    low, high = AFFINE[:3, :3] @ (2, 2, 1) + AFFINE[:3, 3], AFFINE[:3, :3] @ (5, 4, 3) + AFFINE[:3, 3]
    plate = alice.mesh(case, cuboid(low - 0.5, high + 0.5), name="Plate")
    block = {"origin": "simulation", "plan_id": alice.plan(case)["id"]}
    for surface in (plate, alice.mesh(case, cuboid(low - 0.5, high + 0.5), name="Block", **block)):
        assert voxelize(alice, surface, other, status=409)["code"] == "not_aligned"
        assert np.array_equal(mask_of(alice, voxelize(alice, surface, series)["id"]), box())


def test_no_mask_is_made_from_a_surface_whose_images_were_moved(alice, apart):
    case, series, other, mesh, clot = apart
    segmentation = read(alice, clot["segmentation_id"])
    plan = alice.plan(case)["id"]
    rest = step(alice, clot, plan_id=plan)
    piece = alice.mesh(case, SMALL, origin="simulation", plan_id=plan, parent_mesh_id=clot["id"])
    review(alice, register(alice, other, series, "rigid"), "accepted")  # it moves the CT by (1, 2, 3) mm
    assert model(alice, clot)["outdated"] is True
    fixed = corrected(alice, model(alice, clot))
    for surface, version in ((clot, clot["current_version"]), (clot, rest), (piece, None), (fixed, None)):
        for images in (series, other):
            refusal = voxelize(alice, surface, images, version, status=409)
            assert refusal["code"] == "series_moved" and "Build" in refusal["detail"]
    # Built again it lies on its images, and on those that they are aligned with
    clot = built(alice, segmentation)
    assert not clot["outdated"]
    assert np.array_equal(mask_of(alice, voxelize(alice, clot, other)["id"]), box())
    on_mr = voxelize(alice, clot, series)
    assert np.array_equal(mask_of(alice, on_mr["id"]), box(start=(5, 3, 2), stop=(8, 6, 5)))
    assert on_mr["limitations"] == voxelize(alice, mesh, series)["limitations"] == []
    # A piece does not say whether it was cut from the surface before or after that
    [*_, doubt] = voxelize(alice, piece, series)["limitations"]
    assert "not known whether the images were moved" in doubt and "Compare" in doubt


def test_a_surface_still_lies_on_its_images_when_its_segmentation_was_deleted(alice, apart, rt):
    _, series, other, mesh, clot = apart
    for surface, own, images in ((mesh, series, other), (clot, other, series)):
        alice.delete(f"/segmentations/{surface['segmentation_id']}")
        assert voxelize(alice, surface, images, status=409)["code"] == "not_aligned"
        made = voxelize(alice, surface, own)
        assert np.array_equal(mask_of(alice, made["id"]), box()) and made["limitations"] == []
    # One from before versions kept it does not say which images those were
    forget(rt, mesh["current_version"], clot["current_version"])
    assert voxelize(alice, clot, other, status=409)["code"] == "not_aligned"
    [doubt] = voxelize(alice, mesh, series)["limitations"]
    assert "not known whether the images were moved" in doubt


def test_a_mask_is_not_made_on_deformed_images_that_nobody_has_accepted(alice, tumor):
    case, series, _, mesh = tumor
    moving = alice.series(case, "T2", seed=1, frame="2.2")["id"]
    registration = register(alice, moving, series, "deformable")
    deformed = registration["resampled_series_id"]
    refusal = voxelize(alice, mesh, deformed, status=409)
    assert refusal["code"] == "registration_unreviewed" and "accept the registration" in refusal["detail"]
    review(alice, registration, "accepted")
    assert np.array_equal(mask_of(alice, voxelize(alice, mesh, deformed)["id"]), box())


# ----------------------------------------------------------------------- an estimate stays an estimate


def test_a_copy_of_a_case_knows_what_its_surfaces_were_built_from(alice, apart, resected):
    case, _, _, mesh, clot = apart
    _, made, rest = resected
    for voxels in (box(stop=(4, 4, 3)), LARGE):  # every build of it belongs to the case, also the one between
        alice.draw(read(alice, made["id"]), voxels)
        middle, rest = rest, built(alice, made)
    # A correction of the first surface of the tumor that began with a step of a plan, and a second surface
    [taken] = [
        item for item in alice.get(f"/meshes/{mesh['id']}/versions").json() if item["kind"] == "simulated"
    ]
    fixed = alice.mesh_version(mesh, cuboid(), parent_version_id=taken["id"])
    alice.draw(read(alice, mesh["segmentation_id"]), LARGE)
    built(alice, read(alice, mesh["segmentation_id"]))
    mesh = restore(alice, mesh, fixed)
    assert (mesh["source_method"], mesh["outdated"]) == ("manual", True)

    copy = alice.post(f"/cases/{case}/duplicate", {}, 201).json()["id"]
    models = {item["name"]: item for item in alice.get(f"/cases/{copy}/meshes").json()}
    images = {item["modality"]: item["id"] for item in alice.get(f"/cases/{copy}/series").json()}
    tumor, again = models["Tumor"], models["From the surface"]
    assert (tumor["source_method"], tumor["outdated"]) == ("manual", True)
    assert tumor["current_version"]["parent_version_id"] == tumor["original_version"]["id"]
    assert again["version_count"] == rest["version_count"] == 3
    [second] = [item for item in alice.get(f"/meshes/{again['id']}/versions").json() if item["number"] == 2]
    assert second["sha256"] == middle["current_version"]["sha256"]
    assert restore(alice, again, second)["outdated"] is True
    # The images are other rows by now, at the same place
    source = models["Clot"]["current_version"]["quality"]["built_from"]
    assert source == clot["current_version"]["quality"]["built_from"] | {"series_id": images["CT"]}
    assert voxelize(alice, models["Clot"], images["MR"], status=409)["code"] == "not_aligned"
    assert np.array_equal(mask_of(alice, voxelize(alice, models["Clot"], images["CT"])["id"]), box())


def test_a_mask_from_a_corrected_estimate_is_still_an_estimate(alice, estimate):
    """And it says how much of it a person has changed, like a mask that was corrected itself."""
    case, segmentation, mesh_id = estimate
    series = segmentation["series_id"]
    mesh = model(alice, mesh_id)
    plain = voxelize(alice, mesh, series)
    assert (plain["method"], plain["edited_fraction"], plain["version"]) == ("estimated", None, 1)
    assert plain["limitations"] == LIMITS and np.array_equal(mask_of(alice, plain["id"]), box())

    # One more layer of slices
    low, high = (np.array(corner) for corner in mesh["current_version"]["bounds"])
    mesh = corrected(alice, mesh, cuboid(low, high + np.array([0, 0, 3])))
    made = voxelize(alice, mesh, series)
    taller = box(stop=(6, 5, 5))
    assert np.array_equal(mask_of(alice, made["id"]), taller)
    assert (made["method"], made["limitations"]) == ("estimated", LIMITS)
    assert made["edited_fraction"] == pytest.approx(share(taller))
    # Later edits are compared with the estimate, too
    assert alice.draw(made, box()).json()["edited_fraction"] is None
    more = alice.draw(read(alice, made["id"]), LARGE).json()
    assert (more["method"], more["edited_fraction"]) == ("estimated", pytest.approx(0.55))

    # The model that is built from it, and a report about that one
    surface = built(alice, more)
    assert (surface["source_method"], surface["source_edited_fraction"]) == ("estimated", pytest.approx(0.55))
    text = report_of(showing(alice, case, surface["current_version"]))
    assert "Estimated from an average anatomy, not seen in the images: From the surface." in text


def test_what_was_changed_in_the_mask_of_an_estimate_counts_in_the_next_mask(alice, estimate):
    """Whether or not the surface between the two masks was corrected as well."""
    case, segmentation, _ = estimate
    series = segmentation["series_id"]
    alice.draw(segmentation, LARGE)
    mesh = built(alice, segmentation)
    made = voxelize(alice, mesh, series)
    assert np.array_equal(mask_of(alice, made["id"]), LARGE) and made["version"] == 2
    assert (made["method"], made["edited_fraction"]) == ("estimated", pytest.approx(0.55))
    assert alice.draw(made, box()).json()["edited_fraction"] is None
    low, high = (np.array(corner) for corner in mesh["current_version"]["bounds"])
    mesh = corrected(alice, mesh, cuboid(low, high - np.array([2, 0, 0])))
    fewer = box(stop=(6, 6, 5))
    made = voxelize(alice, mesh, series)
    assert np.array_equal(mask_of(alice, made["id"]), fewer)
    assert (made["method"], made["edited_fraction"]) == ("estimated", pytest.approx(share(fewer)))
    # On other images there is no estimate to compare with. It is not said to be untouched
    other = alice.series(case, "T2", seed=1, affine=APART)["id"]
    review(alice, register(alice, other, series, "rigid"), "accepted")
    made = voxelize(alice, mesh, other)
    assert (made["method"], made["edited_fraction"], made["version"]) == ("estimated", pytest.approx(0.55), 1)


def test_a_correction_that_leaves_nothing_of_an_estimate_is_no_estimate_any_more(alice, estimate):
    _, segmentation, mesh_id = estimate
    mesh = corrected(alice, model(alice, mesh_id), cuboid((-9, -8, -10), (-7, -6, -8)))
    made = voxelize(alice, mesh, segmentation["series_id"])
    assert (made["method"], made["edited_fraction"], made["voxel_count"]) == ("edited", 1.0, 1)


def test_a_small_correction_between_the_voxels_changes_none(alice, estimate):
    """The surface was moved by less than a voxel: the mask is the estimate itself."""
    _, segmentation, mesh_id = estimate
    mesh = model(alice, mesh_id)
    low, high = (np.array(corner) for corner in mesh["current_version"]["bounds"])
    made = voxelize(alice, corrected(alice, mesh, cuboid(low, high + 0.05)), segmentation["series_id"])
    assert (made["method"], made["edited_fraction"], made["version"]) == ("estimated", None, 1)


def test_a_simulated_state_of_an_estimate_says_both(alice, estimate):
    case, segmentation, mesh_id = estimate
    mesh = model(alice, mesh_id)
    plan = alice.plan(case)["id"]
    piece = alice.mesh(case, SMALL, origin="simulation", plan_id=plan, parent_mesh_id=mesh_id)
    for surface, version in ((mesh, step(alice, mesh, plan_id=plan)), (piece, None)):
        made = voxelize(alice, surface, segmentation["series_id"], version)
        assert (made["method"], made["edited_fraction"]) == ("estimated", None)
        assert made["limitations"] == [SIMULATED, *LIMITS]


def test_what_an_algorithm_saw_keeps_its_limitations_and_becomes_edited(alice):
    case = alice.case()
    series = alice.series(case, "T1C")["id"]
    body = {"series_id": series, "structures": ["tumor"]}
    result = alice.job(alice.post(f"/cases/{case}/segmentations/auto", body, 202).json())["result"]
    mesh = model(alice, result["mesh_ids"][0])
    made = voxelize(alice, mesh, series)
    assert (made["method"], made["limitations"]) == ("automated", ["Test only."])
    # Built again it is still nobody's work. A correction is
    address = f"/segmentations/{result['segmentation_ids'][0]}/mesh"
    alice.job(alice.post(address, {"smoothing": "none"}, 202).json())
    assert model(alice, mesh)["current_version"]["kind"] == "edited"
    assert voxelize(alice, mesh, series)["method"] == "automated"
    made = voxelize(alice, corrected(alice, model(alice, mesh)), series)
    assert (made["method"], made["edited_fraction"], made["limitations"]) == ("edited", None, ["Test only."])


# ------------------------------------------------------------------------- the review of a surface


def reviewed(mesh: dict[str, Any]) -> tuple[str | None, bool, str | None]:
    """The review of a model, whether it was changed since, and who has approved this very surface."""
    person = mesh["reviewed_by"]
    assert (person is None) == (mesh["reviewed_at"] is None)
    return mesh["review_status"], mesh["changed_since_review"], person and person["full_name"]


def approve(browser: Any, mesh: dict[str, Any], status: int = 200, **values: Any) -> dict[str, Any]:
    """The review of the surface that somebody has on the screen."""
    body = {"review_status": "approved", "reviewed_version_id": mesh["current_version"]["id"]} | values
    return browser.patch(f"/meshes/{mesh['id']}", body, status).json()


def test_a_review_holds_for_the_surface_that_was_looked_at(alice, bob, tumor):
    case, _, segmentation, mesh = tumor
    address = f"/segmentations/{segmentation['id']}"
    assert reviewed(mesh) == ("unreviewed", False, None)
    alice.patch(address, {"review_status": "approved"})
    assert reviewed(model(alice, mesh)) == ("approved", False, None)

    # Somebody joins a foreign body to it. Nobody has looked at that
    mesh = corrected(alice, model(alice, mesh))
    assert reviewed(mesh) == ("unreviewed", True, None)
    alice.share(case, bob, "edit")
    approved = approve(bob, mesh)
    assert reviewed(approved) == ("approved", False, "Dr. Bob") and approved == model(alice, mesh)
    assert approved["updated_at"] > mesh["updated_at"]
    [entry] = alice.get(f"/cases/{case}/audit?action=mesh.approved").json()["items"]
    assert (entry["resource_id"], entry["detail"]) == (mesh["id"], {"version": 2})

    # Another correction, the surface that was built, the approved one again
    second = mesh["current_version"]
    assert reviewed(corrected(alice, mesh, cuboid())) == ("unreviewed", True, None)
    assert reviewed(restore(alice, mesh, mesh["original_version"])) == ("approved", False, None)
    assert reviewed(restore(alice, mesh, second)) == ("approved", False, "Dr. Bob")
    # A surface of the approved voxels, built in another way
    alice.job(alice.post(f"{address}/mesh", {"smoothing": "none"}, 202).json())
    mesh = model(alice, mesh)
    assert mesh["current_version"]["number"] == 4 and reviewed(mesh) == ("approved", False, None)
    # Other voxels: no surface of the old ones is approved any more, whoever has looked at it
    alice.draw(segmentation, LARGE)
    for version in (mesh["original_version"], second, mesh["current_version"]):
        assert reviewed(restore(alice, mesh, version)) == ("unreviewed", False, None)
    assert reviewed(built(alice, segmentation)) == ("unreviewed", False, None)


def test_a_rejected_mask_does_not_vouch_for_its_corrected_surface_either(alice, tumor):
    _, _, segmentation, mesh = tumor
    alice.patch(f"/segmentations/{segmentation['id']}", {"review_status": "rejected"})
    assert reviewed(model(alice, mesh)) == ("rejected", False, None)
    mesh = corrected(alice, model(alice, mesh))
    assert reviewed(mesh) == ("unreviewed", True, None)
    assert reviewed(approve(alice, mesh)) == ("approved", False, "Dr. Alice")


def test_an_approval_can_be_taken_back(alice, tumor, rt):
    case, _, _, mesh = tumor
    mesh = approve(alice, corrected(alice, mesh))
    back = approve(alice, mesh, review_status="unreviewed")
    assert reviewed(back) == ("unreviewed", False, None)
    with rt.db.read() as db:
        row = db.get_one(Mesh, mesh["id"])
        assert (row.reviewed_version_id, row.reviewed_by, row.reviewed_at) == (None, None, None)
    [entry] = alice.get(f"/cases/{case}/audit?action=mesh.review_withdrawn").json()["items"]
    assert entry["detail"] == {"version": 2}
    before = len(alice.audit(case))
    assert approve(alice, back, review_status="unreviewed") == back  # nothing to take back
    assert len(alice.audit(case)) == before

    # An approval was for another structure. One that comes with the new structure is for that
    mesh = approve(alice, back)
    changed = alice.patch(f"/meshes/{mesh['id']}", {"structure": "edema"}).json()
    assert reviewed(changed) == ("unreviewed", False, None)
    assert reviewed(approve(alice, changed, structure="cyst")) == ("approved", False, "Dr. Alice")
    kept = alice.patch(f"/meshes/{mesh['id']}", {"structure": "cyst", "name": "Cyst"}).json()
    assert reviewed(kept) == ("approved", False, "Dr. Alice")  # it is the same structure


def test_only_what_the_reviewer_has_seen_can_be_approved(alice, tumor):
    case, _, segmentation, mesh = tumor
    refusal = approve(alice, mesh, 422)
    assert refusal["errors"][0]["field"] == "review_status"
    assert refusal["detail"] == (
        "This surface is the one built from its segmentation. Review the segmentation instead."
    )
    plate = alice.mesh(case, name="Plate")
    refusal = approve(alice, plate, 422)
    assert refusal["errors"][0]["field"] == "review_status"
    assert refusal["detail"] == (
        "This surface was not made from a segmentation, so there is nothing to compare it with."
    )

    seen = corrected(alice, mesh)
    now = corrected(alice, seen, cuboid())
    for status in ("approved", "unreviewed"):
        refusal = approve(alice, seen, 409, review_status=status, name="Checked")
        assert refusal["code"] == "version_conflict"
        assert refusal["current_version_id"] == now["current_version"]["id"]
    assert model(alice, mesh) == now
    path = f"/meshes/{mesh['id']}"
    refusal = alice.patch(path, {"review_status": "approved"}, 422).json()  # which one was looked at?
    assert refusal["errors"][0]["field"] == "reviewed_version_id"
    for wrong in ("rejected", None):  # a surface that does not fit is corrected or built again
        approve(alice, now, 422, review_status=wrong)

    # It does not show what the segmentation shows any more, so nobody can find that it does
    alice.draw(segmentation, LARGE)
    refusal = approve(alice, now, 422)
    assert refusal["errors"][0]["field"] == "review_status" and "out of date" in refusal["detail"]
    assert "mesh.approved" not in alice.audit(case)


def test_a_copy_of_a_case_keeps_the_review_of_a_corrected_surface(alice, bob, tumor):
    case, _, segmentation, mesh = tumor
    alice.patch(f"/segmentations/{segmentation['id']}", {"review_status": "approved"})
    approve(alice, corrected(alice, model(alice, mesh)))
    alice.share(case, bob)
    copy = bob.post(f"/cases/{case}/duplicate", {}, 201).json()["id"]
    [other] = bob.get(f"/cases/{copy}/meshes").json()
    assert reviewed(other) == ("approved", False, "Dr. Alice") and not other["outdated"]
    assert reviewed(restore(bob, other, other["original_version"])) == ("approved", False, None)


# ------------------------------------------------------------------ surfaces that only the owner changes


def test_the_owner_can_keep_others_from_changing_a_surface(alice, bob, tumor, rt):
    case, series, segmentation, mesh = tumor
    alice.share(case, bob, "edit")
    path = f"/meshes/{mesh['id']}"
    assert mesh["owner_only"] is False
    assert bob.patch(path, {"owner_only": True}, 403).json()["code"] == "owner_only"
    mesh = corrected(bob, mesh)
    protected = alice.patch(path, {"owner_only": True}).json()
    assert protected["owner_only"] is True and model(bob, mesh)["owner_only"] is True
    [entry, *_] = alice.get(f"/cases/{case}/audit?action=mesh.updated").json()["items"]
    assert entry["detail"] == {"fields": ["owner_only"]}

    alice.draw(segmentation, LARGE)
    before = model(alice, mesh)
    first = {"version_id": mesh["original_version"]["id"]}
    build = f"/segmentations/{segmentation['id']}/mesh"
    values = {"name": "X", "structure": "edema", "group": "X", "color": "#000000", "opacity": 0.5}
    refused = [bob.patch(path, {name: value}, 403) for name, value in values.items()]
    refused += [
        bob.patch(path, {"owner_only": False}, 403),
        bob.patch(path, {"owner_only": False, "name": "X"}, 403),
        bob.post(f"{path}/restore", first, 403),
        bob.delete(path, 403),
    ]
    assert {answer.json()["code"] for answer in refused} == {"owner_only"}
    for geometry in (cuboid(), SMALL):  # something new, and what is there already
        assert bob.mesh_version(mesh, geometry, 403)["code"] == "owner_only"
    # The original is there already as well. Storing it once more would make it current
    known = bob.get(f"/mesh-versions/{first['version_id']}/geometry").content
    assert bob.mesh_version(mesh, known, 403)["code"] == "owner_only"
    # The job looks at the mark itself: it can be set after the request
    options = {"segmentation_id": segmentation["id"], "smoothing": "standard", "max_deviation_mm": None}
    with rt.db.write() as db:
        job = rt.runner.submit(db, case_id=case, user_id=bob.user["id"], kind="mesh", params=options)
    failed = bob.job({"id": job.id}, "failed")
    assert "Only the owner" in failed["error"]
    assert model(alice, mesh) == before

    # The case is still theirs to plan in
    rest = step(bob, mesh, cuboid((0, 0, -2), (3, 3, 3)))
    assert rest["kind"] == "simulated"
    assert voxelize(bob, mesh, series)["method"] == "manual"
    assert bob.patch(path, {"name": before["name"]}).json()["name"] == before["name"]  # changes nothing

    # The owner is not bound by it
    assert alice.patch(path, {"name": "Tumor core"}).json()["name"] == "Tumor core"
    assert corrected(alice, model(alice, mesh), cuboid())["version_count"] == 4
    assert restore(alice, mesh, {"id": first["version_id"]})["current_version"]["number"] == 1
    assert built(alice, segmentation)["owner_only"] is True
    alice.post(build, {}, 202)
    # Nor is whoever has a copy, which keeps the mark
    copy = bob.post(f"/cases/{case}/duplicate", {}, 201).json()["id"]
    [other] = bob.get(f"/cases/{copy}/meshes").json()
    assert other["owner_only"] is True
    assert bob.patch(f"/meshes/{other['id']}", {"name": "Mine", "owner_only": False}).json()["name"] == "Mine"
    alice.delete(path)


def test_a_surface_that_is_protected_while_it_is_changed_stays_as_it_is(alice, bob, tumor, monkeypatch):
    """Bob's correction is being compared with the original when Alice sets the mark."""
    case, _, segmentation, mesh = tumor
    alice.share(case, bob, "edit")
    path = f"/meshes/{mesh['id']}"
    compare = engine.mesh_deviation

    def slowly(*args: Any) -> Any:
        alice.patch(path, {"owner_only": True})
        return compare(*args)

    monkeypatch.setattr(engine, "mesh_deviation", slowly)
    assert bob.mesh_version(mesh, SMALL, 403)["code"] == "owner_only"
    assert model(alice, mesh)["version_count"] == 1
    alice.patch(path, {"owner_only": False})
    alice.draw(segmentation, LARGE)
    failed = bob.job(bob.post(f"/segmentations/{segmentation['id']}/mesh", {}, 202).json(), "failed")
    assert "Only the owner" in failed["error"] and model(alice, mesh)["version_count"] == 1


# ------------------------------------------------------------------------- whose storage is full

ROOM = "The owner has to delete cases, or ask the administrator for more space."
OWN = "Delete cases you no longer need, or ask your administrator for more space."


def test_the_words_about_a_full_storage_name_the_one_who_can_make_room(alice, bob, tumor, monkeypatch):
    """The files of a case count for its owner, whoever adds them. A copy counts for whoever makes it."""
    case, series, segmentation, mesh = tumor
    alice.share(case, bob, "edit")
    used, blank = used_by(alice), {"files": [{"name": "scan.nii", "size": 2**31}], "options": {}}
    limit_storage(monkeypatch, used - 1)
    full = f"The storage of the owner of this case is full, so this could not be stored. {ROOM}"
    assert voxelize(bob, mesh, series, status=413)["detail"] == full
    failed = bob.job(bob.post(f"/segmentations/{segmentation['id']}/mesh", {}, 202).json(), "failed")
    assert failed["error"] == full
    refusal = alice.post("/cases/sample", {"sample": "cranial"}, 413).json()
    assert refusal["detail"] == f"The storage of this account is full, so this could not be stored. {OWN}"
    refusal = bob.post(f"/cases/{case}/duplicate", {}, 413).json()
    assert "of the storage of this account are free" in refusal["detail"] and OWN in refusal["detail"]

    limit_storage(monkeypatch, used + 2**30)
    refusal = bob.post(f"/cases/{case}/uploads", blank, 413).json()
    assert refusal["code"] == "quota_exceeded" and refusal["detail"] == (
        f"This needs 2.0 GB, but only 1.0 GB of the storage of the owner of this case are free. {ROOM}"
    )


def test_the_words_about_too_many_plans_name_the_one_who_can_make_room(alice, bob, monkeypatch):
    case = alice.case()
    plan = alice.plan(case)
    alice.share(case, bob, "edit")
    limit_storage(monkeypatch, 10)  # less than the document of a plan
    refusal = bob.post(f"/cases/{case}/plans", {"name": "Plan B", "data": plan["data"]}, 413).json()
    assert refusal["code"] == "quota_exceeded" and refusal["detail"] == (
        "The plans of the owner of this case take up all the space there is for them, so this could not be "
        "stored. The owner has to delete plans, or ask the administrator for more space."
    )
    refusal = bob.post(f"/cases/{case}/duplicate", {"include_plans": True}, 413).json()
    assert refusal["code"] == "quota_exceeded" and refusal["detail"] == (
        "The plans of this account take up all the space there is for them, so this could not be stored. "
        "Delete plans you no longer need, or ask your administrator for more space."
    )


# ------------------------------------------------------------------- what parts of a surface share


def test_the_volume_of_parts_that_overlap_counts_once(alice, monkeypatch):
    """A cube of 1 mL and another one that shares an eighth of it."""
    case = alice.case()
    one, other = cuboid(), cuboid((5, 5, 5), (15, 15, 15))
    joined = type(one)(
        np.concatenate([one.vertices, other.vertices]), np.concatenate([one.faces, other.faces + 8])
    )
    version = alice.mesh(case, joined)["current_version"]
    assert version["quality"]["components"] == 2 and "notes" not in version["quality"]
    assert version["quality"]["overlap_mm3"] == pytest.approx(125, abs=0.1)
    assert version["volume_ml"] == pytest.approx(1.875, abs=1e-4)
    exported = export(alice, case, {"mesh_version_id": version["id"]}, current(alice.mesh(case)))
    [entry, _] = manifest_of(exported)["models"]
    assert entry["volume_ml"] == pytest.approx(1.875, abs=1e-4)

    monkeypatch.setattr(overlap, "_PAIRS", 0)  # as if it took too long
    version = alice.mesh(case, joined)["current_version"]
    assert version["volume_ml"] == pytest.approx(2) and version["quality"]["overlap_mm3"] is None
    [note] = version["quality"]["notes"]
    assert "may count that more than once" in note
