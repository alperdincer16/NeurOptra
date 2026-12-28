"""First pass over DICOM files: what each file and each of its frames contains, without pixels."""

from __future__ import annotations

import io
import os
import warnings
import zlib
from dataclasses import dataclass, field
from typing import Any

import numpy as np
import numpy.typing as npt
import pydicom
from pydicom.dataset import Dataset
from pydicom.errors import InvalidDicomError
from pydicom.filebase import DicomBytesIO
from pydicom.filereader import read_dataset
from pydicom.tag import BaseTag

from neuroptra.imaging.archive import InputFile
from neuroptra.imaging.classify import as_strings
from neuroptra.imaging.dicom_tags import b_value_of, b_vector_of, number_of, text_of, value_of, vector_of
from neuroptra.imaging.types import ImagingError

Vector = npt.NDArray[np.float64]

SEGMENTATION = "1.2.840.10008.5.1.4.1.1.66.4"
LABEL_MAP = "1.2.840.10008.5.1.4.1.1.66.7"

# Objects that are not images, by the beginning of their SOP class
_OTHER_OBJECTS = (
    (
        "1.2.840.10008.5.1.4.1.1.481.3",
        "RT structure sets hold contours, not images. Convert them to a mask first.",
    ),
    ("1.2.840.10008.5.1.4.1.1.481", "Radiotherapy plans and dose files are not supported."),
    ("1.2.840.10008.5.1.4.1.1.88", "Structured reports hold text, not images."),
    ("1.2.840.10008.5.1.4.1.1.104", "Embedded documents hold no images."),
    ("1.2.840.10008.5.1.4.1.1.11", "Presentation states hold display settings, not images."),
    ("1.2.840.10008.5.1.4.1.1.9", "Waveforms are not supported."),
    ("1.2.840.10008.5.1.4.1.1.4.2", "MR spectroscopy is not supported."),
    ("1.2.840.10008.5.1.4.1.1.66.5", "Surface segmentation objects are not supported. Export them as STL."),
    ("1.2.840.10008.5.1.4.1.1.66", "Raw data and registration objects are not supported."),
    ("1.2.840.10008.5.1.4.1.1.4.4", "Color MR images are not supported."),
    ("1.2.840.10008.5.1.4.1.1.12", "Projection angiography is not supported. Upload the 3D reconstruction."),
    ("1.2.840.10008.5.1.4.1.1.1", "Plain radiographs are not supported; NeurOptra needs CT or MR volumes."),
    ("1.2.840.10008.5.1.4.1.1.6", "Ultrasound is not supported."),
    ("1.2.840.10008.5.1.4.1.1.3", "Ultrasound is not supported."),
    ("1.2.840.10008.5.1.4.38", "Hanging protocols hold no images."),
)
_CT_CLASSES = ("1.2.840.10008.5.1.4.1.1.2",)
# Images in one file. Scanners stay far below; each image costs time and memory before a pixel is read.
MOST_FRAMES = 200_000
# A deflated data set may unpack to this much before its pixels (objects of many frames describe each
# of them) and behind them (padding, signatures)
_MOST_BEFORE_PIXELS = 256 << 20
_BEHIND_PIXELS = 1 << 20
_FIRST = 1 << 20  # what is unpacked to begin with: nearly every header ends within it
_BLOCK = 1 << 20
_PIXELS = (0x7FE00008, 0x7FE00009, 0x7FE00010)
_UNDEFINED = 0xFFFFFFFF


@dataclass(slots=True)
class DicomFile:
    item: InputFile
    dataset: Dataset  # without pixel data
    sop_class: str
    sop_uid: str
    series: str
    study: str
    modality: str
    frame_of_reference: str
    rows: int
    columns: int


@dataclass(slots=True, eq=False)
class Frame:
    """One slice of one file. Vectors are in DICOM's LPS patient coordinates."""

    file: DicomFile
    index: int | None  # frame number inside a multi-frame file, None for single-frame files
    position: Vector
    along_columns: Vector  # direction in which the column index grows
    along_rows: Vector  # direction in which the row index grows
    spacing: tuple[float, float]  # between columns, between rows
    slope: float
    intercept: float
    image_type: tuple[str, ...]
    echo: float | None
    b_value: float | None
    b_vector: tuple[float, ...] | None
    temporal: float | None
    acquisition: float | None
    instance: float
    window: tuple[float, float] | None
    kernel: str = ""
    unit: str = ""  # RescaleType

    @property
    def normal(self) -> Vector:
        return np.cross(self.along_columns, self.along_rows)


