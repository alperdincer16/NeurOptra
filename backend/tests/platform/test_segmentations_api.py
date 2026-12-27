"""Segmentations: voxels, versions, provenance, review and models made from them."""

from __future__ import annotations

import gzip

import numpy as np
import pytest
from fake_imaging import DIMS, box, image_file, mask_file
from support import empty_mask, wire

from neuroptra import engine
from neuroptra.imaging.types import ImagingError

VOXEL_ML = 2 * 2 * 3 / 1000


@pytest.fixture
def scene(alice):
    """A case with a series the fake library can segment, and the result."""
    case = alice.case()
    series = alice.series(case, "T1C")
    body = {"series_id": series["id"], "structures": ["tumor", "ventricles", "tumor"]}
    job = alice.job(alice.post(f"/cases/{case}/segmentations/auto", body, 202).json())
    return case, series, job["result"]


def read(browser, segmentation_id: str) -> dict:
    return browser.get(f"/segmentations/{segmentation_id}").json()


def mask_of(browser, segmentation_id: str, query: str = "") -> np.ndarray:
    content = browser.get(f"/segmentations/{segmentation_id}/mask{query}").content
    return np.frombuffer(content, np.uint8).reshape(DIMS, order="F")


# -------------------------------------------------------------------------------- automatic


def test_automatic_segmentation(alice, scene):
    case, series, result = scene
    assert result["skipped"] == [{"structure": "ventricles", "reason": "Draw this structure by hand."}]
    [segmentation_id], [mesh_id] = result["segmentation_ids"], result["mesh_ids"]
    found = read(alice, segmentation_id)
    assert found["series_id"] == series["id"] and found["structure"] == "tumor"
    assert (found["method"], found["review_status"], found["version"]) == ("automated", "unreviewed", 1)
    assert found["algorithm"] == {"name": "Threshold", "version": "1", "kind": "classical", "params": {}}
    assert found["confidence"] == {"score": 0.8, "basis": "contrast"}
    assert found["limitations"] == ["Test only."]
    assert found["voxel_count"] == box().sum()
    assert found["volume_ml"] == pytest.approx(found["voxel_count"] * VOXEL_ML)
    assert found["quality"]["components"] == 1 and found["edited_fraction"] is None
    assert found["mesh_id"] == mesh_id and found["mesh_outdated"] is False
    assert np.array_equal(mask_of(alice, segmentation_id), box())
    mesh = alice.get(f"/meshes/{mesh_id}").json()
    assert (mesh["origin"], mesh["source_method"], mesh["segmentation_id"]) == (
        "imaging",
        "automated",
        segmentation_id,
    )
    assert "segmentation.automated" in alice.audit(case)


def test_segmenting_without_models(alice):
    case = alice.case()
    series = alice.series(case, "T1C")
    body = {"series_id": series["id"], "structures": ["tumor"], "build_meshes": False}
    job = alice.job(alice.post(f"/cases/{case}/segmentations/auto", body, 202).json())
    assert job["result"]["mesh_ids"] == [] and len(job["result"]["segmentation_ids"]) == 1


def test_a_model_that_cannot_be_built_does_not_cost_the_segmentation(alice):
    def fail(*_, **__):
        raise ImagingError("open", "The surface is not closed.")

    engine.overrides["meshing.build:mesh_from_mask"] = fail
    case = alice.case()
    body = {"series_id": alice.series(case, "T1C")["id"], "structures": ["tumor"]}
    result = alice.job(alice.post(f"/cases/{case}/segmentations/auto", body, 202).json())["result"]
    assert len(result["segmentation_ids"]) == 1 and result["mesh_ids"] == []
    assert "no model could be built. The surface is not closed." in result["skipped"][0]["reason"]


