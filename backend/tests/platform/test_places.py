"""Where the series of a case lie after registrations, and what follows from it for masks and models."""

from __future__ import annotations

import json
import re
from datetime import datetime, timedelta
from types import SimpleNamespace
from urllib.parse import unquote

import fake_imaging
import nibabel as nib
import numpy as np
import pytest
from fake_imaging import AFFINE, DIMS, box, image_file, mask_file
from sqlalchemy import select
from support import empty_mask

from neuroptra import clock, engine
from neuroptra.config import Settings
from neuroptra.imaging.types import Capability, Mask, SegmentationOutcome
from neuroptra.models import Blob, Registration, Series
from neuroptra.services.wording import day

IDENTITY = np.eye(4).tolist()
SHIFT = [[1, 0, 0, 1], [0, 1, 0, 2], [0, 0, 1, 3], [0, 0, 0, 1]]  # what the fake registration finds


def grid(x: float) -> np.ndarray:
    """The grid of the reference series, moved to the right."""
    affine = AFFINE.copy()
    affine[0, 3] += x
    return affine


OTHER_GRID = grid(30)


def series_of(browser, series_id: str) -> dict:
    return browser.get(f"/series/{series_id}").json()


def note(browser, series_id: str) -> str | None:
    """How the series is marked as long as its place relative to the reference is not known."""
    found = [item for item in series_of(browser, series_id)["warnings"] if item["code"] == "unregistered"]
    return found[0]["severity"] if found else None


def place(browser, series_id: str) -> list:
    return np.round(series_of(browser, series_id)["to_world"], 6).tolist()


def state(browser, *series: str) -> list[tuple]:
    """The place of each series and how it is marked."""
    return [(place(browser, item), note(browser, item)) for item in series]


def upload(browser, case: str, *files: tuple[str, dict]) -> list[str]:
    """Adds several series with one upload."""
    named = {f"{n}_{sequence}.npz": image_file(sequence, **more) for n, (sequence, more) in enumerate(files)}
    return browser.upload(case, named)["result"]["series_ids"]


def register(
    browser, moving: str, fixed: str, mode: str = "rigid", *, finds: np.ndarray | None = None
) -> dict:
    """``finds`` is the matrix of the result. Without it, the one that the fake library always finds."""

    def found(fixed_volume, moving_volume, wanted, progress):
        result = fake_imaging.register(fixed_volume, moving_volume, wanted, progress)
        if finds is not None:
            result.matrix = finds
        return result

    engine.overrides["imaging.registration:register"] = found
    job = browser.post(f"/series/{moving}/register", {"fixed_series_id": fixed, "mode": mode}, 202).json()
    created = browser.job(job)["result"]["registration_id"]
    listed = browser.get(f"/cases/{job['case_id']}/registrations").json()
    return next(item for item in listed if item["id"] == created)


def review(browser, registration: dict, status: str, code: int = 200) -> dict:
    return browser.patch(f"/registrations/{registration['id']}", {"status": status}, code).json()


def moved(x: float, y: float, z: float) -> np.ndarray:
    matrix = np.eye(4)
    matrix[:3, 3] = (x, y, z)
    return matrix


@pytest.fixture
def given(monkeypatch):
    """The other images that automatic segmentation is offered with a series, by their description."""

    def ask(browser, series_id: str) -> dict[str, np.ndarray]:
        calls = []

        def capabilities(header, others):
            calls.append({other.description: other.affine for other in others})
            return fake_imaging.capabilities(header, others)

        with monkeypatch.context() as patch:
            patch.setitem(engine.overrides, "segmentation.auto:capabilities", capabilities)
            browser.get(f"/series/{series_id}/segmentation-capabilities")
        return calls[0]  # a second one only asks what could be offered besides

    return ask


# ------------------------------------------------------------- a follow-up without frames of reference


@pytest.mark.parametrize("noted", [True, False], ids=["its upload is noted", "from before that was done"])
def test_the_rest_of_a_follow_up_moves_with_the_series_that_is_registered(alice, given, rt, noted):
    """Files that name no frame of reference, as NIfTI: the common grid and upload make them one
    examination."""
    case = alice.case()
    [reference] = upload(alice, case, ("T1C", {"description": "first T1"}))
    files = [
        ("T1", {"seed": 1, "affine": OTHER_GRID, "description": "later T1"}),
        ("T2", {"seed": 2, "affine": OTHER_GRID, "description": "later T2"}),
    ]
    t1, t2 = upload(alice, case, *files)
    if not noted:
        with rt.db.write() as db:
            for item in (reference, t1, t2):
                series = db.get(Series, item)
                assert series.details.keys() == {"echo_time_ms", "upload"}
                series.details = {"echo_time_ms": 3.5}
    assert state(alice, t1, t2) == [(IDENTITY, "info")] * 2
    assert np.allclose(given(alice, t1)["later T2"], OTHER_GRID) and "first T1" not in given(alice, t1)

    registration = register(alice, t1, reference)
    assert state(alice, t1, t2) == [(IDENTITY, "info")] * 2  # nothing moves before a person agrees
    review(alice, registration, "accepted")
    assert state(alice, t1, t2) == [(SHIFT, None)] * 2
    assert state(alice, reference) == [(IDENTITY, None)]
    # What is compared with the T1 lies where it lay before, and both lie right for the reference
    assert np.allclose(given(alice, t1)["later T2"], OTHER_GRID)
    assert np.allclose(given(alice, t2)["later T1"], OTHER_GRID)
    for later in ("later T1", "later T2"):
        assert np.allclose(given(alice, reference)[later], SHIFT @ OTHER_GRID)

    # The same file once more gets the same place
    [again] = upload(alice, case, files[1])
    assert state(alice, again) == [(SHIFT, None)]

    # A model from a mask of the T2 lies where the T1 shows the same tissue
    models = []
    for item in (t1, t2):
        segmentation = alice.segmentation(case, item)
        alice.draw(segmentation, box())
        job = alice.job(alice.post(f"/segmentations/{segmentation['id']}/mesh", {}, 202).json())
        mesh = alice.get(f"/meshes/{job['result']['mesh_id']}").json()
        models.append(mesh["current_version"]["bounds"])
    assert models[0] == models[1]

    review(alice, registration, "rejected")
    assert state(alice, t1, t2, again) == [(IDENTITY, "info")] * 3  # also what was added in between
    [last] = upload(alice, case, files[1])
    assert state(alice, last) == [(IDENTITY, "info")]
    assert np.allclose(given(alice, t1)["later T2"], OTHER_GRID) and "first T1" not in given(alice, t1)