@dataclass(slots=True)
class Headers:
    """Everything the first pass found."""

    files: list[DicomFile] = field(default_factory=list)
    segmentations: list[DicomFile] = field(default_factory=list)
    rejected: list[tuple[InputFile, str, str]] = field(default_factory=list)  # file, series, reason
    duplicates: int = 0
    patients: set[tuple[str, str]] = field(default_factory=set)  # compared, never shown
    study_dates: dict[str, str] = field(default_factory=dict)  # study -> date, for ordering only


class _Unpacker:
    """Unpacks deflated data piece by piece, so that no more is held than was asked for."""

    def __init__(self, packed: bytes) -> None:
        self._packed, self._next, self._waiting = memoryview(packed), 0, b""
        self._stream = zlib.decompressobj(-zlib.MAX_WBITS)  # a data set is packed without head or checksum

    @property
    def complete(self) -> bool:
        """Whether the data was unpacked to the end it marks itself."""
        return self._stream.eof

    def take(self, most: int) -> bytes:
        """The next ``most`` bytes; fewer only where the data ends."""
        pieces, size = [], 0
        while size < most and not self._stream.eof:
            if not self._waiting:
                self._waiting = bytes(self._packed[self._next : self._next + _BLOCK])
                self._next += _BLOCK
            piece = self._stream.decompress(self._waiting, min(most - size, _BLOCK))
            if not piece and not self._waiting:
                break  # nothing was left to unpack: the data ends early
            self._waiting = self._stream.unconsumed_tail
            pieces.append(piece)
            size += len(piece)
        return b"".join(pieces)


def _pixels(unpacked: bytes) -> tuple[int, int] | None:
    """Where the pixels of an unpacked data set begin as an element, and where the header says they end."""
    stream = DicomBytesIO(unpacked)
    ends: list[int] = []

    def at_pixels(tag: BaseTag, _: str | None, length: int) -> bool:
        if tag in _PIXELS:
            ends.append(stream.tell() + (0 if length == _UNDEFINED else length))
        return bool(ends)

    try:
        with warnings.catch_warnings():
            warnings.simplefilter("ignore")  # about a data set that ends early, as a part of one does
            read_dataset(stream, False, True, stop_when=at_pixels)
    except MemoryError:
        raise
    except Exception:  # the same data fails in the same way where the file is read
        return None
    return (stream.tell(), ends[0]) if ends else None


def _up_to_pixels(packed: bytes) -> bytes:
    """The deflated data set of a file without its pixels, packed again for pydicom.

    pydicom unpacks a deflated data set whole, whatever is asked of it, and keeps it. Deflated data can
    be a thousand times smaller than what it holds, so a small file could fill the memory. Here the data
    is unpacked piece by piece and measured: it may hold what its own header announces, which is the
    elements before the pixels, the pixels and a little behind them. A file that holds more is refused.
    """
    unpacker = _Unpacker(packed)
    size = most = 0
    try:
        head = unpacker.take(_FIRST)
        ended = len(head) < _FIRST
        while (found := _pixels(head)) is None and not ended and len(head) < _MOST_BEFORE_PIXELS:
            wanted = min(7 * len(head), _MOST_BEFORE_PIXELS - len(head))
            more = unpacker.take(wanted)
            head, ended = head + more, len(more) < wanted
        if found is None and not ended:
            raise ImagingError("too_large", "The DICOM header is too large to be opened here.")
        if found is not None:
            size, most = len(head), found[1] + _BEHIND_PIXELS
            while not ended and size <= most:
                piece = len(unpacker.take(_BLOCK))
                size, ended = size + piece, piece < _BLOCK
    except zlib.error:
        return packed  # damaged: pydicom fails on it in the same way, and the file is refused for that
    if size > most:
        raise ImagingError(
            "damaged_file",
            "The compressed file holds more data than its header announces. Export it again without "
            "compression.",
        )
    if not unpacker.complete:
        raise ImagingError("truncated_file", "The compressed file is incomplete. Export it again.")
    if found is None:
        return packed  # no pixels, and all of it is known to be small
    packer = zlib.compressobj(1, wbits=-zlib.MAX_WBITS)
    return packer.compress(head[: found[0]]) + packer.flush()


class _Measured(io.BufferedReader):
    """A file as pydicom reads it, except for the one thing it reads to the end at once.

    That is the data set of a file in the deflated transfer syntax, which pydicom then unpacks.
    """

    def read(self, size: int | None = -1, /) -> bytes:
        data = super().read(size)
        return data if size is not None and size >= 0 else _up_to_pixels(data)