def test_wrong_requests(alice, bob):
    case = alice.case()
    series = alice.series(case)["id"]
    foreign = bob.series(bob.case())["id"]
    for body in (
        {"series_id": foreign, "structures": ["tumor"]},
        {"series_id": series, "structures": []},
        {"series_id": series, "structures": ["unicorn"]},
        {"structures": ["tumor"]},
    ):
        alice.post(f"/cases/{case}/segmentations/auto", body, 422)
    for body in (
        {"series_id": foreign, "structure": "tumor", "name": "x"},
        {"series_id": series, "structure": "tumor", "name": " "},
        {"series_id": series, "structure": "Not A Key!", "name": "x"},
        {"series_id": series, "structure": "tumor", "name": "x", "color": "red"},
    ):
        alice.post(f"/cases/{case}/segmentations", body, 422)


# ---------------------------------------------------------------------------------- drawing


def test_drawing_by_hand(alice):
    case = alice.case()
    segmentation = alice.segmentation(case, alice.series(case)["id"], color="#aabbcc")
    assert (segmentation["method"], segmentation["version"], segmentation["voxel_count"]) == ("manual", 1, 0)
    assert segmentation["color"] == "#aabbcc" and segmentation["algorithm"] is None
    assert segmentation["quality"] is None
    refusal = alice.post(f"/segmentations/{segmentation['id']}/mesh", {}, 422).json()
    assert refusal["code"] == "empty_mask"

    note = "Drawn%20with%20caf%C3%A9%20%E2%98%95"
    saved = alice.draw(segmentation, box(), **{"X-Edit-Note": note}).json()
    assert (saved["version"], saved["method"]) == (2, "manual") and saved["edited_fraction"] is None
    response = alice.get(f"/segmentations/{segmentation['id']}/mask")
    assert response.headers["x-mask-version"] == "2"
    assert response.headers["content-encoding"] == "gzip"
    assert response.headers["cache-control"] == "private, no-store"
    assert response.content == wire(box())
    assert mask_of(alice, segmentation["id"], "?version=1").sum() == 0
    alice.get(f"/segmentations/{segmentation['id']}/mask?version=3", 404)
    versions = alice.get(f"/segmentations/{segmentation['id']}/versions").json()
    assert [item["version"] for item in versions] == [2, 1]
    assert versions[0]["note"] == "Drawn with café ☕"
    assert versions[0]["created_by"]["full_name"] == "Dr. Alice"
    # Saving the same again is not a new version
    assert alice.draw(saved, box()).json()["version"] == 2


def test_masks_may_be_sent_uncompressed(alice):
    case = alice.case()
    segmentation = alice.segmentation(case, alice.series(case)["id"])
    headers = {"X-Base-Version": "1"}
    path = f"/segmentations/{segmentation['id']}/mask"
    assert alice.put(path, content=wire(box()), headers=headers, status=200).json()["version"] == 2


def test_a_stale_mask_does_not_overwrite(alice, bob):
    case = alice.case()
    segmentation = alice.segmentation(case, alice.series(case)["id"])
    alice.share(case, bob, "edit")
    bob.draw(segmentation, box())
    refusal = alice.draw(segmentation, box(stop=(7, 6, 5)), 409).json()
    assert refusal["code"] == "version_conflict" and refusal["current_version"] == 2
    assert np.array_equal(mask_of(alice, segmentation["id"]), box())


def test_wrong_masks_are_refused(alice):
    case = alice.case()
    segmentation = alice.segmentation(case, alice.series(case)["id"])
    path, good = f"/segmentations/{segmentation['id']}/mask", {"X-Base-Version": "1"}
    size = int(np.prod(DIMS))
    zipped = good | {"Content-Encoding": "gzip"}
    alice.put(path, content=bytes(size - 1), headers=good, status=422)
    alice.put(path, content=bytes(size + 1), headers=good, status=413)
    alice.put(path, content=b"\2" * size, headers=good, status=422)
    alice.put(path, content=bytes(size), status=422)  # without the version it is based on
    alice.put(path, content=bytes(size), headers={"X-Base-Version": "x"}, status=422)
    alice.put(path, content=gzip.compress(bytes(size * 1000)), headers=zipped, status=413)
    alice.put(path, content=b"not gzip", headers=zipped, status=400)
    alice.put(path, content=gzip.compress(bytes(size))[:-9], headers=zipped, status=400)
    alice.put(path, content=bytes(size), headers=good | {"Content-Encoding": "br"}, status=415)
    assert read(alice, segmentation["id"])["version"] == 1