def test_files_of_other_uploads_stay_where_they_are_and_marked(alice, given):
    """Two days can have one grid. Only a common upload says that the T2 is from the day of the T1."""
    case = alice.case()
    [reference] = upload(alice, case, ("T1C", {"description": "first T1"}))
    [t1] = upload(alice, case, ("T1", {"seed": 1, "affine": OTHER_GRID, "description": "later T1"}))
    t2_file = ("T2", {"seed": 2, "affine": OTHER_GRID, "description": "T2"})
    [t2] = upload(alice, case, t2_file)
    assert given(alice, t1).keys() == {"T2"}  # nothing speaks against it yet
    registration = register(alice, t1, reference)
    review(alice, registration, "accepted")
    [again] = upload(alice, case, t2_file)
    assert state(alice, reference, t1, t2, again) == [
        (IDENTITY, None),
        (SHIFT, None),
        (IDENTITY, "info"),
        (IDENTITY, "info"),
    ]
    assert given(alice, t1).keys() == {"first T1"} and given(alice, t2) == given(alice, again) == {}
    alice.mesh(case)
    refusal = alice.patch(f"/cases/{case}", {"reference_series_id": t2}, 409).json()
    assert refusal["code"] == "reference_in_use"  # nobody knows where the models lie in its coordinates
    review(alice, registration, "rejected")
    assert state(alice, t1, t2, again) == [(IDENTITY, "info")] * 3
    assert given(alice, t1).keys() == {"T2"}


# Every scan has a grid of its own but the two T2, because both days were scanned with one protocol
TWO_DAYS = {
    "first T1": ("T1C", {"seed": 1}),
    "first T2": ("T2", {"seed": 2, "affine": OTHER_GRID}),
    "second T1": ("T1", {"seed": 3, "affine": grid(60)}),
    "second T2": ("T2", {"seed": 4, "affine": OTHER_GRID}),
}


def arrive(browser, case: str, files: dict, uploads: list[str]) -> dict[str, str]:
    """Uploads the files as listed ("a, b" is one upload) and returns the series by their names."""
    found = {}
    for names in (group.split(", ") for group in uploads):
        found |= dict(zip(names, upload(browser, case, *(files[name] for name in names)), strict=True))
    return found


@pytest.mark.parametrize(
    "uploads",
    [
        ["first T1, first T2", "second T1, second T2"],
        list(TWO_DAYS),
        [", ".join(TWO_DAYS)],
    ],
    ids=["an upload for each day", "an upload for each file", "one upload"],
)
def test_the_first_day_does_not_follow_the_second(alice, uploads):
    """The T2 of the day of the reference lies right, and a registration of the other day may not move it
    just because it has the same grid."""
    case = alice.case()
    found = arrive(alice, case, TWO_DAYS, uploads)
    reference, *others = (found[name] for name in TWO_DAYS)
    assert alice.get(f"/cases/{case}").json()["reference_series_id"] == reference
    assert state(alice, reference, *others) == [(IDENTITY, None)] + [(IDENTITY, "info")] * 3
    first, second_t1, second_t2 = others
    registration = register(alice, second_t2, reference)
    review(alice, registration, "accepted")
    assert state(alice, reference, second_t2) == [(IDENTITY, None), (SHIFT, None)]
    assert state(alice, first, second_t1) == [(IDENTITY, "info")] * 2
    review(alice, registration, "rejected")
    assert state(alice, reference, *others) == [(IDENTITY, None)] + [(IDENTITY, "info")] * 3


@pytest.mark.parametrize("order", [(0, 1), (1, 0)], ids=["the first one first", "the last one first"])
@pytest.mark.parametrize("uploads", [["T1", "T2", "FLAIR"], ["T1, T2, FLAIR"]], ids=["one each", "one"])
def test_nothing_stays_at_the_place_of_a_rejected_registration(alice, uploads, order):
    case = alice.case()
    [reference] = upload(alice, case, ("T1C", {}))
    names = ("T1", "T2", "FLAIR")
    files = {name: (name, {"seed": n, "affine": OTHER_GRID}) for n, name in enumerate(names, 1)}
    found = arrive(alice, case, files, uploads)
    made = [
        register(alice, found["T1"], reference),
        register(alice, found["T2"], reference, finds=moved(7, 0, 0)),
    ]
    for registration in made:
        review(alice, registration, "accepted")
    assert state(alice, found["T1"], found["T2"]) == [(SHIFT, None), (moved(7, 0, 0).tolist(), None)]
    for n in order:
        review(alice, made[n], "rejected")
    assert state(alice, *found.values()) == [(IDENTITY, "info")] * 3


def test_what_got_its_place_from_a_registration_follows_the_next_one(alice):
    """A file that was added after the registration was placed by its grid, so it depends on it."""
    case = alice.case()
    [reference] = upload(alice, case, ("T1C", {}))
    [t1] = upload(alice, case, ("T1", {"seed": 1, "affine": OTHER_GRID}))
    review(alice, register(alice, t1, reference), "accepted")
    [later] = upload(alice, case, ("T2", {"seed": 2, "affine": OTHER_GRID}))
    assert state(alice, t1, later) == [(SHIFT, None)] * 2
    better = register(alice, t1, reference, finds=moved(7, 0, 0))
    review(alice, better, "accepted")
    assert state(alice, t1, later) == [(moved(7, 0, 0).tolist(), None)] * 2
    review(alice, better, "rejected")
    assert state(alice, t1, later) == [(IDENTITY, "info")] * 2


@pytest.mark.parametrize(
    ("affine", "marked"), [(OTHER_GRID, "info"), (AFFINE, None)], ids=["own grid", "grid of the reference"]
)
def test_a_copy_of_the_case_knows_what_came_together(alice, affine, marked):
    """The uploads themselves stay with the original."""
    case = alice.case()
    [reference] = upload(alice, case, ("T1C", {}))
    t1, _ = upload(alice, case, ("T1", {"seed": 1, "affine": affine}), ("T2", {"seed": 2, "affine": affine}))
    review(alice, register(alice, t1, reference), "accepted")

    copy = alice.post(f"/cases/{case}/duplicate", {"name": "Copy", "case_identifier": "C-2"}, 201).json()
    series = {item["sequence"]: item for item in alice.get(f"/cases/{copy['id']}/series").json()}
    assert all(item["metadata"] == {"echo_time_ms": 3.5} for item in series.values())  # not to be shown
    ids = [series[sequence]["id"] for sequence in ("T1", "T2")]
    assert state(alice, *ids) == [(SHIFT, None)] * 2
    [made] = alice.get(f"/cases/{copy['id']}/registrations").json()
    review(alice, made, "rejected")
    assert state(alice, *ids) == [(IDENTITY, marked)] * 2
    review(alice, register(alice, ids[0], series["T1C"]["id"]), "accepted")
    assert state(alice, *ids) == [(SHIFT, None)] * 2


