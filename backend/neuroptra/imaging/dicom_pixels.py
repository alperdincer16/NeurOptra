"""Decoding the pixels of DICOM files, after a look at what a compressed image says about itself.

A decoder takes memory for what stands in the compressed image, not for the size in the DICOM header
around it. A file of a kilobyte can announce 16 x 16 pixels in the one place and 16,000 x 16,000 in the
other, or divide its few pixels into millions of parts. So nothing is given to a decoder before its size
was compared and its parts were counted.
"""

from __future__ import annotations

import math
import struct
from collections.abc import Iterable, Iterator, Sequence
from dataclasses import dataclass
from io import BytesIO
from itertools import pairwise
from typing import Any

import numpy.typing as npt
from pydicom.dataset import Dataset
from pydicom.encaps import encapsulate, get_frame, parse_basic_offsets, parse_fragments
from pydicom.pixels import get_decoder, iter_pixels
from pydicom.pixels.utils import as_pixel_options
from pydicom.uid import (
    HTJ2K,
    JPEG2000,
    UID,
    JPEGBaseline8Bit,
    JPEGExtended12Bit,
    JPEGLSNearLossless,
    RLELossless,
)

from neuroptra.imaging.dicom_tags import text_of
from neuroptra.imaging.types import ImagingError

UNDECODABLE = "The image compression could not be decoded; the file is damaged or uses a rare variant."
_TOO_MANY = (
    "The file holds more images than its header announces, so nobody can tell which slice each of them "
    "shows. Export it again."
)

_ALWAYS_LOSSY = (JPEGBaseline8Bit, JPEGExtended12Bit, JPEGLSNearLossless)
_MAYBE_LOSSY = (JPEG2000, HTJ2K)

# JPEG and JPEG-LS: the segments that state the size of the image
_START_OF_FRAME = frozenset({*range(0xC0, 0xD0), 0xF7}) - {0xC4, 0xC8, 0xCC}
# Those that have no place before it: the ones without a length, and the one (DHP) that states the size of
# an image stored in several resolutions. Decoders pass over it and take the size that comes next
_MISPLACED = frozenset({0x00, 0x01, *range(0xD0, 0xDA), 0xDE})
_WHOLE_FILE = b"\x00\x00\x00\x0cjP  "  # the first part of a JPEG 2000 file
_BEGINNING = 1 << 20  # the size of an image stands within its first bytes, far below this

# JPEG 2000: the beginning of a code stream, whose size always comes first, and the segments in its headers
_START_OF_IMAGE = b"\xff\x4f\xff\x51"
_START_OF_TILE, _START_OF_DATA, _END_OF_IMAGE = 0xFF90, 0xFF93, 0xFFD9
_CODING_STYLE, _COMPONENT_STYLE = 0xFF52, 0xFF53
_OTHER_SEGMENTS = frozenset(
    0xFF00 | kind
    for kind in (0x50, 0x55, *range(0x57, 0x5A), *range(0x5C, 0x62), 0x63, 0x64, 0x74, 0x75, 0x77, 0x78)
)
# The division of an image is free. A decoder keeps notes about every tile (10 KB) and every code block
# (600 bytes), and goes through the packets of all layers, whether or not the image has data for them.
# Images from a scanner have one tile, a few hundred blocks and a few hundred packets
_MOST_TILES, _MOST_BLOCKS, _MOST_PACKETS = 1 << 12, 1 << 17, 1 << 22


@dataclass(frozen=True, slots=True)
class CodedImage:
    """What a compressed image says about itself at its beginning."""

    columns: int
    rows: int
    samples: int  # per pixel
    lossy: bool | None = None  # None where it does not tell


def coded_image(data: bytes) -> CodedImage | None:
    """Reads the headers of a JPEG, JPEG-LS or JPEG 2000 image. None if no decoder should get it.

    Strict on purpose: a decoder must not find another size, or other parts, than were found here.
    """
    try:
        if data.startswith(b"\xff\xd8"):
            return _jpeg(data[:_BEGINNING])
        start = _code_stream(data)
        return None if start is None else _jpeg_2000(data, start)
    except (struct.error, IndexError, _Unreadable):  # the first two where it ends too early
        return None


