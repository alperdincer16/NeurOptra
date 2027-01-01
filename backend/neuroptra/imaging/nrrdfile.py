"""Reading NRRD and NHDR files, including 3D Slicer segmentations and detached voxel files.

The header is parsed here rather than by a library because a header may name any path as its
data file. Only files of the same upload are ever opened.
"""

from __future__ import annotations

import gzip
import math
import re
import zlib
from collections.abc import Callable, Iterable
from pathlib import Path
from typing import Any, Literal

import numpy as np
import numpy.typing as npt

from neuroptra.imaging.archive import InputFile, inflated
from neuroptra.imaging.dicom_headers import require_memory
from neuroptra.imaging.geometry import is_usable, spacing_of
from neuroptra.imaging.naming import clean_description
from neuroptra.imaging.nifti import (
    MAX_IMAGE_BYTES,
    Label,
    RawImage,
    check_grid,
    foreign_voxels,
    unknown_size,
)
from neuroptra.imaging.partners import Partners
from neuroptra.imaging.types import DataWarning, ImagingError
from neuroptra.imaging.values import WIDEST, to_supported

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
# Millimeters in a unit of length, its name in a note, and its names in a header
_LENGTHS = {
    name: (size, shown)
    for size, shown, *names in (
        (1.0, "millimeters", "mm", "millimeter", "millimeters", "millimetre", "millimetres"),
        (10.0, "centimeters", "cm", "centimeter", "centimeters", "centimetre", "centimetres"),
        (1000.0, "meters", "m", "meter", "meters", "metre", "metres"),
        (0.001, "micrometers", "um", "\u00b5m", "\u03bcm", "micron", "microns", "micrometer", "micrometers"),
        (0.001, "micrometers", "micrometre", "micrometres"),
        (25.4, "inches", "in", "inch", "inches"),
    )
    for name in names
}
_VECTOR = re.compile(r"\(([^()]*)\)|none", re.IGNORECASE)
# Data files that are counted through, as in "slice%03d.raw 1 40 1". The name comes from the file, so there
# is one number in it, and neither the number nor the text around it can be long
_COUNTED = re.compile(
    r"([^%]{0,255}%0?\d{0,2}d[^%\s]{0,255})\s+(-?\d{1,9})\s+(-?\d{1,9})\s+(-?\d{1,9})", re.ASCII
)
_MAX_HEADER = 4 << 20
_MOST_AXES = 16  # of the format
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
    # Divided before it is decoded: text knows more signs that end a line, and bytes of them occur in letters
    return [_text(line) for line in text.splitlines()], raw[match.end() :] if match else b""


def _text(line: bytes) -> str:
    """Most programs write names in UTF-8. The format says nothing, and Latin-1 never fails."""
    try:
        return line.decode("utf-8")
    except UnicodeDecodeError:
        return line.decode("latin-1")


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
    """The uploaded files that a header names. Names are made and looked up one by one."""
    names: Iterable[str] = extra or [name]
    counted = _COUNTED.match(name)
    if counted:
        first, last, step = (int(counted.group(n)) for n in (2, 3, 4))
        numbers = range(first, last + (1 if step > 0 else -1), step) if step else ()
        names = (counted.group(1) % number for number in numbers)
    found: dict[Path, InputFile] = {}
    for wanted in names:
        part = partners.named(item, wanted)  # ends here if the file was not uploaded
        if part.path in found:
            raise _unusable_list()  # a small file could stand for any amount of data
        found[part.path] = part
    if not found:
        raise _unusable_list()
    return list(found.values())


def _unusable_list() -> ImagingError:
    return ImagingError("bad_header", "The NRRD header lists its data files in an unusable way.")


def _segments(custom: dict[str, str]) -> list[tuple[Label, int, int]]:
    """Each segment in a 3D Slicer segmentation, with its value in the voxels and its layer."""
    found = []
    for key in custom:
        if match := re.fullmatch(r"Segment(\d+)_ID", key):
            prefix = f"Segment{match.group(1)}_"
            label = int(custom.get(prefix + "LabelValue", "1") or 1)
            layer = int(custom.get(prefix + "Layer", match.group(1)) or 0)
            name = custom.get(prefix + "Name") or custom[key]
            tags = dict(re.findall(r"(?:^|\|)NeurOptra\.(\w+):([^|]*)", custom.get(prefix + "Tags", "")))
            made = f"{tags.get('Method', '')}, {tags.get('Review', '')}"
            found.append((Label(name, tags.get("Structure"), made), label, layer))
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
    if len(sizes) > _MOST_AXES or min(sizes) < 1 or math.prod(sizes) * dtype.itemsize > 16 << 30:
        raise ImagingError("bad_header", "The NRRD header states an impossible size.")
    return sizes, dtype, encoding