@pytest.mark.parametrize(("finds", "marked"), [(moved(9, 0, 0), "info"), (moved(0.5, 0.5, 0), None)])
def test_a_scan_that_came_with_one_that_had_to_be_moved_is_marked(alice, finds, marked):
    """The T1 of the second day has the grid of the reference and so counted as aligned with it. That its
    T2 lay elsewhere speaks against it. The small step of a registration that changed nothing does not."""
    case = alice.case()
    [reference] = upload(alice, case, ("T1C", {}))
    t1, t2 = upload(alice, case, ("T1", {"seed": 1}), ("T2", {"seed": 2, "affine": OTHER_GRID}))
    assert state(alice, t1, t2) == [(IDENTITY, None), (IDENTITY, "info")]
    registration = register(alice, t2, reference, finds=finds)
    review(alice, registration, "accepted")
    assert state(alice, reference, t1, t2) == [
        (IDENTITY, None),
        (IDENTITY, marked),
        (finds.tolist(), None),
    ]
    [later] = upload(alice, case, ("FLAIR", {"seed": 3}))  # nobody knows from which of the two days
    assert state(alice, later) == [(IDENTITY, marked)]
    review(alice, registration, "rejected")
    assert state(alice, t1, t2, later) == [(IDENTITY, None), (IDENTITY, "info"), (IDENTITY, None)]


def test_a_correction_after_a_movement_says_nothing_about_the_other_scans(alice):
    """The T2 came with the reference, but the patient had moved. The FLAIR lies where the reference does."""
    case = alice.case()
    reference, t2, flair = upload(
        alice, case, ("T1C", {}), ("T2", {"seed": 1, "affine": OTHER_GRID}), ("FLAIR", {"seed": 2})
    )
    review(alice, register(alice, t2, reference, finds=moved(6, 0, 0)), "accepted")
    assert state(alice, reference, flair) == [(IDENTITY, None)] * 2


def test_a_series_that_an_earlier_version_left_behind_is_marked(alice, given, rt):
    """Cases in which only one series of the follow-up was moved: nothing may claim to know the others."""
    case = alice.case()
    [reference] = upload(alice, case, ("T1C", {}))
    t1, t2 = upload(
        alice,
        case,
        ("T1", {"seed": 1, "affine": OTHER_GRID}),
        ("T2", {"seed": 2, "affine": OTHER_GRID, "description": "later T2"}),
    )
    review(alice, register(alice, t1, reference), "accepted")
    with rt.db.write() as db:
        db.get(Series, t2).to_world = IDENTITY
    assert state(alice, t1, t2) == [(SHIFT, None), (IDENTITY, "info")]
    assert given(alice, t1).keys() == {"0_T1C"} and given(alice, t2) == {}


@pytest.mark.parametrize(
    ("uploads", "moves", "marked"),
    [
        # The upload tells which images belong together where the grid no longer does
        (["reference", "follow-up and T2"], True, None),
        # The patient moved between the images of one examination, and one of them is corrected
        (["reference, follow-up and T2"], False, None),
        # Nobody knows from which of the two days the T2 is
        (["reference", "follow-up", "T2"], False, "info"),
    ],
    ids=["two uploads", "one upload", "three uploads"],
)
def test_a_follow_up_on_the_grid_of_the_reference(alice, given, uploads, moves, marked):
    """As in studies that bring every scan onto one grid: once one of them was moved, the grid alone
    no longer says where the others lie."""
    case = alice.case()
    files = {"reference": ("T1C", {}), "follow-up": ("T1", {"seed": 1}), "T2": ("T2", {"seed": 2})}
    found = {}
    for names in uploads:
        chosen = [name for name in files if name in names]
        found |= dict(zip(chosen, upload(alice, case, *(files[name] for name in chosen)), strict=True))
    reference, follow_up, t2 = found["reference"], found["follow-up"], found["T2"]
    assert alice.get(f"/cases/{case}").json()["reference_series_id"] == reference
    assert state(alice, follow_up, t2) == [(IDENTITY, None)] * 2  # the same grid, and nothing against it

    registration = register(alice, follow_up, reference)
    review(alice, registration, "accepted")
    assert state(alice, reference, follow_up) == [(IDENTITY, None), (SHIFT, None)]
    assert state(alice, t2) == [(SHIFT if moves else IDENTITY, marked)]
    assert len(given(alice, reference)) == (1 if marked else 2)
    [later] = upload(alice, case, ("FLAIR", {"seed": 3}))
    assert state(alice, later) == [(IDENTITY, "info")]

    review(alice, registration, "rejected")
    assert state(alice, reference, follow_up, t2, later) == [(IDENTITY, None)] * 4


def test_two_follow_ups_on_one_grid_keep_apart(alice):
    """Each was registered by itself, so the grid they share says nothing about a third series."""
    case = alice.case()
    [reference] = upload(alice, case, ("T1C", {}))
    days = [
        upload(
            alice,
            case,
            *((name, {"seed": seed + n, "affine": OTHER_GRID}) for n, name in enumerate(("T1", "T2"))),
        )
        for seed in (1, 5)
    ]
    first = register(alice, days[0][0], reference)
    review(alice, first, "accepted")
    assert state(alice, *days[0], *days[1]) == [(SHIFT, None)] * 2 + [(IDENTITY, "info")] * 2
    second = register(alice, days[1][0], reference, finds=moved(7, 0, 0))
    review(alice, second, "accepted")
    there = moved(7, 0, 0).tolist()
    assert state(alice, *days[0], *days[1]) == [(SHIFT, None)] * 2 + [(there, None)] * 2
    [unknown] = upload(alice, case, ("FLAIR", {"seed": 9, "affine": OTHER_GRID}))
    assert state(alice, unknown) == [(IDENTITY, "info")]
    review(alice, first, "rejected")
    assert state(alice, *days[0], *days[1]) == [(IDENTITY, "info")] * 2 + [(there, None)] * 2


def test_a_file_without_a_frame_gets_the_place_of_the_scan_it_came_with(alice):
    """Both are new: the scan has the frame of an examination that was registered, the file its grid."""
    case = alice.case()
    [reference] = upload(alice, case, ("T1C", {"frame": "1.1"}))
    [follow_up] = upload(alice, case, ("T1", {"seed": 1, "frame": "2.2", "affine": OTHER_GRID}))
    review(alice, register(alice, follow_up, reference), "accepted")
    converted, scan = upload(
        alice,
        case,
        ("FLAIR", {"seed": 2, "affine": grid(50)}),
        ("T2", {"seed": 3, "frame": "2.2", "affine": grid(50)}),
    )
    assert state(alice, scan, converted) == [(SHIFT, None)] * 2


# ----------------------------------------------------------------- several registrations of one examination


