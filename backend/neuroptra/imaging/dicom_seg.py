"""Reading DICOM Segmentation objects (binary, fractional and label map)."""

from __future__ import annotations

import math
from collections.abc import Iterator
from dataclasses import dataclass
from typing import Any

import numpy as np
import numpy.typing as npt
from pydicom.dataset import Dataset

from neuroptra.imaging.dicom_deid import replace_uid
from neuroptra.imaging.dicom_headers import (
    LABEL_MAP,
    DicomFile,
    Frame,
    Groups,
    Vector,
    frames_of,
    read_header,
    with_pixels,
)
from neuroptra.imaging.dicom_pixels import decoded, refuse_surplus
from neuroptra.imaging.dicom_stack import distances, lateral
from neuroptra.imaging.dicom_tags import number_of, text_of, value_of
from neuroptra.imaging.geometry import LPS_TO_RAS, canonicalize, is_usable
from neuroptra.imaging.masks import (
    Grid,
    LabelMap,
    Piece,
    check_size,
    displaced_slices,
    display_name,
    without_voxels,
)
from neuroptra.imaging.nifti import RawImage
from neuroptra.imaging.types import Affine, DataWarning, ImagingError, IngestOptions, of_the_server
from neuroptra.segmentation.catalogue import BY_KEY, structure_from_name


def _names(dataset: Dataset, options: IngestOptions) -> dict[int, tuple[str, str, str]]:
    """Name and structure of every segment number, and how the file says that it was made."""
    own = text_of(dataset, "Manufacturer") == "NeurOptra"
    outside = number_of(dataset, "PixelPaddingValue")  # what a label map calls the value of no segment
    found = {}
    for segment in value_of(dataset, "SegmentSequence") or []:
        number = int(number_of(segment, "SegmentNumber") or 0)
        label = text_of(segment, "SegmentLabel")
        kinds = value_of(segment, "SegmentedPropertyTypeCodeSequence")
        kind = text_of(kinds[0], "CodeMeaning") if kinds else ""
        if number == 0 and (outside == 0 or "background" in (label.lower(), kind.lower())):
            continue  # a label map can name what lies outside of its segments
        # Only without a label: a cavity or cyst is often coded by the organ it lies in
        label = label or kind
        # Our own files say it in the identifier of the segment, for example "tumor-1"
        noted = text_of(segment, "TrackingID").rpartition("-")[0] if own else ""
        structure = noted if noted in BY_KEY else structure_from_name(label)
        made = text_of(segment, "SegmentDescription") if own else ""
        if not made and text_of(segment, "SegmentAlgorithmType").upper() == "AUTOMATIC":
            made = "automated"
        name = display_name(label, structure, options.deidentify, f"Segment {number}")
        found[number] = name, structure, made
    return found


@dataclass(slots=True)
class _Layout:
    """Where the frames of an object lie on a grid of their own."""

    dims: tuple[int, int, int]
    affine: Affine  # voxel index to RAS
    corners: list[list[int]]  # the voxel under the first pixel of every frame
    least: float | None  # mm, how far slices are apart if some were left out, where the file leaves it open
    upright: Grid | None = None  # the grid at right angles, if this one is slanted
    rounded: bool = False  # whether frames were moved by parts of a pixel to fit the grid


_FARTHEST = 10.5  # mm, the most that neighboring slices of a head are apart


