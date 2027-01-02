"""Segmentation files of other programs: where their masks lie, what they are called, what they may take."""

from __future__ import annotations

import copy
import time
import tracemalloc
from collections.abc import Callable, Iterator, Sequence
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import highdicom as hd
import nibabel as nib
import numpy as np
import pydicom
import pytest
from dicom_factory import Series, ramp
from imaging_helpers import ball, codes, dice, errors, ingest, only
from pydicom.sr.codedict import codes as dicom_codes

from neuroptra.imaging import masks
from neuroptra.imaging.geometry import apply_affine, shear_degrees
from neuroptra.imaging.types import GridReference, ImportedMask, Volume
from neuroptra.segmentation.exporters import export_masks

Outline = Callable[[np.ndarray], np.ndarray]  # whether something was drawn at points in space (RAS, mm)

HIGH, LOW, RADIUS = (10.0, 5.0, 30.0), (10.0, 5.0, -40.0), 9.0


def _around(center: Sequence[float], radius: float = RADIUS) -> Outline:
    return lambda points: np.linalg.norm(points - np.asarray(center), axis=-1) <= radius


def _tilted(folder: Path, degrees: float, **changes: Any) -> Series:
    """A CT whose slices advance along the table although they are tilted against it."""
    a = np.radians(degrees)
    settings: dict[str, Any] = {
        "scene": ramp,
        "orientation": np.array([1.0, 0, 0, 0, np.cos(a), np.sin(a)]),
        "direction": np.array([0, 0, 1.0]),
        "modality": "CT",
        "intercept": -1024,
        "dtype": "uint16",
    }
    return Series(folder, **(settings | changes))


def _points(image: pydicom.Dataset) -> np.ndarray:
    """RAS position of every pixel of a slice, as its own header says."""
    x, y = (
        np.array(image.ImageOrientationPatient[:3], float),
        np.array(image.ImageOrientationPatient[3:], float),
    )
    r, c = np.meshgrid(np.arange(image.Rows), np.arange(image.Columns), indexing="ij")
    between_rows, between_columns = (float(value) for value in image.PixelSpacing)
    lps = np.array(image.ImagePositionPatient, float) + (
        c[..., None] * between_columns * x + r[..., None] * between_rows * y
    )
    return lps * np.array([-1.0, -1.0, 1.0])


def _draw(
    files: Sequence[Path],
    segments: dict[str, Outline],
    path: Path,
    kind: str = "BINARY",
    omit: bool = True,
    slices: Sequence[int] | None = None,
    change: Callable[[pydicom.Dataset], None] | None = None,
    levels: dict[str, float] | None = None,
) -> Path:
    """A segmentation that another program drew on the slices of a series.

    What is drawn is decided at the position of every pixel in space. ``omit`` leaves out the slices
    without an outline, as most programs do; ``slices`` are the only ones on which something was drawn.
    ``levels`` are the probabilities within a fractional segment, 90 % if nothing is said.
    """
    images = [pydicom.dcmread(file) for file in files]
    normal = np.cross(images[0].ImageOrientationPatient[:3], images[0].ImageOrientationPatient[3:])
    images.sort(key=lambda image: float(np.array(image.ImagePositionPatient, float) @ normal))
    pixels = np.stack(
        [
            np.stack([outline(_points(image)) for outline in segments.values()], axis=-1)
            & (slices is None or number in slices)
            for number, image in enumerate(images)
        ]
    )
    descriptions = [
        hd.seg.SegmentDescription(
            number,
            name,
            dicom_codes.SCT.MorphologicallyAbnormalStructure,
            dicom_codes.SCT.Neoplasm,
            hd.seg.SegmentAlgorithmTypeValues.MANUAL,
        )
        for number, name in enumerate(segments, start=1)
    ]
    inside = np.array([(levels or {}).get(name, 0.9) for name in segments], dtype=np.float32)
    found = hd.seg.Segmentation(
        images,
        pixels * inside if kind == "FRACTIONAL" else pixels.astype(np.uint8),
        kind,
        descriptions,
        hd.UID(),
        1,
        hd.UID(),
        1,
        "Maker",
        "Model",
        "1",
        "0",
        omit_empty_frames=omit,
    )
    found.save_as(path)
    if change is not None:
        dataset = pydicom.dcmread(path)
        change(dataset)
        dataset.save_as(path)
    return path


_NRRD_TYPES = {
    "uint8": "uint8",
    "uint16": "uint16",
    "int16": "int16",
    "float32": "float",
    "float64": "double",
}


def _nrrd(path: Path, data: np.ndarray, *custom: str, encoding: str = "utf-8", **changes: str) -> Path:
    """An NRRD image with voxels of 2 mm around the middle. Axes before the last three are no axes of space.

    ``custom`` are further lines of the header; ``changes`` replace fields of it, written with _ for spaces.
    """
    before = data.ndim - 3
    origin = [-(size - 1.0) for size in data.shape[before:]]
    fields = {
        "type": _NRRD_TYPES[data.dtype.name],
        "dimension": str(data.ndim),
        "sizes": " ".join(str(size) for size in data.shape),
        "space": "right-anterior-superior",
        "space directions": "none " * before + "(2,0,0) (0,2,0) (0,0,2)",
        "kinds": "list " * before + "domain domain domain",
        "space origin": "({},{},{})".format(*origin),
        "endian": "little",
        "encoding": "raw",
    } | {name.replace("_", " "): value for name, value in changes.items()}
    lines = ["NRRD0004", *(f"{name}: {value}" for name, value in fields.items()), *custom]
    path.write_bytes("\n".join(lines).encode(encoding) + b"\n\n" + data.tobytes(order="F"))
    return path


def _segment(number: int, name: str, label: int = 1, layer: int = 0) -> list[str]:
    """What the header of a 3D Slicer segmentation says about one segment."""
    values = {"ID": f"Segment_{number}", "Name": name, "LabelValue": label, "Layer": layer}
    return [f"Segment{number}_{key}:={value}" for key, value in values.items()]


@contextmanager
def _taking_at_most(limit: int) -> Iterator[None]:
    """Whatever is done here allocates no more than this many bytes at the same time."""
    tracemalloc.start()
    try:
        yield
        assert tracemalloc.get_traced_memory()[1] < limit
    finally:
        tracemalloc.stop()


@dataclass(slots=True)
class _Named(GridReference):
    """A known series that the platform passes on with its UID."""

    series_uid: str | None = None


def _known(volume: Volume, named: bool = False) -> GridReference:
    """An imported series as the platform passes it on with a later upload."""
    known = _Named(volume.dims, volume.affine, volume.frame_of_reference_uid)
    known.series_uid = volume.series_uid if named else None
    return known


def _without_distance(dataset: pydicom.Dataset) -> None:
    """Many programs write how thick the slices are, but not how far they are apart."""
    dataset.SharedFunctionalGroupsSequence[0].PixelMeasuresSequence[0].pop("SpacingBetweenSlices", None)


def _without_frame(dataset: pydicom.Dataset) -> None:
    """Many files leave out in which frame of reference they were drawn."""
    dataset.FrameOfReferenceUID = ""


def _center(item: ImportedMask, volume: Volume) -> np.ndarray:
    return apply_affine(volume.affine, np.argwhere(item.mask.data)).mean(axis=0)


# ------------------------------------------------------------------------------------ tilted gantry


@pytest.mark.parametrize("omit", [True, False], ids=["drawn slices only", "all slices"])
@pytest.mark.parametrize("degrees", [8, 15, -12])
def test_masks_on_a_tilted_ct_lie_where_they_were_drawn(tmp_path: Path, degrees: float, omit: bool) -> None:
    files = _tilted(tmp_path / "ct", degrees).write()
    segments = {"Tumor": _around(HIGH), "Edema": _around(LOW)}
    drawn = _draw(files, segments, tmp_path / "seg.dcm", omit=omit)
    together = ingest([*files, drawn], tmp_path / "together")
    [volume] = together.volumes
    assert errors(volume, ramp)[volume.data > -1024].max() < 3  # the images lie where they belong
    later = ingest([drawn], tmp_path / "later", [_known(volume)])

    assert [item.upload_volume_index for item in together.masks] == [0, 0]
    assert [item.reference_index for item in later.masks] == [0, 0]
    for result in (together, later):
        assert not result.rejected
        for item, center in zip(result.masks, (HIGH, LOW), strict=True):
            assert item.mask.data.shape == volume.dims
            assert np.linalg.norm(_center(item, volume) - center) < 0.4  # pixels of 2 x 2.5 mm
            assert dice(item.mask.data, ball(volume.dims, volume.affine, center, RADIUS)) > 0.94


