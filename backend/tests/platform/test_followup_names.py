"""Names of uploaded files, the report of an import, and what one bad file or a full storage may cost."""

from __future__ import annotations

import io
import json
import zipfile
from collections.abc import Callable
from pathlib import Path, PurePosixPath
from typing import Any

import nibabel as nib
import numpy as np
import pytest
from fake_imaging import AFFINE, box, cuboid, image_file, mask_file, tract_file
from pydicom.dataset import Dataset, FileMetaDataset
from pydicom.uid import ExplicitVRLittleEndian, MRImageStorage, generate_uid
from sqlalchemy import select
from support import Browser, test_settings

from neuroptra import engine
from neuroptra.config import Settings
from neuroptra.imaging.archive import InputFile, Refused
from neuroptra.imaging.types import ImagingError, IngestResult, Volume
from neuroptra.jobs.handlers.ingest import without_names
from neuroptra.meshing.codec import encode_npmg
from neuroptra.models import Blob, Job, Series, Upload, UploadFile
from neuroptra.runtime import Runtime
from neuroptra.services.values import one_line, plain_json, several_lines

INGEST = "imaging.ingest:ingest_files"
FOLDER = "MUSTERMANN_MAX_19620512"  # as on the disc of a hospital
JPG = b"\xff\xd8\xff\xe0" + bytes(60)
UNREADABLE = b"\x01\x02 no image"
OTHER_GRID = AFFINE + np.array([[0, 0, 0, 30.0], [0] * 4, [0] * 4, [0] * 4])


@pytest.fixture
def settings(database_url, tmp_path) -> Settings:
    return test_settings(database_url, tmp_path, max_volume_mb=1)


def nifti(seed: int = 1) -> bytes:
    data = (np.random.default_rng(seed).random((12, 12, 12)) * 100).astype(np.int16)
    return bytes(nib.Nifti1Image(data, np.eye(4)).to_bytes())


def packed(members: dict[str, bytes]) -> bytes:
    content = io.BytesIO()
    with zipfile.ZipFile(content, "w", zipfile.ZIP_DEFLATED) as target:
        for name, data in members.items():
            target.writestr(name, data)
    return content.getvalue()


def scan(description: str, number: int, shared: dict[str, Any], slices: int = 8) -> dict[str, bytes]:
    """A small series of the examination that the values in ``shared`` belong to."""
    files, series = {}, generate_uid()
    for index in range(slices):
        image = Dataset()
        image.SpecificCharacterSet = "ISO_IR 192"
        image.SOPClassUID, image.SOPInstanceUID = MRImageStorage, generate_uid()
        image.SeriesInstanceUID, image.SeriesNumber = series, number
        image.Modality, image.ImageType = "MR", ["ORIGINAL", "PRIMARY", "M"]
        image.SeriesDescription, image.InstanceNumber = description, index + 1
        image.ImagePositionPatient, image.ImageOrientationPatient = [0, 0, 3 * index], [1, 0, 0, 0, 1, 0]
        image.PixelSpacing, image.SliceThickness = [1, 1], 3
        image.Rows = image.Columns = 16
        image.SamplesPerPixel, image.PhotometricInterpretation = 1, "MONOCHROME2"
        image.BitsAllocated = image.BitsStored = 16
        image.HighBit, image.PixelRepresentation = 15, 0
        image.PixelData = np.arange(256, dtype=np.uint16).tobytes()
        for keyword, value in shared.items():
            setattr(image, keyword, value)
        image.file_meta = FileMetaDataset()
        image.file_meta.TransferSyntaxUID = ExplicitVRLittleEndian
        content = io.BytesIO()
        image.save_as(content, enforce_file_format=True)
        files[f"{number}/{index}"] = content.getvalue()
    return files


def kept(rt: Runtime) -> str:
    """Everything the database holds of uploads and of what their imports reported."""
    with rt.db.read() as db:
        return json.dumps([*db.scalars(select(UploadFile.name)), *db.scalars(select(Job.result))])


def names_in(text: str) -> list[str]:
    return [word for word in ("mustermann", "max_", "19620512", "kopf", "befund") if word in text.lower()]