def _levels(
    frames: list[Frame], along: npt.NDArray[np.float64]
) -> tuple[float, npt.NDArray[np.float64], float | None]:
    """The slice distance, and the slice on which every frame lies. ``frames`` run upward.

    Slices without an outline are usually left out of the file, so even the two closest frames can be
    several slices apart. Many files do not say how far two slices are, only how thick one is. Frames
    that are evenly apart are then taken for neighbors as long as slices can be so far apart: there are
    scans with gaps between their slices, but no structure that shows in every second slice only. Other
    frames are as thick as the file says, and what lies between them was not drawn. Either can be wrong,
    and the slices of a series can prove it. So the third value is the other reading, where the file
    leaves one open: how far slices are apart if some between the frames were left out.
    """
    measures = Groups(frames[0].file.dataset, frames[0].index or 0).item("PixelMeasuresSequence")
    stated, thickness = (
        number if number and number > 0 else None
        for number in (number_of(measures, keyword) for keyword in ("SpacingBetweenSlices", "SliceThickness"))
    )
    nominal = stated or thickness
    other = None if stated else thickness
    gaps = np.diff(along)
    apart = gaps[gaps > 0.005]
    if not apart.size:
        if nominal is None:
            text = "The segmentation shows a single slice and does not say how thick it is."
            raise ImagingError("bad_geometry", text)
        return nominal, np.zeros(len(frames)), other
    guesses: list[tuple[float, float]] = []  # a distance, and the thickness that the frames have to fit it by
    if stated and thickness and stated < 0.4 * thickness and apart.size > 1:
        # Some scanners give the gap between two slices in place of the distance of their centers. With
        # slices that overlap this much, two of them can be as far apart by chance
        guesses.append((stated + thickness, thickness))
    if stated:
        guesses.append((stated, stated))
    closest = float(apart.min())
    if nominal:
        # The header may give the distance along the table, which is larger than that of tilted slices
        way = float(np.linalg.norm(frames[-1].position - frames[0].position))
        tilt = float(along[-1] - along[0]) / way  # as the cosine of its angle
        least = nominal * tilt if tilt > 0.7 else nominal
        said, measured = [(least, least)], [(closest, least)] if closest <= _FARTHEST else []
        guesses += said + measured if stated else measured + said
        if closest > 1.2 * least:
            guesses.append((closest / round(closest / least), least))
        else:
            other = None  # no slice fits between them
    guesses.append((closest, closest))
    for guess, thick in guesses:
        # A small error in it adds up over a wide gap, so it is also measured where frames are close together
        near = gaps[np.abs(gaps / guess - 1) < 0.2]
        for step in [guess, float(near.mean())] if near.size else [guess]:
            steps = np.rint(gaps / step)
            levels = np.concatenate([[0.0], np.cumsum(steps)])
            if levels[-1] == 0 or np.abs(gaps / step - steps).max() > 0.2:
                continue
            distance = float(along[-1] - along[0]) / float(levels[-1])
            # Positions are often rounded to a tenth of a millimeter
            if np.abs(along - along[0] - levels * distance).max() < max(0.05 * thick, 0.1):
                return distance, levels, other
    raise ImagingError("bad_geometry", "The slices of the segmentation are not evenly spaced.")


def _affine(lowest: Frame, step: float, slant: npt.NDArray[np.float64], origin: Vector) -> Affine:
    """Voxel index to RAS. ``slant``: how far every slice lies beside the one below it, in pixels."""
    lps = np.eye(4)
    lps[:3, 0] = lowest.along_columns * lowest.spacing[0]
    lps[:3, 1] = lowest.along_rows * lowest.spacing[1]
    lps[:3, 2] = lowest.normal * step + lps[:3, :2] @ slant
    lps[:3, 3] = origin
    affine: Affine = LPS_TO_RAS @ lps
    return affine