def follow_up_of_three(browser) -> SimpleNamespace:
    case = browser.case()
    [reference] = upload(browser, case, ("T1C", {"frame": "1.1"}))
    found = upload(
        browser,
        case,
        *(
            (name, {"seed": n, "frame": "2.2", "affine": grid(10 * n)})
            for n, name in enumerate(("T1", "T2", "PD"), 1)
        ),
    )
    return SimpleNamespace(case=case, reference=reference, series=found)


def test_taking_back_the_older_registration_displaces_nothing(alice):
    """The third series followed the second one last, so it stays with it."""
    study = follow_up_of_three(alice)
    t1, t2, pd = study.series
    first = register(alice, t1, study.reference)
    review(alice, first, "accepted")
    assert state(alice, t1, t2, pd) == [(SHIFT, None)] * 3
    review(alice, register(alice, t2, study.reference, finds=moved(1.5, 2, 3)), "accepted")
    there = moved(1.5, 2, 3).tolist()
    assert state(alice, t1, t2, pd) == [(SHIFT, None), (there, None), (there, None)]
    review(alice, first, "rejected")
    # The examination still has a place: that of the series which was registered
    assert state(alice, t1, t2, pd) == [(there, None)] * 3


def test_a_correction_inside_an_examination_is_taken_back_to_it(alice):
    study = follow_up_of_three(alice)
    t1, t2, pd = study.series
    outside = register(alice, t1, study.reference)
    review(alice, outside, "accepted")
    inside = register(alice, t2, t1, finds=moved(0, 0, 0.5))  # the patient moved before the T2
    review(alice, inside, "accepted")
    corrected = moved(1, 2, 3.5).tolist()
    assert state(alice, t1, t2, pd) == [(SHIFT, None), (corrected, None), (SHIFT, None)]
    [later] = upload(alice, study.case, ("SWI", {"seed": 8, "frame": "2.2", "affine": grid(70)}))
    assert state(alice, later) == [(SHIFT, None)]  # like the others, not like the one that was corrected
    review(alice, inside, "rejected")
    assert state(alice, t1, t2, pd) == [(SHIFT, None)] * 3
    review(alice, outside, "rejected")
    assert state(alice, t1, t2, pd, later) == [(IDENTITY, "warning")] * 4


# --------------------------------------------------------------- the copy that a deformation makes


@pytest.fixture
def deformed(alice):
    """A FLAIR of another day that was deformed onto the reference. Nobody has reviewed the result."""
    case = alice.case()
    [reference] = upload(alice, case, ("T1C", {"description": "reference", "frame": "1.1"}))
    [flair] = upload(alice, case, ("FLAIR", {"seed": 1, "frame": "2.2", "affine": OTHER_GRID}))
    registration = register(alice, flair, reference, "deformable")
    assert registration["status"] == "unreviewed"
    copy = registration["resampled_series_id"]
    return SimpleNamespace(case=case, reference=reference, flair=flair, registration=registration, copy=copy)


def test_an_unreviewed_deformed_copy_is_only_there_to_be_looked_at(alice, given, deformed):
    shown = series_of(alice, deformed.copy)
    assert shown["to_world"] == IDENTITY and np.allclose(shown["affine"], AFFINE)
    alice.get(f"/series/{deformed.copy}/volume")
    [marked] = [item for item in shown["warnings"] if item["code"] == "unregistered"]
    assert marked["severity"] == "info" and "not been accepted" in marked["message"]
    assert "frame of reference" not in marked["message"]

    # Not for automatic segmentation, neither beside another series nor by itself
    assert given(alice, deformed.reference) == {} and given(alice, deformed.copy) == {}
    auto = {"series_id": deformed.copy, "structures": ["tumor"]}
    blank = {"series_id": deformed.copy, "structure": "tumor", "name": "Tumor"}
    for path, body in (("segmentations/auto", auto), ("segmentations", blank)):
        refusal = alice.post(f"/cases/{deformed.case}/{path}", body, 409).json()
        assert refusal["code"] == "registration_unreviewed" and "accept" in refusal["detail"]
    assert alice.get(f"/cases/{deformed.case}/segmentations").json() == []
    # Not for the coordinates of the case, nor for the place of another series
    refusal = alice.patch(f"/cases/{deformed.case}", {"reference_series_id": deformed.copy}, 409).json()
    assert refusal["code"] == "registration_unreviewed"
    for moving, fixed in ((deformed.flair, deformed.copy), (deformed.copy, deformed.reference)):
        for mode in ("rigid", "affine", "deformable"):
            body = {"fixed_series_id": fixed, "mode": mode}
            refusal = alice.post(f"/series/{moving}/register", body, 409).json()
            assert refusal["code"] == "registration_unreviewed" and "accept" in refusal["detail"]

    review(alice, deformed.registration, "accepted")
    assert note(alice, deformed.copy) is None
    assert np.allclose(given(alice, deformed.reference)["Deformed"], AFFINE)
    alice.segmentation(deformed.case, deformed.copy)
    alice.job(alice.post(f"/cases/{deformed.case}/segmentations/auto", auto, 202).json())
    alice.patch(f"/cases/{deformed.case}", {"reference_series_id": deformed.copy})


def test_a_registration_of_a_copy_is_not_accepted_before_that_of_its_images(alice, deformed, rt):
    """An earlier version let people register a copy that nobody had accepted."""
    review(alice, deformed.registration, "accepted")
    [other] = upload(alice, deformed.case, ("T2", {"seed": 5, "frame": "3.3", "affine": grid(50)}))
    waiting = [
        register(alice, deformed.copy, deformed.reference),
        register(alice, other, deformed.copy),
        register(alice, other, deformed.copy, "deformable"),
    ]
    with rt.db.write() as db:
        db.get(Registration, deformed.registration["id"]).status = "unreviewed"
    before = state(alice, deformed.copy, other)
    for registration in waiting:
        assert review(alice, registration, "accepted", 409)["code"] == "registration_unreviewed"
    assert state(alice, deformed.copy, other) == before
    review(alice, deformed.registration, "accepted")
    review(alice, waiting[0], "accepted")
    assert state(alice, deformed.copy) == [(SHIFT, None)]
    review(alice, waiting[0], "rejected")
    assert state(alice, deformed.copy) == [(IDENTITY, None)]  # back on the images it was fitted to