def files_of(rt: Runtime) -> set[str]:
    """The stored files. Never one without its row or the other way round."""
    files = {key.rpartition("/")[2] for key, _ in rt.store.list("cases")}
    with rt.db.read() as db:
        assert files == set(db.scalars(select(Blob.id)))
    return files


def used_by(person: Browser) -> int:
    return person.get("/account/storage").json()["used_bytes"]


def limit_storage(patch: pytest.MonkeyPatch, size: int) -> None:
    patch.setattr(Settings, "storage_quota_bytes", property(lambda _: size))


# ------------------------------------------------- which files a line of the report stands for


@pytest.mark.real_library
def test_the_report_tells_the_places_of_the_files_but_no_names(alice, rt):
    """So that the page that sent the files can say which ones it means."""
    disc = {"Max_/Kopf.nii": UNREADABLE, "Max_/Befund.txt": b"hello", "Max_/T2.nii": nifti(2)}
    files = {
        "T1.nii": nifti(),
        "Kopf_a.nii": UNREADABLE,
        "Mustermann.zip": packed(disc),
        "Kopf_b.nii": UNREADABLE,
        **{f"photo{number}.jpg": JPG for number in range(6)},
        "Befund.txt": b"hello",
    }
    job = alice.upload(alice.case(), {f"{FOLDER}/{name}": content for name, content in files.items()})
    assert len(job["result"]["series_ids"]) == 2
    report = {line.pop("file"): line for line in job["result"]["rejected"]}
    assert all(line.pop("reason") for line in report.values())
    assert report == {
        "6 files of type .jpg": {"count": 6, "positions": [4, 5, 6, 7, 8, 9]},
        "3 files of type .nii": {"count": 3, "positions": [1, 3], "archives": [2]},
        "1 file of type .txt": {"count": 1, "positions": [10]},
        "1 other file": {"count": 1, "archives": [2]},
    }
    assert names_in(kept(rt)) == []


@pytest.mark.real_library
def test_an_import_that_fails_as_a_whole_tells_the_places_as_well(alice, rt):
    files = {
        f"{FOLDER}/Kopf.nii": UNREADABLE,
        f"{FOLDER}/Mustermann.zip": packed({"Max_/Kopf.nii": UNREADABLE}),
    }
    job = alice.upload(alice.case(), files, "failed")
    [line] = job["result"]["rejected"]
    assert line.pop("reason") in job["error"]
    assert line == {"file": "2 files of type .nii", "count": 2, "positions": [0], "archives": [1]}
    assert names_in(kept(rt)) == []


def _reported(alice: Browser, *entries: tuple[str, list[int], list[int]], **options: Any) -> list[dict]:
    """What becomes of these lines of the library: a label, and the places of the files and archives."""

    def library(files: list[Path], *_: Any) -> IngestResult:
        def line(label: str, own: list[int], archives: list[int]) -> Refused:
            found = [InputFile(files[0], "x", PurePosixPath("x"), index) for index in own]
            found += [InputFile(files[0], "x", PurePosixPath("x"), index, True) for index in archives]
            return Refused(label, "Because.", found)

        return IngestResult(rejected=[line(*entry) for entry in entries])

    engine.overrides[INGEST] = library
    return alice.upload(alice.case(), {"a": b"x"}, "failed", **options)["result"]["rejected"]


def test_lines_that_are_summed_up_know_the_places_of_all_their_files(alice):
    line = {"file": "5 files of type .nii", "reason": "Because.", "count": 5}
    entries = (
        ("b.nii", [7], []),
        ("a.nii", [3], []),
        ("x/a.nii", [], [5]),
        ("x/b.nii", [], [5]),
        ("c.nii", [], [1]),
    )
    assert _reported(alice, *entries) == [line | {"positions": [3, 7], "archives": [1, 5]}]


