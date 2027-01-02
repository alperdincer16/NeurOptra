"""The coordinates of a case, which its reference series defines: who takes over when that is deleted, which
plans still hold under another one, and what images say about a map that was there before them."""

from __future__ import annotations

from typing import Any

import pytest
from fake_imaging import AFFINE, cuboid, image_file, tract_file
from support import EMPTY_PLAN, plan_with, tamper
from test_document_texts import built, report_of, showing
from test_exported_files import Registered, export, file_name_of, registered
from test_moved_surfaces import checks_of
from test_things_made_in_a_series import (
    COARSE,
    IDENTITY,
    add_map,
    notes_of,
    place,
    registration_of,
    review,
    upload_map,
)
from test_things_made_in_a_series import register as register_again

from neuroptra.models import Series

__all__ = ["registered"]  # a fixture

ELSEWHERE = [[1, 0, 0, 5], [0, 1, 0, 6], [0, 0, 2, 7], [0, 0, 0, 1]]  # a grid that nothing else has


def reference_of(registered: Registered) -> str | None:
    return registered.browser.get(f"/cases/{registered.case}").json()["reference_series_id"]


def beside(registered: Registered, seed: int = 3) -> str:
    """Images that lie exactly where the reference series does."""
    series = registered.browser.series(registered.case, "FLAIR", seed=seed)["id"]
    assert place(registered, series) == (IDENTITY, True)
    return series


# ---------------------------------------------------------------- the last images of a case

PATH = {"name": "Entry", "points": [[1, 2, 3], [4, 5, 6]]}
LINE = {"ac": [0, 1, 0], "pc": [0, -25, 0], "midline": [0, 0, 40]}
WHAT = {
    "a trajectory": plan_with({"id": "a", "trajectories": [PATH]}),
    "a view": plan_with({"id": "a"}, viewpoints=[{"name": "From above"}]),
    "the AC-PC line": plan_with({"id": "a"}, acpc=LINE),
}


@pytest.mark.parametrize("what", ["a model", "a tract", *WHAT, "an earlier revision"])
def test_the_last_images_stay_as_long_as_something_is_positioned_by_them(registered, what):
    """Others could be added once they are gone. Everything would lie in those, and nobody would be told."""
    browser, case = registered.browser, registered.case
    browser.delete(f"/series/{registered.moved}")
    add_map(registered, registered.reference)  # no images that anything else could be placed by
    if what == "a model":
        path = f"/meshes/{browser.mesh(case, cuboid((0, 0, 0), (10, 10, 10)))['id']}"
    elif what == "a tract":
        [tract] = browser.upload(case, {"CST.npz": tract_file()})["result"]["tractogram_ids"]
        path = f"/tractograms/{tract}"
    else:
        plan = browser.plan(case, WHAT.get(what, WHAT["a trajectory"]))
        if what not in WHAT:  # it can be restored
            plan = browser.put(f"/plans/{plan['id']}", {"revision": 1, "data": EMPTY_PLAN}, 200).json()
        path = f"/plans/{plan['id']}?revision={plan['revision']}"
    refused = browser.delete(f"/series/{registered.reference}", 409).json()
    assert refused["code"] == "reference_in_use"
    assert "the last one with images. Delete them first, or make a new case" in refused["detail"]
    assert reference_of(registered) == registered.reference
    browser.delete(path)
    browser.delete(f"/series/{registered.reference}")
    new = browser.series(case, "T1C", affine=ELSEWHERE, frame="7.7")["id"]
    assert reference_of(registered) == new and place(registered, new) == (IDENTITY, True)


def test_a_plan_that_nobody_can_read_holds_the_last_images_as_well(alice, rt):
    """Its document is damaged, so nobody can tell whether it has positions. It can still be deleted."""
    case = alice.case()
    series = alice.series(case, "T1C")["id"]
    plan = alice.plan(case, EMPTY_PLAN)
    tamper(rt, "UPDATE plan_versions SET data = :data", data=b"damaged")
    refused = alice.delete(f"/series/{series}", 409).json()
    assert refused["code"] == "reference_in_use" and "plans" in refused["detail"]
    alice.delete(f"/plans/{plan['id']}?revision=1")
    alice.delete(f"/series/{series}")


