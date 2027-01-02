"""What a segmentation, its model and a report say of each other once something was put back or deleted."""

from __future__ import annotations

import re
from typing import Any

import pytest
from fake_imaging import box, cuboid
from test_followup_exports import built, report_of, showing
from test_followup_models import statements
from test_last_masks import CHANGED, make, scanned
from test_last_repairs import drawn
from test_reports import Planned
from test_review_exports_reports import registered

from neuroptra.api import segmentations
from neuroptra.storage.backends import BlobMissingError

__all__ = ["registered", "scanned"]  # fixtures

NOBODY = "Nobody has reviewed 1 structure: Tumor."


def states(browser: Any, segmentation: str, mesh: str) -> tuple[bool, bool]:
    """Whether the model is out of date, as the model and as its segmentation says it."""
    model = browser.get(f"/meshes/{mesh}").json()
    return model["outdated"], browser.get(f"/segmentations/{segmentation}").json()["mesh_outdated"]


def put_back(browser: Any, mesh: str, version: str) -> None:
    browser.post(f"/meshes/{mesh}/restore", {"version_id": version}, 200)


# ------------------------------------------------------------------ a model that was put back


def test_a_segmentation_and_its_model_agree_on_a_version_that_was_put_back(scanned):
    """The panel said that the surface matches the mask, and the list of models that it is out of date."""
    browser, case, series = scanned
    small = browser.draw(browser.segmentation(case, series), box()).json()
    key = small["id"]
    first = built(browser, small)
    larger = browser.draw(small, CHANGED).json()
    assert states(browser, key, first["id"]) == (True, True)
    second = built(browser, larger)
    assert states(browser, key, first["id"]) == (False, False)
    put_back(browser, first["id"], first["current_version"]["id"])
    assert states(browser, key, first["id"]) == (True, True)
    # Now the mask is drawn back to what this version shows
    browser.draw(larger, box())
    assert states(browser, key, first["id"]) == (False, False)
    put_back(browser, first["id"], second["current_version"]["id"])
    assert states(browser, key, first["id"]) == (True, True)
    listed = {item["id"]: item for item in browser.get(f"/cases/{case}/segmentations").json()}
    assert listed[key]["mesh_outdated"]


def test_a_correction_is_as_old_as_what_it_was_made_from(scanned):
    browser, case, series = scanned
    small = browser.draw(browser.segmentation(case, series), box()).json()
    mesh = built(browser, small)
    browser.mesh_version(mesh, cuboid((0, 0, 0), (3, 3, 3)), kind="edited")
    assert states(browser, small["id"], mesh["id"]) == (False, False)
    browser.draw(small, CHANGED)
    assert states(browser, small["id"], mesh["id"]) == (True, True)


def test_the_list_of_segmentations_asks_as_often_with_many_versions(scanned, rt):
    browser, case, series = scanned
    counts = []
    for more in (0, 6):
        segmentation = browser.draw(browser.segmentation(case, series), box()).json()
        mesh = built(browser, segmentation)
        for depth in range(more):
            browser.mesh_version(mesh, cuboid((0, 0, 0), (3, 3, 3 + depth)), kind="edited")
        with statements(rt) as counted:
            browser.get(f"/cases/{case}/segmentations")
        counts.append(len(counted))
    assert counts[0] == counts[1]


# ------------------------------------------------------------------------- what was approved once


def said_of(planned: Any) -> tuple[str, bool]:
    """The review of the corrected tumor in a report, and whether that says that nobody has reviewed it."""
    text = report_of(planned)
    [found] = re.findall(r"Tumor Manual, model edited (Approved|Unreviewed|Not known)", text)
    return found, NOBODY in text


def test_a_report_does_not_deny_an_approval_that_the_audit_trail_has(registered):
    """A model keeps the last approval of a correction only. Two had one, then the first was put back."""
    browser, case = registered.browser, registered.case
    _, mesh = drawn(registered, registered.reference)

    def review(version: dict[str, Any], status: str = "approved") -> None:
        body = {"review_status": status, "reviewed_version_id": version["id"]}
        browser.patch(f"/meshes/{mesh['id']}", body)

    plans = []
    for depth in (3, 4):
        version = browser.mesh_version(mesh, cuboid((0, 0, 0), (3, 3, depth)), kind="edited")
        plans.append((version, showing(browser, case, version)))
        assert said_of(plans[-1][1]) == ("Unreviewed", True)
        review(version)
        assert said_of(plans[-1][1]) == ("Approved", False)
    (first, earlier), (second, later) = plans
    put_back(browser, mesh["id"], first["id"])
    assert (said_of(earlier), said_of(later)) == (("Not known", False), ("Approved", False))
    # That one is approved again, and then somebody takes this back: a review that does not hold any more
    review(first)
    review(first, "unreviewed")
    assert said_of(earlier) == ("Unreviewed", True)
    assert said_of(later) == ("Not known", False)
    # What was approved as a tumor was not approved as an edema
    put_back(browser, mesh["id"], second["id"])
    browser.patch(f"/meshes/{mesh['id']}", {"structure": "edema"})
    browser.patch(f"/meshes/{mesh['id']}", {"structure": "tumor"})
    assert said_of(later) == ("Unreviewed", True)