def test_the_report_says_that_files_lie_in_an_archive_only_as_far_as_their_places_are_known(alice):
    """Of a series the library may know the first file only."""
    line = {"file": "2 files of type .dcm and 41 more", "reason": "Because.", "count": 43}
    series, other = ("s/1.dcm and 41 more", [2], []), ("t/1.dcm", [], [9])
    assert _reported(alice, series, other) == [line | {"positions": [2], "archives": [9], "partial": True}]
    assert _reported(alice, series) == [
        {"file": "1 file of type .dcm and 41 more", "reason": "Because.", "count": 42, "positions": [2]}
    ]
    # The first file came in an archive, the others may not have
    line |= {"file": "1 file of type .dcm and 41 more", "count": 42, "archives": [2]}
    assert _reported(alice, ("s/1.dcm and 41 more", [], [2])) == [line | {"partial": True}]
    assert _reported(alice, ("s/1.dcm and 41 more", [], [2] * 42)) == [line]
    assert _reported(alice, ("s/1.dcm and 41 more", [], [])) == [
        {"file": "1 file of type .dcm and 41 more", "reason": "Because."}
    ]


@pytest.mark.real_library
def test_a_series_that_was_refused_leads_to_one_of_several_archives(alice, rt):
    shared = {"StudyInstanceUID": generate_uid(), "FrameOfReferenceUID": generate_uid()}
    files = {
        f"{FOLDER}/MRI.zip": packed(scan("AX T1", 1, shared) | scan("AX T2", 2, shared, slices=2)),
        f"{FOLDER}/CT.zip": packed(scan("AX FLAIR", 1, shared)),
    }
    result = alice.upload(alice.case(), files)["result"]
    [line] = result["rejected"]
    assert len(result["series_ids"]) == 2 and line["file"] == "2 files"
    assert line["count"] == 2 and line["archives"] == [0]
    assert names_in(kept(rt)) == []


def test_the_report_does_not_list_every_place(alice):
    [line] = _reported(
        alice, ("60 .jpg files", list(range(60)), []), ("9 .jpg files", [], list(range(60, 69)))
    )
    assert (
        line["count"] == 69
        and line["positions"] == list(range(24))
        and line["archives"] == list(range(60, 69))
    )
    [line] = _reported(alice, ("60 .jpg files", [], list(range(60))))
    assert line["count"] == 60 and line["archives"] == list(range(24)) and "positions" not in line


def test_an_upload_that_keeps_the_identity_reports_the_names_themselves(alice):
    assert _reported(alice, ("scan.nii", [0], []), deidentify=False) == [
        {"file": "scan.nii", "reason": "Because."}
    ]


def test_one_other_file_is_not_called_a_file_of_no_type():
    lines = [{"file": "1 other file", "reason": "Because."}]
    assert without_names(lines) == lines
    assert without_names(lines * 2) == [{"file": "2 other files", "reason": "Because."}]


# ------------------------------------------------------------- one bad object among good ones

UNUSABLE = "This object cannot be used."


def _refusing(target: str, refused: Callable[[Any], bool]) -> None:
    """A step of the library that cannot handle one of the objects."""
    real = engine._entry(target)

    def step(*args: Any, **options: Any) -> Any:
        if refused(args[0]):
            raise ImagingError("unusable", UNUSABLE)
        return real(*args, **options)

    engine.overrides[target] = step


GOOD = {
    "image.npz": image_file(),
    "mask.npz": mask_file(),
    "model.npmg": encode_npmg(cuboid()),
    "tract.npz": tract_file(5),
}


@pytest.mark.parametrize(
    ("target", "refused", "bad"),
    [
        ("imaging.volume:thumbnail_png", lambda volume: volume.sequence == "T2", image_file("T2", seed=1)),
        ("segmentation.auto:mask_quality", lambda mask: mask.sum() == 1, mask_file(box(stop=(3, 3, 2)))),
        (
            "meshing.build:mesh_metrics",
            lambda mesh: mesh.vertices.max() > 50,
            encode_npmg(cuboid(high=(99, 9, 9))),
        ),
        ("meshing.codec:encode_npst", lambda offsets, *_: len(offsets) == 3, tract_file(2)),
    ],
    ids=["image", "mask", "model", "tract"],
)
def test_one_object_that_cannot_be_stored_does_not_cost_the_others(alice, target, refused, bad):
    _refusing(target, refused)
    name = "bad.npmg" if target.startswith("meshing.build") else "bad.npz"
    result = alice.upload(alice.case(), GOOD | {name: bad}, deidentify=False)["result"]
    assert result["rejected"] == [{"file": name, "reason": UNUSABLE}]
    kinds = ("series_ids", "segmentation_ids", "mesh_ids", "tractogram_ids")
    assert [len(result[kind]) for kind in kinds] == [1, 1, 1, 1]


