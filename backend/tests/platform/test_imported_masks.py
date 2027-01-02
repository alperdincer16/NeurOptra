"""Segmentations of other programs, from the upload to the place of the stored mask in the case."""

from __future__ import annotations

import io
import math

import highdicom as hd
import numpy as np
import pydicom
import pytest
from pydicom.dataset import Dataset, FileMetaDataset
from pydicom.sr.codedict import codes
from pydicom.uid import CTImageStorage, ExplicitVRLittleEndian, generate_uid

pytestmark = pytest.mark.real_library

TUMOR, RADIUS = np.array([12.0, -8.0, 14.0]), 11.0


def _scan(degrees: float = 0.0, distance: float = 4.0) -> list[Dataset]:
    """A CT of a head with a tumor, in slices tilted by ``degrees`` that advance along the table.

    They are 4 mm thick and ``distance`` mm apart.
    """
    down = np.array([0.0, math.cos(math.radians(degrees)), math.sin(math.radians(degrees))])
    study, series, frame = generate_uid(), generate_uid(), generate_uid()
    images = []
    for number in range(int(96 / distance)):
        image = Dataset()
        image.SOPClassUID, image.SOPInstanceUID, image.Modality = CTImageStorage, generate_uid(), "CT"
        image.StudyInstanceUID, image.SeriesInstanceUID, image.FrameOfReferenceUID = study, series, frame
        image.SeriesDescription, image.InstanceNumber = "Head", number + 1
        first = np.array([-62.0, 0.0, distance * number - 46.0]) - 62.0 * down
        image.ImagePositionPatient = [f"{value:.5f}" for value in first]
        image.ImageOrientationPatient = [1, 0, 0, *(f"{value:.8f}" for value in down)]
        image.PixelSpacing, image.SliceThickness = [2, 2], 4
        image.RescaleSlope, image.RescaleIntercept = 1, -1024
        image.Rows = image.Columns = 63
        image.SamplesPerPixel, image.PhotometricInterpretation = 1, "MONOCHROME2"
        image.BitsAllocated = image.BitsStored = 16
        image.HighBit, image.PixelRepresentation = 15, 0
        points = _points(image)
        skull = np.linalg.norm(points / [58, 58, 70], axis=-1)
        value = np.where(skull < 0.9, 1024 + 35, np.where(skull < 1, 1024 + 900, 24))
        value = np.where(_inside(points), 1024 + 80, value) + np.rint(3 * np.sin(points[..., 0] / 5))
        image.PixelData = value.astype("<u2").tobytes()
        image.file_meta = FileMetaDataset()
        image.file_meta.TransferSyntaxUID = ExplicitVRLittleEndian
        images.append(image)
    return images


def _points(image: Dataset) -> np.ndarray:
    """Where the header of a slice puts its pixels in the patient (RAS, mm)."""
    x, y = np.array(image.ImageOrientationPatient, float).reshape(2, 3)
    r, c = np.meshgrid(np.arange(63), np.arange(63), indexing="ij")
    lps = np.array(image.ImagePositionPatient, float) + 2.0 * (c[..., None] * x + r[..., None] * y)
    return lps * [-1, -1, 1]


def _inside(points: np.ndarray) -> np.ndarray:
    return np.linalg.norm(points - TUMOR, axis=-1) <= RADIUS


def _files(images: list[Dataset]) -> dict[str, bytes]:
    found = {}
    for number, image in enumerate(images):
        content = io.BytesIO()
        image.save_as(content, enforce_file_format=True)
        found[f"{number:03d}.dcm"] = content.getvalue()
    return found


def _drawn_on(images: list[Dataset], every_slice: bool = False, step: int = 1) -> dict[str, bytes]:
    """The tumor as another program stores it, with or without the slices that do not show it.

    With a ``step`` of 2 it was drawn on every second slice only.
    """
    kind = codes.SCT.MorphologicallyAbnormalStructure, codes.SCT.Neoplasm
    segment = hd.seg.SegmentDescription(1, "Tumor", *kind, hd.seg.SegmentAlgorithmTypeValues.MANUAL)
    pixels = np.stack([_inside(_points(image)) for image in images]).astype(np.uint8)
    pixels[np.arange(len(images)) % step > 0] = 0
    stored = [pydicom.dcmread(io.BytesIO(content)) for content in _files(images).values()]
    maker = "Maker", "Model", "1", "0"
    found = hd.seg.Segmentation(
        stored,
        pixels,
        "BINARY",
        [segment],
        hd.UID(),
        1,
        hd.UID(),
        1,
        *maker,
        omit_empty_frames=not every_slice,
    )
    content = io.BytesIO()
    found.save_as(content)
    return {"seg.dcm": content.getvalue()}


