"""What the files of an upload say about where they belong, from the upload to the answer of the server."""

from __future__ import annotations

import gzip
import io
import json
import zipfile

import fake_imaging
import nibabel as nib
import numpy as np
import pydicom
import pytest
import trimesh
from nibabel.streamlines import Tractogram, TrkFile
from pydicom.dataset import Dataset, FileMetaDataset
from pydicom.uid import CTImageStorage, ExplicitVRLittleEndian, generate_uid
from test_followup_exports import built
from test_review_exports_reports import export, file_name_of

from neuroptra import engine
from neuroptra.imaging.types import CALLED_SIMULATED, ORIGINAL_FRAME
from neuroptra.models import Case, Segmentation, SegmentationVersion, Series
from neuroptra.services.builds import SIMULATED
from neuroptra.services.companions import Companions

pytestmark = pytest.mark.real_library


def _scan(frame: str, name: str = "Head", seed: int = 0, apart: int = 4) -> dict[str, bytes]:
    """A CT with a pattern in it. Those whose slices are equally far apart have one grid."""
    study, series, files = generate_uid(), generate_uid(), {}
    r, c = np.meshgrid(np.arange(40), np.arange(40), indexing="ij")
    for number in range(12):
        image = Dataset()
        image.SOPClassUID, image.SOPInstanceUID, image.Modality = CTImageStorage, generate_uid(), "CT"
        image.StudyInstanceUID, image.SeriesInstanceUID, image.FrameOfReferenceUID = study, series, frame
        image.SeriesDescription, image.InstanceNumber = name, number + 1
        image.ImagePositionPatient = [-60, -60, apart * number - 20]
        image.ImageOrientationPatient, image.PixelSpacing = [1, 0, 0, 0, 1, 0], [3, 3]
        image.SliceThickness, image.RescaleSlope, image.RescaleIntercept = apart, 1, -1024
        image.Rows = image.Columns = 40
        image.SamplesPerPixel, image.PhotometricInterpretation = 1, "MONOCHROME2"
        image.BitsAllocated = image.BitsStored = 16
        image.HighBit, image.PixelRepresentation = 15, 0
        image.PixelData = (1024 + 20 * (r + c) + 9 * number + seed).astype("<u2").tobytes()
        image.file_meta = FileMetaDataset()
        image.file_meta.TransferSyntaxUID = ExplicitVRLittleEndian
        content = io.BytesIO()
        image.save_as(content, enforce_file_format=True)
        files[f"{number:03d}.dcm"] = content.getvalue()
    return files


def _add(browser, case: str, files: dict[str, bytes], **options) -> str:
    done = browser.upload(case, files, **options)["result"]
    assert not done["rejected"]
    [series] = done["series_ids"]
    return series


def _note(browser, series_id: str) -> str | None:
    """How a series is marked as long as its place relative to the reference is not known."""
    found = browser.get(f"/series/{series_id}").json()["warnings"]
    return next((item["severity"] for item in found if item["code"] == "unregistered"), None)


# ------------------------------------------- one examination or two, uploaded with and without the identity


@pytest.mark.parametrize("second", [True, False], ids=["second removed", "second kept"])
@pytest.mark.parametrize("first", [True, False], ids=["first removed", "first kept"])
def test_scans_of_two_examinations_are_told_apart_however_they_were_uploaded(alice, first, second):
    """Both have the same voxel grid, as with one protocol on two days. The patient lay differently."""
    case, frames = alice.case(), [generate_uid(), generate_uid()]
    day_1 = _add(alice, case, _scan(frames[0]), deidentify=first)
    day_2 = _add(alice, case, _scan(frames[1], seed=5), deidentify=second)
    later = _add(alice, case, _scan(frames[1], "Head again", seed=9), deidentify=first)
    same = _add(alice, case, _scan(frames[0], "Head again", seed=7), deidentify=second)
    assert [_note(alice, item) for item in (day_1, day_2, later, same)] == [None, "warning", "warning", None]
    # What the files call it is kept for the comparison only
    for series in alice.get(f"/cases/{case}/series").json():
        assert not {frames[0], frames[1]} & set(map(str, series["metadata"].values()))


@pytest.mark.parametrize("removed", [True, False], ids=["then removed", "then kept"])
def test_a_series_from_before_the_frame_was_always_replaced_keeps_what_it_has(alice, rt, removed):
    """It knows only the original UID, which cannot be compared with that of a scan that was de-identified."""
    case, frame = alice.case(), generate_uid()
    old = _add(alice, case, _scan(frame), deidentify=False)
    with rt.db.write() as db:
        row = db.get_one(Series, old)
        assert row.details[ORIGINAL_FRAME] == frame
        row.frame_of_reference_uid = frame
        row.details = {key: value for key, value in row.details.items() if key != ORIGINAL_FRAME}
    same = _add(alice, case, _scan(frame, seed=5), deidentify=removed)
    other = _add(alice, case, _scan(generate_uid(), seed=7), deidentify=removed)
    expected = ["info", "info"] if removed else [None, "warning"]
    assert [_note(alice, item) for item in (same, other)] == expected


# --------------------------------------------------- masks of which nobody can tell on which image they lie


def _nifti(data: np.ndarray, affine: np.ndarray | None) -> bytes:
    """A NIfTI file with voxels of 2 mm, without an orientation if there is no affine."""
    image = nib.Nifti1Image(data, affine)
    image.header.set_zooms((2, 2, 2))
    return image.to_bytes()


