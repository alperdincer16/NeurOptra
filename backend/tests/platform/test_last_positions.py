"""Where a map, a tract and a surface lie that were made in the space of a series of the case."""

from __future__ import annotations

from typing import Any

import numpy as np
import pytest
from fake_imaging import AFFINE, box, image_file, tract_file
from test_review_exports_reports import Registered, registered

__all__ = ["registered"]  # a fixture

IDENTITY = np.eye(4).tolist()
# A map is often coarser than the images it was calculated from
COARSE = [[2, 0, 0, -3], [0, 2, 0, 1], [0, 0, 2, 0], [0, 0, 0, 1]]


def add_map(registered: Registered, series: str | None = None, case: str = "", **image: Any) -> str:
    """An activation map, as the page sends it: with the series that it belongs to."""
    options = {"kind": "activation"} | ({"reference_series_id": series} if series else {})
    file = image_file("FMRI", seed=7, **({"affine": COARSE} | image))
    done = registered.browser.upload(case or registered.case, {"zmap.npz": file}, **options)
    return done["result"]["series_ids"][0]


def place(registered: Registered, series: str) -> tuple[list[list[float]], bool]:
    """Where a series lies, and whether that is known."""
    shown = registered.browser.get(f"/series/{series}").json()
    return shown["to_world"], "unregistered" not in [item["code"] for item in shown["warnings"]]


def registration_of(registered: Registered) -> dict[str, Any]:
    return registered.browser.get(f"/cases/{registered.case}/registrations").json()[0]


def review(registered: Registered, registration: dict[str, Any], status: str) -> None:
    registered.browser.patch(f"/registrations/{registration['id']}", {"status": status})


def test_a_map_lies_where_the_series_lies_that_it_was_made_in(registered):
    """It was calculated in the space of a series that a registration has moved by several millimeters."""
    there, known = place(registered, registered.moved)
    assert known and there != IDENTITY
    shown = add_map(registered, registered.moved)
    assert place(registered, shown) == (there, True)
    assert "space_of" not in registered.browser.get(f"/series/{shown}").json()["metadata"]
    # Without a series, nothing says where it lies. Before, this was so for every map
    assert place(registered, add_map(registered)) == (IDENTITY, False)
    assert place(registered, add_map(registered, registered.reference)) == (IDENTITY, True)


def test_a_map_moves_with_the_series_it_was_made_in(registered):
    """Later as well, when the registration of that series is taken back, accepted or replaced."""
    browser, registration = registered.browser, registration_of(registered)
    follows, stays = add_map(registered, registered.moved), add_map(registered, registered.reference)
    there, _ = place(registered, registered.moved)

    review(registered, registration, "rejected")
    assert place(registered, registered.moved) == place(registered, follows) == (IDENTITY, False)
    assert place(registered, stays) == (IDENTITY, True)
    later = add_map(registered, registered.moved)  # its series is not in place yet
    assert place(registered, later) == (IDENTITY, False)
    for status, expected in (("accepted", (there, True)), ("rejected", (IDENTITY, False))):
        again = registration
        if status == "accepted":
            body = {"fixed_series_id": registered.reference, "mode": "rigid"}
            job = browser.job(browser.post(f"/series/{registered.moved}/register", body, 202).json())
            again = registration = {"id": job["result"]["registration_id"]}
        review(registered, again, status)
        for series in (registered.moved, follows, later):
            assert place(registered, series) == expected
        assert place(registered, stays) == (IDENTITY, True)


def test_the_copy_of_a_case_knows_where_a_map_belongs(registered):
    shown = add_map(registered, registered.moved)
    browser = registered.browser
    copy = browser.post(f"/cases/{registered.case}/duplicate", {"name": "Copy"}, 201).json()["id"]
    there = place(registered, shown)
    copied = browser.get(f"/cases/{copy}/series").json()
    [moved, map_] = [next(item for item in copied if item["sequence"] == kind) for kind in ("T2", "FMRI")]
    assert place(registered, map_["id"]) == place(registered, moved["id"]) == there
    [registration] = browser.get(f"/cases/{copy}/registrations").json()
    review(registered, registration, "rejected")
    assert place(registered, map_["id"]) == place(registered, moved["id"]) == (IDENTITY, False)