def _segmentation(browser, result: dict) -> tuple[dict, dict, np.ndarray]:
    """The only segmentation of an upload, its series, and the center of its mask in the case (mm)."""
    [found] = result["segmentation_ids"]
    segmentation = browser.get(f"/segmentations/{found}").json()
    series = browser.get(f"/series/{segmentation['series_id']}").json()
    raw = browser.get(f"/segmentations/{found}/mask").content
    index = np.argwhere(np.frombuffer(raw, np.uint8).reshape(series["dims"], order="F"))
    place = np.array(series["to_world"]) @ np.array(series["affine"])
    return segmentation, series, index.mean(axis=0) @ place[:3, :3].T + place[:3, 3]


@pytest.mark.parametrize("degrees", [0, 15])
def test_a_segmentation_lies_where_it_was_drawn(alice, degrees):
    case, images = alice.case(), _scan(degrees)
    [scan] = alice.upload(case, _files(images))["result"]["series_ids"]
    result = alice.upload(case, _drawn_on(images))["result"]
    assert not result["rejected"]
    segmentation, _, center = _segmentation(alice, result)
    assert segmentation["series_id"] == scan
    assert np.linalg.norm(center - TUMOR) < 0.5


def _without_distance(files: dict[str, bytes]) -> dict[str, bytes]:
    """Many programs write how thick the slices are, but not how far they are apart."""
    found = {}
    for name, content in files.items():
        dataset, changed = pydicom.dcmread(io.BytesIO(content)), io.BytesIO()
        del dataset.SharedFunctionalGroupsSequence[0].PixelMeasuresSequence[0].SpacingBetweenSlices
        dataset.save_as(changed)
        found[name] = changed.getvalue()
    return found


@pytest.mark.parametrize("together", [True, False], ids=["one upload", "later"])
def test_a_segmentation_of_a_scan_with_gaps_between_its_slices_loses_nothing(alice, together):
    case, images = alice.case(), _scan(distance=7.5)
    scan, drawn = _files(images), _without_distance(_drawn_on(images))
    if together:
        result = alice.upload(case, scan | drawn)["result"]
    else:
        alice.upload(case, scan)
        result = alice.upload(case, drawn)["result"]
        assert not result["warnings"]
    assert not result["rejected"]
    assert not {"mask_resampled", "undrawn_slices"} & {entry["code"] for entry in result["warnings"]}
    segmentation, series, center = _segmentation(alice, result)
    assert series["modality"] == "CT" and series["dims"][2] == len(images)  # not on a grid of its own
    pixels = sum(np.count_nonzero(_inside(_points(image))) for image in images)
    assert segmentation["voxel_count"] == pixels
    assert segmentation["volume_ml"] == pytest.approx(pixels * 2 * 2 * 7.5 / 1000, rel=1e-3)
    assert not segmentation["limitations"]
    assert np.linalg.norm(center - TUMOR) < 0.5


def test_slices_that_nobody_drew_on_are_named(alice):
    """The mask is too small then, and whoever sees its volume has to know."""
    case, images = alice.case(), _scan()
    alice.upload(case, _files(images))
    result = alice.upload(case, _without_distance(_drawn_on(images, step=2)))["result"]
    [warning] = result["warnings"]
    assert warning["code"] == "undrawn_slices"
    assert warning["message"].startswith("Between the outlines of 'Tumor' lies 1 slice without one.")
    segmentation, _, _ = _segmentation(alice, result)
    pixels = sum(np.count_nonzero(_inside(_points(image))) for image in images[::2])
    assert segmentation["voxel_count"] == pixels
    [note] = segmentation["limitations"]
    assert "lies 1 slice without one. It was left empty" in note and "volume is too small" in note


def _is_aligned(browser, series_id: str) -> bool:
    """Whether the case says that the place of this series among the others is known."""
    warnings = browser.get(f"/series/{series_id}").json()["warnings"]
    return "unregistered" not in {entry["code"] for entry in warnings}