def test_a_mask_is_not_laid_onto_a_stored_image_by_coordinates_that_were_made_up(alice):
    """The program that it was drawn with has put another orientation in place of the missing one."""
    case, lesion = alice.case(), np.zeros((20, 24, 16), dtype=np.uint8)
    lesion[3:8, 12:18, 9:13] = 1
    picture = np.random.default_rng(0).integers(0, 900, lesion.shape, dtype=np.int16)
    image = _add(alice, case, {"t1.nii": _nifti(picture, None)})
    mask = {"tumor_mask.nii": _nifti(lesion, np.diag([-2.0, -2, 2, 1]))}
    failed = alice.upload(case, mask, "failed", kind="mask", reference_series_id=image)
    assert "chosen series does not say how the patient lies in it" in failed["error"]
    assert alice.get(f"/cases/{case}/segmentations").json() == []
    result = alice.upload(case, mask)["result"]
    [found] = alice.get(f"/cases/{case}/segmentations").json()
    assert found["series_id"] != image and _note(alice, found["series_id"]) == "info"
    assert [item["code"] for item in result["warnings"]] == ["mask_without_series"]


def test_a_mask_that_fits_two_examinations_asks_for_the_series(alice):
    case = alice.case()
    day_1, day_2 = (_add(alice, case, _scan(generate_uid(), seed=seed)) for seed in (0, 5))
    stored = alice.get(f"/series/{day_2}").json()
    lesion = np.zeros(stored["dims"], dtype=np.uint8)
    lesion[10:15, 20:28, 4:8] = 1
    mask = {"tumor_mask.nii": nib.Nifti1Image(lesion, np.array(stored["affine"])).to_bytes()}
    assert "choose the series" in alice.upload(case, mask, "failed")["error"]
    assert alice.get(f"/cases/{case}/segmentations").json() == []
    alice.upload(case, mask, reference_series_id=day_2)
    [found] = alice.get(f"/cases/{case}/segmentations").json()
    assert found["series_id"] == day_2 != day_1 and not found["limitations"]


# ------------------------------------------------------------------ masks that leave, and come back

HEAD = {"name": "Average head", "version": "2", "kind": "atlas", "params": {"inputs": ["of this case"]}}


def _masks(browser, rt, case: str, series: dict) -> dict[str, dict]:
    """A mask that was drawn, one that was estimated, one that a person has corrected, one of a step."""
    made = {}
    for number, name in enumerate(("Drawn", "Estimate", "Corrected", "Opened")):
        mask = np.zeros(series["dims"], dtype=np.uint8)
        mask[10 * number + 1 : 10 * number + 6, 20:28, 4:8] = 1
        made[name] = browser.draw(browser.segmentation(case, series["id"], name=name), mask).json()
        if name in ("Estimate", "Corrected"):
            with rt.db.write() as db:
                db.get_one(Segmentation, made[name]["id"]).algorithm = HEAD
                versions = db.query(SegmentationVersion).filter_by(segmentation_id=made[name]["id"])
                versions.update({"method": "estimated" if name == "Estimate" else "automated"})
        if name == "Corrected":
            mask[10 * number + 1] = 0
            made[name] = browser.draw(made[name], mask).json()
    with rt.db.write() as db:
        db.get_one(Segmentation, made["Opened"]["id"]).limitations = [SIMULATED]
    browser.patch(f"/segmentations/{made['Drawn']['id']}", {"review_status": "approved"})
    return made


def test_an_exported_mask_says_how_it_was_made(alice, rt):
    """A single file is sent without the list of contents that an archive has."""
    case = alice.case()
    series = alice.get(f"/series/{_add(alice, case, _scan(generate_uid()))}").json()
    made = _masks(alice, rt, case, series)
    expected = {
        "Drawn": ("manual, approved", "MANUAL", "Drawn"),
        "Estimate": ("estimated, not reviewed", "AUTOMATIC", "Estimate_estimated"),
        "Corrected": ("edited, not reviewed", "SEMIAUTOMATIC", "Corrected"),
        "Opened": ("simulated, not reviewed", "SEMIAUTOMATIC", "Opened_simulated"),
    }
    for name, (words, kind, file_name) in expected.items():
        for fmt in ("nifti", "nrrd", "dicom-seg"):
            body = {"segmentation_ids": [made[name]["id"]], "format": fmt, "combined": False}
            answer = alice.post(f"/cases/{case}/exports/segmentations", body, 200)
            assert f"{file_name}." in answer.headers["content-disposition"]
            assert b"of this case" not in answer.content
            if fmt == "nifti":
                header = nib.Nifti1Header.from_fileobj(io.BytesIO(gzip.decompress(answer.content)))
                assert words in bytes(header["descrip"]).decode("ascii")
            elif fmt == "nrrd":
                assert f"NeurOptra.Method:{words.rpartition(', ')[0]}|".encode() in answer.content
            else:
                [segment] = pydicom.dcmread(io.BytesIO(answer.content)).SegmentSequence
                assert segment.SegmentDescription.lower() == f"{words}."
                assert segment.SegmentAlgorithmType == kind
                assert ("Average head" in segment.get("SegmentAlgorithmName", "")) is (
                    name in ("Estimate", "Corrected")
                )