@pytest.mark.parametrize("kind", ["BINARY", "FRACTIONAL", "LABELMAP"])
def test_a_mask_on_tilted_slices_without_their_series_gets_a_grid_at_right_angles(
    tmp_path: Path, kind: str
) -> None:
    files = _tilted(tmp_path / "ct", 15).write()
    segments = {"Tumor": _around(HIGH), "Edema": _around(LOW)}
    result = ingest([_draw(files, segments, tmp_path / "seg.dcm", kind)], tmp_path / "work")
    assert not result.rejected and len(result.masks) == 2
    for item, center in zip(result.masks, (HIGH, LOW), strict=True):
        assert item.volume is result.masks[0].volume and item.volume is not None
        assert shear_degrees(item.volume.affine) < 0.01  # as the images of such a scan
        assert np.linalg.norm(_center(item, item.volume) - center) < 0.4
        assert dice(item.mask.data, ball(item.volume.dims, item.volume.affine, center, RADIUS)) > 0.94
        assert any("displaced sideways" in note for note in item.mask.limitations)
    assert {"mask_without_series", "gantry_tilt"} <= codes(result.masks[0].volume.warnings)


@pytest.mark.parametrize("degrees", [0, 15])
@pytest.mark.parametrize(
    "slices", [(12,), (5, 25), (3, 10, 28), range(0, 33, 2)], ids=["one", "two", "three", "half"]
)
@pytest.mark.parametrize("way", ["one upload", "later", "later, named"])
def test_slices_without_an_outline_stay_empty(
    tmp_path: Path, slices: Sequence[int], degrees: float, way: str
) -> None:
    files = _tilted(tmp_path / "ct", degrees).write()
    volume = only(ingest(files, tmp_path / "images"))
    outline = {"Tumor": _around((0, 0, 0), 60)}
    drawn = _draw(files, outline, tmp_path / "seg.dcm", slices=slices, change=_without_distance)
    if way == "one upload":
        result = ingest([*files, drawn], tmp_path / "work")
    else:
        result = ingest([drawn], tmp_path / "work", [_known(volume, way.endswith("named"))])
    [item] = result.masks
    filled = item.mask.data.sum(axis=(0, 1))
    assert np.flatnonzero(filled).tolist() == list(slices)
    dataset = pydicom.dcmread(drawn)
    places = [group.PlanePositionSequence[0] for group in dataset.PerFrameFunctionalGroupsSequence]
    upward = np.argsort([float(place.ImagePositionPatient[2]) for place in places])
    stored = dataset.pixel_array.reshape(len(slices), -1).sum(axis=1)[upward]
    assert filled[list(slices)].tolist() == stored.tolist()  # not a pixel gained or lost

    # The structure passes through the slices between them, so its volume is too small
    between = slices[-1] - slices[0] + 1 - len(slices)
    said = [entry.message for entry in result.warnings if entry.code == "undrawn_slices"]
    notes = [note for note in item.mask.limitations if "without one" in note]
    assert len(said) == len(notes) == (between > 0)
    assert all(f"lie {between} slices" in text for text in said + notes)
    if not degrees:  # every pixel lies on one of the series
        assert codes(result.warnings) <= {"undrawn_slices", "facial_features"}
        assert item.mask.limitations == notes


def _cropped(dataset: pydicom.Dataset, lower: float = 0.0) -> None:
    """Keeps a small window around the outline of every frame, and of every other one ``lower`` pixels off."""
    size, windows = 14, []
    for number, frame in enumerate(dataset.pixel_array):
        rows, columns = np.nonzero(frame)
        top, left = int(rows.mean()) - 7 - number % 3, int(columns.mean()) - 7 + number % 2
        window = frame[top : top + size, left : left + size]
        assert window.shape == (size, size) and window.sum() == frame.sum()
        windows.append(window)
        place = dataset.PerFrameFunctionalGroupsSequence[number].PlanePositionSequence[0]
        x, y, z = (float(value) for value in place.ImagePositionPatient)
        place.ImagePositionPatient = [x + 2.5 * left, y + 2.0 * (top + lower * (number % 2)), z]
    dataset.Rows = dataset.Columns = size
    data = np.packbits(np.stack(windows).reshape(-1), bitorder="little").tobytes()
    dataset.PixelData = data + b"\0" * (len(data) % 2)


def test_frames_with_places_of_their_own_are_put_together(tmp_path: Path) -> None:
    files = _tilted(tmp_path / "ct", 0).write()
    volume = only(ingest(files, tmp_path / "images"))
    truth = ball(volume.dims, volume.affine, HIGH, RADIUS)
    segments = {"Tumor": _around(HIGH)}
    whole = _draw(files, segments, tmp_path / "whole.dcm", change=_cropped)
    result = ingest([whole], tmp_path / "a", [_known(volume)])
    assert np.array_equal(result.masks[0].mask.data, truth) and not result.masks[0].mask.limitations
    # Every second window lies half a pixel lower: rounding it is said, and moves it by no more than that
    between = _draw(files, segments, tmp_path / "between.dcm", change=lambda ds: _cropped(ds, 0.4))
    [item] = ingest([between], tmp_path / "b", [_known(volume)]).masks
    assert np.linalg.norm(_center(item, volume) - HIGH) < 1.0
    assert any("nearest pixel" in note for note in item.mask.limitations)


def test_masks_on_thin_tilted_slices_are_read(tmp_path: Path) -> None:
    """The distance of such slices is no round number, so a rounded one no longer fits the last of them."""
    files = _tilted(tmp_path / "ct", 15, offsets=np.arange(-20, 21, 0.625), rows=40, columns=32).write()
    volume = only(ingest(files, tmp_path / "images"))
    center = (5.0, 3.0, 4.0)
    drawn = _draw(files, {"Tumor": _around(center)}, tmp_path / "seg.dcm")
    [item] = ingest([drawn], tmp_path / "work", [_known(volume)]).masks
    assert np.linalg.norm(_center(item, volume) - center) < 0.2
    assert dice(item.mask.data, ball(volume.dims, volume.affine, center, RADIUS)) > 0.94


@pytest.mark.parametrize("thickness", ["1.25", "1.207"], ids=["along the table", "across the slices"])
def test_positions_that_were_rounded_to_a_tenth_of_a_millimeter_are_good_enough(
    tmp_path: Path, thickness: str
) -> None:
    """No distance of two slices is exact then, and small errors add up over the gap between two outlines."""

    def rounded(dataset: pydicom.Dataset) -> None:
        for group in dataset.PerFrameFunctionalGroupsSequence:
            [place] = group.PlanePositionSequence
            place.ImagePositionPatient = [round(float(value), 1) for value in place.ImagePositionPatient]

    header = {"SliceThickness": thickness}
    scan = _tilted(tmp_path / "ct", 15, offsets=np.arange(-40, 41, 1.25), rows=40, columns=32, header=header)
    volume = only(ingest(files := scan.write(), tmp_path / "images"))
    centers = {"Tumor": (5.0, 3.0, 28.0), "Edema": (5.0, 3.0, -28.0)}
    outlines = {name: _around(center, 7) for name, center in centers.items()}
    drawn = _draw(files, outlines, tmp_path / "seg.dcm", change=rounded)
    result = ingest([drawn], tmp_path / "work", [_known(volume)])
    assert not result.rejected
    for item, center in zip(result.masks, centers.values(), strict=True):
        assert np.linalg.norm(_center(item, volume) - center) < 0.4


def test_our_own_segmentation_of_a_tilted_ct_comes_back_unchanged(tmp_path: Path) -> None:
    volume = only(ingest(_tilted(tmp_path / "ct", 15).write(), tmp_path / "images"))
    tumor, edema = (ball(volume.dims, volume.affine, center, RADIUS) for center in (HIGH, LOW))
    drawn = [("Tumor", "tumor", "#33cc77", tumor), ("Edema", "edema", "#3355cc", edema)]
    [(name, content)] = export_masks(drawn, volume.affine, volume, volume.source_files, "dicom-seg", True)
    (tmp_path / name).write_bytes(content)
    result = ingest([tmp_path / name], tmp_path / "work", [_known(volume)])
    assert not result.warnings
    for item, mask in zip(result.masks, (tumor, edema), strict=True):
        assert np.array_equal(item.mask.data, mask) and not item.mask.limitations


@pytest.mark.parametrize("thickness", [2.0, 5.0], ids=["gaps between slices", "overlapping slices"])
def test_slices_need_not_be_as_thick_as_they_are_apart(tmp_path: Path, thickness: float) -> None:
    files = Series(tmp_path / "mr", header={"SliceThickness": thickness}).write()  # 3 mm apart
    volume = only(ingest(files, tmp_path / "images"))
    drawn = _draw(files, {"Tumor": _around(HIGH)}, tmp_path / "seg.dcm", change=_without_distance)
    for references in ([_known(volume)], []):
        [item] = ingest([drawn], tmp_path / f"work{len(references)}", references).masks
        found = item.volume or volume
        assert found.spacing[2] == pytest.approx(3.0)
        assert np.array_equal(item.mask.data, ball(found.dims, found.affine, HIGH, RADIUS))