@pytest.mark.parametrize("every_slice", [False, True], ids=["own matrix", "same matrix"])
def test_a_segmentation_of_another_examination_waits_for_its_scan(alice, every_slice):
    """Both scans have the same protocol, so their grids are equal. The patient lay differently."""
    case, images = alice.case(), _scan()
    [other] = alice.upload(case, _files(_scan()))["result"]["series_ids"]
    result = alice.upload(case, _drawn_on(images, every_slice))["result"]
    assert not result["rejected"]
    assert [entry["code"] for entry in result["warnings"]] == ["mask_without_series"]
    segmentation, grid, center = _segmentation(alice, result)
    assert segmentation["series_id"] != other and grid["modality"] == "OTHER"
    assert not _is_aligned(alice, grid["id"])

    # The scan it was drawn on lies where the mask does, whatever place both have in the case
    [scan] = alice.upload(case, _files(images))["result"]["series_ids"]
    assert not _is_aligned(alice, scan)
    scan, grid = alice.get(f"/series/{scan}").json(), alice.get(f"/series/{grid['id']}").json()
    assert scan["to_world"] == grid["to_world"]
    assert np.linalg.norm(center - TUMOR) < 0.5


@pytest.mark.parametrize("every_slice", [False, True], ids=["own matrix", "same matrix"])
def test_scans_that_follow_a_segmentation_are_told_apart(alice, every_slice):
    case, images = alice.case(), _scan()
    alice.upload(case, _drawn_on(images, every_slice))  # its grid becomes the reference of the case
    [other] = alice.upload(case, _files(_scan()))["result"]["series_ids"]
    assert not _is_aligned(alice, other)
    [scan] = alice.upload(case, _files(images))["result"]["series_ids"]
    assert _is_aligned(alice, scan) and not _is_aligned(alice, other)


def _with(files: dict[str, bytes], **changes: str) -> dict[str, bytes]:
    """The same files with other header values."""
    found = {}
    for name, content in files.items():
        dataset, changed = pydicom.dcmread(io.BytesIO(content)), io.BytesIO()
        for keyword, value in changes.items():
            setattr(dataset, keyword, value)
        dataset.save_as(changed)
        found[name] = changed.getvalue()
    return found


@pytest.mark.parametrize("silent", ["the mask", "the scan"])
@pytest.mark.parametrize("deidentify", [True, False], ids=["removed", "kept"])
def test_a_segmentation_says_that_its_scan_is_not_in_the_case(alice, silent, deidentify):
    """Without a frame of reference in one of the files, only the series that the mask names can tell."""
    case, scan, drawn = alice.case(), _files(_scan()), _drawn_on(_scan())
    if silent == "the mask":
        drawn = _with(drawn, FrameOfReferenceUID="")
    else:
        scan = _with(scan, FrameOfReferenceUID="")
    alice.upload(case, scan, deidentify=deidentify)
    result = alice.upload(case, drawn, deidentify=deidentify)["result"]
    [warning] = result["warnings"]
    assert warning["code"] == "source_series_missing"
    segmentation, _, _ = _segmentation(alice, result)
    assert segmentation["limitations"] == [warning["message"]]


def test_a_segmentation_with_a_frame_of_its_own_finds_the_scan_that_it_names(alice):
    case, images = alice.case(), _scan()
    [scan] = alice.upload(case, _files(images))["result"]["series_ids"]
    drawn = _with(_drawn_on(images), FrameOfReferenceUID=generate_uid())
    result = alice.upload(case, drawn)["result"]
    segmentation, _, center = _segmentation(alice, result)
    assert segmentation["series_id"] == scan and not result["warnings"]
    assert np.linalg.norm(center - TUMOR) < 0.5


def test_a_segmentation_on_every_second_one_of_overlapping_slices_stays_as_it_was_drawn(alice):
    """The slices are 4 mm thick and 2 mm apart, so by the file nothing is missing between the outlines."""
    case, images = alice.case(), _scan(distance=2.0)
    alice.upload(case, _files(images))
    result = alice.upload(case, _without_distance(_drawn_on(images, step=2)))["result"]
    assert [entry["code"] for entry in result["warnings"]] == ["undrawn_slices"]
    segmentation, _, _ = _segmentation(alice, result)
    drawn = sum(np.count_nonzero(_inside(_points(image))) for image in images[::2])
    assert segmentation["voxel_count"] == drawn