@pytest.mark.parametrize("fmt", ["nifti", "nrrd", "dicom-seg"])
def test_exported_masks_come_back_as_they_were(alice, rt, fmt):
    """Names and structures too, in the file that holds them all, and what does not show the images."""
    case = alice.case()
    series = alice.get(f"/series/{_add(alice, case, _scan(generate_uid()))}").json()
    made = _masks(alice, rt, case, series)
    body = {"segmentation_ids": [item["id"] for item in made.values()], "format": fmt, "combined": True}
    answer = alice.post(f"/cases/{case}/exports/segmentations", body, 200)
    name = f"masks.{'dcm' if fmt == 'dicom-seg' else 'seg.nrrd' if fmt == 'nrrd' else 'zip'}"
    if fmt == "nifti":
        labels = json.loads(zipfile.ZipFile(io.BytesIO(answer.content)).read("segmentation_labels.json"))
        assert [(item["method"], item["simulated"]) for item in labels["labels"]] == [
            ("manual", False),
            ("estimated", False),
            ("edited", False),
            ("manual", True),
        ]
    again = alice.upload(case, {name: answer.content}, deidentify=False)["result"]["segmentation_ids"]
    for identifier, before in zip(again, made.values(), strict=True):
        after = alice.get(f"/segmentations/{identifier}").json()
        assert [after[key] for key in ("structure", "series_id", "voxel_count")] == [
            before[key] for key in ("structure", "series_id", "voxel_count")
        ]
        assert after["method"] == "imported"
        name, note = {
            "Estimate": (
                "Estimate, estimated",
                "Its file says that it was estimated, not found in the images, and that nobody has reviewed "
                "it.",
            ),
            "Opened": ("Opened, simulated", SIMULATED),
        }.get(before["name"], (before["name"], None))
        assert after["name"] == name and after["limitations"] == ([note] if note else [])
        voxels = [alice.get(f"/segmentations/{item}/mask").content for item in (identifier, before["id"])]
        assert voxels[0] == voxels[1]


@pytest.mark.parametrize("fmt", ["nifti", "nrrd", "dicom-seg"])
def test_an_estimate_is_still_called_one_after_its_second_journey(alice, rt, fmt):
    """Its first file is gone then, and all that is left of its words are the notes of the imported mask."""

    def sent(masks: list[dict]) -> list[dict]:
        body = {"segmentation_ids": [item["id"] for item in masks], "format": fmt, "combined": True}
        answer = alice.post(f"/cases/{case}/exports/segmentations", body, 200)
        name = f"masks.{'dcm' if fmt == 'dicom-seg' else 'seg.nrrd' if fmt == 'nrrd' else 'zip'}"
        made = alice.upload(case, {name: answer.content})["result"]["segmentation_ids"]
        return [alice.get(f"/segmentations/{identifier}").json() for identifier in made]

    case = alice.case()
    series = alice.get(f"/series/{_add(alice, case, _scan(generate_uid()))}").json()
    made = _masks(alice, rt, case, series)
    with rt.db.write() as db:
        versions = db.query(SegmentationVersion).filter_by(segmentation_id=made["Drawn"]["id"])
        versions.update({"method": "automated"})
    unseen = ", and that nobody has reviewed it."
    estimated = f"Its file says that it was estimated, not found in the images{unseen}"
    automated = "Its file says that it was made automatically"
    first = sent(list(made.values()))
    assert [item["limitations"] for item in first] == [[f"{automated}."], [estimated], [], [SIMULATED]]
    # What a person changes in it does not make the rest of it any better
    mask = np.zeros(series["dims"], dtype=np.uint8)
    mask[11:15, 20:28, 4:8] = 1
    first[1] = alice.draw(first[1], mask).json()
    assert 0 < first[1]["edited_fraction"] < 1
    second = sent(first)
    for found in (second, sent(second)):
        assert found[1]["name"].endswith(", estimated") and found[3]["name"].endswith(", simulated")
        assert {item["method"] for item in found} == {"imported"}
        notes = [item["limitations"] for item in found]
        assert notes == [[automated + unseen], [estimated], [], [SIMULATED]]
    # When nothing is left of it, it is an estimate no longer
    mask = np.roll(mask, 15, axis=0)
    drawn = alice.draw(second[1], mask).json()
    assert drawn["edited_fraction"] == 1 and sent([drawn])[0]["limitations"] == []


@pytest.mark.parametrize("fmt", ["nifti", "nrrd", "dicom-seg"])
def test_what_only_the_name_of_a_file_calls_simulated_is_still_called_so_when_it_leaves(alice, fmt):
    """Another program has saved it again. Its name is all that is left of what it was."""
    case = alice.case()
    series = _add(alice, case, _scan(generate_uid()))
    [mask] = _mask_like(alice, series).values()
    [made] = alice.upload(case, {"Tumor_simulated.nii": mask})["result"]["segmentation_ids"]
    found = alice.get(f"/segmentations/{made}").json()
    assert found["name"] == "Tumor, simulated" and found["limitations"] == [CALLED_SIMULATED]
    body = {"segmentation_ids": [made], "format": fmt, "combined": True}
    answer = alice.post(f"/cases/{case}/exports/segmentations", body, 200)
    name = f"masks.{'dcm' if fmt == 'dicom-seg' else 'seg.nrrd' if fmt == 'nrrd' else 'zip'}"
    [again] = alice.upload(case, {name: answer.content})["result"]["segmentation_ids"]
    found = alice.get(f"/segmentations/{again}").json()
    assert found["name"] == "Tumor, simulated" and found["limitations"] == [SIMULATED]


@pytest.mark.parametrize("renamed", [False, True], ids=["as it came", "renamed"])
def test_a_model_of_what_only_a_file_name_calls_simulated_is_not_passed_on_as_original(alice, renamed):
    """It can show the result of a surgical step, also after a person has given the mask another name."""
    case = alice.case()
    series = _add(alice, case, _scan(generate_uid()))
    [mask] = _mask_like(alice, series).values()
    [made] = alice.upload(case, {"Tumor_simulated.nii": mask})["result"]["segmentation_ids"]
    if renamed:
        alice.patch(f"/segmentations/{made}", {"name": "Brain"})
    mesh = built(alice, alice.get(f"/segmentations/{made}").json())
    assert mesh["origin"] == "simulation" and CALLED_SIMULATED in mesh["current_version"]["quality"]["notes"]
    answer = export(alice, case, {"mesh_version_id": mesh["current_version"]["id"]})
    name = file_name_of(answer)
    assert f"{'Brain' if renamed else 'Tumor'}_simulated_v1" in name and name.count("simulated") == 1
    assert b"KIND=simulated" in answer.content[:80] and b"original" not in answer.content[:80]


