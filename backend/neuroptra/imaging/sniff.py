"""Recognizes files by their content. Extensions are never trusted, only used as a tie-breaker."""

from __future__ import annotations

import gzip
import json
import re
import struct
import zlib
from pathlib import Path
from typing import Literal

Kind = Literal[
    "empty",
    "zip",
    "archive",  # an archive format that is not supported
    "dicom",
    "dicomdir",
    "nifti",
    "nifti_header",  # .hdr of a pair, the voxels are in the .img file
    "analyze",
    "nrrd",
    "stl",
    "obj",
    "ply",
    "gltf",
    "glb",
    "trk",
    "tck",
    "bval",
    "bvec",
    "sidecar",  # BIDS JSON next to a NIfTI file
    "picture",
    "junk",  # known clutter that is skipped without a message
    "unknown",
]

_HEAD = 4096
_JUNK_NAMES = re.compile(
    r"^(\.ds_store|thumbs\.db|desktop\.ini|\._.*|dicomdir\.txt|autorun\.inf|.*\.(mtl|txt|md|html?|css|js|log|url|"
    r"exe|dll|ico|xml|xsl|ini|bin\.txt|tsv|csv|json|pdf|docx?|rtf|sha256|md5))$",
    re.IGNORECASE,
)
_NUMBERS = re.compile(rb"^[\s0-9eE+.\-,]+$")
# How a glTF model describes itself. The rest of the JSON can be of any size and depth, so it is not
# read to recognize it. The reader of surfaces does that, where a damaged file costs only itself
_GLTF = re.compile(rb'"asset"\s*:\s*\{[^{}]*"version"\s*:')
_LONGEST_SIDECAR = 2_000_000  # bytes. Opening it can take twenty times as much


def read_head(path: Path) -> tuple[bytes, bool]:
    """First bytes of the content, looking through gzip compression."""
    with path.open("rb") as handle:
        head = handle.read(_HEAD)
    if head[:2] != b"\x1f\x8b":
        return head, False
    try:
        with gzip.open(path, "rb") as handle:
            return handle.read(_HEAD), True
    except (OSError, EOFError, zlib.error):
        # A truncated file still reveals what it was meant to be
        try:
            return zlib.decompressobj(31).decompress(head, _HEAD), True
        except zlib.error:
            return b"", True


def _nifti_kind(head: bytes) -> Kind | None:
    if len(head) < 348:
        return None
    for order in "<>":
        size = struct.unpack_from(order + "i", head)[0]
        if size == 348:
            magic = head[344:348]
            if magic == b"n+1\0":
                return "nifti"
            if magic == b"ni1\0":
                return "nifti_header"
            dimensions = struct.unpack_from(order + "h", head, 40)[0]
            return "analyze" if 1 <= dimensions <= 7 else None
        if size == 540:
            magic = head[4:8]
            if magic == b"n+2\0":
                return "nifti"
            if magic == b"ni2\0":
                return "nifti_header"
    return None


def _is_bare_dicom(head: bytes) -> bool:
    """DICOM without the 128-byte preamble: starts with group 0002 or 0008."""
    if len(head) < 16:
        return False
    for order in "<>":
        group, element = struct.unpack_from(order + "HH", head)
        if (group == 0x0008 and element <= 0x0070) or (group == 0x0002 and element <= 0x0010):
            explicit = head[4:6] in (b"UL", b"CS", b"UI", b"DA", b"TM", b"LO", b"SH", b"OB", b"DT")
            length = struct.unpack_from(order + "I", head, 4)[0]
            return explicit or length < 512
    return False


def is_binary_stl(path: Path, head: bytes) -> bool:
    """Whether the number of triangles after the header goes with the size of the file."""
    if len(head) < 134:
        return False
    count = struct.unpack_from("<I", head, 80)[0]
    size = path.stat().st_size
    if count == 0 or not 84 + 50 * count <= size <= 84 + 50 * count + 512:
        return False
    if path.suffix.lower() == ".stl":
        return True
    # The size of other files can match by chance. The buffers of a small glTF model often do, but the
    # whole numbers in them are no coordinates: read as such, they are smaller than almost any that occurs
    return not any(0 < abs(value) < 1e-38 for value in struct.unpack_from("<9f", head, 96))


