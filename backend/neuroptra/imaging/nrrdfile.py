"""Reading NRRD and NHDR files, including 3D Slicer segmentations and detached voxel files.

The header is parsed here rather than by a library because a header may name any path as its
data file. Only files of the same upload are ever opened.
"""

from __future__ import annotations

import gzip
import math
import re
import zlib
from collections.abc import Callable
from pathlib import Path
from typing import Any, Literal

import numpy as np
import numpy.typing as npt

from neuroptra.imaging.archive import InputFile, inflated
from neuroptra.imaging.geometry import spacing_of
from neuroptra.imaging.naming import clean_description
from neuroptra.imaging.nifti import MAX_IMAGE_BYTES, RawImage, check_grid, foreign_voxels
from neuroptra.imaging.partners import Partners
from neuroptra.imaging.types import DataWarning, ImagingError
from neuroptra.imaging.values import to_supported

_TYPES = {
    "int8": ("signed char", "int8", "int8_t"),
    "uint8": ("uchar", "unsigned char", "uint8", "uint8_t"),
    "int16": ("short", "short int", "signed short", "signed short int", "int16", "int16_t"),
    "uint16": ("ushort", "unsigned short", "unsigned short int", "uint16", "uint16_t"),
    "int32": ("int", "signed int", "int32", "int32_t"),
    "uint32": ("uint", "unsigned int", "uint32", "uint32_t"),
    "int64": ("longlong", "long long", "long long int", "signed long long", "int64", "int64_t"),
    "uint64": ("ulonglong", "unsigned long long", "unsigned long long int", "uint64", "uint64_t"),
    "float32": ("float",),
    "float64": ("double",),
}
_DTYPES = {name: dtype for dtype, names in _TYPES.items() for name in names}
_SPACES = {
    "right-anterior-superior": (1, 1, 1),
    "ras": (1, 1, 1),
    "left-anterior-superior": (-1, 1, 1),
    "las": (-1, 1, 1),
    "left-posterior-superior": (-1, -1, 1),
    "lps": (-1, -1, 1),
}
_VECTOR = re.compile(r"\(([^)]*)\)|none", re.IGNORECASE)
_MAX_HEADER = 4 << 20
_PACKED: dict[str, Literal["gzip", "bzip2"]] = {
    "gzip": "gzip",
    "gz": "gzip",
    "bzip2": "bzip2",
    "bz2": "bzip2",
}


def _split_header(path: Path) -> tuple[list[str], bytes]:
    """Header lines and whatever follows them."""
    raw = path.read_bytes()
    match = re.search(rb"\r?\n\r?\n", raw[:_MAX_HEADER])
    text = raw[: match.start()] if match else raw[:_MAX_HEADER]
    return text.decode("latin-1").splitlines(), raw[match.end() :] if match else b""


def _parse(lines: list[str]) -> tuple[dict[str, str], dict[str, str], list[str]]:
    """Standard fields, custom key/value pairs, and the file list of ``data file: LIST``."""
    fields: dict[str, str] = {}
    custom: dict[str, str] = {}
    files: list[str] = []
    listing = False
    for line in lines[1:]:
        if listing:
            files.append(line.strip())
        elif line.startswith("#") or not line.strip():
            continue
        elif ":=" in line and (": " not in line or line.index(":=") < line.index(": ")):
            key, value = line.split(":=", 1)
            custom[key.strip()] = value.strip()
        elif ":" in line:
            key, value = line.split(":", 1)
            fields[key.strip().lower()] = value.strip()
            listing = key.strip().lower() in ("data file", "datafile") and value.strip().upper().startswith(
                "LIST"
            )
    return fields, custom, files


def _vectors(text: str) -> list[npt.NDArray[np.float64] | None]:
    found: list[npt.NDArray[np.float64] | None] = []
    for match in _VECTOR.finditer(text):
        if match.group(1) is None:
            found.append(None)
            continue
        vector = np.array([float(part) for part in match.group(1).split(",")])
        found.append(None if np.isnan(vector).any() else vector)
    return found


def _decode(raw: bytes, encoding: str, expected: int, skip: int, lines: int) -> bytes:
    """The voxels, and at least one byte more if something follows them.

    Compressed data is unpacked only as far as the header announces voxels: what comes out of it
    has no size that could be known before.
    """
    start = 0
    for _ in range(lines):
        start = raw.find(b"\n", start) + 1
        if not start:
            raise ImagingError("bad_header", "The NRRD header skips more lines than the file has.")
    raw, encoding = raw[start:], encoding.lower()
    if encoding == "raw":
        return raw[-expected:] if skip == -1 else raw[skip:]
    if encoding not in _PACKED:
        # Only a name of the format is repeated: anything else is text of the file, which is not shown
        named = f"'{encoding}'" if encoding in ("txt", "text", "ascii", "hex") else "this"
        raise ImagingError("unsupported_encoding", f"NRRD files with {named} encoding are not supported.")
    if expected > MAX_IMAGE_BYTES:
        raise ImagingError("too_large", "The image is too large to be opened here.")
    try:
        return inflated(raw[skip:] if skip > 0 else raw, expected, _PACKED[encoding])
    except (EOFError, OSError, zlib.error, ValueError) as problem:
        raise ImagingError(
            "truncated_file", "The compressed voxel data is incomplete. Export the file again."
        ) from problem