def _stored(fields: dict[str, str], rest: bytes, parts: list[Path], most: int | None = None) -> bytes:
    """The voxels as the file holds them, without what lies before or behind them.

    ``rest`` follows the header in its own file; ``parts`` are the data files that the header names.
    """
    sizes, dtype, encoding = _layout(fields)
    expected = math.prod(sizes) * dtype.itemsize
    require_memory(min(expected, WIDEST * math.prod(sizes)), most, 2 * math.prod(sizes))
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


def read_nrrd(item: InputFile, partners: Partners, most: int | None = None) -> RawImage:
    """Reads an attached or detached NRRD file, unless its image needs more than ``most`` bytes of memory."""
    lines, rest = _split_header(item.path)
    fields, custom, extra = _parse(lines)
    sizes, dtype, _ = _layout(fields)
    name = fields.get("data file") or fields.get("datafile")
    parts = [part.path for part in _detached(item, name, extra, partners)] if name else []
    raw = _stored(fields, rest, parts, most)
    data = np.frombuffer(raw, dtype=dtype, count=math.prod(sizes)).reshape(sizes, order="F")
    return _assemble(item, data, fields, custom, [item.path, *parts])


def _check_kind(kind: str, components: int, diffusion: bool) -> None:
    """Refuses an axis along which there is not one image after the other, as the NIfTI reader does.

    Colors, vectors and tensors would come out as gray images that show no such thing. ITK calls the
    directions of diffusion images a vector as well. A true one has no more than four components.
    """
    if components == 1 or kind in _FRAMES or (kind == "vector" and (diffusion or components > 4)):
        return
    if kind == "complex" or kind.endswith("-color"):
        raise ImagingError("bad_voxels", "Color and complex-valued images are not supported.")
    raise ImagingError("vector_image", "Vector and tensor images are not supported.")


def _units(text: str) -> list[str]:
    """The unit of each axis. They belong between quotation marks, which some programs leave out."""
    return [unit.strip() for unit in re.findall(r'"([^"]*)"', text) or text.split()]


def _millimeters(text: str, axes: Iterable[int]) -> tuple[npt.NDArray[np.float64], list[DataWarning]]:
    """How many millimeters the unit of each axis has, one where the header states none."""
    stated = [unit.lower() for unit in _units(text)]
    given = [stated[axis] if axis < len(stated) else "" for axis in axes]
    units = ["mm" if unit in ("", "???") else unit for unit in given]
    if not all(unit in _LENGTHS for unit in units):
        raise ImagingError(
            "bad_header",
            "The NRRD header gives its lengths in a unit that is not known here. Export the file in "
            "millimeters.",
        )
    others = dict.fromkeys(_LENGTHS[unit][1] for unit in units if _LENGTHS[unit][0] != 1)
    if others and not {"", "???"}.isdisjoint(given):
        raise ImagingError(
            "bad_header",
            "The NRRD header gives the unit of some axes only, so it is not known how large the voxels are. "
            "Export the file in millimeters.",
        )
    note = f"Coordinates were converted from {' and '.join(others)} to mm."
    warnings = [DataWarning("unit_converted", "info", note)] if others else []
    return np.array([_LENGTHS[unit][0] for unit in units]), warnings