@pytest.mark.parametrize("changed", ["orientation", "pixel size"])
def test_slices_that_do_not_belong_together_are_refused(tmp_path: Path, changed: str) -> None:
    def alter(dataset: pydicom.Dataset) -> None:
        shared = dataset.SharedFunctionalGroupsSequence[0]
        name = "PlaneOrientationSequence" if changed == "orientation" else "PixelMeasuresSequence"
        for group in dataset.PerFrameFunctionalGroupsSequence:
            setattr(group, name, copy.deepcopy(getattr(shared, name)))
        delattr(shared, name)
        [item] = getattr(dataset.PerFrameFunctionalGroupsSequence[3], name)
        if changed == "orientation":
            item.ImageOrientationPatient = [1, 0, 0, 0, 0, -1]
        else:
            item.PixelSpacing = [1, 1.25]

    files = Series(tmp_path / "mr").write()
    drawn = _draw(files, {"Tumor": _around(HIGH)}, tmp_path / "seg.dcm", change=alter)
    result = ingest([drawn], tmp_path / "work")
    assert not result.masks
    assert "different orientation" in result.rejected[0][1]


MIDDLE, WIDE = (4.0, 6.0, 0.0), 20.0


def _spaced(
    folder: Path, thickness: float, distance: float, stated: float | None = None, every: int = 1
) -> tuple[Series, list[Path], Path]:
    """A scan whose slices are not as thick as they are apart, and a ball that was drawn on it.

    ``stated`` is what the segmentation says about the distance of its slices, if anything. The ball was
    drawn on all slices that show it, or only on ``every`` second or third one of the scan.
    """

    def change(dataset: pydicom.Dataset) -> None:
        _without_distance(dataset)
        if stated is not None:
            [measures] = dataset.SharedFunctionalGroupsSequence[0].PixelMeasuresSequence
            measures.SpacingBetweenSlices = str(stated)

    offsets = np.arange(-48.0, 49.0, distance)
    scan = Series(folder / "scan", offsets=offsets, header={"SliceThickness": str(thickness)})
    files, outline = scan.write(), {"Tumor": _around(MIDDLE, WIDE)}
    slices = range(0, len(offsets), every)
    return scan, files, _draw(files, outline, folder / "seg.dcm", slices=slices, change=change)


def _thin(folder: Path, scan: Series, distance: float = 1.0) -> list[Path]:
    """Thinner slices of the same examination that lie on those of ``scan`` as well."""
    header = {"SliceThickness": str(distance)}
    offsets = np.arange(-48.0, 49.0, distance)
    thin = Series(folder, offsets=offsets, frame_uid=scan.frame_uid, study_uid=scan.study_uid, header=header)
    return thin.write()


@pytest.mark.parametrize("way", ["alone", "one upload", "later", "later, named", "beside thin slices"])
@pytest.mark.parametrize(
    ("thickness", "distance", "stated"),
    [(3.0, 6.0, None), (1.0, 5.0, None), (5.0, 6.0, 1.0)],
    ids=["3 mm every 6 mm", "1 mm every 5 mm", "the gap for the distance"],
)
def test_a_mask_comes_whole_from_a_scan_with_gaps_between_its_slices(
    tmp_path: Path, thickness: float, distance: float, stated: float | None, way: str
) -> None:
    """Its outlines are twice or five times as far apart as a slice is thick, and still those of neighbors.

    Some scanners write the gap between two slices where the distance of their centers belongs.
    """
    scan, files, drawn = _spaced(tmp_path, thickness, distance, stated)
    volume = only(ingest(files, tmp_path / "images"))
    known = [] if way == "alone" else [_known(volume, way.endswith("named"))]
    if way == "beside thin slices":
        known.insert(0, _known(only(ingest(_thin(tmp_path / "thin", scan), tmp_path / "thinner"))))
    together = files if way == "one upload" else []
    result = ingest([*together, drawn], tmp_path / "work", [] if together else known)
    [item] = result.masks
    assert item.reference_index == (None if way in ("alone", "one upload") else len(known) - 1)
    grid = item.volume or volume
    assert grid.spacing[2] == pytest.approx(distance)
    assert np.array_equal(item.mask.data, ball(grid.dims, grid.affine, MIDDLE, WIDE))
    # Every outline lies pixel for pixel on a slice, so nothing was transferred and no volume changed
    assert codes(result.warnings) <= {"facial_features"} and not item.mask.limitations


@pytest.mark.parametrize(
    ("slices", "way"),
    [
        (slices, way)
        for slices in ((3.0, 6.0, None), (1.0, 5.0, None), (5.0, 6.0, 1.0))
        for way in ("one upload", "later", "later, named")
        if (slices[0], way) != (1.0, "later")  # could be a mask on every fifth slice, see the next test
    ],
    ids=str,
)
def test_a_mask_from_a_scan_with_gaps_fills_the_thinner_slices_of_another_one(
    tmp_path: Path, slices: tuple[float, float, float | None], way: str
) -> None:
    scan, _, drawn = _spaced(tmp_path, *slices)
    thin = _thin(tmp_path / "thin", scan)
    volume = only(ingest(thin, tmp_path / "images"))
    if way == "one upload":
        result = ingest([*thin, drawn], tmp_path / "work")
    else:
        result = ingest([drawn], tmp_path / "work", [_known(volume, way.endswith("named"))])
    [item] = result.masks
    assert item.volume is (result.volumes[0] if way == "one upload" else None)  # not on a grid of its own
    filled = np.flatnonzero(item.mask.data.any(axis=(0, 1)))
    assert filled.tolist() == list(range(filled[0], filled[-1] + 1))  # each of them
    truth = 4 / 3 * np.pi * WIDE**3
    assert np.count_nonzero(item.mask.data) * volume.voxel_volume_mm3 == pytest.approx(truth, rel=0.04)
    assert np.linalg.norm(_center(item, volume) - MIDDLE) < 0.55  # slices in the middle go to one side
    assert codes(result.warnings) - {"facial_features"} == {"mask_resampled"}
    [note] = item.mask.limitations
    assert "transferred to this series" in note


def test_slices_that_may_have_been_left_out_are_not_filled_and_named(tmp_path: Path) -> None:
    """Slices of 1 mm are here, and outlines of 1 mm lie on every fifth: nothing tells why."""
    scan, _, drawn = _spaced(tmp_path, 1.0, 5.0)
    volume = only(ingest(_thin(tmp_path / "thin", scan), tmp_path / "images"))
    result = ingest([drawn], tmp_path / "work", [_known(volume)])
    [item] = result.masks
    filled = np.flatnonzero(item.mask.data.any(axis=(0, 1)))
    assert len(filled) > 5 and set(np.diff(filled)) == {5}
    between = 4 * (len(filled) - 1)
    [warning] = [entry for entry in result.warnings if entry.code == "undrawn_slices"]
    assert warning.severity == "warning"
    assert warning.message == (
        f"Between the outlines of 'Tumor' lie {between} slices without one. They were left empty. If the "
        "structure continues there, complete the mask: its volume is too small until then."
    )
    [note] = item.mask.limitations  # it stays with the mask
    assert note == (
        f"Between its outlines lie {between} slices without one. They were left empty. If the structure "
        "continues there, its volume is too small."
    )


def test_a_mask_that_was_drawn_on_every_second_slice_is_filled_elsewhere(tmp_path: Path) -> None:
    """No structure shows in every second slice only, so without its own series the gaps mean nothing."""
    scan = Series(tmp_path / "scan")  # 3 mm slices, 3 mm apart
    outline = {"Tumor": _around(MIDDLE, WIDE)}
    every_second = {"slices": range(0, 33, 2), "change": _without_distance}
    drawn = _draw(scan.write(), outline, tmp_path / "seg.dcm", **every_second)
    thin = only(ingest(_thin(tmp_path / "thin", scan), tmp_path / "images"))
    for references in ([], [_known(thin)], [_known(thin, True)]):
        result = ingest([drawn], tmp_path / "work", references)
        [item] = result.masks
        grid = item.volume or thin
        filled = np.flatnonzero(item.mask.data.any(axis=(0, 1)))
        assert filled.tolist() == list(range(filled[0], filled[-1] + 1))
        size = np.count_nonzero(item.mask.data) * grid.voxel_volume_mm3
        assert size == pytest.approx(4 / 3 * np.pi * WIDE**3, rel=0.04)
        assert "undrawn_slices" not in codes(result.warnings)


def test_slices_that_the_file_says_are_missing_are_named_also_without_a_series(tmp_path: Path) -> None:
    """It says that slices are 3 mm apart, and holds only every second one."""
    outlines = {"Tumor": _around(MIDDLE, WIDE), "Edema": _around(LOW)}
    files = Series(tmp_path / "scan").write()
    drawn = _draw(files, outlines, tmp_path / "seg.dcm", slices=range(0, 33, 2))
    result = ingest([drawn], tmp_path / "work")
    assert all(item.volume is not None and item.volume.spacing[2] == 3.0 for item in result.masks)
    [warning] = [entry for entry in result.warnings if entry.code == "undrawn_slices"]
    assert warning.message.startswith("Between the outlines of 'Tumor' and 'Peritumoral edema' lie slices")
    assert [len(item.mask.limitations) for item in result.masks] == [1, 1]