def test_what_an_earlier_version_noted_about_deleted_images_is_not_shown(alice, rt):
    series = alice.series(alice.case(), "T1C")["id"]
    with rt.db.write() as db:
        row = db.get_one(Series, series)
        row.details = {**row.details, "older_plans": ["a"], "same_world_as": ["b"]}
    assert not {"older_plans", "same_world_as"} & alice.get(f"/series/{series}").json()["metadata"].keys()


def test_a_wrong_scan_can_be_replaced_with_what_was_made_from_it(registered):
    """The models that go with it do not stand in the way, and neither does a plan that was only begun."""
    browser, case, wrong = registered.browser, registered.case, registered.reference
    browser.delete(f"/series/{registered.moved}")
    built(browser, registered.mask(wrong, "Tumor"))
    plan = browser.plan(case, plan_with({"id": "a", "name": "Anatomy"}))
    assert browser.delete(f"/series/{wrong}", 409).json()["code"] == "in_use"
    browser.delete(f"/series/{wrong}?cascade=true")
    right = browser.series(case, "T1C", affine=ELSEWHERE, frame="7.7")["id"]
    assert reference_of(registered) == right
    # A window that still shows the wrong one stores nothing for the new one
    change = {"revision": 1, "data": WHAT["a trajectory"]}
    path = f"/plans/{plan['id']}"
    refused = browser.put(path, change | {"reference_series_id": wrong}, 409).json()
    assert refused["code"] == "reference_changed"
    browser.put(path, change | {"reference_series_id": right}, 200)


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


def test_a_map_that_models_were_made_on_makes_way_for_no_other_images(registered):
    """Without a reference series, the case world is that of the maps. Other images would define it anew."""
    browser, case = registered.browser, registered.case
    shown, other = add_map(registered, registered.moved), add_map(registered)
    assert place(registered, shown)[0] != IDENTITY
    for series in (registered.moved, registered.reference):
        browser.delete(f"/series/{series}")
    assert place(registered, shown) == (IDENTITY, True)  # as that of a reference series, which it can become
    mesh = built(browser, registered.mask(shown, "Motor"))
    showing(browser, case, mesh["current_version"])
    # Its models would go with it, but not what the plan has positioned
    refused = browser.delete(f"/series/{shown}?cascade=true", 409).json()
    assert refused["code"] == "reference_in_use"
    browser.delete(f"/series/{other}")
    new = browser.series(case, "T1C", affine=ELSEWHERE, frame="7.7")["id"]
    assert reference_of(registered) == shown and not place(registered, new)[1]
    name = file_name_of(export(browser, case, {"mesh_version_id": mesh["current_version"]["id"]}))
    assert name == "C-1 Motor.stl"


def test_a_map_takes_over_from_another_one_in_the_same_place(registered):
    """Both come from one study. Nothing else is in the case but the model of the second."""
    browser, case = registered.browser, registered.case
    first, second = add_map(registered, registered.reference), add_map(registered, registered.reference)
    for series in (registered.moved, registered.reference):
        browser.delete(f"/series/{series}")
    mesh = built(browser, registered.mask(second, "Motor"))
    browser.delete(f"/series/{first}")
    assert place(registered, second) == (IDENTITY, True)
    name = file_name_of(export(browser, case, {"mesh_version_id": mesh["current_version"]["id"]}))
    assert name == "C-1 Motor.stl"
    assert browser.delete(f"/series/{second}?cascade=true").status_code == 204


