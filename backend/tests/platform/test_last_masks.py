"""What a mask says about its origin when nothing, or nobody, can look at that one any more."""

from __future__ import annotations

from typing import Any

import pytest
from fake_imaging import box, mask_file
from test_followup_exports import built, manifest_of, report_of, showing

from neuroptra import engine
from neuroptra.imaging.types import Mask, SegmentationOutcome
from neuroptra.models import Case, User
from neuroptra.services import masks

ALGORITHM = {"name": "Test", "version": "1", "kind": "classical", "params": {"level": 3}}
LIMITS = ["Only the bright part."]
SAID = ("method", "edited_fraction", "algorithm", "confidence", "limitations")
CHANGED = box(stop=(7, 6, 5))  # all of the first mask and some more
ELSEWHERE = box(start=(6, 5, 4), stop=(8, 7, 6))  # nothing of it


def make(browser: Any, case: str, series: str, method: str) -> dict[str, Any]:
    """A segmentation that was made in one of the four ways, before anybody has edited it."""
    if method == "manual":
        return browser.draw(browser.segmentation(case, series), box()).json()
    if method == "imported":
        done = browser.upload(case, {"m.npz": mask_file()}, kind="mask", reference_series_id=series)
        return browser.get(f"/segmentations/{done['result']['segmentation_ids'][0]}").json()

    def segment(volume, structures, progress, companions=(), workdir=None) -> SegmentationOutcome:
        found = Mask(box(volume.dims), "Tumor", "tumor", method, dict(ALGORITHM), (0.7, "Test"), list(LIMITS))
        return SegmentationOutcome([found], [])

    engine.overrides["segmentation.auto:segment"] = segment
    body = {"series_id": series, "structures": ["tumor"], "build_meshes": False}
    done = browser.job(browser.post(f"/cases/{case}/segmentations/auto", body, 202).json())
    return browser.get(f"/segmentations/{done['result']['segmentation_ids'][0]}").json()


def taking(browser: Any, origin: dict[str, Any], status: int = 201, **values: Any) -> Any:
    """A new segmentation for the edits of this one."""
    body = {"series_id": origin["series_id"], "name": "Kept", "structure": "tumor", "origin_id": origin["id"]}
    return browser.post(f"/cases/{origin['case_id']}/segmentations", body | values, status).json()


def said(segmentation: dict[str, Any]) -> dict[str, Any]:
    return {name: segmentation[name] for name in SAID}


@pytest.fixture
def scanned(alice) -> tuple[Any, str, str]:
    case = alice.case()
    return alice, case, alice.series(case, "T1C")["id"]


METHODS = ["automated", "estimated", "imported", "manual"]


@pytest.mark.parametrize("method", METHODS)
@pytest.mark.parametrize("drawn", [CHANGED, ELSEWHERE], ids=["changed", "elsewhere"])
def test_edits_kept_in_another_segmentation_say_what_an_edit_of_the_original_says(scanned, method, drawn):
    browser, case, series = scanned
    origin = make(browser, case, series, method)
    kept = taking(browser, origin)
    assert kept["name"] == "Kept" and kept["review_status"] == "unreviewed" and kept["version"] == 1
    assert said(kept) == said(origin)
    # It starts with what nobody had edited, which the edits are compared with. Drawn by hand, there is none
    assert kept["voxel_count"] == (0 if method == "manual" else origin["voxel_count"])
    assert said(browser.draw(kept, drawn).json()) == said(browser.draw(origin, drawn).json())
    # Also when the original has been edited in the meantime
    assert said(browser.draw(taking(browser, origin), CHANGED).json()) == said(
        browser.draw(browser.get(f"/segmentations/{origin['id']}").json(), CHANGED).json()
    )


@pytest.mark.parametrize("method", METHODS)
@pytest.mark.parametrize("edited", [False, True])
def test_edits_of_a_deleted_segmentation_say_what_they_began_as(scanned, method, edited):
    """Somebody else has deleted it before they were stored. Until now they were "drawn by hand"."""
    browser, case, series = scanned
    origin = make(browser, case, series, method)
    if edited:
        origin = browser.draw(origin, CHANGED).json()
    browser.delete(f"/segmentations/{origin['id']}")
    kept = taking(browser, origin)
    assert kept["voxel_count"] == 0
    for segmentation in (kept, browser.draw(kept, ELSEWHERE).json()):
        # An estimate stays one: nothing tells whether some of it is left
        expected = {"estimated": "estimated", "manual": "manual"}.get(method, "edited")
        assert segmentation["method"] == expected and segmentation["edited_fraction"] is None
        assert (segmentation["algorithm"], segmentation["confidence"]) == (
            origin["algorithm"],
            origin["confidence"],
        )
        words = [] if method == "manual" else [masks.CONTINUED[method]]
        assert segmentation["limitations"] == [*origin["limitations"], *words]
    # It says so in a copy, too, and when it is deleted itself
    copy = browser.post(f"/segmentations/{kept['id']}/duplicate", status=201).json()
    assert said(copy) == said(segmentation) and copy["version"] == 1
    browser.delete(f"/segmentations/{kept['id']}")
    assert said(taking(browser, kept)) == said(segmentation)


