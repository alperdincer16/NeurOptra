"""The coordinates of a case, which its reference series defines: who takes over when that is deleted, which
plans still hold under another one, and what images say about a map that was there before them."""

from __future__ import annotations

from typing import Any

import pytest
from fake_imaging import AFFINE, image_file
from support import EMPTY_PLAN
from test_followup_exports import built, report_of, showing
from test_last_positions import (
    COARSE,
    IDENTITY,
    add_map,
    notes_of,
    place,
    registration_of,
    review,
    upload_map,
)
from test_last_positions import register as register_again
from test_last_repairs import checks_of
from test_review_exports_reports import Registered, export, file_name_of, registered

__all__ = ["registered"]  # a fixture

ELSEWHERE = [[1, 0, 0, 5], [0, 1, 0, 6], [0, 0, 2, 7], [0, 0, 0, 1]]  # a grid that nothing else has


def reference_of(registered: Registered) -> str | None:
    return registered.browser.get(f"/cases/{registered.case}").json()["reference_series_id"]


def beside(registered: Registered, seed: int = 3) -> str:
    """Images that lie exactly where the reference series does."""
    series = registered.browser.series(registered.case, "FLAIR", seed=seed)["id"]
    assert place(registered, series) == (IDENTITY, True)
    return series


# ------------------------------------------------------------- what takes over as the reference


def test_a_map_does_not_take_over_from_the_reference_series_under_models(registered):
    """It lies where that series lies. The registration of the other images would go with the series."""
    browser, case = registered.browser, registered.case
    mesh = built(browser, registered.mask(registered.moved, "Tumor"))
    planned = showing(browser, case, mesh["current_version"])
    add_map(registered, registered.reference)
    there = place(registered, registered.moved)
    refused = browser.delete(f"/series/{registered.reference}", 409).json()
    assert refused["code"] == "reference_in_use"
    assert reference_of(registered) == registered.reference and place(registered, registered.moved) == there
    assert (
        file_name_of(export(browser, case, {"mesh_version_id": mesh["current_version"]["id"]}))
        == "C-1 Tumor.stl"
    )
    assert "nothing confirms the place" not in checks_of(report_of(planned))


def test_other_images_take_over_from_the_reference_series_and_not_a_map(registered):
    shown = add_map(registered, registered.reference)
    registered.browser.delete(f"/series/{registered.reference}")
    assert reference_of(registered) == registered.moved
    assert place(registered, registered.moved) == (IDENTITY, True)
    assert not place(registered, shown)[1]


def test_without_any_images_a_map_is_not_made_the_reference_series(registered):
    browser = registered.browser
    shown = add_map(registered, registered.reference)
    for series in (registered.moved, registered.reference):
        browser.delete(f"/series/{series}")
    assert reference_of(registered) is None
    # New images are, as in a case without any
    new = browser.series(registered.case, "T2", seed=9)["id"]
    assert reference_of(registered) == new and browser.get(f"/series/{shown}").json()["id"] == shown


def test_deleting_the_series_of_a_map_leaves_others_with_its_grid_in_place(registered):
    """The map has the voxels of the reference series, but belonged to the one that was registered."""
    browser, case = registered.browser, registered.case
    flair = beside(registered)
    mesh = built(browser, registered.mask(flair, "Tumor"))
    add_map(registered, registered.moved, affine=AFFINE)
    browser.delete(f"/series/{registered.moved}")
    assert place(registered, flair) == (IDENTITY, True)
    name = file_name_of(export(browser, case, {"mesh_version_id": mesh["current_version"]["id"]}))
    assert name == "C-1 Tumor.stl"


# ------------------------------------------------------- plans under another reference series


def new_plan(registered: Registered, series: str | None, status: int = 201) -> dict[str, Any]:
    """A plan from a window that has the case open with this reference series."""
    body = {"name": "Plan", "data": EMPTY_PLAN, "reference_series_id": series}
    return registered.browser.post(f"/cases/{registered.case}/plans", body, status).json()


def choose(registered: Registered, series: str) -> None:
    registered.browser.patch(f"/cases/{registered.case}", {"reference_series_id": series})


def register_to(registered: Registered, moving: str, fixed: str) -> None:
    body = {"fixed_series_id": fixed, "mode": "rigid"}
    job = registered.browser.job(registered.browser.post(f"/series/{moving}/register", body, 202).json())
    review(registered, {"id": job["result"]["registration_id"]}, "accepted")


def test_a_plan_is_stored_when_the_new_reference_series_lies_in_the_same_place(registered):
    """Nothing was displaced. It was refused, and could never be stored."""
    flair = beside(registered)
    built(registered.browser, registered.mask(registered.reference, "Tumor"))
    choose(registered, flair)
    plan = new_plan(registered, registered.reference)
    assert plan["reference_series_id"] == flair
    registered.browser.delete(f"/plans/{plan['id']}?revision=1")
    # Also once the earlier one was moved by a registration of its own, or is gone
    register_to(registered, registered.reference, flair)
    assert place(registered, registered.reference)[0] != IDENTITY
    registered.browser.delete(f"/plans/{new_plan(registered, registered.reference)['id']}?revision=1")
    registered.browser.delete(f"/series/{registered.reference}?cascade=true")
    assert new_plan(registered, registered.reference)["reference_series_id"] == flair


def test_a_plan_is_stored_when_the_reference_series_was_replaced_by_one_in_the_same_place(registered):
    browser = registered.browser
    second = beside(registered)
    browser.delete(f"/series/{registered.reference}")
    assert reference_of(registered) == second
    third = beside(registered, seed=4)
    browser.delete(f"/series/{second}")
    assert reference_of(registered) == third
    for former in (registered.reference, second, third, None):
        assert new_plan(registered, former)["reference_series_id"] == third
    # How this is known is not shown to anybody
    assert not [key for key in browser.get(f"/series/{third}").json()["metadata"] if "world" in key]


