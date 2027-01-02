"""First pass over DICOM files: what each file and each of its frames contains, without pixels."""

from __future__ import annotations

import io
import math
import os
import re
import warnings
import zlib
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from dataclasses import dataclass, field
from typing import Any

import numpy as np
import numpy.typing as npt
import pydicom
from pydicom.charset import default_encoding
from pydicom.datadict import tag_for_keyword
from pydicom.dataelem import DataElement
from pydicom.dataset import Dataset
from pydicom.filereader import read_dataset, read_partial, read_sequence
from pydicom.sequence import Sequence
from pydicom.tag import BaseTag
from pydicom.uid import UID

from neuroptra.imaging.archive import InputFile
from neuroptra.imaging.classify import as_strings
from neuroptra.imaging.dicom_tags import (
    PRIVATE,
    b_value_of,
    b_vector_of,
    number_of,
    text_of,
    value_of,
    vector_of,
)
from neuroptra.imaging.types import ImagingError, of_the_server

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
    ("1.2.840.10008.5.1.4.1.1.4.3", "Color MR images are not supported."),
    ("1.2.840.10008.5.1.4.1.1.12", "Projection angiography is not supported. Upload the 3D reconstruction."),
    ("1.2.840.10008.5.1.4.1.1.1", "Plain radiographs are not supported; NeurOptra needs CT or MR volumes."),
    ("1.2.840.10008.5.1.4.1.1.6", "Ultrasound is not supported."),
    ("1.2.840.10008.5.1.4.1.1.3", "Ultrasound is not supported."),
    ("1.2.840.10008.5.1.4.38", "Hanging protocols hold no images."),
)
_CT_CLASSES = ("1.2.840.10008.5.1.4.1.1.2",)
# Images in one file. Scanners stay far below; each image costs time and memory before a pixel is read.
MOST_FRAMES = 200_000
_MOST_IN_PLANE = 1000  # images of one slice in a file that describes none of them
_LEAST_CODED = 32  # bytes of a compressed image with the mark before it. None can be shorter
_MOST_DEFLATED = 1032  # what a byte of a deflated file can become
# A deflated data set may unpack to this much before its pixels (objects of many frames describe each
# of them) and behind them (padding, signatures)
_MOST_BEFORE_PIXELS = 256 << 20
_BEHIND_PIXELS = 1 << 20
_FIRST = 1 << 20  # what is unpacked to begin with: nearly every header ends within it
_BLOCK = 1 << 20
# The headers of an upload stay in memory until its volumes are built. They may take this much together
# and this much more for every file, which is enough for 25,000 images in one file or for the most files
_MOST_HEADERS = 2 << 30
_PER_FILE = 1 << 16
# What becomes of the few bytes that begin an element or an item of a sequence, and of an image in the end
_ELEMENT, _ITEM, _IMAGE = 350, 1500, 4000
_MARKS = {  # the tags of an item and of the end of an item or a sequence, in both orders of the bytes
    b"\xfe\xff\x00\xe0": _ITEM,
    b"\xff\xfe\xe0\x00": _ITEM,
    b"\xfe\xff\x0d\xe0": 0,
    b"\xff\xfe\xe0\x0d": 0,
    b"\xfe\xff\xdd\xe0": 0,
    b"\xff\xfe\xe0\xdd": 0,
}
_LONG = 1 << 12  # bytes: more than any text or number that is read here
# The sequences that the import reads, wherever they stand in a header
_SEQUENCES = frozenset(
    tag_for_keyword(name)
    for name in (
        "PerFrameFunctionalGroupsSequence",
        "SharedFunctionalGroupsSequence",
        "CTImageFrameTypeSequence",
        "ContrastBolusAgentSequence",
        "DerivationImageSequence",
        "DiffusionGradientDirectionSequence",
        "DimensionIndexSequence",
        "FrameContentSequence",
        "FrameVOILUTSequence",
        "MRDiffusionSequence",
        "MREchoSequence",
        "MRImageFrameTypeSequence",
        "MRModifierSequence",
        "MRTimingAndRelatedParametersSequence",
        "PixelMeasuresSequence",
        "PixelValueTransformationSequence",
        "PlaneOrientationSequence",
        "PlanePositionSequence",
        "ReferencedSeriesSequence",
        "SegmentIdentificationSequence",
        "SegmentSequence",
        "SegmentedPropertyTypeCodeSequence",
        "SourceImageSequence",
    )
)
_PIXELS = (0x7FE00008, 0x7FE00009, 0x7FE00010)
_UNDEFINED = 0xFFFFFFFF
# What is added to the name of a series when its slices are converted into one "enhanced" DICOM object.
# Read as words about the images, it would claim a contrast agent
_CONVERSION_NOTE = re.compile(r"\s?\(enhanced conversion\)", re.IGNORECASE)


