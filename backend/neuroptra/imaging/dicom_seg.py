"""Reading DICOM Segmentation objects (binary, fractional and label map)."""

from __future__ import annotations

from collections.abc import Iterator
from typing import Any

import numpy as np
import numpy.typing as npt
import pydicom
from pydicom.dataset import Dataset
from pydicom.pixels import iter_pixels

from neuroptra.imaging.dicom_deid import replace_uid
from neuroptra.imaging.dicom_headers import LABEL_MAP, DicomFile, Frame, Groups, frames_of
from neuroptra.imaging.dicom_stack import distances
from neuroptra.imaging.dicom_tags import number_of, text_of, value_of
from neuroptra.imaging.geometry import LPS_TO_RAS, canonicalize
from neuroptra.imaging.masks import LabelMap, Piece, display_name
from neuroptra.imaging.nifti import RawImage
from neuroptra.imaging.types import DataWarning, ImagingError, IngestOptions, MaskArray
from neuroptra.segmentation.catalogue import structure_from_name


def _names(dataset: Dataset, options: IngestOptions) -> dict[int, tuple[str, str]]:
    """Name and structure of every segment number."""
    found = {}
    for segment in value_of(dataset, "SegmentSequence") or []:
        number = int(number_of(segment, "SegmentNumber") or 0)
        label = text_of(segment, "SegmentLabel")
        if not label and (kinds := value_of(segment, "SegmentedPropertyTypeCodeSequence")):
            # Only without a label: a cavity or cyst is often coded by the organ it lies in
            label = text_of(kinds[0], "CodeMeaning")
        structure = structure_from_name(label)
        found[number] = display_name(label, structure, options.deidentify, f"Segment {number}"), structure
    return found


def _spacing_between(frames: list[Frame], along: np.ndarray) -> float:  # type: ignore[type-arg]
    """Slice distance: from the header if it explains all positions, else the smallest step."""
    levels = np.unique(np.round(along, 3))
    gaps = np.diff(levels)
    measures = Groups(frames[0].file.dataset, frames[0].index or 0).item("PixelMeasuresSequence")
    candidates = [number_of(measures, "SpacingBetweenSlices"), number_of(measures, "SliceThickness")]
    if gaps.size:
        candidates.insert(1, float(gaps.min()))
    for step in candidates:
        if step and step > 0:
            steps = (levels - levels[0]) / step
            if np.abs(steps - np.rint(steps)).max() < 0.05:
                return float(step)
    raise ImagingError("bad_geometry", "The slices of the segmentation are not evenly spaced.")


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
        yield from iter_pixels(dataset)
        return
    rows, columns = int(dataset.Rows), int(dataset.Columns)
    packed = np.frombuffer(dataset.PixelData, dtype=np.uint8)
    for start in _starts(rows * columns, int(dataset.NumberOfFrames), early):
        yield _bits(packed, start, rows * columns).reshape(rows, columns)


def _segment_of(file: DicomFile, frame: Frame) -> int:
    numbers = Groups(file.dataset, frame.index or 0).item("SegmentIdentificationSequence")
    return int(number_of(numbers, "ReferencedSegmentNumber") or 0)


def read_segmentation(file: DicomFile, options: IngestOptions) -> LabelMap:
    """One mask per segment on the grid of the object. Slices without a frame are empty."""
    frames = frames_of(file)
    if not frames:
        raise ImagingError("empty_mask", "The segmentation is empty.")
    first = frames[0]
    normal = first.normal
    if any(abs(frame.normal @ normal) < 0.9999 for frame in frames):
        raise ImagingError("bad_geometry", "The segmentation mixes slices of different orientation.")
    along = distances(frames, normal)
    step = _spacing_between(frames, along)
    level = np.rint((along - along.min()) / step).astype(int)
    shape = file.columns, file.rows, int(level.max()) + 1

    names = _names(file.dataset, options)
    fractional = text_of(file.dataset, "SegmentationType").upper() == "FRACTIONAL"
    half = 0.5 * (number_of(file.dataset, "MaximumFractionalValue") or 255.0)
    label_map = file.sop_class == LABEL_MAP or text_of(file.dataset, "SegmentationType").upper() == "LABELMAP"
    masks: dict[int, MaskArray] = {}
    segments = [0 if label_map else _segment_of(file, frame) for frame in frames]
    early = False
    try:
        dataset = pydicom.dcmread(file.item.path)
        early = _packed_early(dataset, list(zip(segments, level.tolist(), strict=True)))
        for segment, k, pixels in zip(segments, level, _planes(dataset, early), strict=True):
            values = np.asarray(pixels).T
            if label_map:
                present = [int(value) for value in np.unique(values) if value > 0]
            else:
                present = [segment]
            for number in present:
                mask = masks.setdefault(number, np.zeros(shape, dtype=np.uint8))
                chosen = values == number if label_map else values >= half if fractional else values > 0
                mask[:, :, k] |= chosen.astype(np.uint8)
    except ImagingError:
        raise
    except Exception as problem:
        raise ImagingError("truncated_file", "The segmentation object is damaged or incomplete.") from problem

    lps = np.eye(4)
    lps[:3, 0] = first.along_columns * first.spacing[0]
    lps[:3, 1] = first.along_rows * first.spacing[1]
    lps[:3, 2] = normal * step
    lps[:3, 3] = frames[int(np.argmin(along))].position
    affine = LPS_TO_RAS @ lps
    pieces, canonical = [], affine
    for number, mask in sorted(masks.items()):
        data, canonical = canonicalize(mask, affine)
        if data.any():
            name, structure = names.get(number, (f"Segment {number}", "custom"))
            pieces.append(Piece(name, structure, np.ascontiguousarray(data)))
    if not pieces:
        raise ImagingError("empty_mask", "The segmentation is empty.")
    warnings = []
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
    raw = RawImage(file.item, pieces[0].data, canonical, "nifti")
    dims = pieces[0].data.shape
    drawn_on = value_of(file.dataset, "ReferencedSeriesSequence")
    series = text_of(drawn_on[0], "SeriesInstanceUID") if drawn_on else ""
    if options.deidentify:
        series = replace_uid(series, options.uid_salt)
    return LabelMap(raw, canonical, (dims[0], dims[1], dims[2]), pieces, warnings, series or None)