def _arrange(file: DicomFile, frames: list[Frame], options: IngestOptions) -> _Layout:
    """A grid on which every frame lies where its header says.

    The slices of a scan with a tilted gantry are parallel but displaced against each other. The image
    reader moves them by parts of a pixel, which would blur a mask. So here the grid is slanted as the
    slices are, and nothing is rounded before the mask goes onto the grid of its series. Frames that
    are displaced in another way go onto a grid at right angles, each at the nearest pixel.
    """
    first = frames[0]
    for frame in frames:
        turned = min(frame.along_columns @ first.along_columns, frame.along_rows @ first.along_rows) < 0.9999
        scaled = max(abs(a / b - 1) for a, b in zip(frame.spacing, first.spacing, strict=True)) > 2e-3
        if turned or scaled:
            raise ImagingError(
                "bad_geometry", "The segmentation mixes slices of different orientation or pixel size."
            )
    along = distances(frames, first.normal)
    order = np.argsort(along, kind="stable")
    stack = [frames[number] for number in order]  # lowest first, as lateral() needs them
    step, levels, least = _levels(stack, along[order])
    shifts, extra, origin = lateral(stack, first.normal)

    straight, count = np.zeros(2), int(levels[-1]) + 1
    dims = file.columns + extra[0], file.rows + extra[1], count
    if math.prod(dims) > options.max_volume_mb * 1024**2:
        raise ImagingError("too_large", "The segmentation is too large to be opened here.")
    corners = np.zeros((len(frames), 3), dtype=np.int64)
    corners[order, 2] = levels
    upright = dims, _affine(stack[0], step, straight, origin)
    if not is_usable(upright[1]):
        text = "The header of the segmentation describes an impossible position or pixel size."
        raise ImagingError("bad_geometry", text)
    if shifts is None:
        return _Layout(*upright, corners.tolist(), least)
    slant = (shifts[-1] - shifts[0]) / max(count - 1, 1)
    if np.abs(shifts - shifts[0] - np.outer(levels, slant)).max() <= 0.1:
        slanted = _affine(stack[0], step, slant, stack[0].position)
        return _Layout((file.columns, file.rows, count), slanted, corners.tolist(), least, upright)
    corners[order, :2] = np.rint(shifts)
    rounded = bool(np.abs(shifts - np.rint(shifts)).max() > 0.1)
    return _Layout(*upright, corners.tolist(), least, rounded=rounded)


def _starts(size: int, count: int, early: bool) -> list[int]:
    """First bit of every binary frame in the pixel data.

    The standard puts the frames one after the other without a gap. A widespread writer goes
    back one byte too far whenever the end of a frame spills over into one byte more than the
    whole bytes it fills (``early``). That happens if a frame leaves 3, 5, 6 or 7 bits over.
    """
    if not early:
        return [size * number for number in range(count)]
    starts, byte, longest = [], 0, (size + 7) // 8
    for number in range(count):
        starts.append(8 * byte + number * size % 8)
        byte += longest if (number + 1) * size % 8 == 0 else longest - 1
    return starts


