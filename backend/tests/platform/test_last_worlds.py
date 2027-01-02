"""The coordinates of a case, which its reference series defines: who takes over when that is deleted, which
plans still hold under another one, and what images say about a map that was there before them."""

from __future__ import annotations

from typing import Any

import pytest
from fake_imaging import AFFINE, cuboid, image_file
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


@pytest.mark.parametrize("how", ["the other was moved", "it was moved itself", "it was deleted"])
def test_an_earlier_reference_series_does_not_hold_once_the_world_has_moved(registered, how):
    """Both lay in one place when one took over from the other. A registration has parted them since."""
    browser, former = registered.browser, registered.reference
    browser.delete(f"/series/{registered.moved}")
    flair = beside(registered)
    choose(registered, flair)
    if how == "it was moved itself":
        register_to(registered, former, flair)
    choose(registered, former)
    if how != "it was moved itself":
        register_to(registered, flair, former)
    # A window has the case open like this, and the reference series is changed in another one
    assert reference_of(registered) == former and place(registered, flair)[0] != IDENTITY
    if how == "it was deleted":
        browser.delete(f"/series/{former}")
    else:
        choose(registered, flair)
    assert reference_of(registered) == flair
    assert new_plan(registered, former, 409)["code"] == "reference_changed"
    path = f"/plans/{new_plan(registered, flair)['id']}"
    assert browser.get(f"{path}?reference_series_id={former}", 409).json()["code"] == "reference_changed"
    change = {"revision": 1, "data": EMPTY_PLAN, "reference_series_id": former}
    assert browser.put(path, change, 409).json()["code"] == "reference_changed"


# ----------------------------------------------------- new images in place of those that were deleted


def renewed(registered: Registered, frame: str | None, same: bool) -> tuple[str, str]:
    """A plan that is open while the only images are deleted and others added, and the new series."""
    browser, case = registered.browser, registered.case
    for series in (registered.moved, registered.reference):
        browser.delete(f"/series/{series}")
    only = browser.series(case, "T1C", frame=frame)["id"]
    registered.reference = only
    plan = new_plan(registered, only)["id"]
    browser.delete(f"/series/{only}")
    file = {"frame": frame} if same else {"frame": frame and "7.7", "affine": ELSEWHERE}
    new = browser.series(case, "T1C", **file)["id"]
    assert reference_of(registered) == new != only
    return plan, new


@pytest.mark.parametrize("frame", ["1.1", None])
def test_a_plan_goes_on_when_the_same_file_was_imported_again(registered, frame):
    """It was refused to the window that had it open, as if another reference series had been chosen."""
    browser = registered.browser
    plan, new = renewed(registered, frame, same=True)
    change = {"revision": 1, "data": EMPTY_PLAN, "reference_series_id": registered.reference}
    saved = browser.put(f"/plans/{plan}", change, 200).json()
    assert saved["revision"] == 2 and saved["reference_series_id"] == new
    shown = browser.get(f"/plans/{plan}?reference_series_id={registered.reference}").json()
    assert shown["reference_series_id"] == new
    assert new_plan(registered, registered.reference)["reference_series_id"] == new
    # Also after it was done twice
    browser.delete(f"/series/{new}")
    last = browser.series(registered.case, "T1C", frame=frame)["id"]
    assert browser.put(f"/plans/{plan}", change | {"revision": 2}, 200).json()["reference_series_id"] == last


@pytest.mark.parametrize("frame", ["1.1", None])
def test_a_plan_from_before_other_images_is_kept_and_told_apart(registered, frame):
    """What is open is stored: it has the positions that the plan has. Nothing confirms that they fit."""
    browser, case = registered.browser, registered.case
    plan, new = renewed(registered, frame, same=False)
    change = {"revision": 1, "data": EMPTY_PLAN, "reference_series_id": registered.reference}
    saved = browser.put(f"/plans/{plan}", change, 200).json()
    assert saved["revision"] == 2 and saved["reference_series_id"] is None
    # A plan for the new images is none for that window, and that window makes none for them
    fresh = new_plan(registered, new)
    assert fresh["reference_series_id"] == new
    refused = browser.put(f"/plans/{fresh['id']}", change, 409).json()
    assert refused["code"] == "reference_changed"
    assert new_plan(registered, registered.reference, 409)["code"] == "reference_changed"
    browser.get(f"/plans/{plan}?reference_series_id={registered.reference}", 409)
    # Whoever opens the older one on the new images is told, also in a copy of it
    assert browser.get(f"/plans/{plan}?reference_series_id={new}").json()["reference_series_id"] is None
    copies = [
        browser.post(f"/plans/{plan}/{how}", {"name": how}, 201).json() for how in ("branch", "duplicate")
    ]
    listed = {item["id"]: item["reference_series_id"] for item in browser.get(f"/cases/{case}/plans").json()}
    assert listed == {plan: None, fresh["id"]: new} | {item["id"]: None for item in copies}
    # Another series in the same place changes nothing
    second = browser.series(case, "FLAIR", seed=3, frame=frame and "7.7", affine=ELSEWHERE)["id"]
    choose(registered, second)
    assert browser.get(f"/plans/{plan}").json()["reference_series_id"] is None
    assert browser.get(f"/plans/{fresh['id']}").json()["reference_series_id"] == second