@pytest.mark.parametrize(
    ("cause", "told"),
    [
        ("the original was deleted", "deleted before it had been accepted"),
        ("it failed", "failed the automatic"),
    ],
)
def test_a_copy_that_can_never_be_accepted_says_so(alice, given, deformed, rt, cause, told):
    """ "Accept the registration first" would send the person to a registration that is not there."""
    if cause == "it failed":  # stored by an earlier version; such results have no images any more
        with rt.db.write() as db:
            db.get(Registration, deformed.registration["id"]).quality = "failed"
    else:
        alice.delete(f"/series/{deformed.flair}")
    copy = alice.post(f"/cases/{deformed.case}/duplicate", {}, 201).json()["id"]
    [twin] = [
        item for item in alice.get(f"/cases/{copy}/series").json() if item["source_format"] == "derived"
    ]
    for case, series in ((deformed.case, deformed.copy), (copy, twin["id"])):
        [message] = [
            item["message"] for item in series_of(alice, series)["warnings"] if item["code"] == "unregistered"
        ]
        assert "accept or reject" not in message and "not used for segmentation" in message
        reference = alice.get(f"/cases/{case}").json()["reference_series_id"]
        blank = {"series_id": series, "structure": "tumor", "name": "Tumor"}
        body = {"fixed_series_id": reference, "mode": "rigid"}
        refusals = [
            alice.post(f"/cases/{case}/segmentations", blank, 409).json(),
            alice.post(f"/series/{series}/register", body, 409).json(),
            alice.patch(f"/cases/{case}", {"reference_series_id": series}, 409).json(),
        ]
        reasons = {item["detail"] for item in refusals}
        offers = alice.get(f"/series/{series}/segmentation-capabilities").json()
        assert {item["code"] for item in refusals} == {"registration_unreviewed"}
        assert len(reasons) == 1 and reasons == {item["reason"] for item in offers}
        [reason] = reasons
        assert told in reason and "accept the registration" not in reason
        assert given(alice, reference) == {}


def test_an_imported_mask_is_not_laid_onto_an_unreviewed_deformed_copy(alice, deformed, monkeypatch):
    """The copy has the grid of the reference, so a mask would fit it as well."""
    offered = []

    def ingest(files, options, references, workdir, progress):
        offered.append(len(references))
        return fake_imaging.ingest_files(files, options, references, workdir, progress)

    monkeypatch.setitem(engine.overrides, "imaging.ingest:ingest_files", ingest)
    alice.upload(deformed.case, {"tumor.npz": mask_file()})
    review(alice, deformed.registration, "accepted")
    alice.upload(deformed.case, {"edema.npz": mask_file(structure="edema")})
    assert offered == [2, 3]


def test_what_only_an_unreviewed_copy_would_make_possible_is_told(alice, deformed, monkeypatch):
    """A person who misses a structure learns that accepting the registration would help."""

    def possible(others) -> bool:
        return any(other.sequence == "FLAIR" for other in others)

    def capabilities(header, others):
        by_hand = Capability("tumor", "Tumor", "Lesion", False, "manual", None, "Draw it by hand.", ["FLAIR"])
        model = Capability("tumor", "Tumor", "Lesion", True, "ai_model", "automated", "Found by a model.")
        veins = Capability("veins", "Veins", "Vessels", False, "manual", None, "Draw them by hand.")
        return [model if possible(others) else by_hand, veins]

    def segment(volume, structures, progress, companions, workdir):
        assert not possible([companion.header for companion in companions])
        return SegmentationOutcome([], [("tumor", "Draw it by hand."), ("veins", "Draw them by hand.")])

    monkeypatch.setitem(engine.overrides, "segmentation.auto:capabilities", capabilities)
    monkeypatch.setitem(engine.overrides, "segmentation.auto:segment", segment)

    def answers(series: str) -> dict[str, dict]:
        listed = alice.get(f"/series/{series}/segmentation-capabilities").json()
        return {item["structure"]: item for item in listed}

    waiting = "The deformed images it needs can be used once their registration is accepted."
    found = answers(deformed.reference)
    assert not found["tumor"]["supported"] and found["tumor"]["requires"] == ["FLAIR"]
    assert found["tumor"]["reason"] == f"Draw it by hand. {waiting}"
    assert found["veins"]["reason"] == "Draw them by hand."
    body = {"series_id": deformed.reference, "structures": ["tumor", "veins"]}
    job = alice.job(alice.post(f"/cases/{deformed.case}/segmentations/auto", body, 202).json())
    assert job["result"]["skipped"] == [
        {"structure": "tumor", "reason": f"Draw it by hand. {waiting}"},
        {"structure": "veins", "reason": "Draw them by hand."},
    ]
    # Nothing can be segmented on the copy itself, and the reason is the one that a request would get
    for item in answers(deformed.copy).values():
        assert not item["supported"] and (item["kind"], item["requires"]) == ("manual", [])
        assert "accept the registration first" in item["reason"]

    review(alice, deformed.registration, "accepted")
    assert answers(deformed.reference)["tumor"]["supported"]
    assert answers(deformed.copy)["veins"]["reason"] == "Draw them by hand."


def test_the_copy_of_a_deformation_that_failed_is_not_aligned(alice, given, deformed, rt):
    """Copies that were stored before failed results were dropped."""
    with rt.db.write() as db:
        db.get(Registration, deformed.registration["id"]).quality = "failed"
    assert note(alice, deformed.copy) == "info" and given(alice, deformed.reference) == {}


def test_a_deformed_copy_stays_on_the_images_it_was_fitted_to(alice, deformed):
    """Reviewed or not, it moves with the fixed series, or nobody could compare the two."""
    [t1, t2] = upload(
        alice,
        deformed.case,
        ("T1", {"seed": 5, "frame": "3.3", "affine": grid(50)}),
        ("T2", {"seed": 6, "frame": "3.3", "affine": grid(60)}),
    )
    copy = register(alice, deformed.flair, t2, "deformable")["resampled_series_id"]
    registration = register(alice, t1, deformed.reference)
    review(alice, registration, "accepted")
    assert [place(alice, item) for item in (t1, t2, copy)] == [SHIFT] * 3
    assert note(alice, t2) is None and note(alice, copy) == "info"
    review(alice, registration, "rejected")
    assert [place(alice, item) for item in (t1, t2, copy)] == [IDENTITY] * 3


def test_a_deformed_copy_does_not_become_the_reference_by_itself(alice, deformed):
    """Neither when the reference is deleted, nor when its own original is."""
    alice.delete(f"/series/{deformed.reference}")
    assert alice.get(f"/cases/{deformed.case}").json()["reference_series_id"] == deformed.flair
    assert note(alice, deformed.copy) == "info"
    alice.delete(f"/series/{deformed.flair}")
    assert alice.get(f"/cases/{deformed.case}").json()["reference_series_id"] is None
    assert note(alice, deformed.copy) == "info"  # its registration is gone, so nobody can accept it any more
    [new] = upload(alice, deformed.case, ("T1", {"seed": 7}))
    assert alice.get(f"/cases/{deformed.case}").json()["reference_series_id"] == new
    assert note(alice, deformed.copy) == "info"