# -------------------------------------------------------------------------------- provenance


def test_edits_are_measured_against_the_algorithm(alice, scene):
    _, _, result = scene
    segmentation = read(alice, result["segmentation_ids"][0])
    first = box(stop=(6, 5, 5))  # one more layer of slices
    edited = alice.draw(segmentation, first).json()
    assert edited["method"] == "edited"
    assert edited["edited_fraction"] == pytest.approx((first != box()).sum() / first.sum())
    assert edited["algorithm"]["name"] == "Threshold"  # where it came from stays known
    assert edited["mesh_outdated"] is True
    # The second edit is compared with the algorithm as well, not with the first edit
    second = box(stop=(6, 5, 6))
    again = alice.draw(edited, second).json()
    assert again["edited_fraction"] == pytest.approx((second != box()).sum() / second.sum())
    back = alice.draw(again, box()).json()
    assert (back["method"], back["edited_fraction"], back["version"]) == ("automated", None, 4)
    assert back["mesh_outdated"] is False


def test_an_imported_mask_becomes_edited(alice):
    case = alice.case()
    result = alice.upload(case, {"a.npz": image_file(), "m.npz": mask_file()})["result"]
    segmentation = read(alice, result["segmentation_ids"][0])
    assert segmentation["method"] == "imported" and segmentation["name"] == "m"
    assert alice.draw(segmentation, empty_mask()).json()["edited_fraction"] == 1.0


def test_going_back_to_an_earlier_version(alice, scene):
    segmentation = read(alice, scene[2]["segmentation_ids"][0])
    edited = alice.draw(segmentation, empty_mask()).json()
    path = f"/segmentations/{segmentation['id']}/revert"
    back = alice.post(path, {"version": 1}, 200).json()
    assert (back["version"], back["method"], back["edited_fraction"]) == (3, "automated", None)
    assert np.array_equal(mask_of(alice, segmentation["id"]), box())
    versions = alice.get(f"/segmentations/{segmentation['id']}/versions").json()
    assert versions[0]["note"] == "Restored version 1" and versions[1]["version"] == edited["version"]
    assert alice.post(path, {"version": 1}, 200).json()["version"] == 3  # it is that already
    alice.post(path, {"version": 9}, 404)


# ----------------------------------------------------------------------------------- review


def test_review(alice, scene):
    case, _, result = scene
    segmentation = result["segmentation_ids"][0]
    path = f"/segmentations/{segmentation}"
    approved = alice.patch(path, {"review_status": "approved"}).json()
    assert approved["review_status"] == "approved" and approved["reviewed_at"]
    assert approved["reviewed_by"]["full_name"] == "Dr. Alice"
    [mesh] = alice.get(f"/cases/{case}/meshes").json()
    assert mesh["review_status"] == "approved"
    renamed = alice.patch(path, {"name": "Meningioma", "color": "#112233"}).json()
    assert renamed["review_status"] == "approved" and renamed["color"] == "#112233"
    # Any change of the voxels takes the approval back, and so does another structure
    assert alice.draw(renamed, empty_mask()).json()["review_status"] == "unreviewed"
    alice.patch(path, {"review_status": "rejected"})
    changed = alice.patch(path, {"structure": "edema"}).json()
    assert (changed["review_status"], changed["reviewed_by"]) == ("unreviewed", None)
    alice.patch(path, {"review_status": "approved"})
    alice.patch(path, {"review_status": "unreviewed"})
    actions = [action for action in alice.audit(case) if action.startswith("segmentation.")]
    assert actions[-7:] == [
        "segmentation.approved",
        "segmentation.updated",
        "segmentation.edited",
        "segmentation.rejected",
        "segmentation.updated",
        "segmentation.approved",
        "segmentation.review_withdrawn",
    ]


# ----------------------------------------------------------------------- copies and deletion