def test_a_report_says_that_its_plan_is_older_than_the_images(registered):
    browser, case = registered.browser, registered.case
    browser.delete(f"/series/{registered.moved}")
    words = "The plan is older than the images of this case"
    mesh = browser.mesh(case, cuboid((0, 0, 0), (10, 10, 10)), name="Tumor")
    planned = showing(browser, case, mesh["current_version"])
    assert words not in checks_of(report_of(planned))
    browser.delete(f"/series/{registered.reference}")
    assert words not in checks_of(report_of(planned))
    browser.series(case, "T1C", affine=ELSEWHERE, frame="7.7")
    assert words in checks_of(report_of(planned))
    assert words not in checks_of(report_of(showing(browser, case, mesh["current_version"])))
    copy = browser.post(f"/cases/{case}/duplicate", {"name": "Copy", "include_plans": True}, 201).json()
    assert None in [item["reference_series_id"] for item in browser.get(f"/cases/{copy['id']}/plans").json()]


def test_a_plan_from_before_there_were_any_images_is_no_older_than_they_are(alice):
    """Nothing was deleted that it could have been made with."""
    case = alice.case()
    plan = alice.post(f"/cases/{case}/plans", {"name": "Plan", "data": EMPTY_PLAN}, 201).json()
    series = alice.series(case, "T1C")["id"]
    assert alice.get(f"/plans/{plan['id']}").json()["reference_series_id"] == series


# ---------------------------------------------------------------- a map whose series was deleted


@pytest.mark.parametrize("named", ["reference", "other"])
def test_a_map_stays_in_place_when_images_with_its_voxels_remain_there(registered, named):
    """They say as much about its place as the series that a person had named for it."""
    browser, case = registered.browser, registered.case
    flair = beside(registered)
    gone, left = (registered.reference, flair) if named == "reference" else (flair, registered.reference)
    shown = add_map(registered, gone, affine=AFFINE)
    mesh = built(browser, registered.mask(shown, "Motor"))
    browser.delete(f"/series/{gone}")
    assert reference_of(registered) == left and place(registered, shown) == (IDENTITY, True)
    name = file_name_of(export(browser, case, {"mesh_version_id": mesh["current_version"]["id"]}))
    assert name == "C-1 Motor.stl"


def test_a_map_is_known_again_once_its_images_are(registered):
    """They were deleted, imported once more and registered like before."""
    browser = registered.browser
    file = {"bold.npz": image_file("FMRI", seed=3, affine=COARSE)}
    images = browser.upload(registered.case, file)["result"]["series_ids"][0]
    register_again(registered, images)
    there, known = place(registered, images)
    shown = add_map(registered, images)
    assert known and place(registered, shown) == (there, True)
    browser.delete(f"/series/{images}")
    assert place(registered, shown) == (there, False)
    images = browser.upload(registered.case, file)["result"]["series_ids"][0]
    register_again(registered, images)
    assert place(registered, images) == place(registered, shown) == (there, True)


def test_a_map_of_deleted_images_goes_on_with_the_same_ones(registered):
    browser, case = registered.browser, registered.case
    browser.delete(f"/series/{registered.moved}")
    shown = add_map(registered, registered.reference)
    browser.delete(f"/series/{registered.reference}")
    browser.series(case, "T1C", frame="1.1")
    assert place(registered, shown) == (IDENTITY, True)
    browser.delete(f"/series/{reference_of(registered)}")
    browser.series(case, "T1C", affine=ELSEWHERE, frame="7.7")
    assert place(registered, shown) == (IDENTITY, False)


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