def test_what_belongs_to_an_image_that_cannot_be_stored_is_reported_too(alice):
    _refusing("imaging.volume:thumbnail_png", lambda volume: volume.affine[0, 3] == OTHER_GRID[0, 3])
    case = alice.case()
    files = GOOD | {
        "bad.npz": image_file("T2", seed=1, affine=OTHER_GRID),
        "bad_mask.npz": mask_file(affine=OTHER_GRID),
    }
    result = alice.upload(case, files, deidentify=False)["result"]
    assert result["rejected"] == [
        {"file": "bad.npz", "reason": UNUSABLE},
        {"file": "bad_mask.npz", "reason": "The image this mask belongs to could not be imported."},
    ]
    # Without its image a mask lies on an empty one, which cannot be stored here either
    job = alice.upload(case, {"bad_mask.npz": files["bad_mask.npz"]}, "failed", deidentify=False)
    assert job["result"]["rejected"] == [{"file": "bad_mask.npz", "reason": UNUSABLE}]


def test_a_missing_part_of_the_library_is_no_fault_of_a_file(alice):
    def missing(*_: Any) -> Any:
        raise engine.EngineUnavailableError("imaging.volume:thumbnail_png")

    case = alice.case()
    engine.overrides["imaging.volume:thumbnail_png"] = missing
    job = alice.upload(case, GOOD, "failed")
    assert "not installed on this server" in job["error"] and job["result"] is None
    [listed] = alice.get(f"/cases/{case}/uploads").json()  # the files are still there for another attempt
    assert listed["status"] == "failed"


# ------------------------------------------------------------------- series of several files


def _volume(files: list[Path], size: int = 4, **values: Any) -> Volume:
    data = np.random.default_rng(size).integers(0, 1000, (size, size, 40), dtype=np.int16)
    return Volume(data, np.eye(4), "MR", "T2", "header", source_files=files, **values)


def test_a_series_that_is_too_large_is_counted_with_all_its_files(alice):
    def library(files: list[Path], *_: Any) -> IngestResult:
        return IngestResult([_volume(files[:6], 120), _volume(files[6:])])  # 1.1 MB and a small one

    engine.overrides[INGEST] = library
    files = {f"IM{number:04d}.dcm": bytes([number]) for number in range(8)}
    case = alice.case()
    result = alice.upload(case, files)["result"]
    [line] = result["rejected"]
    assert line["file"] == "1 file of type .dcm and 5 more" and "accepts up to 0.0 GB" in line["reason"]
    assert len(result["series_ids"]) == 1
    [entry] = alice.get(f"/cases/{case}/audit?action=upload.imported").json()["items"]
    assert entry["detail"]["series"] == 1 and entry["detail"]["rejected_files"] == 6
    result = alice.upload(alice.case(), files, deidentify=False)["result"]
    assert result["rejected"] == [{"file": "IM0000.dcm and 5 more", "reason": line["reason"]}]


@pytest.mark.parametrize("too_large", [False, True])
def test_a_calculated_series_is_linked_to_the_series_it_was_made_from(alice, too_large):
    def library(files: list[Path], *_: Any) -> IngestResult:
        source = _volume(files[:1], 120 if too_large else 4, description="Source")
        return IngestResult([_volume(files[1:], 5, description="Map", derived_from=1), source])

    engine.overrides[INGEST] = library
    case = alice.case()
    alice.upload(case, {"a.dcm": b"a", "b.dcm": b"b"})
    series = {item["description"]: item for item in alice.get(f"/cases/{case}/series").json()}
    if too_large:
        assert series.keys() == {"Map"} and series["Map"]["derived_from"] is None
        return
    assert (
        series["Map"]["derived_from"] == series["Source"]["id"] and series["Source"]["derived_from"] is None
    )
    assert alice.get(f"/cases/{case}").json()["reference_series_id"] == series["Source"]["id"]
    # A copy of the case has its own link, and without its source the map stays
    copy = alice.post(f"/cases/{case}/duplicate", {}, 201).json()["id"]
    copied = {item["description"]: item for item in alice.get(f"/cases/{copy}/series").json()}
    assert copied["Map"]["derived_from"] == copied["Source"]["id"] != series["Source"]["id"]
    alice.delete(f"/series/{series['Source']['id']}")
    [left] = alice.get(f"/cases/{case}/series").json()
    assert left["description"] == "Map" and left["derived_from"] is None