# -------------------------------------------------- one examination, uploaded with and without its identity


@pytest.mark.parametrize("first", [True, False], ids=["first with", "first without"])
def test_a_replaced_frame_cannot_be_compared_with_an_original_one(alice, first):
    """De-identification replaces the UID. Both can be from one scan, or from two days with one protocol, so
    nothing is claimed: neither that they are aligned, nor that the frames differ."""
    case = alice.case()

    def one(sequence: str, *, deidentify: bool, **options) -> str:
        done = alice.upload(case, {"a.npz": image_file(sequence, **options)}, deidentify=deidentify)
        return done["result"]["series_ids"][0]

    reference = one("T1C", deidentify=first, frame="2.25.77")
    same_grid = one("T2", deidentify=not first, seed=1, frame="1.2.840.99.1")
    own_grid = one("FLAIR", deidentify=not first, seed=2, frame="1.2.840.99.1", affine=OTHER_GRID)
    assert [note(alice, item) for item in (reference, same_grid, own_grid)] == [None, "info", "info"]
    # Which of the two a file without a frame belongs to cannot be told either
    unnamed = one("PD", deidentify=first, seed=3)
    assert note(alice, unnamed) == "info"
    for kind, other_grid in (("SWI", AFFINE), ("MRA", grid(90))):
        truly_other = one(kind, deidentify=first, seed=4, frame="2.25.88", affine=other_grid)
        assert note(alice, truly_other) == "warning"


# ------------------------------------------------------------------------------ versions of a mask


def test_every_version_is_measured_in_the_coordinates_of_the_case(alice):
    """An affine registration made the series larger than the scan is."""
    case = alice.case()
    [fixed] = upload(alice, case, ("T1C", {"frame": "1.1"}))
    [moving] = upload(alice, case, ("FLAIR", {"seed": 1, "frame": "2.2", "affine": OTHER_GRID}))
    first = alice.draw(alice.segmentation(case, moving), box()).json()
    alice.draw(first, box(stop=(6, 5, 5)))
    address = f"/segmentations/{first['id']}"

    def volumes() -> list[float]:
        listed = alice.get(f"{address}/versions").json()
        assert listed[0]["volume_ml"] == alice.get(address).json()["volume_ml"]
        return [item["volume_ml"] for item in listed]

    in_scan = volumes()
    assert in_scan[0] > in_scan[1] > in_scan[2] == 0
    registration = register(alice, moving, fixed, "affine", finds=np.diag([1.04, 1.04, 1.04, 1.0]))
    review(alice, registration, "accepted")
    assert volumes() == pytest.approx([1.04**3 * value for value in in_scan])
    alice.post(f"{address}/revert", {"version": 2}, 200)
    assert volumes() == pytest.approx([1.04**3 * in_scan[n] for n in (1, 0, 1, 2)])
    review(alice, registration, "rejected")
    assert volumes() == pytest.approx([in_scan[n] for n in (1, 0, 1, 2)])


def test_a_mask_that_is_sent_once_more_is_not_refused(alice, bob):
    """The answer to a save can get lost. The client then sends the same mask with the old version."""
    case = alice.case()
    segmentation = alice.segmentation(case, alice.series(case)["id"])
    alice.share(case, bob, "edit")
    saved = alice.draw(segmentation, box()).json()
    assert saved["version"] == 2
    assert alice.draw(segmentation, box()).json() == saved
    assert len(alice.get(f"/segmentations/{segmentation['id']}/versions").json()) == 2
    # Other voxels are refused as before, and so is the same mask once somebody has changed it again
    assert alice.draw(segmentation, box(stop=(6, 5, 5)), 409).json()["current_version"] == 2
    bob.draw(saved, box(stop=(7, 6, 5)))
    assert alice.draw(segmentation, box(), 409).json()["current_version"] == 3


@pytest.fixture
def estimate(alice) -> dict:
    """A structure from an average anatomy, which no image showed."""

    def segment(volume, structures, progress, companions=(), workdir=None) -> SegmentationOutcome:
        algorithm = {"name": "Average head", "version": "1", "kind": "atlas", "params": {}}
        return SegmentationOutcome([Mask(box(), "Dura", "dura", "estimated", algorithm, None, [])], [])

    engine.overrides["segmentation.auto:segment"] = segment
    case = alice.case()
    body = {"series_id": alice.series(case, "T1C")["id"], "structures": ["dura"], "build_meshes": False}
    job = alice.job(alice.post(f"/cases/{case}/segmentations/auto", body, 202).json())
    return alice.get(f"/segmentations/{job['result']['segmentation_ids'][0]}").json()


def test_an_estimate_that_was_drawn_anew_elsewhere_is_no_longer_one(alice, estimate):
    """Only while a voxel of it is left does the mask rest on an average anatomy."""
    elsewhere = empty_mask()
    elsewhere[:, :, 5] = 1
    assert not (elsewhere & box()).any()
    mixed = elsewhere | box(stop=(3, 3, 3))
    state = estimate
    for mask, method in ((empty_mask(), "edited"), (elsewhere, "edited"), (mixed, "estimated")):
        state = alice.draw(state, mask).json()
        assert state["method"] == method and state["edited_fraction"] == pytest.approx(
            (mask != box()).sum() / (mask | box()).sum()
        )
    state = alice.draw(state, elsewhere).json()
    assert (state["method"], state["edited_fraction"]) == ("edited", 1.0)
    listed = alice.get(f"/segmentations/{estimate['id']}/versions").json()
    assert [item["method"] for item in listed] == ["edited", "estimated", "edited", "edited", "estimated"]


def test_a_review_is_for_the_structure_that_was_seen(alice, bob):
    """Another structure makes no new version, so the version alone does not tell that it was changed."""
    case = alice.case()
    seen = alice.draw(alice.segmentation(case, alice.series(case)["id"]), box()).json()
    alice.share(case, bob, "edit")
    address = f"/segmentations/{seen['id']}"
    alice.patch(address, {"structure": "edema"})
    review_of = {"review_status": "approved", "reviewed_version": seen["version"]}
    refusal = bob.patch(address, review_of | {"reviewed_structure": seen["structure"]}, 409).json()
    assert refusal["code"] == "version_conflict" and refusal["current_version"] == seen["version"]
    now = alice.get(address).json()
    assert (now["structure"], now["review_status"], now["reviewed_by"]) == ("edema", "unreviewed", None)
    assert "segmentation.approved" not in alice.audit(case)
    done = bob.patch(address, review_of | {"reviewed_structure": "edema"}).json()
    assert done["review_status"] == "approved" and done["reviewed_by"]["id"] == bob.user["id"]
    # Clients that do not say what they saw are heard as before, and null is the same as nothing
    bob.patch(address, {"review_status": "rejected", "reviewed_structure": None})
    bob.patch(address, {"review_status": "unreviewed"})