@pytest.mark.parametrize("way", ["one upload", "later", "later, named"])
def test_a_wrong_slice_distance_in_the_file_changes_nothing_on_its_own_series(
    tmp_path: Path, way: str
) -> None:
    """The slices are 6 mm apart. The file says 3 mm, which is how thick they are."""
    _, files, drawn = _spaced(tmp_path, 3.0, 6.0, 3.0)
    volume = only(ingest(files, tmp_path / "images"))
    together = files if way == "one upload" else []
    references = [] if together else [_known(volume, way.endswith("named"))]
    result = ingest([*together, drawn], tmp_path / "work", references)
    [item] = result.masks
    assert np.array_equal(item.mask.data, ball(volume.dims, volume.affine, MIDDLE, WIDE))
    # No slice of the series lies between them, and its volume was not doubled
    assert codes(result.warnings) <= {"facial_features"} and not item.mask.limitations


@pytest.mark.parametrize("stated", [False, True], ids=["not said", "the thickness for the distance"])
@pytest.mark.parametrize("thickness", [4.5, 6.0])
@pytest.mark.parametrize("way", ["one upload", "later, named"])
def test_outlines_on_every_second_one_of_overlapping_slices_stay_on_their_own(
    tmp_path: Path, way: str, thickness: float, stated: bool
) -> None:
    """The slices are 3 mm apart and thicker than that, so outlines 6 mm apart could be those of neighbors.

    The file names the series that it was drawn on, and there everybody can see what was drawn.
    """
    _, files, drawn = _spaced(tmp_path, thickness, 3.0, thickness if stated else None, every=2)
    volume = only(ingest(files, tmp_path / "images"))
    if way == "one upload":
        result = ingest([*files, drawn], tmp_path / "work")
    else:
        result = ingest([drawn], tmp_path / "work", [_known(volume, True)])
    expected = ball(volume.dims, volume.affine, MIDDLE, WIDE)
    expected[..., 1::2] = 0
    [item] = result.masks
    assert np.array_equal(item.mask.data, expected)
    assert codes(result.warnings) - {"facial_features"} == {"undrawn_slices"}
    [note] = item.mask.limitations
    assert "slices without one" in note


@pytest.mark.parametrize(
    ("slices", "ways"),
    [([48], (False, True)), ([46, 50], (False, True)), (range(0, 97, 4), (True,))],
    ids=["on one", "on two", "on every fourth"],
)
def test_a_small_distance_of_slices_is_not_taken_for_the_gap_between_them(
    tmp_path: Path, slices: Sequence[int], ways: Sequence[bool]
) -> None:
    """The slices are 3 mm thick and 1 mm apart, as the file says. With gaps of 1 mm it would be 4 mm."""
    offsets, header = np.arange(-48.0, 49.0, 1.0), {"SliceThickness": "3"}
    files = Series(tmp_path / "scan", offsets=offsets, header=header).write()
    volume = only(ingest(files, tmp_path / "images"))
    drawn = _draw(files, {"Tumor": _around(MIDDLE, WIDE)}, tmp_path / "seg.dcm", slices=slices)
    [measures] = pydicom.dcmread(drawn).SharedFunctionalGroupsSequence[0].PixelMeasuresSequence
    assert (measures.SpacingBetweenSlices, measures.SliceThickness) == (1, 3)
    expected = ball(volume.dims, volume.affine, MIDDLE, WIDE)
    expected[..., [k for k in range(volume.dims[2]) if k not in slices]] = 0
    for named in ways:
        result = ingest([drawn], tmp_path / "work", [_known(volume, named)])
        assert np.array_equal(result.masks[0].mask.data, expected)
        assert codes(result.warnings) == ({"undrawn_slices"} if len(slices) > 1 else set())


def test_an_outline_on_one_slice_only_is_as_thick_as_its_series(tmp_path: Path) -> None:
    files = Series(tmp_path / "scan", offsets=np.arange(-48.0, 49.0, 6.0)).write()  # 3 mm thick
    volume = only(ingest(files, tmp_path / "images"))
    outline = {"Tumor": _around(MIDDLE, WIDE)}
    drawn = _draw(files, outline, tmp_path / "seg.dcm", slices=[8], change=_without_distance)
    for named in (False, True):
        result = ingest([drawn], tmp_path / "work", [_known(volume, named)])
        [item] = result.masks
        expected = ball(volume.dims, volume.affine, MIDDLE, WIDE)
        expected[..., [k for k in range(volume.dims[2]) if k != 8]] = 0
        assert np.array_equal(item.mask.data, expected)
        assert not result.warnings and not item.mask.limitations  # no claim that its volume had doubled


def _without_measures(dataset: pydicom.Dataset) -> None:
    """Nothing about the slices, neither how thick they are nor how far they are apart."""
    [measures] = dataset.SharedFunctionalGroupsSequence[0].PixelMeasuresSequence
    del measures.SliceThickness, measures.SpacingBetweenSlices


def test_a_file_that_says_nothing_about_its_slices_is_measured_by_its_series(tmp_path: Path) -> None:
    files = Series(tmp_path / "scan").write()  # 3 mm apart
    volume = only(ingest(files, tmp_path / "images"))
    outline = {"Tumor": _around(MIDDLE, WIDE)}
    drawn = _draw(files, outline, tmp_path / "seg.dcm", slices=range(0, 33, 2), change=_without_measures)
    expected = ball(volume.dims, volume.affine, MIDDLE, WIDE)
    expected[..., 1::2] = 0
    for given, known in (([*files, drawn], []), ([drawn], [_known(volume, True)])):
        result = ingest(given, tmp_path / "work", known)
        assert np.array_equal(result.masks[0].mask.data, expected)
        assert codes(result.warnings) - {"facial_features"} == {"undrawn_slices"}

    [item] = ingest([drawn], tmp_path / "alone").masks
    assert item.volume is not None and item.volume.spacing[2] == pytest.approx(6.0)
    one = _draw(files, outline, tmp_path / "one.dcm", slices=[16], change=_without_measures)
    refused = ingest([one], tmp_path / "refused")
    assert not refused.masks and "does not say how thick it is" in refused.rejected[0][1]


def test_two_separate_parts_of_a_structure_are_no_gap(tmp_path: Path) -> None:
    """Nothing is missing between two lesions that do not lie above each other."""
    files = Series(tmp_path / "scan").write()

    def both(points: np.ndarray) -> np.ndarray:
        return _around((-20, 5, -30))(points) | _around((25, 5, 24))(points)

    result = ingest([_draw(files, {"Metastases": both}, tmp_path / "seg.dcm")], tmp_path / "work")
    [item] = result.masks
    assert np.diff(np.flatnonzero(item.mask.data.any(axis=(0, 1)))).max() > 10
    assert not result.warnings and not item.mask.limitations


UNEVEN = np.concatenate([np.arange(-60.0, -10.0, 3.0), np.arange(-9.0, 61.0, 6.0)])


@pytest.mark.parametrize("thickness", ["3", "6"])
def test_a_mask_in_the_thick_part_of_an_uneven_scan_loses_no_slice_unsaid(
    tmp_path: Path, thickness: str
) -> None:
    """The slices of such a scan are interpolated to the smaller distance, which no outline can know."""
    files = Series(tmp_path / "scan", offsets=UNEVEN, header={"SliceThickness": thickness}).write()
    volume = only(ingest(files, tmp_path / "images"))
    assert "uneven_spacing" in codes(volume.warnings) and volume.spacing[2] == pytest.approx(3.0)
    outlines = {"Tumor": _around((10, 5, 24), WIDE), "Edema": _around(LOW)}
    truth = 4 / 3 * np.pi * WIDE**3
    only_thick = {"Tumor": outlines["Tumor"]}
    thick = _draw(files, only_thick, tmp_path / "thick.dcm", change=_without_distance)
    [item] = ingest([*files, thick], tmp_path / "a").masks
    size = np.count_nonzero(item.mask.data) * volume.voxel_volume_mm3
    assert size == pytest.approx(truth, rel=0.04)  # the slices between were made of those it was drawn on

    # An outline in the thin part shows how far slices are apart, and then every second one is missing
    both = _draw(files, outlines, tmp_path / "both.dcm", change=_without_distance)
    result = ingest([both], tmp_path / "b", [_known(volume)])
    tumor, edema = result.masks
    assert np.array_equal(edema.mask.data, ball(volume.dims, volume.affine, LOW, RADIUS))
    assert not edema.mask.limitations
    assert np.count_nonzero(tumor.mask.data) * volume.voxel_volume_mm3 < 0.6 * truth
    [note] = tumor.mask.limitations
    assert "slices without one" in note and "its volume is too small" in note
    assert "undrawn_slices" in codes(result.warnings)