def test_what_a_person_says_about_a_map_comes_before_its_grid(registered):
    """The voxels of a map can lie like those of another series. Of other files, the grid still tells."""
    same_grid = registered.browser.series(registered.case, "FLAIR", seed=3)["id"]
    assert place(registered, same_grid) == (IDENTITY, True)
    there, _ = place(registered, registered.moved)
    shown = add_map(registered, registered.moved, affine=AFFINE)
    assert place(registered, shown) == (there, True)
    assert place(registered, same_grid) == (IDENTITY, True)


def test_a_map_does_not_follow_a_series_that_its_header_contradicts(registered):
    """The page suggests the reference series. The scanner says that the patient lay otherwise in the map."""
    shown = add_map(registered, registered.reference, frame="3.3")
    assert place(registered, shown) == (IDENTITY, False)
    there, _ = place(registered, registered.moved)
    assert place(registered, add_map(registered, registered.moved, frame="2.2")) == (there, True)


@pytest.mark.parametrize("gone", ["moved", "reference"])
def test_a_map_whose_series_was_deleted_says_that_nothing_places_it(registered, gone):
    there, _ = place(registered, registered.moved)
    shown = add_map(registered, registered.moved)
    registered.browser.delete(f"/series/{getattr(registered, gone)}", 204)
    if gone == "moved":  # it stays where it is, like images that were registered to a deleted series
        assert place(registered, shown) == (there, False)
    else:  # the case world is that of the series it was made in now
        assert place(registered, shown) == place(registered, registered.moved) == (IDENTITY, True)


def add_functional_images(registered: Registered, status: str = "") -> str:
    """Images that have a place of their own once a registration of them is accepted."""
    images = {"bold.npz": image_file("FMRI", seed=3, affine=COARSE)}
    series = registered.browser.upload(registered.case, images)["result"]["series_ids"][0]
    if status:
        register(registered, series, status)
    return series


def register(registered: Registered, series: str, status: str = "accepted") -> None:
    body = {"fixed_series_id": registered.reference, "mode": "rigid"}
    job = registered.browser.job(registered.browser.post(f"/series/{series}/register", body, 202).json())
    review(registered, {"id": job["result"]["registration_id"]}, status)


def notes_of(registered: Registered, series: str) -> list[str]:
    shown = registered.browser.get(f"/series/{series}").json()["warnings"]
    return [item["message"] for item in shown if item["code"] == "map_grid"]


def upload_map(registered: Registered, series: str | None, affine: Any = COARSE) -> tuple[str, list[str]]:
    """A map, and what the import says about its voxels."""
    options = {"reference_series_id": series} if series else {}
    files = {"zmap.npz": image_file("FMRI", seed=7, affine=affine)}
    done = registered.browser.upload(registered.case, files, kind="activation", **options)["result"]
    said = [item["message"] for item in done["warnings"] if item["code"] == "map_grid"]
    return done["series_ids"][0], said


def test_the_reference_series_does_not_outweigh_the_voxels_of_a_map(registered):
    """The map was calculated from functional images, and the reference series was named by mistake."""
    images = add_functional_images(registered, "accepted")
    there, known = place(registered, images)
    assert known and there != IDENTITY
    shown, [said] = upload_map(registered, registered.reference)
    assert place(registered, shown) == (there, True)
    assert "the voxels of another series of this case (Functional MRI)" in said
    assert "not placed like the reference series" in said
    # Whoever names the right images, or none, is told nothing
    for named in (images, None):
        shown, said = upload_map(registered, named)
        assert place(registered, shown) == (there, True) and said == []


