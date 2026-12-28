"""Reading NRRD and NHDR files, including 3D Slicer segmentations and detached voxel files.

The header is parsed here rather than by a library because a header may name any path as its
data file. Only files of the same upload are ever opened.
"""

from __future__ import annotations

import bz2
import gzip
import re
import zlib
from pathlib import Path
from typing import Any

import numpy as np
import numpy.typing as npt

from neuroptra.imaging.archive import InputFile
from neuroptra.imaging.geometry import spacing_of
from neuroptra.imaging.nifti import RawImage, check_grid, foreign_voxels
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
    """The voxels and whatever follows them."""
    for _ in range(lines):
        raw = raw[raw.index(b"\n") + 1 :]
    encoding = encoding.lower()
    if encoding == "raw":
        return raw[-expected:] if skip == -1 else raw[skip:]
    if skip > 0:
        raw = raw[skip:]
    try:
        if encoding in ("gzip", "gz"):
            return gzip.decompress(raw)
        if encoding in ("bzip2", "bz2"):
            return bz2.decompress(raw)
    except (EOFError, OSError, zlib.error, ValueError) as problem:
        raise ImagingError(
            "truncated_file", "The compressed voxel data is incomplete. Export the file again."
        ) from problem
    raise ImagingError("unsupported_encoding", f"NRRD files with '{encoding}' encoding are not supported.")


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


def read_nrrd(item: InputFile, partners: Partners) -> RawImage:
    """Reads an attached or detached NRRD file."""
    lines, rest = _split_header(item.path)
    fields, custom, extra = _parse(lines)
    try:
        sizes = [int(part) for part in fields["sizes"].split()]
        dtype = np.dtype(_DTYPES[fields["type"].lower()])
        encoding = fields["encoding"]
    except (KeyError, ValueError) as problem:
        raise ImagingError("bad_header", "The NRRD header is incomplete or not supported.") from problem
    if dtype.itemsize > 1:
        dtype = dtype.newbyteorder(">" if fields.get("endian", "little").lower() == "big" else "<")
    count = int(np.prod(sizes))
    if min(sizes) < 1 or count * dtype.itemsize > 16 << 30:
        raise ImagingError("bad_header", "The NRRD header states an impossible size.")
    skip = int(fields.get("byte skip", fields.get("byteskip", "0")))
    skip_lines = int(fields.get("line skip", fields.get("lineskip", "0")))
    expected = count * dtype.itemsize
    sources = [item.path]
    name = fields.get("data file") or fields.get("datafile")
    if name:
        parts = _detached(item, name, extra, partners)
        share = expected // len(parts)
        pieces = [_decode(part.path.read_bytes(), encoding, share, skip, skip_lines) for part in parts]
        # A header that skips something describes a file of another kind, where more may follow
        if not skip and not skip_lines and any(len(piece) > share for piece in pieces):
            raise foreign_voxels()
        raw = b"".join(piece[:share] for piece in pieces)
        sources += [part.path for part in parts]
    else:
        raw = _decode(rest, encoding, expected, skip, skip_lines)
    if len(raw) < expected:
        raise ImagingError("truncated_file", "The file ends before all voxels were read. Export it again.")
    data = np.frombuffer(raw, dtype=dtype, count=count).reshape(sizes, order="F")
    return _assemble(item, data, fields, custom, sources)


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


_KEEP_CUSTOM = re.compile(r"^(Segment\d+_|Segmentation_|DWMRI_|modality$)")
_FREE_TEXT = {"content", "number", "sample units", "data file", "datafile"}


def scrub_nrrd(path: Path, data: list[Path], target: Path) -> None:
    """Writes one attached NRRD without comments, free text or unknown key/value pairs.

    Encoded voxels are copied byte for byte.
    """
    lines, rest = _split_header(path)
    if len(data) > 1:
        raise ImagingError("unsupported_encoding", "The voxels are spread over several files.")
    kept = [lines[0]]
    for line in lines[1:]:
        if line.startswith("#") or not line.strip():
            continue
        if ":=" in line and (": " not in line or line.index(":=") < line.index(": ")):
            if _KEEP_CUSTOM.match(line):
                kept.append(line)
            continue
        if line.split(":", 1)[0].strip().lower() not in _FREE_TEXT:
            kept.append(line)
    payload = data[0].read_bytes() if data else rest
    target.write_bytes("\n".join(kept).encode("latin-1") + b"\n\n" + payload)