def test_a_model_of_kept_edits_says_that_it_is_an_estimate(scanned):
    browser, case, series = scanned
    origin = make(browser, case, series, "estimated")
    browser.delete(f"/segmentations/{origin['id']}")
    kept = browser.draw(taking(browser, origin), CHANGED).json()
    mesh = built(browser, kept)
    assert mesh["source_method"] == "estimated"
    text = report_of(showing(browser, case, mesh["current_version"]))
    assert "Kept Tumor Estimated Unreviewed" in text
    assert "Estimated from an average anatomy, not seen in the images: Kept." in text


def test_only_a_segmentation_of_this_case_and_series_can_be_named(scanned):
    browser, case, series = scanned
    origin = make(browser, case, series, "automated")

    def refuse(**values: str) -> None:
        [error] = taking(browser, origin, 422, **values)["errors"]
        assert error["field"] == "origin_id"

    refuse(origin_id="0" * 32)
    other = browser.case(case_identifier="N-2")
    elsewhere = make(browser, other, browser.series(other, "T1C")["id"], "automated")
    for status in ("there", "deleted"):
        refuse(origin_id=elsewhere["id"])
        if status == "there":
            browser.delete(f"/segmentations/{elsewhere['id']}")
    refuse(series_id=browser.series(case, "T2", seed=1)["id"])  # its voxels lie elsewhere
    assert len(browser.get(f"/cases/{case}/segmentations").json()) == 1


def test_a_segmentation_deleted_before_the_trail_said_how_it_was_made_counts_as_an_estimate(scanned, rt):
    """Nothing is known about it. Whatever it was, it must not look better than it can have been."""
    browser, case, series = scanned
    with rt.db.write() as db:
        row = db.get_one(Case, case)
        user = db.get_one(User, row.owner_id)
        rt.audit(
            db,
            "segmentation.deleted",
            user=user,
            case=row,
            resource_type="segmentation",
            resource_id="a" * 32,
            detail={"structure": "tumor", "versions": 2},
        )
    origin = {"id": "a" * 32, "case_id": case, "series_id": series}
    kept = taking(browser, origin)
    assert (kept["method"], kept["algorithm"]) == ("estimated", None)
    assert kept["limitations"] == [masks.CONTINUED["estimated"]]


# ------------------------------------------------------------ a mask of which nothing is left


@pytest.mark.parametrize("method", ["automated", "estimated", "imported"])
def test_what_an_algorithm_said_does_not_describe_what_somebody_has_drawn_elsewhere(scanned, method):
    """Its confidence and its limits are those of voxels that are all gone."""
    browser, case, series = scanned
    found = make(browser, case, series, method)
    what = {"automated": "an automatic result", "estimated": "an estimate"}.get(method, "an imported mask")
    replaced = {"method": "edited", "edited_fraction": 1.0, "algorithm": None, "confidence": None}
    replaced |= {"limitations": [f"It began as {what}. Nothing of that is left."]}

    now = browser.draw(found, ELSEWHERE).json()
    assert said(now) == replaced
    assert said(browser.get(f"/segmentations/{found['id']}").json()) == replaced
    copy = browser.post(f"/segmentations/{found['id']}/duplicate", status=201).json()
    assert said(copy) == replaced
    body = {"segmentation_ids": [found["id"], copy["id"]], "format": "nifti"}
    exported = manifest_of(browser.post(f"/cases/{case}/exports/segmentations", body, 200))
    for entry in exported["series"][0]["segmentations"]:
        assert entry["limitations"] == replaced["limitations"] and entry["edited_fraction"] == 1.0
    # It counts again as soon as one of its voxels is back
    now = browser.draw(now, CHANGED).json()
    assert 0 < now["edited_fraction"] < 1
    for name in ("algorithm", "confidence", "limitations"):
        assert now[name] == found[name]
    now = browser.draw(now, box() * 0).json()  # nothing is left of it in an empty mask, either
    assert said(now) == replaced
    back = browser.post(f"/segmentations/{found['id']}/revert", {"version": 1}, 200).json()
    assert said(back) == said(found)


def test_a_segmentation_is_not_deleted_with_what_somebody_has_stored_since(scanned):
    """Between the question whether a copy can go and its removal, another person can have edited it."""
    browser, case, series = scanned
    seen = make(browser, case, series, "manual")
    now = browser.draw(seen, CHANGED).json()
    address = f"/segmentations/{seen['id']}"
    refused = browser.delete(f"{address}?version={seen['version']}", 409).json()
    assert refused["code"] == "version_conflict" and refused["current_version"] == now["version"]
    assert refused["detail"].endswith("Look at their version before you delete it.")
    assert browser.get(address).json()["version"] == now["version"]
    browser.delete(f"{address}?version={now['version']}")
    browser.get(address, 404)
    other = make(browser, case, series, "manual")
    browser.delete(f"/segmentations/{other['id']}")  # the version is optional