def test_a_plan_is_stored_when_all_images_are_gone(registered):
    for series in (registered.moved, registered.reference):
        registered.browser.delete(f"/series/{series}")
    assert new_plan(registered, registered.reference)["reference_series_id"] is None


@pytest.mark.parametrize("how", ["chosen", "deleted", "new"])
def test_a_plan_is_refused_when_the_new_reference_series_lies_elsewhere(registered, how):
    browser = registered.browser
    if how == "chosen":
        choose(registered, registered.moved)
    elif how == "deleted":
        browser.delete(f"/series/{registered.reference}")
    else:  # another examination, after all images were deleted
        for series in (registered.moved, registered.reference):
            browser.delete(f"/series/{series}")
        browser.series(registered.case, "T1C", affine=ELSEWHERE, frame="7.7")
    assert reference_of(registered) != registered.reference
    refused = new_plan(registered, registered.reference, 409)
    assert refused["code"] == "reference_changed" and "start a new plan" in refused["detail"]
    assert browser.get(f"/cases/{registered.case}/plans").json() == []


def test_a_plan_of_other_coordinates_is_neither_shown_nor_changed(registered, bob):
    """One window still has the case open as it was. Meanwhile the reference series was changed in another
    one, and a plan was stored there."""
    browser, case = registered.browser, registered.case
    browser.share(case, bob, "edit")
    choose(registered, registered.moved)
    plan = new_plan(registered, registered.moved)
    path = f"/plans/{plan['id']}"
    assert plan["reference_series_id"] == registered.moved
    [listed] = bob.get(f"/cases/{case}/plans").json()
    assert listed["reference_series_id"] == registered.moved
    assert bob.get(path).json()["reference_series_id"] == registered.moved
    assert bob.get(f"{path}?reference_series_id={registered.moved}").json()["id"] == plan["id"]
    unseen = bob.get(f"{path}?reference_series_id={registered.reference}", 409).json()
    assert unseen["code"] == "reference_changed" and "Open the case again" in unseen["detail"]

    change = {"revision": 1, "data": EMPTY_PLAN}
    refused = bob.put(path, change | {"reference_series_id": registered.reference}, 409).json()
    assert refused["code"] == "reference_changed" and "nothing was stored" in refused["detail"]
    assert bob.get(path).json()["revision"] == 1
    saved = bob.put(path, change | {"reference_series_id": registered.moved}, 200).json()
    assert saved["revision"] == 2 and saved["reference_series_id"] == registered.moved
    # A name has no position, and a client from before does not say what it has open
    bob.put(path, {"revision": 2, "name": "Other", "reference_series_id": registered.reference}, 200)
    bob.put(path, change | {"revision": 3}, 200)


# ------------------------------------------------------- a map that was there before its images


def add_images(registered: Registered, affine: Any, seed: int = 5, **more: Any) -> tuple[str, list[str]]:
    """New images, and what their import says about the voxels of a map."""
    files = {"bold.npz": image_file("FMRI", seed=seed, affine=affine, **more)}
    done = registered.browser.upload(registered.case, files)["result"]
    return done["series_ids"][0], [item["message"] for item in done["warnings"] if item["code"] == "map_grid"]


def test_a_map_says_the_same_when_its_images_come_after_it(registered):
    """The page offers only the series that are there, and a person has chosen one of them."""
    early, said = upload_map(registered, registered.reference)
    assert place(registered, early) == (IDENTITY, True) and not said
    images, said = add_images(registered, COARSE)
    late, expected = upload_map(registered, registered.reference)
    assert said == expected and len(said) == 1
    for shown in (early, late):
        assert place(registered, shown) == (IDENTITY, False) and notes_of(registered, shown) == []
    register_again(registered, images)  # the images are placed, the maps stay marked
    assert place(registered, images)[1]
    assert not place(registered, early)[1] and not place(registered, late)[1]


def test_a_map_of_another_series_says_it_as_well_when_its_images_come_after_it(registered):
    there, _ = place(registered, registered.moved)
    early, said = upload_map(registered, registered.moved)
    assert not said
    _, said = add_images(registered, COARSE)
    assert place(registered, early) == (there, True)  # the person decides, and is told
    assert said == notes_of(registered, early) and len(said) == 1
    assert "but it has the voxels of another one" in said[0]
    _, again = add_images(registered, COARSE, seed=6)
    assert again == [] and len(notes_of(registered, early)) == 1  # once is enough


def test_images_in_the_place_of_the_named_series_say_nothing_about_its_map(registered):
    """They are of the examination of that series, so the map lies right wherever it was calculated."""
    early, _ = upload_map(registered, registered.reference)
    _, said = add_images(registered, COARSE, frame="1.1")
    assert said == [] and place(registered, early) == (IDENTITY, True)


def test_a_map_goes_to_the_place_of_its_images_if_that_is_known(registered):
    """They come with a frame of reference that was registered already. So it is when the map comes last."""
    there, _ = place(registered, registered.moved)
    early, _ = upload_map(registered, registered.reference)
    images, said = add_images(registered, COARSE, frame="2.2")
    late, expected = upload_map(registered, registered.reference)
    assert said == expected and len(said) == 1
    assert place(registered, images) == place(registered, early) == place(registered, late) == (there, True)


def test_a_map_that_was_registered_by_itself_stays_where_it_is(registered):
    early, _ = upload_map(registered, registered.reference)
    register_again(registered, early)
    there, known = place(registered, early)
    _, said = add_images(registered, COARSE)
    assert known and said == [] and place(registered, early) == (there, True)
    assert registration_of(registered)["status"] == "accepted"