@pytest.mark.parametrize("edited", [False, True], ids=["as it came", "partly edited"])
def test_a_model_of_an_imported_estimate_says_that_it_was_estimated(alice, rt, edited):
    """A name that a person gives to the mask does not say it, and the model takes its name from that."""
    case = alice.case()
    series = alice.get(f"/series/{_add(alice, case, _scan(generate_uid()))}").json()
    made = _masks(alice, rt, case, series)["Estimate"]
    body = {"segmentation_ids": [made["id"]], "format": "nrrd", "combined": False}
    answer = alice.post(f"/cases/{case}/exports/segmentations", body, 200)
    [again] = alice.upload(case, {"mask.seg.nrrd": answer.content})["result"]["segmentation_ids"]
    mask = alice.get(f"/segmentations/{again}").json()
    assert mask["method"] == "imported"
    if edited:
        voxels = np.zeros(series["dims"], dtype=np.uint8)
        voxels[11:15, 20:28, 4:8] = 1
        assert 0 < alice.draw(mask, voxels).json()["edited_fraction"] < 1
    alice.patch(f"/segmentations/{again}", {"name": "Brain"})
    mesh = built(alice, mask)
    assert mesh["name"] == "Brain" and mesh["source_method"] == "estimated"
    answer = export(alice, case, {"mesh_version_id": mesh["current_version"]["id"]})
    assert "Brain_estimated" in file_name_of(answer) and b"SOURCE=estimated" in answer.content[:80]


# ----------------------------------------------------------- the series that a person chose for a file

GRID = np.array([[2.0, 0, 0, -40], [0, 2, 0, -40], [0, 0, 2, -30], [0, 0, 0, 1]])


def _picture(browser, case: str, name: str, seed: int = 0, affine: np.ndarray | None = GRID) -> str:
    """An image of its own voxel values, on the same grid as the others."""
    data = np.random.default_rng(seed).integers(0, 900, (40, 40, 30), dtype=np.int16)
    return _add(browser, case, {name: _nifti(data, affine)})


def _register(browser, moving: str, fixed: str, mode: str = "rigid", shift: float = 25) -> dict:
    """A good registration that moves the images by this many mm to the right."""

    def register(fixed_volume, moving_volume, wanted, progress):
        found = fake_imaging.register(fixed_volume, moving_volume, wanted, progress)
        found.matrix = np.array([[1.0, 0, 0, shift], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]])
        return found

    engine.overrides["imaging.registration:register"] = register
    job = browser.post(f"/series/{moving}/register", {"fixed_series_id": fixed, "mode": mode}, 202).json()
    made = browser.job(job)["result"]["registration_id"]
    listed = browser.get(f"/cases/{job['case_id']}/registrations").json()
    return next(item for item in listed if item["id"] == made)


def _accept(browser, registration: dict) -> None:
    browser.patch(f"/registrations/{registration['id']}", {"status": "accepted"})


def _ball() -> bytes:
    """A surface of 8 mm around the origin, in RAS coordinates."""
    return trimesh.creation.icosphere(subdivisions=2, radius=8).export(file_type="stl")


def _bundle() -> bytes:
    lines = [np.array([[x, y, 0] for x in range(-10, 11, 2)], dtype=np.float32) for y in range(3)]
    header = TrkFile.create_empty_header()
    header["voxel_to_rasmm"], header["dimensions"] = GRID, (40, 40, 30)
    header["voxel_sizes"], header["voxel_order"] = (2, 2, 2), "RAS"
    content = io.BytesIO()
    TrkFile(Tractogram(lines, affine_to_rasmm=np.eye(4)), header).save(content)
    return content.getvalue()


def _lesion() -> bytes:
    mask = np.zeros((40, 40, 30), dtype=np.uint8)
    mask[10:16, 20:26, 10:16] = 1
    return _nifti(mask, GRID)


OF_A_SERIES = {
    "surface": ("tumor.stl", _ball),
    "tracts": ("CST_left.trk", _bundle),
    "mask": ("tumor_mask.nii", _lesion),
}


def _stored_anything(browser, case: str) -> bool:
    return any(
        browser.get(f"/cases/{case}/{kind}").json() for kind in ("meshes", "tractograms", "segmentations")
    )


@pytest.mark.parametrize("kind", OF_A_SERIES)
def test_a_file_is_not_put_elsewhere_when_its_series_has_not_been_reviewed(alice, kind):
    """Deformed images are only there to be looked at until somebody accepts their registration."""
    case = alice.case()
    first, second, third = (_picture(alice, case, f"scan {number}.nii", number) for number in range(3))
    _accept(alice, _register(alice, second, first))
    registration = _register(alice, third, second, "deformable")
    copy = registration["resampled_series_id"]
    name, content = OF_A_SERIES[kind]
    options = {"reference_series_id": copy, "mesh_space": "RAS"} | (
        {"kind": "mask"} if kind == "mask" else {}
    )
    body = {"files": [{"name": name, "size": len(content()), "last_modified": 0}], "options": options}
    refused = alice.post(f"/cases/{case}/uploads", body, 409).json()
    assert refused["code"] == "registration_unreviewed"
    assert "accept the registration first" in refused["detail"]
    assert not _stored_anything(alice, case)
    _accept(alice, registration)
    alice.upload(case, {name: content()}, **options)
    if kind == "mask":
        assert alice.get(f"/cases/{case}/segmentations").json()[0]["series_id"] == copy
    elif kind == "surface":
        [mesh] = alice.get(f"/cases/{case}/meshes").json()
        low, high = mesh["original_version"]["bounds"]
        assert low[0] == pytest.approx(17, abs=0.1) and high[0] == pytest.approx(33, abs=0.1)