def _is_sidecar(path: Path) -> bool:
    """Whether a description of an image can be opened. One that cannot would cost the image, too.

    A broken one is not meant: its image is imported without it.
    """
    if path.stat().st_size > _LONGEST_SIDECAR:
        return False
    try:
        json.loads(path.read_bytes())
    except RecursionError:  # lists within lists
        return False
    except ValueError:
        pass
    return True


def _text_kind(path: Path, head: bytes) -> Kind | None:
    text = head.lstrip(b"\xef\xbb\xbf \t\r\n")
    if text[:5].lower() == b"solid" and b"facet" in head:
        return "stl"
    if text[:1] == b"{":
        if _GLTF.search(head) or path.suffix.lower() == ".gltf":
            return "gltf"
        keys = (b"EchoTime", b"RepetitionTime", b"SeriesDescription", b"Modality")
        return "sidecar" if any(key in head for key in keys) and _is_sidecar(path) else "junk"
    lines = [line.split() for line in head.splitlines()]
    if any(parts and parts[0] == b"v" and len(parts) >= 4 for parts in lines):
        return "obj"
    if path.suffix.lower() == ".obj" and b"\0" not in head:
        return "obj"
    if _NUMBERS.match(head) and path.stat().st_size < 4_000_000:
        return _gradient_kind(path)
    return None


def _gradient_kind(path: Path) -> Kind | None:
    """FSL gradient tables: one row of b-values, or three rows of unit vectors."""
    try:
        rows = [
            [float(v) for v in line.replace(b",", b" ").split()] for line in path.read_bytes().splitlines()
        ]
    except ValueError:
        return None
    rows = [row for row in rows if row]
    if not rows or len({len(row) for row in rows}) != 1:
        return None
    values = [value for row in rows for value in row]
    unit = all(-1.01 <= value <= 1.01 for value in values)
    if len(rows) == 3 and unit:
        return "bvec"
    if len(rows[0]) == 3 and len(rows) > 3 and unit:
        return "bvec"
    # A single number is rather the version of some program
    if len(values) > 1 and min(len(rows), len(rows[0])) == 1 and all(0 <= value < 20_000 for value in values):
        return "bval"
    return None


def sniff(path: Path) -> Kind:
    """What a file is. ``unknown`` when the content matches nothing NeurOptra reads."""
    name = path.name
    if path.stat().st_size == 0:
        return "junk" if _JUNK_NAMES.match(name) else "empty"
    head, compressed = read_head(path)
    if head[:4] in (b"PK\x03\x04", b"PK\x05\x06"):
        return "archive" if compressed else "zip"
    if head[:6] == b"7z\xbc\xaf\x27\x1c" or head[:4] == b"Rar!" or head[257:262] == b"ustar":
        return "archive"
    if (nifti := _nifti_kind(head)) is not None:
        return nifti
    if compressed:
        return "archive"
    if head[:7] == b"NRRD000":
        return "nrrd"
    if head[128:132] == b"DICM":
        return "dicomdir" if b"1.2.840.10008.1.3.10" in head[:1024] else "dicom"
    if head[:4] == b"glTF":
        return "glb"
    if head[:4] in (b"ply\n", b"ply\r"):
        return "ply"
    if head[:5] == b"TRACK":
        return "trk"
    if head[:13] == b"mrtrix tracks":
        return "tck"
    if (
        head[:8] == b"\x89PNG\r\n\x1a\n"
        or head[:3] == b"\xff\xd8\xff"
        or head[:4] in (b"GIF8", b"II*\0", b"MM\0*")
        or (head[:4] == b"RIFF" and head[8:12] == b"WEBP")
        or (head[:2] == b"BM" and head[6:10] == b"\0\0\0\0" and len(head) > 26)
    ):
        return "picture"
    if head[:4] in (b"\x00\x05\x16\x07", b"\x00\x05\x16\x00", b"\xd0\xcf\x11\xe0") or b"Bud1" in head[:12]:
        return "junk"
    if is_binary_stl(path, head):
        return "stl"
    if _is_bare_dicom(head):
        return "dicom"
    if (text := _text_kind(path, head)) is not None:
        return text
    return "junk" if _JUNK_NAMES.match(name) else "unknown"