def test_a_map_takes_over_only_where_something_is_positioned_by_it(registered):
    """Otherwise the images that are added next would have to go by the map that happens to be left."""
    browser, case = registered.browser, registered.case
    maps = [add_map(registered, registered.reference) for _ in range(2)]
    for series in (registered.moved, registered.reference, maps[0]):
        browser.delete(f"/series/{series}")
    assert reference_of(registered) is None
    new = browser.series(case, "T1C", affine=ELSEWHERE, frame="7.7")["id"]
    assert reference_of(registered) == new and place(registered, new) == (IDENTITY, True)
    assert not place(registered, maps[1])[1]
    assert browser.delete(f"/series/{maps[1]}").status_code == 204


def test_maps_are_not_taken_for_aligned_because_there_is_no_reference_series(registered):
    """Two that were made in the space of the same images still lie right to each other without these."""
    first, second = add_map(registered, registered.reference), add_map(registered, registered.reference)
    other = add_map(registered)
    for series in (registered.moved, registered.reference):
        registered.browser.delete(f"/series/{series}")
    assert [place(registered, item)[1] for item in (first, second, other)] == [True, True, False]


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
    assert reference_of(registered) == flair
    registered.browser.delete(f"/plans/{new_plan(registered, registered.reference)['id']}?revision=1")
    # Not once a registration has moved the earlier one. What lies right on its images lies elsewhere now
    register_to(registered, registered.reference, flair)
    assert place(registered, registered.reference)[0] != IDENTITY
    assert new_plan(registered, registered.reference, 409)["code"] == "reference_changed"
    registered.browser.delete(f"/series/{registered.reference}?cascade=true")
    assert new_plan(registered, registered.reference, 409)["code"] == "reference_changed"


def test_an_earlier_reference_series_leaves_the_world_with_the_one_that_took_over_from_it(registered):
    """It was deleted before a registration moved that one. What was found on its images is displaced, too."""
    browser, case, first = registered.browser, registered.case, registered.reference
    second = browser.series(case, "FLAIR", seed=3, frame="1.1")["id"]
    browser.delete(f"/series/{first}")
    assert reference_of(registered) == second
    third = beside(registered, seed=4)
    choose(registered, third)
    for former in (first, second):
        browser.delete(f"/plans/{new_plan(registered, former)['id']}?revision=1")
    register_to(registered, second, third)
    for former in (first, second):
        assert new_plan(registered, former, 409)["code"] == "reference_changed"
    browser.delete(f"/series/{second}")
    assert new_plan(registered, second, 409)["code"] == "reference_changed"


def test_a_plan_is_stored_when_the_reference_series_was_replaced_by_one_in_the_same_place(registered):
    browser = registered.browser
    second = beside(registered)
    browser.delete(f"/series/{registered.reference}")
    assert reference_of(registered) == second
    third = beside(registered, seed=4)
    browser.delete(f"/series/{second}")
    assert reference_of(registered) == third
    for former in (registered.reference, second, third, None):
        new_plan(registered, former)
    # How this is known is not shown to anybody
    assert not [key for key in browser.get(f"/series/{third}").json()["metadata"] if "world" in key]


def test_a_plan_is_refused_when_all_images_are_gone(registered):
    """Somebody else has deleted them, and can add others. The window that is open still shows them."""
    for series in (registered.moved, registered.reference):
        registered.browser.delete(f"/series/{series}")
    refused = new_plan(registered, registered.reference, 409)
    assert refused["code"] == "reference_changed" and "images of this case were deleted" in refused["detail"]
    new_plan(registered, None)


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
    for query in ("", f"?reference_series_id={registered.moved}"):
        assert bob.get(path + query).json()["id"] == plan["id"]
    unseen = bob.get(f"{path}?reference_series_id={registered.reference}", 409).json()
    assert unseen["code"] == "reference_changed" and "Open the case again" in unseen["detail"]

    change = {"revision": 1, "data": EMPTY_PLAN}
    refused = bob.put(path, change | {"reference_series_id": registered.reference}, 409).json()
    assert refused["code"] == "reference_changed" and "nothing was stored" in refused["detail"]
    assert bob.get(path).json()["revision"] == 1
    saved = bob.put(path, change | {"reference_series_id": registered.moved}, 200).json()
    assert saved["revision"] == 2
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
