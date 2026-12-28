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


def _planes(dataset: Dataset) -> Iterator[npt.NDArray[Any]]:
    """The frames in the order of the file.

    Binary frames follow each other without a gap, so a frame may begin within a byte. pydicom
    decodes that only for all frames at once, which would need eight times the memory.
    """
    rows, columns = int(dataset.Rows), int(dataset.Columns)
    size = rows * columns
    if dataset.BitsAllocated != 1 or size % 8 == 0 or dataset.file_meta.TransferSyntaxUID.is_encapsulated:
        yield from iter_pixels(dataset)
        return
    packed = np.frombuffer(dataset.PixelData, dtype=np.uint8)
    for start in range(0, int(dataset.NumberOfFrames) * size, size):
        bits = np.unpackbits(packed[start // 8 : (start + size + 7) // 8], bitorder="little")
        # A file that ends too early leaves too few bits, which reshape refuses
        yield bits[start % 8 : start % 8 + size].reshape(rows, columns)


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
    try:
        dataset = pydicom.dcmread(file.item.path)
        for frame, k, pixels in zip(frames, level, _planes(dataset), strict=True):
            values = np.asarray(pixels).T
            if label_map:
                present = [int(value) for value in np.unique(values) if value > 0]
            else:
                numbers = Groups(file.dataset, frame.index or 0).item("SegmentIdentificationSequence")
                present = [int(number_of(numbers, "ReferencedSegmentNumber") or 0)]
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
    raw = RawImage(file.item, pieces[0].data, canonical, "nifti")
    dims = pieces[0].data.shape
    drawn_on = value_of(file.dataset, "ReferencedSeriesSequence")
    series = text_of(drawn_on[0], "SeriesInstanceUID") if drawn_on else ""
    if options.deidentify:
        series = replace_uid(series, options.uid_salt)
    return LabelMap(raw, canonical, (dims[0], dims[1], dims[2]), pieces, warnings, series or None)