@pytest.mark.parametrize("when", ["before it is complete", "while it is read"])
@pytest.mark.parametrize("kind", OF_A_SERIES)
def test_a_file_is_not_put_elsewhere_when_its_series_was_deleted(alice, monkeypatch, kind, when):
    case = alice.case()
    first, second = (_picture(alice, case, f"scan {number}.nii", number) for number in range(2))
    _accept(alice, _register(alice, second, first))
    name, content = OF_A_SERIES[kind]
    options = {"reference_series_id": second, "mesh_space": "RAS"} | (
        {"kind": "mask"} if kind == "mask" else {}
    )
    if when == "while it is read":
        _meanwhile(monkeypatch, lambda: alice.delete(f"/series/{second}"))
    upload = alice.start_upload(case, {name: content()}, **options)
    if when != "while it is read":
        alice.delete(f"/series/{second}")
    failed = alice.job(alice.post(f"/uploads/{upload['id']}/complete", status=202).json(), "failed")
    assert "was deleted" in failed["error"]
    assert not _stored_anything(alice, case)


def _meanwhile(monkeypatch, change) -> None:
    """Does something in the case while the files of an upload are being read."""
    real, done = engine.ingest_files, []

    def reading(*arguments, **more):
        found = real(*arguments, **more)
        if not done:
            done.append(change())
        return found

    monkeypatch.setattr(engine, "ingest_files", reading)


@pytest.mark.parametrize("kind", ["surface", "tracts"])
def test_a_file_is_not_put_where_its_series_was_when_the_upload_began(alice, monkeypatch, kind):
    case = alice.case()
    first, second = (_picture(alice, case, f"scan {number}.nii", number) for number in range(2))
    registration = _register(alice, second, first)
    name, content = OF_A_SERIES[kind]
    options = {"reference_series_id": second, "mesh_space": "RAS"}
    _meanwhile(monkeypatch, lambda: _accept(alice, registration))
    failed = alice.upload(case, {name: content()}, "failed", **options)
    assert "was moved while they were imported" in failed["error"] and not _stored_anything(alice, case)
    alice.upload(case, {name: content()}, **options)
    assert _stored_anything(alice, case)


OUTWEIGHED = (
    "An activation map in DICOM format lies where its header says, so the series that was chosen for it was "
    "not used. Check the overlay, and register the map if it does not match."
)


def _activation() -> bytes:
    """A map on a grid of its own, as one from a functional series is."""
    values = np.random.default_rng(7).normal(0, 2, (20, 20, 12)).astype(np.float32)
    return _nifti(values, np.array([[4.0, 0, 0, -38], [0, 4, 0, -38], [0, 0, 5, -28], [0, 0, 0, 1]]))


@pytest.mark.parametrize("framed", [True, False], ids=["with a frame", "without"])
@pytest.mark.parametrize("when", ["before", "after"])
def test_an_activation_map_lies_where_the_series_lies_that_a_person_named(alice, when, framed):
    case = alice.case()
    first = _picture(alice, case, "t1.nii")
    second = _add(alice, case, _scan(generate_uid())) if framed else _picture(alice, case, "t2.nii", 1)
    registration = _register(alice, second, first)
    if when == "before":
        _accept(alice, registration)
    options = {"kind": "activation", "reference_series_id": second}
    [found] = alice.upload(case, {"motor_zstat.nii": _activation()}, **options)["result"]["series_ids"]
    if when == "after":
        assert alice.get(f"/series/{found}").json()["to_world"][0][3] == 0
        _accept(alice, registration)
    series = alice.get(f"/series/{found}").json()
    assert series["to_world"][0][3] == 25 and "unregistered" not in [
        item["code"] for item in series["warnings"]
    ]
    assert second not in json.dumps(series["metadata"])
    alice.patch(f"/registrations/{registration['id']}", {"status": "rejected"})
    assert alice.get(f"/series/{found}").json()["to_world"][0][3] == 0


@pytest.mark.parametrize("frame", ["its own", "of the series", "of the series and the reference"])
def test_the_report_says_when_the_header_of_a_map_outweighs_the_series_named_for_it(alice, frame):
    """The series lies 25 mm further to the right than its header says."""
    case, named = alice.case(), generate_uid()
    together = frame == "of the series and the reference"
    first = _add(alice, case, _scan(named)) if together else _picture(alice, case, "t1.nii")
    second = _add(alice, case, _scan(named, "Functional", 1))
    _accept(alice, _register(alice, second, first))
    options = {"kind": "activation", "reference_series_id": second}
    files = _scan(generate_uid() if frame == "its own" else named, "zstat", 2)
    done = alice.upload(case, files, **options)["result"]
    followed = frame == "of the series"
    assert alice.get(f"/series/{done['series_ids'][0]}").json()["to_world"][0][3] == (25 if followed else 0)
    notes = [item["message"] for item in done["warnings"] if item["code"] == "map_frame"]
    assert notes == ([] if followed else [OUTWEIGHED])


def test_images_that_came_with_a_map_do_not_speak_against_the_series_named_for_it(alice):
    case = alice.case()
    first, second = (_picture(alice, case, f"scan {number}.nii", number) for number in range(2))
    _accept(alice, _register(alice, second, first))
    options = {"kind": "activation", "reference_series_id": second}
    done = alice.upload(case, {"zstat.nii": _activation()} | _scan(generate_uid()), **options)["result"]
    places = [alice.get(f"/series/{one}").json()["to_world"][0][3] for one in done["series_ids"]]
    assert sorted(places) == [0, 25] and "map_frame" not in [item["code"] for item in done["warnings"]]