@pytest.mark.parametrize("form", ["dicom", "nifti"])
def test_a_mask_that_reaches_beyond_its_series_is_not_cut_off_unsaid(tmp_path: Path, form: str) -> None:
    """The case holds only the lower half of the slices that the mask was drawn on."""
    files = Series(tmp_path / "scan").write()
    lower = [file for file in files if pydicom.dcmread(file).ImagePositionPatient[2] <= 0]
    whole = only(ingest(files, tmp_path / "whole"))
    half = only(ingest(lower, tmp_path / "half"))
    truth = ball(whole.dims, whole.affine, MIDDLE, RADIUS)
    if form == "dicom":
        file = _draw(files, {"Tumor": _around(MIDDLE)}, tmp_path / "seg.dcm")
    else:
        file = tmp_path / "tumor_mask.nii.gz"
        nib.save(nib.Nifti1Image(truth, whole.affine), file)

    result = ingest([file], tmp_path / "chosen", [_known(half, True)], preferred_reference=0)
    [item] = result.masks
    assert np.array_equal(item.mask.data, truth[..., : half.dims[2]])
    share = f"{100 * (1 - item.mask.data.sum() / truth.sum()):.1f} % of its volume was cut off."
    assert 0.3 < 1 - item.mask.data.sum() / truth.sum() < 0.6
    [warning] = [entry for entry in result.warnings if entry.code == "mask_cut_off"]
    assert warning.message == f"'{item.mask.name}' reaches beyond the series, and {share}"
    assert item.mask.limitations == [f"It reaches beyond this series, and {share}"]

    # If nobody chose that series, all of it is kept
    [item] = ingest([file], tmp_path / "free", [_known(half, True)]).masks
    assert item.volume is not None and np.count_nonzero(item.mask.data) == np.count_nonzero(truth)


def test_a_mask_that_no_voxel_of_the_series_can_show_is_not_said_to_lie_outside(tmp_path: Path) -> None:
    coarse = only(ingest(Series(tmp_path / "scan").write(), tmp_path / "images"))  # 2 x 2.5 x 3 mm
    fine = np.zeros((40, 40, 40), dtype=np.uint8)
    affine = np.diag([0.5, 0.5, 0.5, 1.0])
    affine[:3, 3] = apply_affine(coarse.affine, np.array([20, 20, 16]))
    fine[1:3, 1:3, 1:3] = 1  # between the center of one voxel of the series and that of the next
    nib.save(nib.Nifti1Image(fine, affine), tmp_path / "aneurysm_mask.nii.gz")
    result = ingest([tmp_path / "aneurysm_mask.nii.gz"], tmp_path / "work", [_known(coarse)])
    assert not result.masks
    [warning] = [entry for entry in result.warnings if entry.code == "empty_mask"]
    assert warning.message == "'aneurysm mask' is smaller than the voxels of the series and was left out."


def test_the_outermost_slices_of_a_mask_keep_their_thickness_on_a_finer_grid() -> None:
    data = np.ones((6, 5, 4), dtype=np.uint8)
    affine = np.diag([2.0, 2.0, 5.0, 1.0])
    fine = np.eye(4)
    fine[:3, 3] = -1.5, -1.5, -4.0  # one voxel before the mask in the first two axes, two in the last
    result, resampled = masks.place(data, affine, (14, 12, 24), fine)
    assert resampled
    expected = np.zeros((14, 12, 24), dtype=np.uint8)
    expected[1:13, 1:11, 2:22] = 1
    assert np.array_equal(result, expected)


# -------------------------------------------------------------------------- scans of another examination


@pytest.mark.parametrize("protocol", ["same grid", "other grid"])
@pytest.mark.parametrize("together", [True, False], ids=["one upload", "later"])
def test_a_mask_is_not_laid_onto_a_scan_of_another_examination(
    tmp_path: Path, protocol: str, together: bool
) -> None:
    drawn = _draw(Series(tmp_path / "a").write(), {"Tumor": _around(HIGH)}, tmp_path / "seg.dcm")
    geometry: dict[str, Any] = (
        {} if protocol == "same grid" else {"offsets": np.arange(-60, 61, 2.0), "rows": 70}
    )
    other = Series(tmp_path / "b", **geometry).write()
    if together:
        result = ingest([*other, drawn], tmp_path / "work")
        [volume] = result.volumes
    else:
        volume = only(ingest(other, tmp_path / "images"))
        result = ingest([drawn], tmp_path / "work", [_known(volume)])
    [item] = result.masks
    assert item.reference_index is None and item.upload_volume_index is None
    assert item.volume is not None and item.volume.frame_of_reference_uid != volume.frame_of_reference_uid
    assert np.linalg.norm(_center(item, item.volume) - HIGH) < 0.1  # where it was drawn, on its own grid
    [warning] = [entry for entry in result.warnings if entry.code == "mask_without_series"]
    assert warning.severity == "warning" and "Upload the series that it was drawn on" in warning.message
    assert warning in item.volume.warnings


@pytest.mark.parametrize("deidentify", [True, False], ids=["removed", "kept"])
@pytest.mark.parametrize("form", ["dicom", "nifti"])
def test_the_grid_of_a_mask_says_whether_identifiers_were_removed(
    tmp_path: Path, form: str, deidentify: bool
) -> None:
    """Frames of reference of two series are compared only if both were replaced or neither was."""
    if form == "dicom":
        file = _draw(Series(tmp_path / "a").write(), {"Tumor": _around(HIGH)}, tmp_path / "seg.dcm")
    else:
        mask = np.zeros((20, 18, 16), dtype=np.uint8)
        mask[5:9, 5:9, 5:9] = 1
        file = tmp_path / "tumor_mask.nii.gz"
        nib.save(nib.Nifti1Image(mask, np.diag([2.0, 2.0, 2.0, 1.0])), file)
    [item] = ingest([file], tmp_path / "work", deidentify=deidentify).masks
    assert item.volume is not None and item.volume.deidentified == deidentify


def test_a_mask_finds_the_scans_of_its_own_examination(tmp_path: Path) -> None:
    scan = Series(tmp_path / "a")
    drawn = _draw(files := scan.write(), {"Tumor": _around(HIGH)}, tmp_path / "seg.dcm")
    own = only(ingest(files, tmp_path / "own"))
    thin = Series(tmp_path / "thin", offsets=np.arange(-60, 61, 2.0), frame_uid=scan.frame_uid)
    same_examination = only(ingest(thin.write(), tmp_path / "same"))
    other = only(ingest(Series(tmp_path / "b").write(), tmp_path / "other"))

    [item] = ingest([drawn], tmp_path / "both", [_known(other), _known(own)]).masks
    assert item.reference_index == 1
    assert np.array_equal(item.mask.data, ball(own.dims, own.affine, HIGH, RADIUS))
    [item] = ingest([drawn], tmp_path / "thinner", [_known(other), _known(same_examination)]).masks
    assert item.reference_index == 1
    assert np.linalg.norm(_center(item, same_examination) - HIGH) < 0.3

    # Without its scan the mask still belongs to this examination, and scans that follow find it there
    [item] = ingest([drawn], tmp_path / "first", []).masks
    assert item.volume is not None and item.volume.frame_of_reference_uid == own.frame_of_reference_uid


@pytest.mark.parametrize("deidentify", [True, False], ids=["removed", "kept"])
@pytest.mark.parametrize("stored", [True, False], ids=["stored without", "stored with"])
def test_a_mask_finds_its_scan_whether_or_not_identifiers_were_replaced(
    tmp_path: Path, stored: bool, deidentify: bool
) -> None:
    """The case and the upload may each have been de-identified, and the file may come from here."""
    files = Series(tmp_path / "a").write()
    volume = only(ingest(files, tmp_path / "images", deidentify=stored))
    other = only(ingest(Series(tmp_path / "b").write(), tmp_path / "other", deidentify=stored))
    truth = ball(volume.dims, volume.affine, HIGH, RADIUS)
    drawn = _draw(files, {"Tumor": _around(HIGH)}, tmp_path / "seg.dcm")
    [(_, content)] = export_masks(
        [("Tumor", "tumor", "#33cc77", truth)], volume.affine, volume, volume.source_files, "dicom-seg", True
    )
    (tmp_path / "exported.dcm").write_bytes(content)
    for number, file in enumerate((drawn, tmp_path / "exported.dcm")):
        result = ingest(
            [file], tmp_path / f"work{number}", [_known(other), _known(volume)], deidentify=deidentify
        )
        [item] = result.masks
        assert item.reference_index == 1 and not result.warnings
        assert np.array_equal(item.mask.data, truth)


@pytest.mark.parametrize("silent", ["the file", "the series"])
def test_a_mask_is_placed_by_its_coordinates_if_nothing_names_the_frame_of_reference(
    tmp_path: Path, silent: str
) -> None:
    """Many files leave it out, and series from NIfTI files never have one. That is no contradiction."""
    files = Series(tmp_path / "a").write()
    volume = only(ingest(files, tmp_path / "images"))
    if silent == "the series":
        volume.frame_of_reference_uid = None
    change = _without_frame if silent == "the file" else None
    drawn = _draw(files, {"Tumor": _around(HIGH)}, tmp_path / "seg.dcm", change=change)
    result = ingest([drawn], tmp_path / "work", [_known(volume)])
    [item] = result.masks
    assert item.reference_index == 0 and not result.warnings
    assert np.array_equal(item.mask.data, ball(volume.dims, volume.affine, HIGH, RADIUS))


