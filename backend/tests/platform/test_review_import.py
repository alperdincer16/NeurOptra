"""Defects that a review found in the import: which series may define the case world, and which
names remain of an upload whose files were to be de-identified."""

from __future__ import annotations

import json

import numpy as np
import pytest
from fake_imaging import AFFINE, image_file
from sqlalchemy import select
from support import plan_with

from neuroptra import engine
from neuroptra.jobs.handlers.ingest import without_names
from neuroptra.models import Job, UploadFile

OTHER_GRID = AFFINE + np.array([[0, 0, 0, 30.0], [0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0]])
SHIFT = [[1, 0, 0, 1], [0, 1, 0, 2], [0, 0, 1, 3], [0, 0, 0, 1]]  # what the fake registration finds


def _warnings(browser, series_id: str) -> dict[str, str]:
    """Code and severity of what a series is listed with."""
    found = browser.get(f"/series/{series_id}").json()["warnings"]
    return {warning["code"]: warning["severity"] for warning in found}


# ------------------------------------------------------------------ the reference series


@pytest.fixture
def two_examinations(alice):
    """The reference series, and a CT of another day that was never registered to it."""
    case = alice.case()
    mr = alice.series(case, "T1C", frame="1.1")["id"]
    ct = alice.series(case, "CT", seed=1, frame="2.2", affine=OTHER_GRID)["id"]
    assert alice.get(f"/cases/{case}").json()["reference_series_id"] == mr
    assert _warnings(alice, ct)["unregistered"] == "warning"
    return case, mr, ct


@pytest.mark.parametrize("positioned", ["model", "plan"])
def test_a_series_of_unknown_place_does_not_become_the_reference_under_models(
    alice, two_examinations, positioned
):
    case, mr, ct = two_examinations
    if positioned == "model":
        alice.mesh(case)
    else:
        path = {"name": "Entry", "points": [[0, 0, 0], [10, 0, 0]]}
        alice.plan(case, plan_with({"id": "a", "trajectories": [path]}))
    refusal = alice.patch(f"/cases/{case}", {"reference_series_id": ct}, 409).json()
    assert refusal["code"] == "reference_in_use"
    assert alice.get(f"/cases/{case}").json()["reference_series_id"] == mr


def test_a_series_of_unknown_place_may_become_the_reference_of_an_empty_case(alice, two_examinations):
    case, mr, ct = two_examinations
    alice.plan(case)  # one that was only begun has nothing that it would displace
    alice.patch(f"/cases/{case}", {"reference_series_id": ct})
    assert alice.get(f"/cases/{case}").json()["reference_series_id"] == ct
    assert "unregistered" not in _warnings(alice, ct) and "unregistered" in _warnings(alice, mr)


def test_deleting_the_reference_does_not_put_a_series_of_unknown_place_under_models(alice, two_examinations):
    case, mr, ct = two_examinations
    alice.mesh(case)
    refusal = alice.delete(f"/series/{mr}", 409).json()
    assert refusal["code"] == "reference_in_use"
    state = alice.get(f"/cases/{case}").json()
    assert state["reference_series_id"] == mr and state["counts"]["series"] == 2

    # A series of the same examination lies where the reference lay, so the models stay right under it,
    # although the CT would be the better reference by its kind
    t2 = alice.series(case, "T2", seed=2, frame="1.1")["id"]
    alice.delete(f"/series/{mr}")
    assert alice.get(f"/cases/{case}").json()["reference_series_id"] == t2
    assert _warnings(alice, ct)["unregistered"] == "warning"


def test_without_models_the_other_examination_takes_over_when_the_reference_is_deleted(
    alice, two_examinations
):
    case, mr, ct = two_examinations
    alice.delete(f"/series/{mr}")
    assert alice.get(f"/cases/{case}").json()["reference_series_id"] == ct


# ------------------------------------------------------------ the same grid on another day