def _detached(item: InputFile, name: str, extra: list[str], partners: Partners) -> list[InputFile]:
    """The uploaded files that a header names."""
    names = extra
    pattern = re.match(r"^(.*%0?\d*d\S*)\s+(-?\d+)\s+(-?\d+)\s+(-?\d+)", name)
    if pattern:
        first, last, step = (int(pattern.group(n)) for n in (2, 3, 4))
        if step == 0 or abs((last - first) // step) > 100_000:
            raise ImagingError("bad_header", "The NRRD header lists its data files in an unusable way.")
        names = [pattern.group(1) % n for n in range(first, last + (1 if step > 0 else -1), step)]
    elif not extra:
        names = [name]
    return [partners.named(item, _as_utf8(wanted)) for wanted in names]


def _as_utf8(text: str) -> str:
    """Headers are read as Latin-1, which never fails. Most programs write names in UTF-8."""
    try:
        return text.encode("latin-1").decode("utf-8")
    except UnicodeDecodeError:
        return text


def _segments(custom: dict[str, str]) -> list[tuple[str, int, int]]:
    """(name, label, layer) of each segment in a 3D Slicer segmentation."""
    found = []
    for key in custom:
        if match := re.fullmatch(r"Segment(\d+)_ID", key):
            prefix = f"Segment{match.group(1)}_"
            label = int(custom.get(prefix + "LabelValue", "1") or 1)
            layer = int(custom.get(prefix + "Layer", match.group(1)) or 0)
            name = custom.get(prefix + "Name") or custom[key]
            found.append((name, label, layer))
    return found


def data_files(item: InputFile, partners: Partners) -> list[InputFile]:
    """Files that belong to this header, so that they are not reported as unknown."""
    fields, _, extra = _parse(_split_header(item.path)[0])
    name = fields.get("data file") or fields.get("datafile")
    if not name:
        return []
    try:
        return _detached(item, name, extra, partners)
    except ImagingError:
        return []


def _layout(fields: dict[str, str]) -> tuple[list[int], np.dtype[Any], str]:
    """Sizes, type and encoding of the voxels as the header states them."""
    try:
        sizes = [int(part) for part in fields["sizes"].split()]
        dtype = np.dtype(_DTYPES[fields["type"].lower()])
        encoding = fields["encoding"]
    except (KeyError, ValueError) as problem:
        raise ImagingError("bad_header", "The NRRD header is incomplete or not supported.") from problem
    if dtype.itemsize > 1:
        dtype = dtype.newbyteorder(">" if fields.get("endian", "little").lower() == "big" else "<")
    if min(sizes) < 1 or math.prod(sizes) * dtype.itemsize > 16 << 30:
        raise ImagingError("bad_header", "The NRRD header states an impossible size.")
    return sizes, dtype, encoding


def _stored(fields: dict[str, str], rest: bytes, parts: list[Path]) -> bytes:
    """The voxels as the file holds them, without what lies before or behind them.

    ``rest`` follows the header in its own file; ``parts`` are the data files that the header names.
    """
    sizes, dtype, encoding = _layout(fields)
    expected = math.prod(sizes) * dtype.itemsize
    skip = int(fields.get("byte skip", fields.get("byteskip", "0")))
    skip_lines = int(fields.get("line skip", fields.get("lineskip", "0")))
    if parts:
        share = expected // len(parts)
        pieces = [_decode(part.read_bytes(), encoding, share, skip, skip_lines) for part in parts]
        # A header that skips something describes a file of another kind, where more may follow
        if not skip and not skip_lines and any(len(piece) > share for piece in pieces):
            raise foreign_voxels()
        raw = b"".join(piece[:share] for piece in pieces)
    else:
        raw = _decode(rest, encoding, expected, skip, skip_lines)[:expected]
    if len(raw) < expected:
        raise ImagingError("truncated_file", "The file ends before all voxels were read. Export it again.")
    return raw


def read_nrrd(item: InputFile, partners: Partners) -> RawImage:
    """Reads an attached or detached NRRD file."""
    lines, rest = _split_header(item.path)
    fields, custom, extra = _parse(lines)
    sizes, dtype, _ = _layout(fields)
    name = fields.get("data file") or fields.get("datafile")
    parts = [part.path for part in _detached(item, name, extra, partners)] if name else []
    raw = _stored(fields, rest, parts)
    data = np.frombuffer(raw, dtype=dtype, count=math.prod(sizes)).reshape(sizes, order="F")
    return _assemble(item, data, fields, custom, [item.path, *parts])


def _assemble(
    item: InputFile,
    data: npt.NDArray[Any],
    fields: dict[str, str],
    custom: dict[str, str],
    sources: list[Path],
) -> RawImage:
    warnings: list[DataWarning] = []
    directions = _vectors(fields.get("space directions", ""))
    if len(directions) != data.ndim:
        spacings = [float(part) for part in fields.get("spacings", "").split()] or [1.0] * data.ndim
        kinds = fields.get("kinds", "").lower().split()
        spatial = [n for n in range(data.ndim) if not kinds or kinds[n] in ("domain", "space")][:3]
        directions = [None] * data.ndim
        for position, axis in enumerate(spatial):
            step = spacings[axis] if axis < len(spacings) and np.isfinite(spacings[axis]) else 1.0
            directions[axis] = np.eye(3)[position] * abs(step or 1.0)
        known = False
    else:
        known = True
    axes = [axis for axis, direction in enumerate(directions) if direction is not None]
    others = [axis for axis in range(data.ndim) if axis not in axes]
    if len(axes) != 3 or len(others) > 1:
        raise ImagingError("not_a_volume", "The file does not hold a three-dimensional image.")
    if min(data.shape[axis] for axis in axes) < 2:
        raise ImagingError("not_a_volume", "The file holds a single slice, not a volume.")
    space = fields.get("space", "").lower().removesuffix("-time").removesuffix("t")
    signs = _SPACES.get(space)
    affine = np.eye(4)
    affine[:3, :3] = np.stack([directions[axis] for axis in axes], axis=1)
    origin = _vectors(fields.get("space origin", ""))
    if origin and origin[0] is not None:
        affine[:3, 3] = origin[0]
    if abs(np.linalg.det(affine[:3, :3])) < 1e-9:
        raise ImagingError("bad_header", "The NRRD header describes an impossible voxel geometry.")
    if signs is None or not known:
        warnings.append(
            DataWarning(
                "no_orientation",
                "error",
                "The file does not say how the patient lies in the image. Left and right, front and back may "
                "be swapped. Do not plan on this series before its sides have been verified.",
            )
        )
    affine = np.diag([*(signs or (1, 1, 1)), 1.0]) @ affine
    ordered = np.moveaxis(data, others, [-1] * len(others)) if others else data
    result = RawImage(item, ordered, affine, "nrrd", source_files=sources)
    segments = _segments(custom)
    if segments:
        result.intent = "label"
        if others:
            result.layers = [
                (ordered[..., layer], label, name)
                for name, label, layer in segments
                if layer < ordered.shape[3]
            ]
            result.data = ordered[..., 0]
        else:
            result.segments = {label: name for name, label, _ in segments}
    elif others and ordered.shape[3] == 1:
        result.data = ordered[..., 0]
    result.data, value_warnings = to_supported(np.asarray(result.data))
    result.warnings = warnings + value_warnings + check_grid(affine, result.data.shape)
    result.metadata["orientation_source"] = "header" if signs is not None and known else "none"
    if custom.get("modality", "").upper() == "DWMRI":
        result.metadata["diffusion"] = True
        if (value := custom.get("DWMRI_b-value")) is not None:
            largest = float(value)
            gradients = [
                [float(part) for part in custom[key].split()]
                for key in sorted(key for key in custom if key.startswith("DWMRI_gradient_"))
            ]
            result.metadata["b_values"] = [
                round(largest * float(np.dot(vector, vector)), 1) for vector in gradients
            ]
    result.metadata["spacing"] = [round(float(value), 4) for value in spacing_of(affine)]
    return result


# What a cleaned copy may say. A field or key that is not listed here is left out, and so is a value that
# is not made of numbers and of words of the format: any other text may name the patient.
_PLAIN_NUMBER = re.compile(r"[-+]?(?:(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?|nan|inf(?:inity)?)", re.IGNORECASE)
_SPACE_NAMES = {f"{name}{time}" for name in _SPACES for time in ("", "-time", "t")} | {
    f"{name}{time}" for name in ("scanner-xyz", "3d-right-handed", "3d-left-handed") for time in ("", "-time")
}
_KINDS = (
    r"domain|space|time|list|point|vector|covariant-vector|normal|stub|scalar|complex|quaternion|none|\?\?\?"
    r"|[234]-vector|3-gradient|3-normal|(?:3|rgb|hsv|xyz|4|rgba)-color|[23]d-(?:masked-)?(?:symmetric-)?matrix"
)
_UNITS = r'(?:"(?:mm|cm|m|um|sec|msec|usec|s|ms|us)?"\s*)+'
_REPRESENTATIONS = r"(?:(?:Binary labelmap|Closed surface|Fractional labelmap|Planar contour)\|?)+"

_Check = Callable[[str], str | None]  # the value to write, or None if the line is left out


def _number(token: str) -> str | None:
    if _PLAIN_NUMBER.fullmatch(token):
        return token
    try:  # what the reader took for a number although it is spelled in an unusual way
        value = float(token)
    except ValueError:
        return None
    return repr(int(value) if value.is_integer() else value)


def _numbers(value: str) -> str | None:
    found = [_number(token) for token in value.split()]
    return " ".join(token for token in found if token) if found and all(found) else None


def _vector_text(value: str) -> str | None:
    """The vectors that the reader finds in a value, without what stands between them."""
    found = []
    for match in _VECTOR.finditer(value):
        if match.group(1) is None:
            found.append("none")
            continue
        parts = [_number(part.strip()) for part in match.group(1).split(",")]
        if not all(parts):
            return None
        found.append(f"({','.join(part for part in parts if part)})")
    return " ".join(found) or None


def _matching(form: str) -> _Check:
    return lambda value: value if re.fullmatch(form, value, re.IGNORECASE) else None


def _each(form: str) -> _Check:
    """Word by word; a word that the format does not know becomes its sign for an unknown one."""
    return lambda value: " ".join(
        word if re.fullmatch(form, word, re.IGNORECASE) else "???" for word in value.split()
    )


_Rules = tuple[tuple[str, _Check], ...]  # the form of a name, and the check of its value
_FIELDS: _Rules = (
    (r"type", lambda value: value if value.lower() in _DTYPES else None),
    (r"endian", _matching("little|big")),
    (r"space", lambda value: value if value.lower() in _SPACE_NAMES else None),
    (r"kinds", _each(_KINDS)),
    (r"centerings|centers", _each(r"cell|node|none|\?\?\?")),
    (r"(?:space )?units", _matching(_UNITS)),
    (r"space directions|space origin|measurement frame", _vector_text),
    (r"(?:space )?dimension|sizes|spacings|thicknesses|axis ?m(?:in|ax)s|block ?size", _numbers),
    (r"(?:old ?)?m(?:in|ax)", _numbers),
)
_KEYS: _Rules = (
    (r"modality", _matching("DWMRI")),
    (r"DWMRI_(?:b-value|gradient_\d+|NEX_\d+)", _numbers),
    (r"Segment\d+_(?:LabelValue|Layer|Extent|Color|ColorAutoGenerated|NameAutoGenerated)", _numbers),
    (r"Segment\d+_ID", _matching(r"Segment_\d+")),
    (r"Segment\d+_Name", lambda value: clean_description(value) or None),
    (r"Segmentation_(?:Master|Source)Representation", _matching(_REPRESENTATIONS)),
    (r"Segmentation_ContainedRepresentationNames", _matching(_REPRESENTATIONS)),
    (r"Segmentation_ReferenceImageExtentOffset", _numbers),
)


def _allowed(rules: _Rules, name: str, value: str) -> str | None:
    """What a cleaned copy says under this name, or None if it says nothing."""
    for form, check in rules:
        if re.fullmatch(form, name):
            return check(value)
    return None


def _cleaned(lines: list[str], encoding: str) -> list[str]:
    """The header lines of a copy that holds its voxels right behind them."""
    fields, custom, _ = _parse(lines)
    kept = [lines[0][:8] if re.fullmatch(r"NRRD000\d", lines[0][:8]) else "NRRD0005"]
    for name, value in fields.items():
        if name == "encoding":
            kept.append(f"encoding: {encoding}")
        elif (clean := _allowed(_FIELDS, name, value)) is not None:
            kept.append(f"{name}: {clean}")
    kept += [
        f"{key}:={clean}"
        for key, value in custom.items()
        if (clean := _allowed(_KEYS, key, value)) is not None
    ]
    return kept


def scrub_nrrd(path: Path, data: list[Path], target: Path) -> None:
    """Writes one attached NRRD that holds what is needed to read its voxels, and the voxels.

    Nothing else of the file comes along: no comment, no free text, no field or key that is not known
    here, and nothing that lies before or behind the voxels. The voxels stay bit for bit the same;
    compressed ones are compressed anew.
    """
    lines, rest = _split_header(path)
    if len(data) > 1:
        raise ImagingError("unsupported_encoding", "The voxels are spread over several files.")
    fields = _parse(lines)[0]
    voxels = _stored(fields, rest, data)
    plain = fields["encoding"].lower() == "raw"
    header = "\n".join(_cleaned(lines, "raw" if plain else "gzip")).encode("latin-1") + b"\n\n"
    target.write_bytes(header + (voxels if plain else gzip.compress(voxels, 6, mtime=0)))
