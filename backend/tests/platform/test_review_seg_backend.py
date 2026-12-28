"""Defects found in a review of segmentations: where a mask comes from, and what a review is for."""

from __future__ import annotations

import numpy as np
import pytest
from fake_imaging import DIMS, box
from support import empty_mask

from neuroptra import engine
from neuroptra.imaging.types import Mask, SegmentationOutcome

LIMITS = ["Drawn from an average anatomy. A mass or edema can displace the real structure."]


def _estimate(volume, structures, progress, companions=(), workdir=None) -> SegmentationOutcome:
    """Stands in for a method that does not see the structure in the images."""
    algorithm = {"name": "Average head", "version": "1", "kind": "atlas", "params": {}}
    mask = Mask(box(volume.dims), "Dura mater", "dura", "estimated", algorithm, None, LIMITS)
    return SegmentationOutcome([mask], [])


@pytest.fixture
def estimate(alice):
    """A case with an estimated structure and the model made from it."""
    engine.overrides["segmentation.auto:segment"] = _estimate
    case = alice.case()
    series = alice.series(case, "T1C")
    body = {"series_id": series["id"], "structures": ["dura"]}
    result = alice.job(alice.post(f"/cases/{case}/segmentations/auto", body, 202).json())["result"]
    [segmentation], [mesh] = result["segmentation_ids"], result["mesh_ids"]
    return case, read(alice, segmentation), mesh


def read(browser, segmentation_id: str) -> dict:
    return browser.get(f"/segmentations/{segmentation_id}").json()


def mask_of(browser, segmentation_id: str) -> np.ndarray:
    content = browser.get(f"/segmentations/{segmentation_id}/mask").content
    return np.frombuffer(content, np.uint8).reshape(DIMS, order="F")


def share(mask: np.ndarray) -> float:
    """What the server calls the edited share of a mask that began as :func:`box`."""
    return float((mask != box()).sum() / (mask | box()).sum())


# ------------------------------------------------------------------------- an estimate stays one


def test_an_edited_estimate_still_says_that_it_is_an_estimate(alice, estimate):
    _, segmentation, mesh_id = estimate
    assert (segmentation["method"], segmentation["edited_fraction"]) == ("estimated", None)
    assert alice.get(f"/meshes/{mesh_id}").json()["source_method"] == "estimated"

    first = box(stop=(6, 5, 5))  # one more layer of slices
    edited = alice.draw(segmentation, first).json()
    assert (edited["method"], edited["version"]) == ("estimated", 2)
    assert edited["edited_fraction"] == pytest.approx(share(first))
    assert edited["algorithm"]["name"] == "Average head" and edited["limitations"] == LIMITS

    # The model made from it, which is what the report reads, says so too
    alice.job(alice.post(f"/segmentations/{segmentation['id']}/mesh", {}, 202).json())
    mesh = alice.get(f"/meshes/{mesh_id}").json()
    assert (mesh["source_method"], mesh["current_version"]["kind"]) == ("estimated", "edited")


def test_edits_of_an_estimate_are_measured_against_the_estimate(alice, estimate):
    """Not against the last edit, although that one is called an estimate too."""
    _, segmentation, _ = estimate
    edited = alice.draw(segmentation, box(stop=(6, 5, 5))).json()
    second = box(stop=(6, 5, 6))
    again = alice.draw(edited, second).json()
    assert (again["method"], again["version"]) == ("estimated", 3)
    assert again["edited_fraction"] == pytest.approx(share(second))
    assert again["edited_fraction"] > edited["edited_fraction"]
    back = alice.draw(again, box()).json()
    assert (back["method"], back["edited_fraction"], back["version"]) == ("estimated", None, 4)
    gone = alice.draw(back, empty_mask()).json()
    assert (gone["method"], gone["edited_fraction"]) == ("edited", 1.0)  # no voxel of the estimate is left