# ------------------------------------------------------------------ names of discarded uploads


@pytest.mark.parametrize("deidentify", [True, False])
@pytest.mark.parametrize("state", ["receiving", "sent", "failed"])
def test_a_discarded_upload_loses_the_names_of_its_files_at_once(alice, rt, state, deidentify):
    def crash(*_: Any) -> Any:
        raise RuntimeError("no memory")

    case = alice.case()
    files = {f"{FOLDER}/T1.npz": image_file(), f"{FOLDER}/Befund Mustermann.pdf": b"x"}
    if state == "receiving":
        listed = [{"name": name, "size": len(content)} for name, content in files.items()]
        body = {"files": listed, "options": {"deidentify": deidentify}}
        upload = alice.post(f"/cases/{case}/uploads", body, 201).json()
        alice.chunk(upload["id"], upload["files"][1]["id"], 0, b"x")
    else:
        upload = alice.start_upload(case, files, deidentify=deidentify)
    if state == "failed":
        engine.overrides[INGEST] = crash
        alice.job(alice.post(f"/uploads/{upload['id']}/complete", status=202).json(), "failed")
    assert FOLDER in kept(rt)  # needed until now, to go on or to try again
    alice.delete(f"/uploads/{upload['id']}")
    left = alice.get(f"/uploads/{upload['id']}").json()
    assert left["status"] == "aborted" and files_of(rt) == set()
    neutral = ["file_0001", "file_0002.pdf"]
    assert [file["name"] for file in left["files"]] == (neutral if deidentify else list(files))
    assert (names_in(kept(rt)) == []) is deidentify


# --------------------------------------------------------------- names of members of an archive

HOSTILE = "a\x1b[2J\r\nb\x07\x7fc\x9b\u202egnp.\u2066"


@pytest.mark.real_library
def test_the_names_of_members_carry_no_signs_that_control_a_screen(alice):
    long = "x" * 300
    members = {f"{HOSTILE}/{HOSTILE} T1 {long}.nii": nifti(), f"{HOSTILE}/{HOSTILE}{long}.dcm": UNREADABLE}
    case = alice.case()
    result = alice.upload(case, {"scan.zip": packed(members)}, deidentify=False)["result"]
    [line], [series] = result["rejected"], alice.get(f"/cases/{case}/series").json()
    for text in (line["file"], series["description"]):
        assert text.isprintable() and not set(HOSTILE) - set("a[2Jbcgnp.") & set(text), repr(text)
    assert all(len(part.encode()) <= 200 for part in line["file"].split("/"))


def test_texts_for_a_label_carry_no_signs_that_control_a_screen():
    assert one_line(HOSTILE, 100) == "a [2J b c gnp."
    assert one_line("α\u2067β\u2069 \x85γ", 100) == "α β γ"
    assert several_lines(f"{HOSTILE}\nd", 100) == "a[2J\nbcgnp.\nd"
    found = plain_json({HOSTILE: [HOSTILE, {"α": f"'{HOSTILE}'"}], "as it was": "a  b "})
    assert found == {"a [2J b c gnp.": ["a [2J b c gnp.", {"α": "'a [2J b c gnp. '"}], "as it was": "a  b "}