class _Unreadable(Exception):
    """A compressed image has something where it has no place."""


def _jpeg(data: bytes) -> CodedImage | None:
    at = 2
    while data[at] == 0xFF:
        kind = data[at + 1]
        if kind == 0xFF:  # filling between two segments
            at += 1
            continue
        if kind in _MISPLACED:
            return None
        if kind in _START_OF_FRAME:
            rows, columns, samples = struct.unpack_from(">HHB", data, at + 5)
            return CodedImage(columns, rows, samples)
        (length,) = struct.unpack_from(">H", data, at + 2)
        if length < 2:
            return None
        at += 2 + length
    return None


def _code_stream(data: bytes) -> int | None:
    """Where the JPEG 2000 code stream begins.

    DICOM wants the code stream alone, but some programs store the whole file, which has other parts
    before it.
    """
    if not data.startswith(_WHOLE_FILE):
        return 0
    at = 12
    while at < min(len(data), _BEGINNING):
        length, kind = struct.unpack_from(">I4s", data, at)
        if kind == b"jp2c":
            return at + 8
        # Without a length pydicom would look at the same part forever. A palette turns one image into
        # up to 255 while it is decoded, and has no place in an image with measured values
        if length < 8 or (kind == b"jp2h" and b"pclr" in data[at : at + length]):
            return None
        at += length
    return None