def test_an_activation_map_of_a_series_that_was_deleted_is_not_stored(alice, monkeypatch):
    case = alice.case()
    _, second = (_picture(alice, case, f"scan {number}.nii", number) for number in range(2))
    _meanwhile(monkeypatch, lambda: alice.delete(f"/series/{second}"))
    options = {"kind": "activation", "reference_series_id": second}
    failed = alice.upload(case, {"motor_zstat.nii": _activation()}, "failed", **options)
    assert "was deleted" in failed["error"] and len(alice.get(f"/cases/{case}/series").json()) == 1


def _mask_like(browser, series: str) -> dict[str, bytes]:
    """A mask with the voxels of a series, as a program writes it that has opened this one."""
    stored = browser.get(f"/series/{series}").json()
    lesion = np.zeros(stored["dims"], dtype=np.uint8)
    lesion[15:22, 18:26, 4:8] = 1
    return {"tumor_mask.nii": nib.Nifti1Image(lesion, np.array(stored["affine"])).to_bytes()}


def _placed(browser, done: dict) -> tuple[str, list[str], list[str]]:
    """The series that the mask of an upload lies on, and what it and the report say of its voxels."""
    [made] = done["result"]["segmentation_ids"]
    found = browser.get(f"/segmentations/{made}").json()
    notes = [note for note in found["limitations"] if "the voxels of another one" in note]
    said = [item["message"] for item in done["result"]["warnings"] if item["code"] == "mask_grid"]
    return found["series_id"], notes, said


def test_a_mask_finds_its_series_unless_a_person_names_another_one(alice):
    """It was drawn on a scan in which the patient lay differently than on the reference series."""
    case = alice.case()
    first = _add(alice, case, _scan(generate_uid()))
    second = _add(alice, case, _scan(generate_uid(), "CTA head", 5, apart=5))
    mask = _mask_like(alice, second)
    assert _placed(alice, alice.upload(case, mask, kind="mask")) == (second, [], [])
    there, [note], said = _placed(alice, alice.upload(case, mask, kind="mask", reference_series_id=first))
    assert there == first and said == [note]
    assert "chosen for it (CT)" in note and "another one (CT angiography)" in note
    # With a tract the page asks for the series of that one, and suggests the reference series
    files = {**mask, "CST_left.trk": _bundle()}
    done = alice.upload(case, files, reference_series_id=first)
    assert _placed(alice, done) == (second, [], []) and done["result"]["tractogram_ids"]


def test_a_mask_of_a_series_that_was_corrected_within_its_examination_says_so_on_another_one(alice):
    """The patient has moved between the two, so the coordinates of the scanner do not fit any more."""
    case, frame = alice.case(), generate_uid()
    first = _add(alice, case, _scan(frame))
    second = _add(alice, case, _scan(frame, "CTA head", 5, apart=5))
    mask, options = _mask_like(alice, second), {"kind": "mask", "reference_series_id": first}
    assert _placed(alice, alice.upload(case, mask, **options)) == (first, [], [])
    _accept(alice, _register(alice, second, first))
    there, [note], said = _placed(alice, alice.upload(case, mask, **options))
    assert there == first and said == [note] and "another one (CT angiography)" in note


def test_a_mask_says_that_its_series_was_a_guess_where_the_others_lie_elsewhere(alice):
    """Two days on one grid, and nothing tells on which the mask was drawn. The report alone said so."""
    case = alice.case()
    first, second = (_picture(alice, case, f"day {number}.nii", number) for number in range(2))
    voxels = np.zeros((40, 40, 30), dtype=np.uint8)
    voxels[12:20, 12:20, 10:16] = 1

    def told() -> tuple[str, list[str], list[str]]:
        done = alice.upload(case, {"tumor.nii": _nifti(voxels, GRID)})["result"]
        mask = alice.get(f"/segmentations/{done['segmentation_ids'][0]}").json()
        said = [item for item in done["warnings"] if item["code"] == "several_series_fit"]
        assert len(said) == 1 and "on which of them it was drawn" in said[0]["message"]
        return mask["series_id"], mask["limitations"], [item["severity"] for item in said]

    assert told() == (first, [], ["info"])  # both show the same place, so it does not matter
    _accept(alice, _register(alice, second, first))
    there, [note], severity = told()
    assert there == first and "choose the series" in note and severity == ["warning"]


def test_the_series_that_a_person_names_for_a_map_counts_for_a_mask_beside_it(alice):
    """The page suggests none for a map. Without it, the mask would lie on the map, which has its voxels."""
    case = alice.case()
    _add(alice, case, _scan(generate_uid()))
    second = _add(alice, case, _scan(generate_uid(), "Later", 5, apart=5))
    affine = np.array(alice.get(f"/series/{second}").json()["affine"])
    [mask] = (nib.Nifti1Image.from_bytes(file) for file in _mask_like(alice, second).values())
    mask.header.set_intent("label")
    values = np.random.default_rng(3).normal(0, 2, mask.shape).astype(np.float32)
    files = {"zstat1.nii": nib.Nifti1Image(values, affine).to_bytes(), "cluster.nii": mask.to_bytes()}
    done = alice.upload(case, files, kind="activation", reference_series_id=second)
    assert _placed(alice, done) == (second, [], []) and len(done["result"]["series_ids"]) == 1


def test_a_mask_that_came_before_its_series_is_given_to_it_without_a_word(alice):
    """It was kept on a grid of its own until then, which has the same voxels but shows no other images."""
    case = alice.case()
    first = _add(alice, case, _scan(generate_uid()))
    above, lesion = GRID.copy(), np.zeros((20, 20, 12), dtype=np.uint8)
    above[:3, 3], lesion[5:12, 5:12, 5:10] = (-20, -20, 20), 1
    mask = {"tumor_mask.nii": _nifti(lesion, above)}
    alone, _, _ = _placed(alice, alice.upload(case, mask, kind="mask"))
    second = _add(alice, case, _scan(generate_uid(), "CTA head", 5, apart=6))
    assert alone not in (first, second)
    done = alice.upload(case, mask, kind="mask", reference_series_id=second)
    assert _placed(alice, done) == (second, [], [])