def test_a_copy_of_an_edited_estimate_starts_with_the_estimate(alice, estimate):
    _, segmentation, _ = estimate
    first = box(stop=(6, 5, 5))
    edited = alice.draw(segmentation, first).json()
    copy = alice.post(f"/segmentations/{segmentation['id']}/duplicate", status=201).json()
    assert (copy["method"], copy["version"]) == ("estimated", 2)
    assert copy["edited_fraction"] == edited["edited_fraction"]
    assert np.array_equal(mask_of(alice, copy["id"]), first)
    versions = alice.get(f"/segmentations/{copy['id']}/versions").json()
    assert [(item["version"], item["method"]) for item in versions] == [(2, "estimated"), (1, "estimated")]
    # In the copy, too, the estimate is what edits are compared with
    back = alice.draw(copy, box()).json()
    assert (back["method"], back["edited_fraction"]) == ("estimated", None)


def test_going_back_to_an_edited_estimate_keeps_its_share(alice, estimate):
    _, segmentation, _ = estimate
    first = box(stop=(6, 5, 5))
    edited = alice.draw(segmentation, first).json()
    emptied = alice.draw(edited, empty_mask()).json()
    path = f"/segmentations/{segmentation['id']}/revert"
    restored = alice.post(path, {"version": 2}, 200).json()
    assert (restored["version"], restored["method"]) == (emptied["version"] + 1, "estimated")
    assert restored["edited_fraction"] == pytest.approx(share(first))
    second = box(stop=(6, 5, 6))
    again = alice.draw(restored, second).json()
    assert again["edited_fraction"] == pytest.approx(share(second))
    untouched = alice.post(path, {"version": 1}, 200).json()
    assert (untouched["method"], untouched["edited_fraction"]) == ("estimated", None)


def test_what_an_algorithm_saw_in_the_images_still_becomes_edited(alice):
    case = alice.case()
    body = {"series_id": alice.series(case, "T1C")["id"], "structures": ["tumor"]}
    result = alice.job(alice.post(f"/cases/{case}/segmentations/auto", body, 202).json())["result"]
    segmentation = read(alice, result["segmentation_ids"][0])
    assert segmentation["method"] == "automated"
    first = box(stop=(6, 5, 5))
    edited = alice.draw(segmentation, first).json()
    assert (edited["method"], edited["edited_fraction"]) == ("edited", pytest.approx(share(first)))


# ------------------------------------------------------------------- a review is for one version


@pytest.fixture
def seen(alice, bob):
    """Alice looks at version 2. Bob stores version 3 a moment before she decides."""
    case = alice.case()
    segmentation = alice.segmentation(case, alice.series(case)["id"])
    shown = alice.draw(segmentation, box()).json()
    alice.share(case, bob, "edit")
    assert bob.draw(shown, box(stop=(7, 6, 5))).json()["version"] == 3
    return case, shown


@pytest.mark.parametrize("decision", ["approved", "rejected"])
def test_a_review_does_not_land_on_a_version_the_reviewer_has_not_seen(alice, seen, decision):
    case, shown = seen
    path = f"/segmentations/{shown['id']}"
    body = {"review_status": decision, "reviewed_version": shown["version"], "name": "Checked"}
    refusal = alice.patch(path, body, 409).json()
    assert refusal["code"] == "version_conflict" and refusal["current_version"] == 3
    assert "changed in the meantime" in refusal["detail"]
    current = read(alice, shown["id"])
    assert (current["review_status"], current["reviewed_by"], current["name"]) == (
        "unreviewed",
        None,
        "Tumor",
    )
    assert not any(action.startswith("segmentation.app") for action in alice.audit(case))
    assert f"segmentation.{decision}" not in alice.audit(case)

    done = alice.patch(path, {"review_status": decision, "reviewed_version": 3}).json()
    assert (done["review_status"], done["version"]) == (decision, 3)
    assert done["reviewed_by"]["full_name"] == "Dr. Alice"
    assert alice.audit(case)[-1] == f"segmentation.{decision}"


def test_the_reviewed_version_must_be_a_version(alice, seen):
    _, shown = seen
    path = f"/segmentations/{shown['id']}"
    for wrong in (None, "three", -1, 2.5):
        alice.patch(path, {"review_status": "approved", "reviewed_version": wrong}, 422)
    assert read(alice, shown["id"])["review_status"] == "unreviewed"
    # It is not something a request can set
    kept = alice.patch(path, {"reviewed_version": 3, "color": "#102030"}).json()
    assert (kept["version"], kept["color"], kept["review_status"]) == (3, "#102030", "unreviewed")