def _jpeg_2000(data: bytes, start: int) -> CodedImage | None:
    if data[start : start + 4] != _START_OF_IMAGE:
        return None
    length, _, *canvas, samples = struct.unpack_from(">HH8IH", data, start + 4)
    right, bottom, left, top, tile_width, tile_height, tiles_left, tiles_top = canvas
    across, down = data[start + 43], data[start + 44]  # points of the canvas per pixel
    if not (across and down and tile_width and tile_height) or tiles_left > left or tiles_top > top:
        return None
    columns = -(-right // across) + (-left // across)
    rows = -(-bottom // down) + (-top // down)
    tiles = -((tiles_left - right) // tile_width) * -((tiles_top - bottom) // tile_height)

    # A tile consists of parts. Each has a header of its own, in which it can depart from the main one
    styles, at = _coding_styles(data, start + 4 + length)
    while data[at : at + 2] == _START_OF_TILE.to_bytes(2):
        (size,) = struct.unpack_from(">I", data, at + 6)
        own, pixels = _coding_styles(data, at + 12)
        styles += own
        if not size:  # it goes on to the end
            break
        if at + size <= pixels:
            return None
        at += size
    divided = [_divided(style, columns, rows, tiles) for style in styles]
    blocks, packets = (max(counts) for counts in zip(*divided, strict=True)) if divided else (0, 0)
    if tiles > _MOST_TILES or blocks > _MOST_BLOCKS or packets > _MOST_PACKETS:
        return None
    # A wavelet that cannot be undone exactly loses detail
    return CodedImage(columns, rows, samples, any(not style.exact for style in styles) if styles else None)


@dataclass(frozen=True, slots=True)
class _CodingStyle:
    """How a JPEG 2000 image, or a tile of it, is compressed. The sizes are powers of two."""

    layers: int
    exact: bool
    block: tuple[int, int]  # columns and rows
    precincts: list[tuple[int, int]]  # of each resolution, beginning with the smallest


def _coding_styles(data: bytes, at: int) -> tuple[list[_CodingStyle], int]:
    """The coding styles that one header of a JPEG 2000 image states, and where this header ends."""
    found: list[_CodingStyle] = []
    layers = 1
    while at + 4 <= len(data):
        kind, length = struct.unpack_from(">HH", data, at)
        if kind in (_START_OF_TILE, _START_OF_DATA, _END_OF_IMAGE):
            break
        if kind == _CODING_STYLE:
            sized, _, layers = struct.unpack_from(">BBH", data, at + 4)
            found.append(_coding_style(data, at + 9, layers, bool(sized & 1)))
        elif kind == _COMPONENT_STYLE:
            found.append(_coding_style(data, at + 6, layers, bool(data[at + 5] & 1)))
        elif kind not in _OTHER_SEGMENTS:
            raise _Unreadable  # decoders look for the next one they know in the middle of it
        at += 2 + length
    return found, at


def _coding_style(data: bytes, at: int, layers: int, sized: bool) -> _CodingStyle:
    levels, columns, rows, _, wavelet = data[at : at + 5]
    sizes = data[at + 5 : at + 6 + levels] if sized else b"\xff" * (levels + 1)
    if len(sizes) <= levels:
        raise _Unreadable
    return _CodingStyle(
        layers, wavelet != 0, (columns + 2, rows + 2), [(size & 15, size >> 4) for size in sizes]
    )


def _divided(style: _CodingStyle, columns: int, rows: int, tiles: int) -> tuple[int, int]:
    """How many code blocks and packets an image has at most.

    It is stored in several resolutions, each with half the columns and rows of the next. Each of them is
    divided into precincts and these into code blocks; every precinct has a packet in every layer.
    """
    blocks = precincts = 0
    for smaller, (across, down) in enumerate(reversed(style.precincts)):
        width, height = columns >> smaller, rows >> smaller
        precincts += ((width >> across) + 1) * ((height >> down) + 1) + tiles
        # What a resolution adds to the one before lies in three bands, with half its columns and rows
        bands, half = (3, 1) if smaller < len(style.precincts) - 1 else (1, 0)
        across, down = min(across, style.block[0] + half), min(down, style.block[1] + half)
        blocks += bands * ((width >> across) + 1) * ((height >> down) + 1)
    return blocks, precincts * style.layers


def _begins_an_image(data: bytes) -> bool:
    """Whether a part of the pixel data is the first one of an image, and not one that goes on with it."""
    segments, first = struct.unpack("<2L", data.ljust(8, b"\0"))
    run_lengths = 0 < segments < 16 and first == 64  # their header, whose size is fixed
    return run_lengths or data.startswith((b"\xff\xd8\xff", _START_OF_IMAGE, _WHOLE_FILE[:8]))


def _count_images(dataset: Dataset) -> int:
    """How many compressed images a file holds, whatever its header says."""
    content: bytes = dataset.PixelData
    buffer = BytesIO(content)
    parse_basic_offsets(buffer)
    _, places = parse_fragments(buffer)  # each begins with a tag and a length
    return sum(_begins_an_image(content[place + 8 : place + 16]) for place in places)


def _is_cut(data: bytes) -> bool:
    """Whether a JPEG or JPEG-LS image ends before its end. Its decoder would make up the rest."""
    return data.startswith(b"\xff\xd8") and data.rfind(b"\xff\xd9") < data.rfind(b"\xff\xda")


def _coded(dataset: Dataset, indices: Sequence[int]) -> Iterator[bytes]:
    """The compressed images of a file."""
    options = as_pixel_options(dataset)
    if _count_images(dataset) > options["number_of_frames"]:
        raise ImagingError("damaged_file", _TOO_MANY)
    table = options.get("extended_offsets")
    if table is not None and len(table[0]) != len(table[1]):
        table = None  # pydicom does not use such a table either
    for index in indices:
        yield get_frame(
            dataset.PixelData, index, number_of_frames=options["number_of_frames"], extended_offsets=table
        )


def refuse_surplus(dataset: Dataset) -> None:
    """Refuses a file whose uncompressed pixels are enough for one more image than it announces.

    Fewer bytes than that only fill it up. An image with one bit for each pixel can end within a byte.
    """
    options = as_pixel_options(dataset)
    # A size that is missing makes this zero. pydicom says so itself
    image = math.prod(options.get(key) or 0 for key in ("rows", "columns", "bits_allocated"))
    image *= options.get("samples_per_pixel", 1)
    kinds = ("PixelData", "FloatPixelData", "DoubleFloatPixelData")
    held = 8 * sum(len(dataset[kind].value or b"") for kind in kinds if kind in dataset)
    if held - options["number_of_frames"] * image >= image > 0:
        raise ImagingError("damaged_file", _TOO_MANY)


def _is_coded(dataset: Dataset) -> bool:
    syntax = UID(str(dataset.file_meta.TransferSyntaxUID))
    return syntax.is_transfer_syntax and syntax.is_encapsulated and "PixelData" in dataset


def decoded(
    dataset: Dataset, indices: Sequence[int] | None = None, seen: list[CodedImage] | None = None
) -> Iterator[npt.NDArray[Any]]:
    """The frames of a file, all or those asked for, as [row, column] arrays of stored values.

    ``seen`` is filled with what the compressed images say about themselves. Raises ImagingError for one
    that is larger or smaller than the header says, and whatever pydicom raises for other damage.
    """
    options = as_pixel_options(dataset)
    wanted = range(options["number_of_frames"]) if indices is None else indices
    if not _is_coded(dataset):
        refuse_surplus(dataset)
        yield from iter_pixels(dataset, indices=wanted)
        return
    syntax = UID(str(dataset.file_meta.TransferSyntaxUID))
    announced = options.get("columns"), options.get("rows"), options.get("samples_per_pixel", 1)
    for data in _coded(dataset, wanted):
        if syntax != RLELossless:
            image = coded_image(data)
            if image is None:
                raise ImagingError("damaged_file", UNDECODABLE)
            if _is_cut(data):
                raise ImagingError("truncated_file", "The file is incomplete: it ends before the last pixel.")
            if (image.columns, image.rows, image.samples) != announced:
                raise ImagingError(
                    "damaged_file",
                    "The compressed image has another size than its header announces. Export it again "
                    "without compression.",
                )
            if seen is not None:
                seen.append(image)
        yield _decode(data, syntax, dataset)


def _decode(data: bytes, syntax: UID, dataset: Dataset) -> npt.NDArray[Any]:
    """Decodes one compressed image by itself, so that the decoder gets the one that was looked at."""
    options = as_pixel_options(dataset, number_of_frames=1, pixel_keyword="PixelData")
    options.pop("extended_offsets", None)

    def by(plugin: str) -> npt.NDArray[Any]:
        decoder = get_decoder(syntax)
        return decoder.as_array(encapsulate([data]), index=0, decoding_plugin=plugin, **options)[0]

    if syntax != RLELossless:
        return by("")
    # Run lengths come without a size. This decoder stops at the one in the header
    try:
        return by("pylibjpeg")
    except BaseException as problem:
        # Some of its errors are those of the language it is written in, and no Exception for Python
        if not isinstance(problem, Exception) and type(problem).__name__ != "PanicException":
            raise
    # It also gives up where the image is complete and a few bytes follow. The decoder of pydicom does not,
    # but unpacks whatever it is given, so that is measured first
    if _longest_run_lengths(data) > 2 * options["rows"] * options["columns"]:
        raise ImagingError("damaged_file", UNDECODABLE)
    return by("pydicom")


def _longest_run_lengths(data: bytes) -> int:
    """How many bytes the largest of the segments of a run length code unpacks to."""
    count, *starts = struct.unpack_from("<16L", data.ljust(64, b"\0"))
    longest = 0
    for at, end in pairwise([*starts[:count], len(data)]):
        size, end = 0, min(end, len(data))
        while at < end:
            code = data[at]
            if code < 128:  # so many single bytes follow
                size, at = size + code + 1, at + code + 2
            else:  # one byte that is repeated, except behind 128
                size, at = size + (257 - code if code > 128 else 0), at + (2 if code > 128 else 1)
        longest = max(longest, size)
    return longest


def compressed_with_loss(dataset: Dataset, images: Iterable[CodedImage]) -> bool | None:
    """Whether the images of a file lost detail by compression. None if that cannot be told.

    The header has a field for it, but not every program that compresses images fills it in. ``images`` is
    what the compressed ones say about themselves.
    """
    stated, syntax = text_of(dataset, "LossyImageCompression"), dataset.file_meta.TransferSyntaxUID
    if stated == "01" or syntax in _ALWAYS_LOSSY or any(image.lossy for image in images):
        return True
    # Behind an exact wavelet detail can be cut off as well, and nothing in the image tells
    return None if syntax in _MAYBE_LOSSY and not stated else False