@dataclass(slots=True)
class DicomFile:
    item: InputFile
    dataset: Dataset  # what the import reads of it, without pixel data
    sop_class: str
    sop_uid: str
    series: str
    study: str
    modality: str
    frame_of_reference: str
    rows: int
    columns: int
    memory: int = 0  # bytes that the data set takes, about
    copies: list[InputFile] = field(default_factory=list)  # the same image again, in case this one is damaged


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
    others: int = 0  # images of other kinds in the series with smaller numbers, see ``count_others``

    @property
    def normal(self) -> Vector:
        return np.cross(self.along_columns, self.along_rows)

    @property
    def turn(self) -> int:
        """The number of the image as if those of other kinds were not there."""
        return int(self.instance) - self.others


@dataclass(slots=True)
class Headers:
    """Everything the first pass found."""

    files: list[DicomFile] = field(default_factory=list)
    segmentations: list[DicomFile] = field(default_factory=list)
    rejected: list[tuple[InputFile, str, str]] = field(default_factory=list)  # file, series, reason
    unused: list[DicomFile] = field(default_factory=list)  # those of them that could be read, to count images
    duplicates: int = 0
    patients: set[tuple[str, str]] = field(default_factory=set)  # compared, never shown
    study_dates: dict[str, str] = field(default_factory=dict)  # study -> date, for ordering only


def _amount(size: int, rounded: Callable[[float], int]) -> str:
    if size < 1 << 30:
        return f"{rounded(size / (1 << 20)):,} MB"
    return f"{rounded(10 * size / (1 << 30)) / 10:,.1f} GB"


def require_memory(size: int, most: int | None, least: int | None = None) -> None:
    """Refuses an image that needs more bytes than allowed. Called before memory is taken for it.

    ``least`` is what it would need if its file held its values with 16 bits, where that can be chosen.
    """
    if most is not None and size > most:
        advice = "Crop or downsample it."
        if least is not None and least <= most:
            advice = (
                "If it holds only whole numbers, save it with 8 or 16 bits for each voxel. Otherwise crop it."
            )
        raise ImagingError(
            "too_large",
            f"The image needs {_amount(size, math.ceil)} of memory; this server accepts up to "
            f"{_amount(most, math.floor)}. {advice}",
        )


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


def _no_room() -> ImagingError:
    return ImagingError(
        "too_large", "The DICOM headers of this upload need too much memory. Upload fewer files at a time."
    )


class _Counting:
    """Counts the memory that pydicom takes for what it reads, and stops it where that is too much."""

    room: int

    def counted(self, data: bytes) -> bytes:
        self.room -= len(data)
        if len(data) == 8:  # with so many bytes an element begins, and an item
            self.room -= _MARKS.get(data[:4], _ELEMENT)
        if self.room < 0:
            raise _no_room()
        return data

    @contextmanager
    def limited(self) -> Iterator[None]:
        """Around the work of pydicom, which turns the error raised here into others."""
        try:
            yield
        except Exception as problem:
            if self.room < 0:
                raise _no_room() from problem
            raise


class _Part(_Counting, io.BytesIO):
    """A part of a header that is in memory."""

    def __init__(self, data: bytes, room: int) -> None:
        super().__init__(data)
        self.room = room

    def read(self, size: int | None = -1, /) -> bytes:
        return self.counted(super().read(size))