def _bits(packed: npt.NDArray[np.uint8], start: int, size: int) -> npt.NDArray[np.uint8]:
    bits = np.unpackbits(packed[start // 8 : (start + size + 7) // 8], bitorder="little")
    # A file that ends too early leaves too few bits, which the caller's reshape refuses
    return bits[start % 8 : start % 8 + size]


def _is_packed(dataset: Dataset) -> bool:
    """Whether frames can begin within a byte."""
    size = int(dataset.Rows) * int(dataset.Columns)
    return bool(
        dataset.BitsAllocated == 1 and size % 8 and not dataset.file_meta.TransferSyntaxUID.is_encapsulated
    )


def _continuity(
    packed: npt.NDArray[np.uint8], starts: list[int], size: int, places: list[tuple[int, int]]
) -> float:
    """How much of a segment is found again in the neighboring slice (common part of the union).

    ``places`` holds segment number and slice of every frame.
    """
    latest: dict[int, tuple[int, npt.NDArray[np.uint8]]] = {}
    common = joint = 0
    for start, (segment, level) in zip(starts, places, strict=True):
        bits = _bits(packed, start, size)
        before = latest.get(segment)
        if before is not None and abs(level - before[0]) == 1 and len(bits) == len(before[1]):
            common += int(np.count_nonzero(bits & before[1]))
            joint += int(np.count_nonzero(bits | before[1]))
        latest[segment] = level, bits
    return common / joint if joint else 0.0


def _packed_early(dataset: Dataset, places: list[tuple[int, int]]) -> bool:
    """Whether the frames fit together much better when read as the faulty writer places them."""
    size = int(dataset.Rows) * int(dataset.Columns)
    if not _is_packed(dataset) or size % 8 not in (3, 5, 6, 7) or len(places) < 2:
        return False
    packed = np.frombuffer(dataset.PixelData, dtype=np.uint8)
    standard, early = (
        _continuity(packed, _starts(size, len(places), way), size, places) for way in (False, True)
    )
    return early > standard + 0.05


def _planes(dataset: Dataset, early: bool) -> Iterator[npt.NDArray[Any]]:
    """The frames in the order of the file.

    Binary frames follow each other without a gap, so a frame may begin within a byte. pydicom
    decodes that only for all frames at once, which would need eight times the memory.
    """
    if not _is_packed(dataset):
        yield from decoded(dataset)
        return
    refuse_surplus(dataset)
    rows, columns = int(dataset.Rows), int(dataset.Columns)
    packed = np.frombuffer(dataset.PixelData, dtype=np.uint8)
    for start in _starts(rows * columns, int(dataset.NumberOfFrames), early):
        yield _bits(packed, start, rows * columns).reshape(rows, columns)


def _segment_of(file: DicomFile, frame: Frame) -> int:
    numbers = Groups(file.dataset, frame.index or 0).item("SegmentIdentificationSequence")
    return int(number_of(numbers, "ReferencedSegmentNumber") or 0)


def _forms(uid: str, options: IngestOptions) -> tuple[str, ...]:
    """A UID in every form in which a series of the case can carry it, first the replaced one.

    A file that was exported here carries that one already, as the images it came from.
    """
    return (replace_uid(uid, options.uid_salt), uid) if uid else ()


def _labels(
    planes: Iterator[npt.NDArray[Any]], dims: tuple[int, int, int], unused: list[int]
) -> list[npt.NDArray[np.integer[Any]]]:
    """The segments in every frame of a label map, which are its values without the ``unused`` ones. Stops as
    soon as there are too many."""
    found, numbers = [], set[int]()
    for plane in planes:
        values = np.unique(plane)
        found.append(values[~np.isin(values, unused)])
        numbers.update(found[-1].tolist())
        check_size(len(numbers), dims)
    return found


def read_segmentation(file: DicomFile, options: IngestOptions) -> LabelMap:
    """The masks of an object, from the first sound copy if it was sent more than once."""
    faults: list[ImagingError] = []
    for item in (file.item, *file.copies):
        try:
            # The headers of two copies can differ, for one that is damaged
            copy = file if item is file.item else read_header(item, options.max_volume_mb << 20)
            found = _read(copy, options)
        except ImagingError as problem:
            faults.append(problem)
            continue
        if file.copies:
            text = "A segmentation was contained more than once in the upload and was imported once."
            found.warnings.append(DataWarning("duplicate_files", "info", text))
        return found
    raise faults[0]


def _read(file: DicomFile, options: IngestOptions) -> LabelMap:
    """One mask per segment on the grid of the object. Slices without a frame are empty."""
    frames = frames_of(file)
    if not frames:
        raise ImagingError("empty_mask", "The segmentation is empty.")
    layout = _arrange(file, frames, options)

    names = _names(file.dataset, options)
    fractional = text_of(file.dataset, "SegmentationType").upper() == "FRACTIONAL"
    half = 0.5 * (number_of(file.dataset, "MaximumFractionalValue") or 255.0)
    label_map = file.sop_class == LABEL_MAP or text_of(file.dataset, "SegmentationType").upper() == "LABELMAP"
    # The value that a label map has outside of its segments. Only where it is another one, 0 can be a segment
    outside = int(number_of(file.dataset, "PixelPaddingValue") or 0) if label_map else 0
    segments = [0 if label_map else _segment_of(file, frame) for frame in frames]
    drawn: set[int] = set()  # fractional segments with any probability above zero
    early = False
    try:
        dataset = with_pixels(file.item.path)
        places = [(segment, corner[2]) for segment, corner in zip(segments, layout.corners, strict=True)]
        early = _packed_early(dataset, places)
        present: list[Any] = [[segment] for segment in segments]
        if label_map:
            if outside in names and 0 not in names and any(np.any(p == 0) for p in _planes(dataset, early)):
                outside = 0  # the header contradicts itself: this value is that of a segment
            if outside:
                names.pop(outside, None)
            unused = [outside] if 0 in names else [outside, 0]
            present = _labels(_planes(dataset, early), layout.dims, unused)
        numbers = {int(number) for found in present for number in found}
        check_size(len(numbers), layout.dims)
        masks = {number: np.zeros(layout.dims, dtype=np.uint8) for number in numbers}
        for found, (i, j, k), pixels in zip(present, layout.corners, _planes(dataset, early), strict=True):
            values = np.asarray(pixels).T
            if fractional and values.any():
                drawn.update(found)
            for number in found:
                chosen = values == number if label_map else values >= half if fractional else values > 0
                masks[int(number)][i : i + file.columns, j : j + file.rows, k] |= chosen
    except ImagingError:
        raise
    except Exception as problem:
        if of_the_server(problem):
            raise
        raise ImagingError("truncated_file", "The segmentation object is damaged or incomplete.") from problem

    pieces, warnings, canonical = [], [], layout.affine
    empty = [names[number][0] for number in sorted(names) if number not in masks]
    for number in sorted(masks):
        data, canonical = canonicalize(masks.pop(number), layout.affine)
        name, structure, made = names.get(number, (f"Segment {number}", "custom", ""))
        if data.any():
            pieces.append(Piece(name, structure, np.ascontiguousarray(data)).made(made, file.item.name))
        elif number in drawn:
            text = f"'{name}' never reaches 50 % and was left out."
            warnings.append(DataWarning("empty_mask", "warning", text))
        else:
            empty.append(name)
    warnings += without_voxels(empty)
    if not pieces:
        text = (
            "The segmentation holds probabilities, and none of them reaches 50 %. Export it as a binary "
            "segmentation."
            if drawn
            else "The segmentation is empty."
        )
        raise ImagingError("empty_mask", text)
    if fractional:
        text = "The segmentation holds probabilities. Voxels of at least 50 % were taken."
        warnings.append(DataWarning("probability_map", "warning", text))
    if early:
        text = (
            "The slices of this segmentation were not stored as the DICOM standard demands and would "
            "appear shifted against each other. Their places were corrected. Compare the outlines with "
            "the images."
        )
        warnings.append(DataWarning("shifted_frames", "warning", text))
    if layout.rounded:
        warnings.append(displaced_slices())
    raw = RawImage(file.item, pieces[0].data, canonical, "nifti")
    dims = pieces[0].data.shape
    found = LabelMap(raw, canonical, (dims[0], dims[1], dims[2]), pieces, warnings)
    drawn_on = value_of(file.dataset, "ReferencedSeriesSequence") or []
    named = [_forms(text_of(series, "SeriesInstanceUID"), options) for series in drawn_on]
    found.series = tuple(form for forms in named for form in forms)
    found.frames = _forms(file.frame_of_reference, options)
    found.deidentified = options.deidentify
    # The axis that ran from slice to slice is still one of the grid, if perhaps another one
    found.slices = int(np.argmax(np.abs(np.linalg.inv(canonical) @ layout.affine[:, 2])[:3]))
    found.least = layout.least
    if layout.upright is not None:
        size, affine = layout.upright
        empty, affine = canonicalize(np.broadcast_to(np.uint8(0), size), affine)
        found.upright = (empty.shape[0], empty.shape[1], empty.shape[2]), affine
    return found