@pytest.mark.parametrize("silent", ["the file", "the series"])
@pytest.mark.parametrize("way", ["one upload", "later, named"])
def test_a_mask_says_that_its_series_is_missing_if_nothing_else_tells_where_it_belongs(
    tmp_path: Path, silent: str, way: str
) -> None:
    """Both scans have the same grid. The patient may have lain differently, and no file says so."""
    change = _without_frame if silent == "the file" else None
    drawn = _draw(
        Series(tmp_path / "a").write(), {"Tumor": _around(HIGH)}, tmp_path / "seg.dcm", change=change
    )
    unnamed = {"FrameOfReferenceUID": ""} if silent == "the series" else {}
    other = Series(tmp_path / "b", header=unnamed).write()
    if way == "one upload":
        result = ingest([*other, drawn], tmp_path / "work")
        assert result.masks[0].upload_volume_index == 0
    else:
        volume = only(ingest(other, tmp_path / "images"))
        assert (volume.frame_of_reference_uid is None) == (silent == "the series")
        result = ingest([drawn], tmp_path / "work", [_known(volume, True)])
        assert result.masks[0].reference_index == 0
    [warning] = [entry for entry in result.warnings if entry.code == "source_series_missing"]
    assert warning.severity == "warning" and "was not found in this case" in warning.message
    assert result.masks[0].mask.limitations == [warning.message]  # stays with the mask


@pytest.mark.parametrize("deidentify", [True, False], ids=["removed", "kept"])
@pytest.mark.parametrize("stored", [True, False], ids=["stored without", "stored with"])
@pytest.mark.parametrize("frame", ["none", "another"])
def test_a_mask_finds_the_series_that_it_names(
    tmp_path: Path, frame: str, stored: bool, deidentify: bool
) -> None:
    """Also if the file names no frame of reference, or one that its program made up."""

    def made_up(dataset: pydicom.Dataset) -> None:
        dataset.FrameOfReferenceUID = hd.UID()

    files = Series(tmp_path / "a").write()
    volume = only(ingest(files, tmp_path / "images", deidentify=stored))
    twin = only(ingest(Series(tmp_path / "b").write(), tmp_path / "twin", deidentify=stored))
    change = _without_frame if frame == "none" else made_up
    drawn = _draw(files, {"Tumor": _around(HIGH)}, tmp_path / "seg.dcm", change=change)
    known = [_known(twin, True), _known(volume, True)]
    result = ingest([drawn], tmp_path / "work", known, deidentify=deidentify)
    [item] = result.masks
    assert item.reference_index == 1 and not result.warnings and not item.mask.limitations
    assert np.array_equal(item.mask.data, ball(volume.dims, volume.affine, HIGH, RADIUS))


@pytest.mark.parametrize("way", ["one upload", "later, named"])
def test_a_mask_goes_to_the_part_of_its_series_that_it_lies_in(tmp_path: Path, way: str) -> None:
    """Blocks that are far apart become a series each, and all have the UID of the one they came from."""
    offsets = np.concatenate([np.arange(-240.0, -190.0, 3.0), np.arange(0.0, 60.0, 3.0)])
    files = Series(tmp_path / "scan", scene=ramp, offsets=offsets).write()
    blocks = ingest(files, tmp_path / "images").volumes
    assert len(blocks) == 2 and len({volume.series_uid for volume in blocks}) == 1
    [mine] = [number for number, volume in enumerate(blocks) if volume.affine[2, 3] >= 0]
    drawn = _draw(files, {"Tumor": _around(HIGH)}, tmp_path / "seg.dcm")
    if way == "one upload":
        [item] = ingest([*files, drawn], tmp_path / "work").masks
        assert item.upload_volume_index == mine
    else:
        [item] = ingest([drawn], tmp_path / "work", [_known(volume, True) for volume in blocks]).masks
        assert item.reference_index == mine
    assert np.array_equal(item.mask.data, ball(blocks[mine].dims, blocks[mine].affine, HIGH, RADIUS))


def test_a_person_may_choose_a_scan_of_another_examination(tmp_path: Path) -> None:
    drawn = _draw(Series(tmp_path / "a").write(), {"Tumor": _around(HIGH)}, tmp_path / "seg.dcm")
    other = only(ingest(Series(tmp_path / "b").write(), tmp_path / "images"))
    # As the page sends it when the file is read as a segmentation mask
    result = ingest([drawn], tmp_path / "work", [_known(other)], kind="mask", preferred_reference=0)
    [item] = result.masks
    assert item.reference_index == 0
    assert codes(result.warnings) == {"other_frame_of_reference"}
    assert any("may be displaced" in note for note in item.mask.limitations)  # stays with the mask


# ------------------------------------------------------------------------------------ many segments


def _voxel(number: int, dims: tuple[int, int, int]) -> tuple[int, int, int]:
    return number // dims[1], number % dims[1], number % dims[2]