def test_a_report_in_a_copy_of_a_case_does_not_deny_an_approval_either(registered):
    """The audit trail stays with the original. So nothing tells whether an earlier version was approved."""
    browser, case = registered.browser, registered.case
    _, mesh = drawn(registered, registered.reference)
    first, second = (
        browser.mesh_version(mesh, cuboid((0, 0, 0), (3, 3, depth)), kind="edited") for depth in (3, 4)
    )
    plan = showing(browser, case, first).plan["id"]
    cut = {"origin": "simulation", "plan_id": plan, "parent_mesh_id": mesh["id"]}  # never reviewed anyhow
    piece = browser.mesh(case, cuboid((0, 0, 0), (1, 1, 1)), name="Piece", **cut)
    showing(browser, case, second, piece["current_version"])

    def in_a_copy() -> list[tuple[str, bool]]:
        body = {"name": "Copy", "include_plans": True}
        copy = browser.post(f"/cases/{case}/duplicate", body, 201).json()["id"]
        found = []
        for plan in browser.get(f"/cases/{copy}/plans").json():
            planned = Planned.__new__(Planned)
            planned.browser, planned.plan = browser, plan
            found.append(said_of(planned))
        return found

    assert in_a_copy() == [("Not known", False), ("Unreviewed", True)]
    for version in (first, second):
        put_back(browser, mesh["id"], version["id"])
        body = {"review_status": "approved", "reviewed_version_id": version["id"]}
        browser.patch(f"/meshes/{mesh['id']}", body)
    put_back(browser, mesh["id"], first["id"])
    assert in_a_copy() == [("Not known", False), ("Approved", False)]


# -------------------------------------------------------------- a case that is deleted meanwhile


@pytest.mark.parametrize("named", [True, False])
def test_a_mask_for_a_case_that_is_deleted_meanwhile_is_refused_in_plain_words(scanned, monkeypatch, named):
    """With an origin it was a 500: the case was read again after it was gone."""
    browser, case, series = scanned
    origin = make(browser, case, series, "automated")
    browser.draw(origin, CHANGED)
    name = "_copied" if named else "masks"
    before = getattr(segmentations, name)

    def delete() -> None:
        monkeypatch.setattr(segmentations, name, before)
        number = browser.get(f"/cases/{case}").json()["case_identifier"]
        browser.delete(f"/cases/{case}?confirm={number}")

    class Late:
        """Stores an empty mask once the case is gone."""

        def __getattr__(self, what: str) -> Any:
            if what == "store_empty":
                delete()
            return getattr(before, what)

    def late(*given: Any) -> Any:
        delete()
        return before(*given)

    monkeypatch.setattr(segmentations, name, late if named else Late())
    body = {"series_id": series, "name": "Kept", "structure": "tumor"}
    if named:
        body["origin_id"] = origin["id"]
    answer = browser.post(f"/cases/{case}/segmentations", body, 404).json()
    assert answer["code"] == "not_found" and "does not exist" in answer["detail"]


@pytest.mark.parametrize("gone", ["case", "series", "segmentation", None])
def test_a_copy_of_a_mask_that_is_deleted_meanwhile_is_refused_in_plain_words(scanned, monkeypatch, gone):
    """Whatever was deleted, the answer was that the file is damaged. That is so if it is missing alone."""
    browser, case, series = scanned
    origin = make(browser, case, series, "automated")
    before = segmentations._copied
    number = browser.get(f"/cases/{case}").json()["case_identifier"]
    paths = {"case": f"/cases/{case}?confirm={number}", "series": f"/series/{series}?cascade=true"}
    paths["segmentation"] = f"/segmentations/{origin['id']}"

    def late(*given: Any) -> Any:
        if gone is None:
            raise BlobMissingError("lost")
        monkeypatch.setattr(segmentations, "_copied", before)
        browser.delete(paths[gone])
        return before(*given)

    monkeypatch.setattr(segmentations, "_copied", late)
    path = f"/segmentations/{origin['id']}/duplicate"
    answer = browser.post(path, None, 404 if gone else 500).json()
    assert answer["code"] == ("not_found" if gone else "stored_file_damaged")