def test_a_map_is_not_called_aligned_before_its_images_are(registered):
    images = add_functional_images(registered)
    assert place(registered, images) == (IDENTITY, False)
    shown, said = upload_map(registered, registered.reference)
    assert place(registered, shown) == (IDENTITY, False) and len(said) == 1
    register(registered, images)  # the map was added later, so it stays where it is and says so
    assert place(registered, images)[1] and not place(registered, shown)[1]


def test_a_map_with_other_voxels_than_the_series_named_for_it_says_so(registered):
    """It may have been resampled into the space of the reference series. Then it lies in the wrong place."""
    there, _ = place(registered, registered.moved)
    shown, said = upload_map(registered, registered.moved, AFFINE)
    assert place(registered, shown) == (there, True)
    [note] = notes_of(registered, shown)
    assert said == [note] and "placed like the series that was chosen for it (T2)" in note
    assert "it has the voxels of another one (T1 with contrast)" in note
    # Nothing speaks against a map with voxels of its own, or with those of images in the same place
    registered.browser.series(registered.case, "FLAIR", seed=3, frame="2.2", affine=np.diag([3.0, 3, 3, 1]))
    for affine in (COARSE, np.diag([3.0, 3, 3, 1])):
        shown, said = upload_map(registered, registered.moved, affine)
        assert place(registered, shown) == (there, True)
        assert notes_of(registered, shown) == said == []


def test_a_map_that_came_with_a_tract_and_its_images_stays_with_the_images(registered):
    """The series was asked for because of the tract. The map and its images are recognized without a word."""
    files = {
        "a.npz": tract_file(),
        "b.npz": image_file("FMRI", seed=3, affine=COARSE),
        "c.npz": image_file("FMRI", seed=7, affine=COARSE, metadata={"role": "activation"}),
    }
    browser, named = registered.browser, registered.reference
    done = browser.upload(registered.case, files, reference_series_id=named)["result"]
    images, shown = done["series_ids"]
    assert place(registered, shown) == place(registered, images) == (IDENTITY, False)
    register(registered, images)
    there, known = place(registered, images)
    assert known and there != IDENTITY and place(registered, shown) == (there, True)


def test_what_was_imported_with_a_series_is_only_a_map_if_it_says_so(registered):
    """A tract and an image came with one upload. The series was asked for because of the tract."""
    files = {"a.npz": tract_file(), "b.npz": image_file("DTI", seed=4, affine=COARSE)}
    done = registered.browser.upload(registered.case, files, reference_series_id=registered.moved)["result"]
    assert len(done["tractogram_ids"]) == 1
    assert place(registered, done["series_ids"][0]) == (IDENTITY, False)


def test_a_functional_area_is_drawn_on_a_map_and_lies_where_that_lies(registered):
    """The way to the distance between a path and an activated area. No structure pointed to it."""
    browser, shown = registered.browser, add_map(registered, registered.moved)
    known = {item["key"]: item for item in browser.get("/system/structures").json()}
    assert known["functional_area"]["critical"] and known["functional_area"]["region"] == "cranial"
    body = {"series_id": shown, "structure": "functional_area", "name": "Hand area"}
    area = browser.post(f"/cases/{registered.case}/segmentations", body, 201).json()
    area = browser.draw(area, box()).json()
    job = browser.job(browser.post(f"/segmentations/{area['id']}/mesh", {}, 202).json())
    mesh = browser.get(f"/meshes/{job['result']['mesh_id']}").json()
    assert mesh["structure"] == "functional_area" and mesh["source_method"] == "manual"
    middle = np.mean(mesh["current_version"]["bounds"], axis=0)
    drawn = np.array(COARSE) @ (3.5, 3, 2, 1)  # the middle of the box
    assert np.allclose(middle, (np.array(place(registered, shown)[0]) @ drawn)[:3], atol=0.5)