def _pixels(unpacked: bytes, room: int) -> tuple[int, int, int] | None:
    """Where the pixels of an unpacked data set begin as an element and as numbers, and where they end.

    They end where the element says, or already where the image does that the header describes. The
    pixels of a deflated file have no compression of their own, so the size of the image is their length.
    """
    stream = _Part(unpacked, room)
    found: list[tuple[int, int]] = []

    def at_pixels(tag: BaseTag, _: str | None, length: int) -> bool:
        if tag in _PIXELS:
            found.append((stream.tell(), 0 if length == _UNDEFINED else length))
        return bool(found)

    try:
        with stream.limited(), warnings.catch_warnings():
            warnings.simplefilter("ignore")  # about a data set that ends early, as a part of one does
            header = read_dataset(stream, False, True, stop_when=at_pixels)
    except (ImagingError, MemoryError):
        raise
    except Exception:  # the same data fails in the same way where the file is read
        return None
    if not found:
        return None
    factors = ("Rows", "Columns", "NumberOfFrames", "SamplesPerPixel", "BitsAllocated")
    bits = math.prod(int(number_of(header, keyword) or 1) for keyword in factors)
    [(start, announced)] = found
    return stream.tell(), start, start + min(announced, (max(bits, 0) + 7) // 8)


def _up_to_pixels(packed: bytes, allowed: int | None, room: int) -> bytes:
    """The deflated data set of a file without its pixels, packed again for pydicom.

    pydicom unpacks a deflated data set whole, whatever is asked of it, and keeps it. Deflated data can
    be a thousand times smaller than what it holds, so a small file could fill the memory. Here the data
    is unpacked piece by piece and measured: it may hold what its own header announces, which is the
    elements before the pixels, the pixels and a little behind them. A file that holds more is refused,
    and so is one with more bytes of pixels than are ``allowed``, because whoever needs the pixels lets
    pydicom unpack them all.
    """
    unpacker = _Unpacker(packed)
    size = most = 0
    try:
        head = unpacker.take(_FIRST)
        ended = len(head) < _FIRST
        while (found := _pixels(head, room)) is None and not ended and len(head) < _MOST_BEFORE_PIXELS:
            wanted = min(7 * len(head), _MOST_BEFORE_PIXELS - len(head))
            more = unpacker.take(wanted)
            head, ended = head + more, len(more) < wanted
        if found is None and not ended:
            raise ImagingError("too_large", "The DICOM header is too large to be opened here.")
        if found is not None:
            _, start, end = found
            require_memory(end - start, allowed)
            size, most = len(head), end + _BEHIND_PIXELS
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


class _Counted(_Counting, io.BufferedReader):
    """A file for pydicom, which asks for as many bytes as an element announces, however few there are.

    Python takes memory for all of them before it reads, so one damaged length would ask for gigabytes.
    """

    def __init__(self, path: str | os.PathLike[str], room: int) -> None:
        super().__init__(io.FileIO(os.fspath(path)))
        self.room = room

    def read(self, size: int | None = -1, /) -> bytes:
        if size is not None and size > _BLOCK:
            size = min(size, max(os.fstat(self.fileno()).st_size - self.tell(), 0))
        return self.counted(super().read(size))


class _Measured(_Counted):
    """A file up to its pixels, also if they are deflated.

    pydicom reads the data set of a deflated file to the end at once, to unpack it. It gets the part that
    is needed instead. ``allowed`` limits the bytes of pixels in the file.
    """

    def __init__(self, path: str | os.PathLike[str], room: int, allowed: int | None) -> None:
        super().__init__(path, room)
        self._allowed = allowed

    def read(self, size: int | None = -1, /) -> bytes:
        data = super().read(size)
        return data if size is not None and size >= 0 else _up_to_pixels(data, self._allowed, self.room)


def _items(dataset: Dataset, element: Any, room: int) -> Sequence | None:
    """The items of a sequence. None if they are damaged.

    pydicom parses a sequence of known length only when somebody asks for it. That is done here, where
    the memory for it is counted.
    """
    if isinstance(element.value, Sequence):
        return element.value
    part = _Part(element.value or b"", room)
    encoding = dataset.original_character_set or default_encoding
    try:
        with part.limited():
            items = read_sequence(
                part, element.is_implicit_VR, element.is_little_endian, len(part.getbuffer()), encoding
            )
    except (ImagingError, MemoryError):
        raise
    except Exception:
        return None
    dataset[element.tag] = DataElement(element.tag, "SQ", items)
    return items


def _slim(dataset: Dataset, room: int) -> int:
    """Lets go of what the import never reads, and returns about how much memory the rest takes.

    The protocol that some scanners write into every slice is larger than all that is read of it.
    """
    size = 0
    for element in list(dataset.values()):
        tag = element.tag
        if element.VR == "SQ" or tag in _SEQUENCES:
            items = _items(dataset, element, room - size) if tag in _SEQUENCES else None
            kept, length = items is not None, 0
            for item in items or ():
                size += _ITEM + _slim(item, room - size)
        else:
            length = len(element.value) if isinstance(element.value, bytes) else 0
            kept = length <= _LONG
            if tag.is_private and tag.element > 0xFF:  # the others name the owner of a block
                kept = kept and tag.element & 0xFF in PRIVATE.get(tag.group, ())
        if not kept:
            del dataset[tag]
            continue
        size += _ELEMENT + length
        if size > room:
            raise _no_room()
    return size


@contextmanager
def _any_damage() -> Iterator[None]:
    """Turns whatever goes wrong with the header of a file into a reason that can be shown."""
    try:
        yield
    except ImagingError:
        raise
    except MemoryError as problem:
        raise ImagingError("too_large", "The file is too large to be opened here.") from problem
    except Exception as problem:  # every kind of damage ends in another error of pydicom
        if of_the_server(problem):
            raise
        raise ImagingError("damaged_file", "The DICOM header is damaged.") from problem


def without_conversion_note(dataset: Dataset) -> None:
    """Takes the note about a conversion off the name of a series, which it does not belong to."""
    name = text_of(dataset, "SeriesDescription")
    if _CONVERSION_NOTE.search(name):
        dataset.SeriesDescription = _CONVERSION_NOTE.sub("", name)


def read_header(item: InputFile, allowed: int | None = None, room: int = _MOST_HEADERS) -> DicomFile:
    """Parses one file up to its pixels.

    ``allowed`` limits the bytes of pixels in a deflated file, and ``room`` the memory for the header.
    """
    with _any_damage(), _Measured(item.path, room, allowed) as file:
        with file.limited():
            dataset = pydicom.dcmread(file, stop_before_pixels=True, force=True)
        dataset.buffer = None  # of a deflated file pydicom keeps all that it unpacked
        memory = _slim(dataset.file_meta, room) + _slim(dataset, room)
        frames = value_of(dataset, "PerFrameFunctionalGroupsSequence")
        count = min(int(number_of(dataset, "NumberOfFrames") or 1), _MOST_IN_PLANE)
        memory += _IMAGE * (len(frames) if frames else max(count, 1))
        if memory > room:
            raise _no_room()
        sop_class = text_of(dataset, "SOPClassUID")
        if not sop_class and "PixelSpacing" not in dataset and "Rows" not in dataset:
            raise ImagingError("damaged_file", "The file is not a complete DICOM object.")
        without_conversion_note(dataset)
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
            memory,
        )