def read_header(item: InputFile) -> DicomFile:
    """Parses one file up to its pixels."""
    try:
        with _Measured(io.FileIO(os.fspath(item.path))) as file:
            dataset = pydicom.dcmread(file, stop_before_pixels=True, force=True)
    except (
        InvalidDicomError,
        EOFError,
        OSError,
        ValueError,
        KeyError,
        AttributeError,
        zlib.error,
    ) as problem:
        raise ImagingError("damaged_file", "The DICOM header is damaged.") from problem
    sop_class = text_of(dataset, "SOPClassUID")
    if not sop_class and "PixelSpacing" not in dataset and "Rows" not in dataset:
        raise ImagingError("damaged_file", "The file is not a complete DICOM object.")
    return DicomFile(
        item,
        dataset,
        sop_class,
        text_of(dataset, "SOPInstanceUID"),
        text_of(dataset, "SeriesInstanceUID"),
        text_of(dataset, "StudyInstanceUID"),
        text_of(dataset, "Modality").upper() or ("CT" if sop_class in _CT_CLASSES else ""),
        text_of(dataset, "FrameOfReferenceUID"),
        int(number_of(dataset, "Rows") or 0),
        int(number_of(dataset, "Columns") or 0),
    )


def reason_against(file: DicomFile) -> str | None:
    """Why a file is not an image NeurOptra can use, or None."""
    dataset = file.dataset
    if file.sop_class not in (SEGMENTATION, LABEL_MAP):
        for prefix, reason in _OTHER_OBJECTS:
            if file.sop_class == prefix or file.sop_class.startswith(prefix + "."):
                return reason
    if file.rows == 0 or file.columns == 0:
        return "The file holds no image."
    if (number_of(dataset, "SamplesPerPixel") or 1) != 1:
        return "Color images (screenshots, fused or color-coded maps) carry no measurable values."
    if text_of(dataset, "PhotometricInterpretation").upper() not in ("MONOCHROME1", "MONOCHROME2", ""):
        return "Images with a color palette carry no measurable values."
    types = as_strings(value_of(dataset, "ImageType"))
    if "MOSAIC" in types:
        return "Mosaic images hold many slices in one picture. Export the series as separate slices."
    if "LOCALIZER" in types or "SCOUT" in types:
        return "Localizer images only serve to plan a scan and were not imported."
    if text_of(dataset, "AnatomicalOrientationType").upper() == "QUADRUPED":
        return "Veterinary images are not supported."
    return None


def _first(dataset: Dataset | None, keyword: str) -> Dataset | None:
    """First item of a sequence attribute, or None."""
    if dataset is None:
        return None
    sequence = value_of(dataset, keyword)
    return sequence[0] if sequence is not None and len(sequence) else None


class Groups:
    """Functional group access: per-frame values override shared ones."""

    def __init__(self, dataset: Dataset, index: int) -> None:
        self._dataset = dataset
        frames = value_of(dataset, "PerFrameFunctionalGroupsSequence")
        self._own = frames[index] if frames is not None and len(frames) > index else None
        self._shared = _first(dataset, "SharedFunctionalGroupsSequence")

    def item(self, sequence: str) -> Dataset:
        """The group's item; the plain data set when the file has no such group."""
        return _first(self._own, sequence) or _first(self._shared, sequence) or self._dataset


def _window(dataset: Dataset) -> tuple[float, float] | None:
    center, width = number_of(dataset, "WindowCenter"), number_of(dataset, "WindowWidth")
    return (center, width) if center is not None and width is not None and width > 0 else None


def image_type_of(dataset: Dataset, index: int | None) -> tuple[str, ...]:
    """Image type of a frame, or of the whole object, with the part of the complex signal it shows."""
    kinds, own = as_strings(value_of(dataset, "ImageType")), dataset
    if index is not None:
        groups = Groups(dataset, index)
        for sequence in ("MRImageFrameTypeSequence", "CTImageFrameTypeSequence"):
            item = groups.item(sequence)
            if item is not dataset and (found := as_strings(value_of(item, "FrameType"))):
                kinds, own = found, item
                break
    part = (text_of(own, "ComplexImageComponent") or text_of(dataset, "ComplexImageComponent")).upper()
    return (*kinds, part) if part in ("PHASE", "REAL", "IMAGINARY") and part not in kinds else kinds


