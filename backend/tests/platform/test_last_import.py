"""What the files of an upload say about where they belong, from the upload to the answer of the server."""

from __future__ import annotations

import gzip
import io
import json
import zipfile

import nibabel as nib
import numpy as np
import pydicom
import pytest
from pydicom.dataset import Dataset, FileMetaDataset
from pydicom.uid import CTImageStorage, ExplicitVRLittleEndian, generate_uid

from neuroptra.imaging.types import ORIGINAL_FRAME
from neuroptra.models import Segmentation, SegmentationVersion, Series
from neuroptra.services.builds import SIMULATED

pytestmark = pytest.mark.real_library


def _scan(frame: str, name: str = "Head", seed: int = 0) -> dict[str, bytes]:
    """A CT with a pattern in it, always on the same grid."""
    study, series, files = generate_uid(), generate_uid(), {}
    r, c = np.meshgrid(np.arange(40), np.arange(40), indexing="ij")
    for number in range(12):
        image = Dataset()
        image.SOPClassUID, image.SOPInstanceUID, image.Modality = CTImageStorage, generate_uid(), "CT"
        image.StudyInstanceUID, image.SeriesInstanceUID, image.FrameOfReferenceUID = study, series, frame
        image.SeriesDescription, image.InstanceNumber = name, number + 1
        image.ImagePositionPatient = [-60, -60, 4 * number - 20]
        image.ImageOrientationPatient, image.PixelSpacing = [1, 0, 0, 0, 1, 0], [3, 3]
        image.SliceThickness, image.RescaleSlope, image.RescaleIntercept = 4, 1, -1024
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
    """Names and structures too, in the file that holds them all."""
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
        assert [after[key] for key in ("name", "structure", "series_id", "voxel_count")] == [
            before[key] for key in ("name", "structure", "series_id", "voxel_count")
        ]
        assert after["method"] == "imported"
        voxels = [alice.get(f"/segmentations/{item}/mask").content for item in (identifier, before["id"])]
        assert voxels[0] == voxels[1]