def with_pixels(path: str | os.PathLike[str]) -> pydicom.FileDataset:
    """Reads a file that is known by its header together with its pixels, and nothing that follows them.

    The memory is counted here, too: the pixels as well can be a sequence with millions of items.
    """
    reached = False

    def behind(tag: BaseTag, *_: Any) -> bool:
        nonlocal reached
        if tag in _PIXELS:
            reached = True
            return False
        return reached

    with _Counted(path, _MOST_HEADERS + os.path.getsize(path)) as file, file.limited():
        return read_partial(file, stop_when=behind, force=True)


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
        raise ImagingError(
            "no_position",
            "The orientation of the images in the header contradicts itself, so they cannot be placed.",
        )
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


def _can_hold(file: DicomFile, count: int) -> bool:
    """Whether a file is long enough for so many images. Each costs time and memory before one is decoded."""
    syntax = UID(text_of(file.dataset.file_meta, "TransferSyntaxUID"))
    image = file.rows * file.columns * int(number_of(file.dataset, "BitsAllocated") or 8) // 8
    if syntax.is_private or not syntax.is_transfer_syntax:
        return True
    if syntax.is_encapsulated:
        image = min(image, _LEAST_CODED)
    size = file.item.path.stat().st_size
    return count * image <= size * (_MOST_DEFLATED if syntax.is_deflated else 1)