def _file_with_segments(folder: Path, form: str, count: int, dims: tuple[int, int, int]) -> Path:
    """Segments of one voxel each, spread over the whole grid. See ``_voxel``."""
    if form == "nrrd":
        data = np.zeros((2, *dims), dtype=np.uint8)  # two layers, as if some of them overlapped
        lines = []
        for number in range(count):
            data[number % 2, *_voxel(number, dims)] = number // 2 + 1
            lines += _segment(number, f"Part {number}", number // 2 + 1, number % 2)
        return _nrrd(folder / "Segmentation.seg.nrrd", data, *lines)
    series = Series(folder / "images", rows=dims[1], columns=dims[0], offsets=np.arange(dims[2]) * 3.0)
    images = [pydicom.dcmread(file) for file in series.write()]
    labels = np.zeros((dims[2], dims[1], dims[0]), dtype=np.uint16)
    for number in range(count):
        i, j, k = _voxel(number, dims)
        labels[k, dims[1] - 1 - j, dims[0] - 1 - i] = number + 1  # columns and rows run left and back
    kind = dicom_codes.SCT.MorphologicallyAbnormalStructure, dicom_codes.SCT.Neoplasm
    manual = hd.seg.SegmentAlgorithmTypeValues.MANUAL
    segments = [hd.seg.SegmentDescription(n + 1, f"Part {n}", *kind, manual) for n in range(count)]
    maker = "Maker", "Model", "1", "0"
    found = hd.seg.Segmentation(images, labels, form, segments, hd.UID(), 1, hd.UID(), 1, *maker)
    found.save_as(folder / "seg.dcm")
    return folder / "seg.dcm"


@pytest.mark.parametrize("form", ["nrrd", "BINARY", "LABELMAP"])
def test_a_file_with_hundreds_of_segments_is_imported_whole(tmp_path: Path, form: str) -> None:
    dims = (24, 20, 6)
    result = ingest([_file_with_segments(tmp_path, form, 300, dims)], tmp_path / "work", deidentify=False)
    assert not result.rejected
    assert [item.mask.name for item in result.masks] == [f"Part {number}" for number in range(300)]
    volume = result.masks[0].volume
    assert volume is not None and volume.data.dtype == np.int16
    for number, item in enumerate(result.masks):
        assert item.volume is volume and np.array_equal(volume.data == number + 1, item.mask.data > 0)
        assert np.argwhere(item.mask.data).tolist() == [list(_voxel(number, dims))]


@pytest.mark.parametrize("form", ["nrrd", "BINARY", "LABELMAP"])
def test_masks_that_would_not_fit_into_memory_are_refused_before_they_are_made(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, form: str
) -> None:
    dims = (64, 64, 40)
    path = _file_with_segments(tmp_path, form, 250, dims)  # 41 MB of masks
    monkeypatch.setattr(masks, "MOST_BYTES", 16 << 20)
    with _taking_at_most(16 << 20):
        result = ingest([path], tmp_path / "work")
    assert not result.masks
    assert [reason for _, reason in result.rejected] == [
        "The segmentation has too many segments at this resolution."
    ]


@pytest.mark.parametrize("form", ["nrrd", "BINARY", "LABELMAP"])
def test_a_file_with_too_many_segments_is_refused(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, form: str
) -> None:
    path = _file_with_segments(tmp_path, form, 40, (16, 16, 6))
    monkeypatch.setattr(masks, "MOST_SEGMENTS", 39)
    [(_, reason)] = ingest([path], tmp_path / "refused").rejected
    assert "more than 39 segments" in reason
    monkeypatch.setattr(masks, "MOST_SEGMENTS", 40)
    assert len(ingest([path], tmp_path / "taken").masks) == 40


def test_masks_must_also_fit_into_memory_on_the_grid_of_their_series(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    path = _file_with_segments(tmp_path, "nrrd", 20, (16, 16, 6))
    affine = np.diag([0.25, 0.25, 0.25, 1.0])
    affine[:3, 3] = -16.0, -16.0, -7.0
    fine = GridReference((129, 129, 57), affine)  # 19 MB of masks, 31 KB in the file
    monkeypatch.setattr(masks, "MOST_BYTES", 8 << 20)
    result = ingest([path], tmp_path / "work", [fine])
    assert not result.masks and "too many segments" in result.rejected[0][1]


def test_how_much_of_a_large_mask_a_scan_covers_is_found_with_little_memory() -> None:
    data = np.ones((200, 200, 50), dtype=np.uint8)
    beside = np.eye(4)
    beside[0, 3] = 60  # the scan begins 60 voxels further on
    with _taking_at_most(5 * data.nbytes):  # a list of all voxels takes 48 times as much
        share = masks.coverage(data, np.eye(4), (200, 200, 50), beside)
    assert share == pytest.approx(0.7, abs=0.005)


# ------------------------------------------------------------------------------------ NRRD headers

PICTURE = 100 + np.arange(12 * 10 * 8, dtype=np.int16).reshape(12, 10, 8)


@pytest.mark.parametrize(
    "names",
    [
        "%0300000000d.raw 1 1 1",
        f"{'a' * 8000}%d.raw 1 10000 1",
        "%08000d%%3d.raw 1 10000 1",
        "%8000d.raw 9999 1 -1",
    ],
    ids=["wide number", "long name", "second number", "downward"],
)
def test_the_names_of_data_files_cannot_fill_the_memory(tmp_path: Path, names: str) -> None:
    header = _nrrd(tmp_path / "scan.nhdr", PICTURE, data_file=names)
    with _taking_at_most(8 << 20):
        result = ingest([header], tmp_path / "work")
    assert not result.volumes and "second file that was not uploaded" in result.rejected[0][1]


@pytest.mark.parametrize(
    "names", ["slice%03d.raw 1 8 1", "slice%03d.raw 1 15 2", "slice%03d.raw 8 1 -1", "LIST"]
)
def test_an_image_may_be_spread_over_numbered_files(tmp_path: Path, names: str) -> None:
    order = {"1 15 2": range(1, 16, 2), "8 1 -1": range(8, 0, -1)}.get(names.partition(" ")[2], range(1, 9))
    files = [tmp_path / f"slice{number:03d}.raw" for number in order]
    for k, file in enumerate(files):
        file.write_bytes(PICTURE[..., k].tobytes(order="F"))
    header = _nrrd(tmp_path / "scan.nhdr", PICTURE[:0], sizes="12 10 8", data_file=names)
    if names == "LIST":
        header.write_bytes(
            header.read_bytes().rstrip() + "".join(f"\n{file.name}" for file in files).encode()
        )
    volume = only(ingest([header, *files[::-1]], tmp_path / "work", deidentify=False))
    assert np.array_equal(volume.data, PICTURE)


@pytest.mark.parametrize("names", ["LIST", "part.raw 1 8 0", "part%d.raw 8 1 1", "part%d.raw 1 8 0"])
def test_a_small_file_cannot_stand_for_a_large_image(tmp_path: Path, names: str) -> None:
    (tmp_path / "part.raw").write_bytes(bytes(1 << 20))
    header = _nrrd(tmp_path / "scan.nhdr", PICTURE[:0], sizes="12 10 40", byte_skip="1", data_file=names)
    if names == "LIST":
        header.write_bytes(header.read_bytes().rstrip() + b"\npart.raw" * 40)
    with _taking_at_most(8 << 20):
        result = ingest([header, tmp_path / "part.raw"], tmp_path / "work", deidentify=False)
    assert not result.volumes
    reason = "second file that was not uploaded" if names == "part.raw 1 8 0" else "in an unusable way"
    assert reason in result.rejected[0][1]


@pytest.mark.parametrize(
    "fields",
    [
        {"space_directions": "(" * 60_000},
        {"space_origin": "(" * 60_000},
        {"data_file": "%d" * 20_000 + " 1 2"},
        {"thicknesses": "1" * 20_000 + "x"},
        {"sizes": " ".join(["9" * 4000] * 400)},
    ],
    ids=["brackets", "origin", "names", "digits", "sizes"],
)
def test_no_header_keeps_the_import_busy(tmp_path: Path, fields: dict[str, str]) -> None:
    path = _nrrd(tmp_path / "scan.nrrd", PICTURE, **fields)
    began = time.process_time()
    ingest([path], tmp_path / "work")
    assert (
        time.process_time() - began < 1.5
    )  # was 4 seconds and more, and four times that for twice the length


NAMES = ["Méningiome gauche", "Tumör", "Ångström", "Åå", "voilà", "腫瘍", "Опухоль", "Ödem … 2"]


@pytest.mark.parametrize("name", NAMES)
@pytest.mark.parametrize("form", ["export", "one layer", "two layers", "another program"])
def test_names_of_segments_keep_their_letters(tmp_path: Path, name: str, form: str) -> None:
    data = np.zeros((14, 12, 10), dtype=np.uint8)
    data[3:8, 4:9, 2:6] = 1
    path = tmp_path / "Segmentation.seg.nrrd"
    if form == "export":  # what NeurOptra writes itself
        affine = np.diag([2.0, 2.0, 2.0, 1.0])
        carrier = Volume(data, affine, "MR", "T1", "header")
        [(_, content)] = export_masks([(name, "custom", "#33cc77", data)], affine, carrier, [], "nrrd", True)
        path.write_bytes(content)
    elif form == "two layers":
        _nrrd(path, np.stack([data * 0, data]), *_segment(0, name, 1, 1))
    elif form == "one layer":
        _nrrd(path, data, *_segment(0, name))
    elif name.isascii() or name in ("腫瘍", "Опухоль", "Ödem … 2"):
        pytest.skip("not to be written in this encoding")
    else:
        _nrrd(path, data, *_segment(0, name), encoding="latin-1")
    [item] = ingest([path], tmp_path / "work", kind="mask", deidentify=False).masks
    assert item.mask.name == name
    assert np.array_equal(item.mask.data, data)


@pytest.mark.parametrize("deidentify", [True, False], ids=["removed", "kept"])
@pytest.mark.parametrize("form", ["nrrd", "dicom-seg"])
def test_what_a_segment_is_survives_a_name_that_does_not_tell(
    tmp_path: Path, form: str, deidentify: bool
) -> None:
    """NeurOptra writes it into its own files. The names it knows are English."""
    volume = only(ingest(Series(tmp_path / "scan").write(), tmp_path / "images"))
    names = {"腫瘍": "tumor", "Ödem": "edema", "Gefäße": "arteries", "Etwas": "custom"}
    if form == "dicom-seg":  # no other program changes such a file and leaves who wrote it
        names |= {"Tumor bed": "custom"}
    masks_of = {name: np.zeros(volume.dims, dtype=np.uint8) for name in names}
    for number, mask in enumerate(masks_of.values()):
        mask[9 * number + 2 : 9 * number + 7, 20:30, 10:20] = 1
    items = [(name, names[name], "#33cc77", mask) for name, mask in masks_of.items()]
    [(_, content)] = export_masks(items, volume.affine, volume, volume.source_files, form, True)
    path = tmp_path / ("back.seg.nrrd" if form == "nrrd" else "back.dcm")
    path.write_bytes(content)
    found = ingest([path], tmp_path / "work", [_known(volume)], deidentify=deidentify).masks
    assert [item.mask.structure for item in found] == list(names.values())
    if deidentify:  # the words are not known, so only what is known of the structure is shown
        shown = ["Tumor", "Peritumoral edema", "Arteries", "Segment 4", "Tumor 2"]
        assert [item.mask.name for item in found] == shown[: len(names)]
    else:
        assert [item.mask.name for item in found] == list(names)
    for item, mask in zip(found, masks_of.values(), strict=True):
        assert np.array_equal(item.mask.data, mask)


@pytest.mark.parametrize(
    ("name", "tags", "structure"),
    [
        ("Ödem", "Segmentation.Status:inprogress|NeurOptra.Structure:edema|", "edema"),
        ("Edema", "NeurOptra.Structure:tumor|", "edema"),  # renamed in another program
        ("Region", "NeurOptra.Structure:nonsense|", "custom"),
        ("Region", "Another.Structure:tumor|", "custom"),
    ],
)
def test_a_note_on_the_structure_only_adds_to_the_name(
    tmp_path: Path, name: str, tags: str, structure: str
) -> None:
    data = np.zeros((14, 12, 10), dtype=np.uint8)
    data[3:8, 4:9, 2:6] = 1
    path = _nrrd(tmp_path / "a.seg.nrrd", data, *_segment(0, name), f"Segment0_Tags:={tags}")
    [item] = ingest([path], tmp_path / "work", deidentify=False).masks
    assert (item.mask.name, item.mask.structure) == (name, structure)


def test_overlapping_segments_without_a_name_to_show_are_told_apart(tmp_path: Path) -> None:
    """Each lies in a layer of its own, and there every one of them has the same number."""
    data = np.zeros((3, 14, 12, 10), dtype=np.uint8)
    lines: list[str] = []
    for number, name in enumerate(("Herr Meier", "Frau Schulz", "Tumor")):
        data[number, 3 + number : 9, 4:9, 2:6] = 1
        lines += _segment(number, name, 1, number)
    path = _nrrd(tmp_path / "a.seg.nrrd", data, *lines)
    found = ingest([path], tmp_path / "work").masks
    assert [item.mask.name for item in found] == ["Segment 1", "Segment 2", "Tumor"]


@pytest.mark.parametrize("encoding", ["utf-8", "latin-1"])
def test_a_data_file_is_found_by_a_name_with_accents(tmp_path: Path, encoding: str) -> None:
    (tmp_path / "Tête à Å.raw").write_bytes(PICTURE.tobytes(order="F"))
    header = _nrrd(
        tmp_path / "scan.nhdr", PICTURE[:0], sizes="12 10 8", data_file="Tête à Å.raw", encoding=encoding
    )
    volume = only(ingest([header, tmp_path / "Tête à Å.raw"], tmp_path / "work"))
    assert np.array_equal(volume.data, PICTURE)


@pytest.mark.parametrize(
    "fields",
    [
        {"space_origin": "(inf,0,0)"},
        {"space_origin": "(0,0,1e300)"},
        {"space_directions": "(2,0,0) (0,inf,0) (0,0,2)"},
        {"space_directions": "(1e200,0,0) (0,1e200,0) (0,0,1e200)"},
    ],
)
def test_an_image_at_an_impossible_place_is_refused(tmp_path: Path, fields: dict[str, str]) -> None:
    good = _nrrd(tmp_path / "good.nrrd", PICTURE)
    result = ingest([_nrrd(tmp_path / "bad.nrrd", PICTURE, **fields), good], tmp_path / "work")
    assert [volume.affine[:3, 3].tolist() for volume in result.volumes] == [[-11.0, -9.0, -7.0]]
    assert result.rejected == [("bad.nrrd", "The NRRD header describes an impossible voxel geometry.")]


@pytest.mark.parametrize("known", [True, False], ids=["with a series", "alone"])
def test_a_segmentation_at_an_impossible_place_is_refused(tmp_path: Path, known: bool) -> None:
    files = Series(tmp_path / "scan").write()
    volume = only(ingest(files, tmp_path / "images"))

    def far_away(dataset: pydicom.Dataset) -> None:
        for group in dataset.PerFrameFunctionalGroupsSequence:
            group.PlanePositionSequence[0].ImagePositionPatient[0] = "1e30"

    drawn = _draw(files, {"Tumor": _around(HIGH)}, tmp_path / "seg.dcm", change=far_away)
    result = ingest([drawn], tmp_path / "work", [_known(volume)] if known else [])
    assert not result.masks
    assert [reason for _, reason in result.rejected] == [
        "The header of the segmentation describes an impossible position or pixel size."
    ]


@pytest.mark.parametrize("size", [1e-200, 1e200])
def test_a_nifti_file_with_an_impossible_voxel_size_is_refused(tmp_path: Path, size: float) -> None:
    image = nib.Nifti2Image(PICTURE, None)
    image.header["sform_code"] = image.header["qform_code"] = 0
    image.header["pixdim"][1:4] = size
    nib.save(image, tmp_path / "bad.nii")
    result = ingest([tmp_path / "bad.nii"], tmp_path / "work")
    assert not result.volumes
    assert result.rejected == [("bad.nii", "The NIfTI header is damaged and could not be read.")]


@pytest.mark.parametrize(
    ("kind", "components", "reason"),
    [
        ("RGB-color", 3, "Color and complex-valued images are not supported."),
        ("RGBA-color", 4, "Color and complex-valued images are not supported."),
        ("complex", 2, "Color and complex-valued images are not supported."),
        ("3D-masked-symmetric-matrix", 7, "Vector and tensor images are not supported."),
        ("3D-matrix", 9, "Vector and tensor images are not supported."),
        ("covariant-vector", 3, "Vector and tensor images are not supported."),
        ("vector", 3, "Vector and tensor images are not supported."),
    ],
)
@pytest.mark.parametrize("last", [False, True], ids=["first axis", "last axis"])
def test_colors_vectors_and_tensors_do_not_become_a_series_of_gray_images(
    tmp_path: Path, kind: str, components: int, reason: str, last: bool
) -> None:
    data = np.stack([PICTURE + number for number in range(components)])
    path = _nrrd(tmp_path / "dti_FA.nrrd", data, kinds=f"{kind} domain domain domain")
    if last:
        lines = {"kinds": f"domain domain domain {kind}", "space_directions": "(2,0,0) (0,2,0) (0,0,2) none"}
        lines["space_origin"] = "(-11,-9,-7)"
        path = _nrrd(tmp_path / "dti_FA.nrrd", np.moveaxis(data, 0, -1), **lines)
    result = ingest([path], tmp_path / "work")
    assert not result.volumes and result.rejected == [("dti_FA.nrrd", reason)]


@pytest.mark.parametrize(
    ("kind", "frames", "diffusion"),
    [("list", 3, True), ("vector", 3, True), ("vector", 7, True), ("vector", 7, False), ("time", 4, False)]
    + [(kind, 3, False) for kind in ("list", "scalar", "domain", "none", "???", "")],
)
def test_images_that_follow_each_other_are_kept(
    tmp_path: Path, kind: str, frames: int, diffusion: bool
) -> None:
    data = np.stack([PICTURE + number for number in range(frames)])
    lines = []
    if diffusion:
        gradients = [(0, 0, 0), *([(1, 0, 0), (0, 1, 0), (0, 0, 1)] * 2)][:frames]
        lines = ["modality:=DWMRI", "DWMRI_b-value:=1000"]
        lines += [f"DWMRI_gradient_{number:04d}:={x} {y} {z}" for number, (x, y, z) in enumerate(gradients)]
    path = _nrrd(tmp_path / "scan.nrrd", data, *lines, kinds=f"{kind} domain domain domain")
    volume = only(ingest([path], tmp_path / "work"))
    assert volume.frames == frames
    assert np.array_equal(volume.data, np.moveaxis(data, 0, -1))
    if diffusion:
        assert volume.metadata["b_values"] == [0.0] + [1000.0] * (frames - 1)


# ------------------------------------------------------------------------------ fractional segments


@pytest.mark.parametrize("deidentify", [True, False], ids=["removed", "kept"])
def test_a_fractional_segment_that_never_reaches_a_half_is_named(tmp_path: Path, deidentify: bool) -> None:
    files = Series(tmp_path / "ct").write()
    segments = {"Tumor": _around(HIGH), "Edema of Mr Smith": _around(LOW), "Brainstem": _around((0, 0, 0))}
    levels = {"Tumor": 0.9, "Edema of Mr Smith": 0.4, "Brainstem": 0.6}
    path = _draw(files, segments, tmp_path / "seg.dcm", "FRACTIONAL", levels=levels)
    result = ingest([path], tmp_path / "work", deidentify=deidentify)
    assert [item.mask.structure for item in result.masks] == ["tumor", "brainstem"]
    lost = [item for item in result.warnings if item.code == "empty_mask"]
    name = "Peritumoral edema" if deidentify else "Edema of Mr Smith"
    assert [(item.severity, item.message) for item in lost] == [
        ("warning", f"'{name}' never reaches 50 % and was left out.")
    ]


def test_a_fractional_file_whose_segments_all_stay_below_a_half_says_so(tmp_path: Path) -> None:
    files = Series(tmp_path / "ct").write()
    segments = {"Tumor": _around(HIGH), "Edema": _around(LOW)}
    path = _draw(files, segments, tmp_path / "seg.dcm", "FRACTIONAL", levels={"Tumor": 0.3, "Edema": 0.4})
    result = ingest([path], tmp_path / "work")
    assert not result.masks
    assert "none of them reaches 50 %" in result.rejected[0][1]


@pytest.mark.parametrize("known", [True, False], ids=["with a series", "alone"])
def test_a_probability_map_that_stays_below_a_half_says_so(tmp_path: Path, known: bool) -> None:
    """It holds no mask, and nothing in it lies outside of the series."""
    values = np.random.default_rng(1).uniform(0.05, 0.45, (20, 18, 16)).astype(np.float32)
    affine = np.diag([2.0, 2.0, 2.0, 1.0])
    nib.save(nib.Nifti1Image(values, affine), tmp_path / "prob.nii.gz")
    series = [GridReference((20, 18, 16), affine)] if known else []
    result = ingest([tmp_path / "prob.nii.gz"], tmp_path / "work", series, kind="mask")
    assert not result.masks and "none of them reaches 50 %" in result.rejected[0][1]