# ------------------------------------------------------------------------------- installed AI models


@pytest.fixture
def model(tmp_path, monkeypatch) -> dict:
    """An installed model that marks what is bright in both of its images. The real library runs it."""
    folder = tmp_path / "models" / "pair"
    folder.mkdir(mode=0o755, parents=True)
    (folder / "run.py").write_text(
        "import sys, nibabel as nib, numpy as np\n"
        "first, second = (nib.load(path) for path in sys.argv[1:3])\n"
        "both = (np.asarray(first.dataobj) > 500) & (np.asarray(second.dataobj) > 500)\n"
        "nib.save(nib.Nifti1Image(both.astype(np.uint8), first.affine), sys.argv[3])\n"
    )
    about = {
        "id": "pair",
        "name": "Pair",
        "version": "1.0",
        "format": "command",
        "license": "Test",
        "intended_use": "Test",
        "source": "https://models.example.org/pair",
        "inputs": [{"sequences": ["T1C"]}, {"sequences": ["FLAIR"]}],
        "outputs": [{"structure": "tumor", "labels": [1]}],
        "min_extent_mm": 1,
        "command": ["{python}", "{model}/run.py", "{input_0}", "{input_1}", "{output}"],
    }
    (folder / "neuroptra-model.json").write_text(json.dumps(about))
    monkeypatch.setenv("NEUROPTRA_MODELS_DIR", str(folder.parent))
    for name in ("capabilities", "segment", "model_registry"):
        del engine.overrides[f"segmentation.auto:{name}"]
    return about


def test_the_origin_of_a_model_is_shown(alice, model):
    [shown] = alice.get("/system/capabilities").json()["models"]
    assert shown["available"] and shown["source"] == model["source"]


@pytest.mark.parametrize("together", [False, True], ids=["an upload each", "one upload"])
def test_a_result_tells_which_of_two_series_of_one_name_was_read(alice, model, together):
    """Same sequence, name and size: only the place in the list and the time of the import tell a person which
    is which, and if both came with one upload, only the place."""
    case = alice.case()
    [first] = upload(alice, case, ("T1C", {"description": "T1"}))
    files = [("FLAIR", {"seed": seed, "description": "FLAIR"}) for seed in (1, 2)]
    images, imported = {}, {}
    for part in [files] if together else [[file] for file in files]:
        for flair, (_, options) in zip(upload(alice, case, *part), part, strict=True):
            random = np.random.default_rng(options["seed"])
            images[flair] = random.integers(0, 1000, DIMS, dtype=np.int16)
            imported[flair] = datetime.fromisoformat(series_of(alice, flair)["created_at"])
        clock.shift(timedelta(minutes=5))
    [one, other] = images
    body = {"series_id": first, "structures": ["tumor"], "build_meshes": False}
    alice.job(alice.post(f"/cases/{case}/segmentations/auto", body, 202).json())
    [found] = alice.get(f"/cases/{case}/segmentations").json()

    described = found["algorithm"]["params"]["inputs"]
    [read] = {one, other} & {item["series_id"] for item in described}
    assert [item["series_id"] for item in described] == [first, read]
    mask = np.frombuffer(alice.get(f"/segmentations/{found['id']}/mask").content, np.uint8)
    marked = mask.reshape(DIMS, order="F") > 0
    assert (images[read][marked] > 500).all() and not (images[(one, other)[read == one]][marked] > 500).all()

    [text] = [item for item in found["limitations"] if "another series" in item]
    listed = [item["id"] for item in alice.get(f"/cases/{case}/series").json()]
    assert text == (
        "The model also read another series of this case: FLAIR “FLAIR”, 2 × 2 × 3 mm. The case has 2 FLAIR "
        f"series that fit. This one was number {listed.index(read) + 1} in the list of series, imported on "
        f"{day(imported[read])}, {imported[read]:%H:%M} UTC. Check that this one is from the examination you "
        "mean."
    )
    assert together or f"{imported[one]:%H:%M}" != f"{imported[other]:%H:%M}"
    # What is only said for this purpose is stored nowhere else
    assert not {"series_id", "whereabouts"} & series_of(alice, read)["metadata"].keys()


def test_the_offer_for_a_ct_with_contrast_agent_says_what_becomes_of_its_vessels(alice):
    del engine.overrides["segmentation.auto:capabilities"]
    size = {"dims": (40, 50, 45), "affine": np.diag([5.0, 5.0, 5.0, 1.0]), "unit": "HU"}
    given = {"metadata": {"contrast_agent": True}}

    def bone(series_id: str) -> set[str]:
        listed = alice.get(f"/series/{series_id}/segmentation-capabilities").json()
        offers = {item["structure"]: item for item in listed}
        assert offers["skull"]["supported"] and offers["skull_base"]["supported"]
        return {offers[key]["reason"] for key in ("skull", "skull_base")}

    plain, marked = upload(alice, alice.case(), ("CT", size), ("CT", size | given | {"seed": 1}))
    assert not any("contrast agent" in reason for reason in bone(plain))
    told = "Vessels with contrast agent next to the bone count as bone."
    assert all(told in reason for reason in bone(marked))
    alice.patch(f"/series/{plain}", {"sequence": "CTA"})
    assert all(told in reason for reason in bone(plain))


# ----------------------------------------------------------------------------- files that come back


def download(answer) -> dict[str, bytes]:
    name = re.search(r"filename\*=UTF-8''([^;]+)", answer.headers["content-disposition"])[1]
    return {unquote(name): answer.content}