def _announced(file: DicomFile, one_slice: bool) -> int:
    """How many images a file says it holds, checked against what it tells about each of them.

    The number is one the file states about itself, and work is done for every image it counts. So it
    has to be covered by the descriptions of the single images, which take room in the file, or be small.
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
        if one_slice and count <= _MOST_IN_PLANE:
            if not _can_hold(file, count):
                raise ImagingError("truncated_file", "The file is incomplete: it ends before the last pixel.")
            return count
        raise ImagingError(
            "no_position", "The file holds several images but does not say where each of them lies."
        )
    if count > len(described):
        raise ImagingError("damaged_file", "The file announces more images than it describes.")
    return count


def frames_of(file: DicomFile, one_slice: bool = False) -> list[Frame]:
    """All slices of a file. Raises when they have no position in space.

    Older files can hold several images and one position. With ``one_slice`` they are taken as images of
    the same slice, for example over time, which only makes sense where other files hold the other slices.
    """
    count = _announced(file, one_slice)
    multi = count > 1 or "PerFrameFunctionalGroupsSequence" in file.dataset
    found = [_frame(file, index if multi else None) for index in range(count)]
    frames = [frame for frame in found if frame is not None]
    if len(frames) < len(found):
        raise ImagingError(
            "no_position",
            "The images have no position or scale in their header (screenshots or secondary captures).",
        )
    return frames


# What tells how the images of an examination are counted
_COUNTING = (
    *("InstanceNumber", "AcquisitionNumber", "AcquisitionDate", "AcquisitionTime", "AcquisitionDateTime"),
    "StudyDate",
)


def read_headers(items: list[InputFile], report: Any, allowed: int | None = None) -> Headers:
    """Sorts files into images, segmentation objects and things that cannot be used."""
    headers = Headers()
    seen: dict[tuple[str, ...], DicomFile] = {}
    room = _MOST_HEADERS + _PER_FILE * len(items)
    for number, item in enumerate(items):
        if number % 25 == 0:
            report(number / len(items), "Reading the DICOM headers")
        try:
            with _any_damage():
                file = read_header(item, allowed, min(room, _MOST_HEADERS))
                reason = reason_against(file)
                person = text_of(file.dataset, "PatientID"), text_of(file.dataset, "PatientName").upper()
                date = text_of(file.dataset, "StudyDate")
                if reason is not None:
                    kept = [file.dataset[name] for name in _COUNTING if name in file.dataset]
                    file.dataset = Dataset({element.tag: element for element in kept})
        except ImagingError as problem:
            headers.rejected.append((item, "", problem.message))
            continue
        if reason is not None:
            headers.rejected.append((item, file.series, reason))
            headers.unused.append(file)
            continue
        # Some programs give the same UID to all images of a series, or to those of several series
        place, count = (text_of(file.dataset, key) for key in ("ImagePositionPatient", "InstanceNumber"))
        image = file.sop_uid, file.series, place, count
        segmentation = file.sop_class in (SEGMENTATION, LABEL_MAP)
        if file.sop_uid and image in seen:
            if not segmentation:  # dicom_seg.py says it itself, once it has found a sound copy
                headers.duplicates += 1
            seen[image].copies.append(item)
            continue
        seen[image] = file
        room -= file.memory
        if any(person):
            headers.patients.add(person)
        headers.study_dates.setdefault(file.study, date)
        (headers.segmentations if segmentation else headers.files).append(file)
    return headers