def _assemble(
    item: InputFile,
    data: npt.NDArray[Any],
    fields: dict[str, str],
    custom: dict[str, str],
    sources: list[Path],
) -> RawImage:
    warnings: list[DataWarning] = []
    directions = _vectors(fields.get("space directions", ""))
    kinds = fields.get("kinds", "").lower().split()
    if len(directions) != data.ndim:
        spacings = [float(part) for part in fields.get("spacings", "").split()]
        spatial = [n for n in range(data.ndim) if not kinds or kinds[n] in ("domain", "space")][:3]
        directions = [None] * data.ndim
        scale, warnings = _millimeters(fields.get("units", ""), spatial)
        for position, axis in enumerate(spatial):
            step = abs(spacings[axis]) if axis < len(spacings) else 0.0
            if not 0 < step < np.inf:  # said this way around because it may not be a number
                raise unknown_size()
            directions[axis] = np.eye(3)[position] * step * scale[position]
        known = False
    else:
        known = True
    axes = [axis for axis, direction in enumerate(directions) if direction is not None]
    others = [axis for axis in range(data.ndim) if axis not in axes]
    if len(axes) != 3 or len(others) > 1:
        raise ImagingError("not_a_volume", "The file does not hold a three-dimensional image.")
    if min(data.shape[axis] for axis in axes) < 2:
        raise ImagingError("not_a_volume", "The file holds a single slice, not a volume.")
    segments = _segments(custom)
    diffusion = custom.get("modality", "").upper() == "DWMRI"
    if others and not segments and len(kinds) == data.ndim:
        _check_kind(kinds[others[0]], data.shape[others[0]], diffusion)
    space = fields.get("space", "").lower().removesuffix("-time").removesuffix("t")
    signs = _SPACES.get(space)
    affine = np.eye(4)
    affine[:3, :3] = np.stack([directions[axis] for axis in axes], axis=1)
    origin = next(iter(_vectors(fields.get("space origin", ""))), None)
    if origin is not None:
        affine[:3, 3] = origin
    if known:
        scale, warnings = _millimeters(fields.get("space units", ""), range(3))
        affine[:3] *= scale[:, None]
    if not is_usable(affine):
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
    elif origin is None:
        warnings.append(
            DataWarning(
                "no_position",
                "warning",
                "The file does not say where the image lies. It was placed at 0, 0, 0. Check that masks, "
                "models and other series fit it.",
            )
        )
    affine = np.diag([*(signs or (1, 1, 1)), 1.0]) @ affine
    ordered = np.moveaxis(data, others, [-1] * len(others)) if others else data
    result = RawImage(item, ordered, affine, "nrrd", source_files=sources)
    if segments:
        result.intent = "label"
        if others:
            result.layers = [
                (ordered[..., layer], value, label)
                for label, value, layer in segments
                if 0 <= layer < ordered.shape[3]
            ]
            result.data = ordered[..., 0]
        else:
            result.segments = {value: label for label, value, _ in segments}
    elif others and ordered.shape[3] == 1:
        result.data = ordered[..., 0]
    result.data, value_warnings = to_supported(np.asarray(result.data))
    result.warnings = warnings + value_warnings + check_grid(affine, result.data.shape)
    result.metadata["orientation_source"] = "header" if signs is not None and known else "none"
    if diffusion:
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
_PLAIN_NUMBER = re.compile(
    r"[-+]?(?:(?:\d+(?:\.\d*)?|\.\d+)(?:e[-+]?\d+)?|nan|inf(?:inity)?)", re.IGNORECASE | re.ASCII
)
_SPACE_NAMES = {f"{name}{time}" for name in _SPACES for time in ("", "-time", "t")} | {
    f"{name}{time}" for name in ("scanner-xyz", "3d-right-handed", "3d-left-handed") for time in ("", "-time")
}
# Kinds of an axis along which one image follows the other. A file may leave them out
_FRAMES = ("list", "time", "domain", "space", "scalar", "stub", "none", "???")
_KINDS = (
    r"domain|space|time|list|point|vector|covariant-vector|normal|stub|scalar|complex|quaternion|none|\?\?\?"
    r"|[234]-vector|3-gradient|3-normal|(?:3|rgb|hsv|xyz|4|rgba)-color|[23]d-(?:masked-)?(?:symmetric-)?matrix"
)
_TIMES = ("sec", "msec", "usec", "s", "ms", "us")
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


def _units_text(value: str, axes: int) -> str | None:
    """One unit for each axis, between quotation marks. Other programs refuse a file with more or fewer.

    One that is not known can be a name, so it is left open. Without the line, every program takes all lengths
    for millimeters. So a line with the wrong number of units is only needed if they are others.
    """
    stated = _units(value)
    known = [unit if unit.lower() in (*_LENGTHS, *_TIMES) else "" for unit in stated[:axes]]
    others = any(_LENGTHS.get(unit.lower(), (1.0, ""))[0] != 1 for unit in known)
    if not others and (len(stated) != axes or not all(known)):
        return None
    return " ".join(f'"{unit}"' for unit in [*known, *[""] * (axes - len(known))])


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
    directed = "space directions" in fields
    kept = [lines[0][:8] if re.fullmatch(r"NRRD000\d", lines[0][:8]) else "NRRD0005"]
    for name, value in fields.items():
        if name == "encoding":
            kept.append(f"encoding: {encoding}")
        elif name in ("space units", "units"):
            # The latter are those of the spacings. A file with directions has none
            axes = 3 if name == "space units" else 0 if directed else int(fields["dimension"])
            if (clean := _units_text(value, axes)) is not None:
                kept.append(f"{name}: {clean}")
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
    header = "\n".join(_cleaned(lines, "raw" if plain else "gzip")).encode() + b"\n\n"
    target.write_bytes(header + (voxels if plain else gzip.compress(voxels, 6, mtime=0)))