def test_a_copy_from_before_it_was_noted_does_not_take_a_mask_by_its_coordinates(alice, rt):
    """It lies on a series whose file does not say how the patient lies in it. The copy does not tell it."""
    case = alice.case()
    first = _picture(alice, case, "t1.nii", affine=None)
    second = _picture(alice, case, "t2.nii", 1, affine=None)
    registration = _register(alice, second, first, "deformable")
    _accept(alice, registration)
    copy = registration["resampled_series_id"]
    with rt.db.write() as db:
        row = db.get_one(Series, copy)
        row.details = {key: value for key, value in row.details.items() if key != "orientation_source"}
        row.warnings = [item for item in row.warnings if item["code"] == "deformed"]
    alice.upload(case, {"Tumor.nii": _lesion()}, kind="mask")
    [found] = alice.get(f"/cases/{case}/segmentations").json()
    assert found["series_id"] not in (first, second, copy)


def test_series_that_know_their_frame_in_two_forms_are_of_one_examination(alice, rt):
    """One was stored with its identity before the frame was always replaced, the other one afterwards."""
    case, frame = alice.case(), generate_uid()
    old = _add(alice, case, _scan(frame), deidentify=False)
    with rt.db.write() as db:
        row = db.get_one(Series, old)
        row.frame_of_reference_uid = frame
        row.details = {key: value for key, value in row.details.items() if key != ORIGINAL_FRAME}
    _add(alice, case, _scan(frame, seed=5), deidentify=False)
    stored = alice.get(f"/series/{old}").json()
    lesion = np.zeros(stored["dims"], dtype=np.uint8)
    lesion[10:15, 20:28, 4:8] = 1
    alice.upload(case, {"tumor_mask.nii": nib.Nifti1Image(lesion, np.array(stored["affine"])).to_bytes()})
    [found] = alice.get(f"/cases/{case}/segmentations").json()
    assert found["series_id"] == old


# --------------------------------------------------- what a person says of a map says nothing of other scans


def _map_of(browser, case: str, named: str, like: str, seed: int = 1) -> str:
    """An activation map with the voxels of one series, given to one that may be another."""
    stored = browser.get(f"/series/{like}").json()
    values = np.random.default_rng(seed).normal(0, 2, stored["dims"]).astype(np.float32)
    files = {f"zstat{seed}.nii": nib.Nifti1Image(values, np.array(stored["affine"])).to_bytes()}
    options = {"kind": "activation", "reference_series_id": named}
    return browser.upload(case, files, **options)["result"]["series_ids"][0]


def _companions(rt, series: str) -> set[str]:
    """The other images of the case that an automatic segmentation of this series is given."""
    with rt.db.read() as db:
        row = db.get_one(Series, series)
        return {item.id for item, _ in Companions(db, db.get_one(Case, row.case_id), row).used}


@pytest.mark.parametrize("given_to", ["the reference", "another series of that day", "its own day"])
def test_a_map_does_not_make_another_examination_count_as_aligned(alice, rt, given_to):
    """The patient lay differently on the second day. What a person says of a map says nothing about that."""
    case, frame, one_grid = alice.case(), generate_uid(), given_to == "its own day"
    first = _add(alice, case, _scan(frame))
    again = _add(alice, case, _scan(frame, "Head again", seed=7, apart=3))
    second = _add(alice, case, _scan(generate_uid(), "Later", seed=5, apart=4 if one_grid else 5))
    named = {"the reference": first, "another series of that day": again}.get(given_to, second)
    shown = _map_of(alice, case, named, like=second)
    days = [{first, again}, {second}]
    days[0 if named == again else 1].add(shown)  # its voxels outweigh the reference, see Placement.follow
    if one_grid:
        days[0].add(_map_of(alice, case, first, like=first, seed=2))

    def are_apart() -> bool:
        lent = [_companions(rt, item) & other for day, other in (days, days[::-1]) for item in day]
        return _note(alice, second) == "warning" and not any(lent)

    assert are_apart()
    registration = _register(alice, second, first)
    _accept(alice, registration)
    assert _note(alice, second) is None and second in _companions(rt, first)
    alice.patch(f"/registrations/{registration['id']}", {"status": "rejected"})
    assert are_apart()


# ------------------------------------------------------------------ what a series leaves when it is deleted


def _copied(browser, case: str, *series: str) -> tuple[str, ...]:
    """A copy of a case, and in it the series with the same pictures."""
    copy = browser.post(f"/cases/{case}/duplicate", {"name": "Copy"}, 201).json()["id"]
    twins = browser.get(f"/cases/{copy}/series").json()
    wanted = (browser.get(f"/series/{item}").json() for item in series)
    keys = ("sequence", "description", "dims")
    found = ([twin["id"] for twin in twins if all(twin[key] == item[key] for key in keys)] for item in wanted)
    return copy, *(twin for [twin] in found)


def test_a_map_of_a_scan_that_was_deleted_does_not_pass_for_one_of_another_scan(alice, rt):
    """Both have one voxel grid, but the patient lay differently in them."""
    case = alice.case()
    first = _add(alice, case, _scan(generate_uid()))
    second = _add(alice, case, _scan(generate_uid(), "Later", seed=5))
    shown = _map_of(alice, case, second, like=second)

    def is_apart(shown: str, first: str) -> bool:
        return _note(alice, shown) is not None and shown not in _companions(rt, first)

    assert is_apart(shown, first)
    alice.delete(f"/series/{second}")
    assert is_apart(shown, first)
    _, *twins = _copied(alice, case, shown, first)
    assert is_apart(*twins)