@pytest.mark.real_library
@pytest.mark.parametrize(("identifier", "deidentify"), [("L3", True), ("Brain 07", False), ("GBM-03", False)])
def test_what_was_exported_is_recognized_when_it_is_imported(alice, identifier, deidentify):
    """The name of a file begins with the identifier of its case, which can look like a structure, and the
    name of a mask can look like an identifier with a structure: "Metastasis 1 Cerebellum"."""
    affine = np.diag([4.0, 4.0, 4.0, 1.0])
    affine[:3, 3] = -78
    x, y, z = 4.0 * np.indices((40, 40, 40)) - 78

    def ball(radius: float, right: float = 0, front: float = 0) -> np.ndarray:
        return np.sqrt((x - right) ** 2 + (y - front) ** 2 + z**2) < radius

    head = np.where(ball(74), 300 + 60 * np.sin(x / 9) + 40 * np.cos(y / 7), 0).astype(np.int16)
    images = {"T1.nii": nib.Nifti1Image(head, affine).to_bytes()}
    masks = {
        **{"Left frontal lobe": "frontal_lobe_left", "Veins": "veins", "Motor hand area": "custom"},
        **{"Metastasis 1 Cerebellum": "tumor", "Edema 2 Brain": "edema", "Electrode 3 Skull": "custom"},
    }

    first = alice.case(case_identifier=identifier, contains_phi=True)
    [series] = alice.upload(first, images)["result"]["series_ids"]
    drawn = []
    for number, (name, structure) in enumerate(masks.items()):
        blank = alice.segmentation(first, series, name=name, structure=structure)
        shape = ball(14, 40 * (number % 3) - 40, 40 * (number // 3) - 20)
        drawn.append(alice.draw(blank, shape.astype(np.uint8)).json()["id"])
        alice.job(alice.post(f"/segmentations/{drawn[-1]}/mesh", {}, 202).json())
    built = [
        {"mesh_version_id": item["current_version"]["id"]}
        for item in alice.get(f"/cases/{first}/meshes").json()
    ]

    def exported(kind: str, **wanted) -> dict[str, bytes]:
        return download(alice.post(f"/cases/{first}/exports/{kind}", wanted, 200))

    single = {}
    for mask, model in zip(drawn, built, strict=True):
        single |= exported("segmentations", segmentation_ids=[mask], format="nifti")
        single |= exported("models", items=[model], format="stl")
    assert {f"{identifier} Left_frontal_lobe.nii.gz", f"{identifier} Veins.stl"} < single.keys()
    joined = exported("segmentations", segmentation_ids=drawn, format="nrrd", combined=True)
    joined |= exported("models", items=built, format="glb")
    surfaces = exported("models", items=built, format="obj")

    for files, kinds in (
        (single, ("segmentations", "meshes")),
        (joined, ("segmentations", "meshes")),
        (surfaces, ("meshes",)),
    ):
        second = alice.case(case_identifier="C-2", contains_phi=True)
        alice.upload(second, images | files, deidentify=deidentify)
        for kind in kinds:
            listed = alice.get(f"/cases/{second}/{kind}").json()
            found = sorted(item["structure"] for item in listed)
            assert found == sorted(masks.values()), (kind, [item["name"] for item in listed])


@pytest.mark.real_library
@pytest.mark.parametrize("deidentify", [True, False])
def test_what_a_plan_has_cut_from_a_model_is_recognized_when_it_is_imported(alice, deidentify):
    """The workstation names a piece after its model and gives it the same structure."""
    case = alice.case(case_identifier="L3", contains_phi=True)
    whole = alice.mesh(case, name="Scalp and skin", structure="scalp")
    made = {"origin": "simulation", "plan_id": alice.plan(case)["id"], "parent_mesh_id": whole["id"]}
    pieces = {
        **{"Scalp and skin flap": "scalp", "Dural flap 2": "dura", "Brain (part)": "brain"},
        **{"Left frontal lobe, part 2": "frontal_lobe_left", "L4 vertebra, fragments": "vertebra_l4"},
        "Bone flap": "bone_flap",
    }
    items = [
        {"mesh_version_id": alice.mesh(case, name=name, structure=key, **made)["current_version"]["id"]}
        for name, key in pieces.items()
    ]
    single = {}
    for item in items:
        single |= download(
            alice.post(f"/cases/{case}/exports/models", {"items": [item], "format": "stl"}, 200)
        )
    assert "L3 Left_frontal_lobe_part_2_simulated_v1.stl" in single
    joined = download(alice.post(f"/cases/{case}/exports/models", {"items": items, "format": "glb"}, 200))
    for files in (single, joined):
        other = alice.case(case_identifier="C-2", contains_phi=True)
        alice.upload(other, files, deidentify=deidentify)
        listed = alice.get(f"/cases/{other}/meshes").json()
        expected = [*(set(pieces.values()) - {"bone_flap"}), "custom"]  # that one is not in the catalogue
        assert sorted(item["structure"] for item in listed) == sorted(expected)
        assert all("simulated" in item["name"] for item in listed)


# ------------------------------------------------------------------------------- the storage limit


def files_of(rt) -> set[str]:
    """The stored files. Never one without its row or the other way round."""
    files = {key.rpartition("/")[2] for key, _ in rt.store.list("cases")}
    with rt.db.read() as db:
        assert files == set(db.scalars(select(Blob.id)))
    return files


def test_masks_and_deformed_images_need_room(rt, alice, bob, monkeypatch):
    case = alice.case()
    [reference] = upload(alice, case, ("T1C", {"frame": "1.1"}))
    [other] = upload(alice, case, ("FLAIR", {"seed": 1, "frame": "2.2", "affine": OTHER_GRID}))
    saved = alice.draw(alice.segmentation(case, reference), box()).json()
    address = f"/segmentations/{saved['id']}"
    alice.share(case, bob, "edit")
    used, before = alice.get("/account/storage").json()["used_bytes"], files_of(rt)
    auto = {"series_id": reference, "structures": ["tumor"]}
    ran = []

    def watched(name: str):
        def run(*args):
            ran.append(name)
            return getattr(fake_imaging, name)(*args)

        return run

    engine.overrides["segmentation.auto:segment"] = watched("segment")
    engine.overrides["imaging.registration:register"] = watched("register")

    def start(mode: str, status: str) -> dict:
        body = {"fixed_series_id": reference, "mode": mode}
        return alice.job(alice.post(f"/series/{other}/register", body, 202).json(), status)

    for room, expected in ((0, ["segment", "register"]), (-1, [])):  # full by the result, or from the start
        ran.clear()
        monkeypatch.setattr(Settings, "storage_quota_bytes", property(lambda _, size=used + room: size))
        for person in (alice, bob):  # the files count for the owner of the case, whoever adds them
            blank = {"series_id": reference, "structure": "tumor", "name": "Second"}
            refusals = [
                person.post(f"/cases/{case}/segmentations", blank, 413).json(),
                person.draw(saved, box(stop=(7, 6, 5)), 413).json(),
                person.post(f"{address}/duplicate", status=413).json(),
            ]
            assert {item["code"] for item in refusals} == {"quota_exceeded"}
        jobs = [
            alice.job(alice.post(f"/cases/{case}/segmentations/auto", auto, 202).json(), "failed"),
            start("deformable", "failed"),
        ]
        assert ran == expected
        assert all("storage of the owner of this case is full" in job["error"] for job in jobs)
        assert files_of(rt) == before and alice.get(address).json() == saved
        assert len(alice.get(f"/cases/{case}/segmentations").json()) == 1
        assert len(alice.get(f"/cases/{case}/series").json()) == 2
    # What stores no file still works
    start("rigid", "done")
    assert alice.draw(saved, box()).json() == saved
    assert alice.post(f"{address}/revert", {"version": 1}, 200).json()["version"] == 3
    assert files_of(rt) == before