def _frame(file: DicomFile, index: int | None) -> Frame | None:
    """Reads the geometry and the parameters that vary between slices. None without a position."""
    groups = Groups(file.dataset, index or 0)
    dataset = file.dataset
    place, orientation = groups.item("PlanePositionSequence"), groups.item("PlaneOrientationSequence")
    measures = groups.item("PixelMeasuresSequence")
    position = vector_of(place, "ImagePositionPatient", 3)
    cosines = vector_of(orientation, "ImageOrientationPatient", 6)
    spacing = vector_of(measures, "PixelSpacing", 2)
    if position is None or cosines is None or spacing is None or spacing.min() <= 0:
        return None
    first, second = cosines[:3], cosines[3:]
    lengths = np.linalg.norm(first), np.linalg.norm(second)
    if abs(lengths[0] - 1) > 0.02 or abs(lengths[1] - 1) > 0.02 or abs(first @ second) > 0.02:
        return None
    values = groups.item("PixelValueTransformationSequence")
    content = groups.item("FrameContentSequence")
    echo = groups.item("MREchoSequence")
    diffusion = groups.item("MRDiffusionSequence")
    vector = b_vector_of(_first(diffusion, "DiffusionGradientDirectionSequence") or diffusion)
    temporal = number_of(content, "TemporalPositionIndex")
    if temporal is None:
        temporal = number_of(dataset, "TemporalPositionIdentifier")
    slope = number_of(values, "RescaleSlope")
    return Frame(
        file,
        index,
        position,
        first / lengths[0],
        second / lengths[1],
        (float(spacing[1]), float(spacing[0])),
        slope if slope else 1.0,
        number_of(values, "RescaleIntercept") or 0.0,
        image_type_of(dataset, index),
        number_of(echo, "EffectiveEchoTime") or number_of(dataset, "EchoTime"),
        b_value_of(diffusion) if file.modality == "MR" else None,
        tuple(round(part, 3) for part in vector)
        if vector and any(vector) and file.modality == "MR"
        else None,
        temporal,
        number_of(content, "FrameAcquisitionNumber") or number_of(dataset, "AcquisitionNumber"),
        float(index) if index is not None else number_of(dataset, "InstanceNumber") or 0.0,
        _window(groups.item("FrameVOILUTSequence")),
        text_of(dataset, "ConvolutionKernel"),
        text_of(values, "RescaleType"),
    )


def _announced(file: DicomFile) -> int:
    """How many images a file says it holds, checked against what it tells about each of them.

    The number is one the file states about itself, and work is done for every image it counts. So it
    has to be covered by the descriptions of the single images, which take room in the file.
    """
    count = int(number_of(file.dataset, "NumberOfFrames") or 1)
    if count == 1:
        return count
    if count < 1:
        raise ImagingError("damaged_file", "The DICOM header is damaged.")
    if count > MOST_FRAMES:
        raise ImagingError("too_large", "The file holds too many images to be opened here.")
    described = value_of(file.dataset, "PerFrameFunctionalGroupsSequence")
    if described is None or not len(described):
        raise ImagingError(
            "no_position", "The file holds several images but does not say where each of them lies."
        )
    if count > len(described):
        raise ImagingError("damaged_file", "The file announces more images than it describes.")
    return count


def frames_of(file: DicomFile) -> list[Frame]:
    """All slices of a file. Raises when they have no position in space."""
    count = _announced(file)
    multi = count > 1 or "PerFrameFunctionalGroupsSequence" in file.dataset
    found = [_frame(file, index if multi else None) for index in range(count)]
    frames = [frame for frame in found if frame is not None]
    if len(frames) < len(found):
        raise ImagingError(
            "no_position",
            "The images have no position or scale in their header (screenshots or secondary captures).",
        )
    return frames


def read_headers(items: list[InputFile], report: Any) -> Headers:
    """Sorts files into images, segmentation objects and things that cannot be used."""
    headers = Headers()
    seen: set[str] = set()
    for number, item in enumerate(items):
        if number % 25 == 0:
            report(number / len(items), "Reading the DICOM headers")
        try:
            file = read_header(item)
        except ImagingError as problem:
            headers.rejected.append((item, "", problem.message))
            continue
        reason = reason_against(file)
        if reason is not None:
            headers.rejected.append((item, file.series, reason))
            continue
        if file.sop_uid and file.sop_uid in seen:
            headers.duplicates += 1
            continue
        seen.add(file.sop_uid)
        person = text_of(file.dataset, "PatientID"), text_of(file.dataset, "PatientName").upper()
        if any(person):
            headers.patients.add(person)
        headers.study_dates.setdefault(file.study, text_of(file.dataset, "StudyDate"))
        (headers.segmentations if file.sop_class in (SEGMENTATION, LABEL_MAP) else headers.files).append(file)
    return headers