def _register(browser, moving: str, fixed: str) -> None:
    """Registers a series to another one and accepts what the fake library finds, a shift by ``SHIFT``."""
    job = browser.post(f"/series/{moving}/register", {"fixed_series_id": fixed, "mode": "rigid"}, 202).json()
    created = browser.job(job)["result"]["registration_id"]
    browser.patch(f"/registrations/{created}", {"status": "accepted"})


def test_scans_that_name_different_frames_are_not_aligned_by_their_grid(alice):
    case = alice.case()
    first = alice.series(case, "T1C", frame="1.1")["id"]
    converted = alice.series(case, "T2", seed=2)["id"]  # names no frame, like a file made from the first
    assert "unregistered" not in _warnings(alice, converted)
    follow_up = alice.series(case, "T1", seed=1, frame="2.2")["id"]  # the same protocol on another day
    assert alice.get(f"/cases/{case}").json()["reference_series_id"] == first
    assert _warnings(alice, follow_up).get("unregistered") == "warning"
    # The grid no longer tells which of the two scans the file was made from, and it is no bridge
    assert _warnings(alice, converted).get("unregistered") == "info"

    # So a model keeps the world of the first scan
    alice.mesh(case)
    for other in (follow_up, converted):
        refusal = alice.patch(f"/cases/{case}", {"reference_series_id": other}, 409).json()
        assert refusal["code"] == "reference_in_use"

    # Registered, the follow-up has a place, and what is added of its examination later lies there too
    _register(alice, follow_up, first)
    assert "unregistered" not in _warnings(alice, follow_up)
    later = alice.series(case, "FLAIR", seed=3, frame="2.2")
    assert later["to_world"] == SHIFT and not [w for w in later["warnings"] if w["code"] == "unregistered"]


# ------------------------------------------------- what remains of the names of uploaded files

FOLDER = "MUSTERMANN_MAX_19620512"  # as on the disc of a hospital
UNREADABLE = "This is not an image."


def _named() -> dict[str, bytes]:
    return {
        f"{FOLDER}/T1.npz": image_file(),
        f"{FOLDER}/Befund Mustermann.pdf": b"x",
        f"{FOLDER}/Mustermann_Max_tumor.vtk": b"x",
        f"{FOLDER}/Mustermann_Max_edema.vtk": b"x",
    }


def _kept(rt) -> str:
    """Everything the database holds of uploads and of what their imports reported."""
    with rt.db.read() as db:
        return json.dumps([*db.scalars(select(UploadFile.name)), *db.scalars(select(Job.result))])


def _names(text: str) -> list[str]:
    return [word for word in ("mustermann", "max_", "19620512") if word in text.lower()]


def test_a_de_identified_upload_leaves_no_names_of_files(alice, rt):
    case = alice.case()
    upload = alice.start_upload(case, _named())
    path = f"/uploads/{upload['id']}"
    assert FOLDER in alice.get(path).text  # as long as the files are still to be read
    job = alice.job(alice.post(f"{path}/complete", status=202).json())
    assert job["result"]["rejected"] == [
        {"file": "1 file of type .pdf", "reason": UNREADABLE},
        {"file": "2 files of type .vtk", "reason": UNREADABLE},
    ]
    record = alice.get(path).json()
    assert record["status"] == "done" and len(job["result"]["series_ids"]) == 1
    assert [file["name"] for file in record["files"]] == [
        "file_0001",
        "file_0002.pdf",
        "file_0003.vtk",
        "file_0004.vtk",
    ]
    assert _names(alice.get(path).text + alice.get(f"/cases/{case}/jobs").text + _kept(rt)) == []


def test_an_upload_that_keeps_the_identity_keeps_the_names(alice):
    case = alice.case()
    upload = alice.start_upload(case, _named(), deidentify=False)
    job = alice.job(alice.post(f"/uploads/{upload['id']}/complete", status=202).json())
    assert [item["file"] for item in job["result"]["rejected"]] == [
        "Befund Mustermann.pdf",
        "Mustermann_Max_tumor.vtk",
        "Mustermann_Max_edema.vtk",
    ]
    record = alice.get(f"/uploads/{upload['id']}").json()
    assert [file["name"] for file in record["files"]] == list(_named())