@pytest.mark.real_library
@pytest.mark.parametrize("deidentify", [False, True])
def test_what_quotes_a_description_carries_no_signs_that_control_a_screen(alice, rt, deidentify):
    """A note about a reformat and its details name the series that it was made from."""
    shared = {"StudyInstanceUID": generate_uid(), "FrameOfReferenceUID": generate_uid()}
    shared |= {"AcquisitionNumber": 5, "AcquisitionDate": "20240105", "AcquisitionTime": "101112.5"}
    source = "Sag T1 \x1b[31m\r\nroot\x07 \u202egnp.exe"
    files = scan(source, 6, shared)
    files |= scan("Cor T1 MPR", 601, shared | {"ImageType": ["DERIVED", "SECONDARY", "MPR"]})
    case = alice.case()
    alice.upload(case, files, deidentify=deidentify)
    series = {item["description"]: item for item in alice.get(f"/cases/{case}/series").json()}
    name = "Sag T1" if deidentify else "Sag T1 [31m root gnp.exe"
    assert series.keys() == {name, "Cor T1 MPR"}
    reformat = series["Cor T1 MPR"]
    assert reformat["metadata"]["derived_from"] == name
    assert any(f"Calculated from '{name}'" in warning["message"] for warning in reformat["warnings"])
    with rt.db.read() as db:
        rows = [(row.description, row.details, row.warnings) for row in db.scalars(select(Series))]
        texts = json.dumps([rows, list(db.scalars(select(Job.result)))], ensure_ascii=False)
    assert texts.isprintable()


# ------------------------------------------------------------------------ the storage limit


def test_an_import_needs_room_for_what_it_stores(alice, rt, monkeypatch):
    case, asked = alice.case(), []
    real = engine.overrides[INGEST]

    def library(*args: Any) -> IngestResult:
        asked.append(None)
        return real(*args)

    engine.overrides[INGEST] = library

    def send(seed: int) -> dict[str, Any]:
        return alice.start_upload(case, {"a.npz": image_file(seed=seed, dims=(20, 20, 20))})

    def run(upload: dict[str, Any], status: str) -> dict[str, Any]:
        return alice.job(alice.post(f"/uploads/{upload['id']}/complete", status=202).json(), status)

    run(send(0), "done")
    # Another image will take up about as much, and the file it comes in two thirds of that
    size, before = used_by(alice), files_of(rt)
    with monkeypatch.context() as patch:
        limit_storage(patch, size + size * 4 // 5)
        job = run(send(1), "failed")
    assert "is full" in job["error"] and len(asked) == 2
    assert files_of(rt) == before and used_by(alice) == size
    assert len(alice.get(f"/cases/{case}/series").json()) == 1

    # The files that were sent are used up by the import, so they do not need their room any longer
    upload = send(1)
    sent, limit = used_by(alice) - size, size + size * 5 // 4
    with monkeypatch.context() as patch:
        limit_storage(patch, limit)
        run(upload, "done")
    assert used_by(alice) <= limit < used_by(alice) + sent

    # Nobody waits for work when there is no room from the start
    upload = send(2)
    with monkeypatch.context() as patch:
        limit_storage(patch, size)
        asked.clear()
        job = run(upload, "failed")
    assert "is full" in job["error"] and not asked


def test_a_sample_case_needs_room_as_well(alice, rt, monkeypatch):
    real, built = engine.overrides["samples:build_sample"], []

    def build(*args: Any) -> Any:
        built.append(None)
        return real(*args)

    engine.overrides["samples:build_sample"] = build
    # Full by the sample itself, and full between the request and the start of the job
    for limits, tries in (([0, 0, 0], 1), ([0, -1], 0)):
        built.clear()
        left = iter(limits)
        with monkeypatch.context() as patch:
            patch.setattr(Settings, "storage_quota_bytes", property(lambda _, left=left: next(left)))
            answer = alice.post("/cases/sample", {"sample": "cranial"}, 202).json()
        job = alice.job(answer["job"], "failed")
        assert "is full" in job["error"] and len(built) == tries
        assert files_of(rt) == set() and alice.get(f"/cases/{answer['case']['id']}/series").json() == []


def test_the_record_of_an_upload_stays_when_its_files_are_used_up(alice, rt):
    alice.series(alice.case())
    with rt.db.read() as db:
        [upload] = db.scalars(select(Upload))
        assert upload.status == "done" and [file.name for file in upload.files] == ["file_0001"]