def test_a_copy_still_knows_what_was_edited(alice, scene):
    segmentation = read(alice, scene[2]["segmentation_ids"][0])
    alice.patch(f"/segmentations/{segmentation['id']}", {"review_status": "approved"})
    copy = alice.post(f"/segmentations/{segmentation['id']}/duplicate", status=201).json()
    assert copy["id"] != segmentation["id"] and copy["name"] == "Tumor (copy)" and copy["version"] == 1
    assert copy["review_status"] == "unreviewed" and copy["mesh_id"] is None
    edited = alice.draw(segmentation, box(stop=(6, 5, 5))).json()
    second = alice.post(f"/segmentations/{segmentation['id']}/duplicate", status=201).json()
    assert second["edited_fraction"] == edited["edited_fraction"] and second["method"] == "edited"
    alice.draw(copy, empty_mask())
    assert np.array_equal(mask_of(alice, segmentation["id"]), box(stop=(6, 5, 5)))


def test_deleting_keeps_the_model(alice, scene, rt):
    case, _, result = scene
    [segmentation], [mesh] = result["segmentation_ids"], result["mesh_ids"]
    files = len(list(rt.store.list("cases")))
    alice.delete(f"/segmentations/{segmentation}")
    alice.get(f"/segmentations/{segmentation}", 404)
    assert len(list(rt.store.list("cases"))) == files - 1
    left = alice.get(f"/meshes/{mesh}").json()
    assert left["segmentation_id"] is None and left["source_method"] == "automated"
    assert alice.get(f"/cases/{case}").json()["counts"]["segmentations"] == 0


# ----------------------------------------------------------------------------------- models


def test_building_a_model_again_is_a_correction(alice, scene):
    case, _, result = scene
    segmentation, mesh_id = read(alice, result["segmentation_ids"][0]), result["mesh_ids"][0]
    first = alice.get(f"/meshes/{mesh_id}").json()
    assert first["version_count"] == 1 and first["original_version"] == first["current_version"]
    assert first["original_version"]["kind"] == "original"
    assert first["original_version"]["deviation"] == {"max_mm": 0.4, "mean_mm": 0.1, "tolerance_mm": 0.5}
    alice.draw(segmentation, box(stop=(7, 5, 4)))
    assert alice.get(f"/meshes/{mesh_id}").json()["outdated"] is True

    job = alice.job(alice.post(f"/segmentations/{segmentation['id']}/mesh", {}, 202).json())
    assert job["result"]["mesh_id"] == mesh_id
    mesh = alice.get(f"/meshes/{mesh_id}").json()
    assert mesh["original_version"] == first["original_version"] and mesh["outdated"] is False
    assert mesh["current_version"]["kind"] == "edited" and mesh["version_count"] == 2
    assert mesh["current_version"]["deviation"]["max_mm"] == pytest.approx(2, abs=0.1)
    assert mesh["source_method"] == "edited"
    # The same surface again does not add a version
    alice.job(alice.post(f"/segmentations/{segmentation['id']}/mesh", {}, 202).json())
    assert alice.get(f"/meshes/{mesh_id}").json()["version_count"] == 2
    assert alice.audit(case).count("mesh.rebuilt") == 2


def test_options_for_models(alice, scene):
    segmentation = scene[2]["segmentation_ids"][0]
    seen = {}
    build = engine.overrides["meshing.build:mesh_from_mask"]

    def watch(mask, affine, **options):
        seen.update(options)
        return build(mask, affine, **options)

    engine.overrides["meshing.build:mesh_from_mask"] = watch
    body = {"smoothing": "none", "max_deviation_mm": 0.25}
    alice.job(alice.post(f"/segmentations/{segmentation}/mesh", body, 202).json())
    assert seen["smoothing"] == "none" and seen["max_deviation_mm"] == 0.25
    for wrong in ({"smoothing": "extreme"}, {"max_deviation_mm": 0}, {"max_deviation_mm": -1}):
        alice.post(f"/segmentations/{segmentation}/mesh", wrong, 422)