def test_a_map_stays_with_its_examination_when_the_scan_that_was_named_is_deleted(alice, rt):
    """Of the other scans of the examination it is known that they have the same coordinates."""
    case, frames = alice.case(), [generate_uid(), generate_uid()]
    first, again = (_add(alice, case, _scan(frames[0], f"Head {n}", seed=n)) for n in range(2))
    later, last = (_add(alice, case, _scan(frames[1], f"Later {n}", seed=5 + n)) for n in range(2))
    near, far = (_map_of(alice, case, named, like=named, seed=n) for n, named in enumerate((again, later)))
    for series in (again, later):
        alice.delete(f"/series/{series}")
    assert _note(alice, near) is None and near in _companions(rt, first)
    assert _note(alice, far) is not None and far in _companions(rt, last) - _companions(rt, first)
    _accept(alice, _register(alice, last, first))
    assert alice.get(f"/series/{far}").json()["to_world"][0][3] == 25 and _note(alice, far) is None


def test_what_a_series_has_left_behind_stays_marked_when_it_is_deleted(alice):
    """A surface and a tract that lie where their series lay before it was registered 25 mm away."""

    def behind(case: str) -> list[bool]:
        found = [alice.get(f"/cases/{case}/{kind}").json() for kind in ("meshes", "tractograms")]
        return [item["outdated"] for items in found for item in sorted(items, key=lambda item: item["name"])]

    def bring(series: str, *names: str) -> None:
        files = dict(zip(names, (_ball(), _bundle()), strict=True))
        alice.upload(case, files, reference_series_id=series, mesh_space="RAS")

    case, frame = alice.case(), generate_uid()
    first = _add(alice, case, _scan(frame))
    again = _add(alice, case, _scan(frame, "Head again", seed=7, apart=3))
    second = _add(alice, case, _scan(generate_uid(), "Later", seed=5, apart=5))
    bring(first, "A.stl", "A.trk")
    bring(second, "B.stl", "B.trk")
    assert behind(case) == [False] * 4
    _accept(alice, _register(alice, second, first))
    assert behind(case) == [False, True] * 2
    for series in (second, first):  # the last one is the reference series, whose place the third one takes
        alice.delete(f"/series/{series}")
        assert behind(case) == behind(_copied(alice, case)[0]) == [False, True] * 2
    for mesh in alice.get(f"/cases/{case}/meshes").json():
        body = {"series_id": again, "name": "Mask"}
        made = alice.post(f"/meshes/{mesh['id']}/voxelize", body, 409 if mesh["outdated"] else 201).json()
        assert made.get("code") == ("series_moved" if mesh["outdated"] else None)


def test_what_was_imported_goes_by_the_rest_of_its_examination_once_its_series_is_gone(alice):
    """The examination is registered once more after that. A surface and a tract of it stay where they lie."""
    case, frame = alice.case(), generate_uid()
    first = _add(alice, case, _scan(generate_uid()))
    named = _add(alice, case, _scan(frame, "Later", seed=5, apart=5))
    other = _add(alice, case, _scan(frame, "Later again", seed=7, apart=3))

    def behind() -> list[bool]:
        found = [alice.get(f"/cases/{case}/{kind}").json() for kind in ("meshes", "tractograms")]
        return [item["outdated"] for items in found for item in items]

    _accept(alice, _register(alice, other, first))
    alice.upload(case, {"A.stl": _ball(), "A.trk": _bundle()}, reference_series_id=named, mesh_space="RAS")
    assert behind() == [False, False]
    alice.delete(f"/series/{named}")
    assert behind() == [False, False]
    [registration] = alice.get(f"/cases/{case}/registrations").json()
    alice.patch(f"/registrations/{registration['id']}", {"status": "rejected"})
    assert behind() == [True, True]
    alice.delete(f"/series/{other}")
    assert behind() == [True, True]


# ---------------------------------------------------------------------- notes on the series themselves


def test_the_report_tells_of_series_that_are_not_whole(alice):
    """Their notes stand in the list of series, and a check mark over the report would keep people from it."""
    case, picture = alice.case(), np.random.default_rng(0).integers(0, 900, (20, 24, 16), dtype=np.int16)

    def told(files: dict[str, bytes]) -> list[str]:
        found = alice.upload(case, files)["result"]["warnings"]
        return [note["message"] for note in found if note["code"] == "series_faults"]

    whole = _scan(generate_uid())
    assert told(whole) == []
    [first] = told({name: whole[name] for number, name in enumerate(whole) if number not in (5, 6)})
    assert first.startswith("One imported series has a serious note, for example that images are missing")
    [both] = told({"t1.nii": _nifti(picture, None), "t2.nii": _nifti(picture[::-1], None)})
    assert both.startswith("2 imported series have serious notes")
    # Images 7 to 50 of a dynamic series of five points in time with 12 slices each: three of them are whole
    frame, points = generate_uid(), []
    for number in range(5):
        for image in map(pydicom.dcmread, map(io.BytesIO, _scan(frame, seed=number).values())):
            image.InstanceNumber += 12 * number
            points.append(image)
    first, sent = points[0], {}
    for image in points[6:50]:
        image.SeriesInstanceUID, image.StudyInstanceUID = first.SeriesInstanceUID, first.StudyInstanceUID
        content = io.BytesIO()
        image.save_as(content, enforce_file_format=True)
        sent[f"{image.InstanceNumber:03d}.dcm"] = content.getvalue()
    [left_out] = told(sent)
    assert "images are missing or were left out" in left_out