def test_an_import_that_fails_as_a_whole_names_no_files_either(alice, rt):
    case = alice.case()
    job = alice.upload(case, {f"{FOLDER}/Mustermann.txt": b"x", f"{FOLDER}/Max_.txt": b"x"}, "failed")
    assert job["error"] == f"None of the files could be imported. {UNREADABLE}"
    assert job["result"]["rejected"] == [{"file": "2 files of type .txt", "reason": UNREADABLE}]
    assert _names(json.dumps(job) + _kept(rt)) == []


def test_the_names_stay_while_another_attempt_needs_them(alice, rt, monkeypatch):
    def crash(*_):
        raise RuntimeError("no memory")

    case = alice.case()
    with monkeypatch.context() as patch:
        patch.setitem(engine.overrides, "imaging.ingest:ingest_files", crash)
        alice.upload(case, _named(), status="failed")
    [listed] = alice.get(f"/cases/{case}/uploads").json()
    assert FOLDER in _kept(rt)  # the files are read by their names when the import is repeated
    job = alice.job(alice.post(f"/uploads/{listed['id']}/complete", status=202).json())
    assert len(job["result"]["series_ids"]) == 1 and _names(_kept(rt)) == []


def test_the_report_without_names_says_how_many_files_of_which_type():
    localizer = "Localizer images only serve to plan a scan and were not imported."
    pictures = "Pictures are not medical images: they carry no position or scale."
    unknown = "The file is not in a format NeurOptra reads."
    viewer = "Not medical images: a viewer program and what belongs to it."
    report = [
        {"file": f"{FOLDER}/MRT_Kopf/Scout/IM0000 and 1 more", "reason": localizer},
        {"file": f"{FOLDER}/MRT_Kopf/Scout2/IM0000 and 1,238 more", "reason": localizer},
        {"file": f"{FOLDER}/Mustermann_Max_tumor.vtk", "reason": unknown},
        {"file": f"{FOLDER}/Befund Mustermann.PDF", "reason": unknown},
        {"file": "other/Mustermann.vtk", "reason": unknown},
        {"file": "other/Mustermann.txt and 5 more", "reason": unknown},  # only the first is known to be text
        {"file": "scan.Mustermann", "reason": unknown},  # an ending that is no known type may be a name
        {"file": "1,240 .jpg files", "reason": pictures},
        {"file": "3 .mustermann files", "reason": pictures},
        {"file": "7 picture files", "reason": pictures},
        {"file": "212 other files", "reason": viewer},
    ]
    assert without_names(report) == [
        {"file": "1,241 files", "reason": localizer},
        {"file": "2 files of type .vtk", "reason": unknown},
        {"file": "1 file of type .pdf", "reason": unknown},  # still ends like the document it is
        {"file": "1 file of type .txt and 5 more", "reason": unknown},
        {"file": "1 file", "reason": unknown},
        {"file": "1,240 files of type .jpg", "reason": pictures},
        {"file": "3 files", "reason": pictures},
        {"file": "7 picture files", "reason": pictures},
        {"file": "212 other files", "reason": viewer},
    ]


@pytest.mark.parametrize(
    ("name", "label"),
    [
        ("a and , more", "1 file"),
        ("a and 1,,2 more", "13 files"),  # miscounted, which a name like this may be
        (f"a and {'9' * 5000} more", "1 file"),
        (", .jpg files", "1 file"),
    ],
    ids=["no number", "commas", "endless number", "no count"],
)
def test_a_name_that_reads_like_a_count_does_not_stop_the_report(name, label):
    assert without_names([{"file": name, "reason": UNREADABLE}]) == [{"file": label, "reason": UNREADABLE}]
