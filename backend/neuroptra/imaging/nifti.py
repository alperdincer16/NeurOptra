"""Reading NIfTI-1, NIfTI-2 and Analyze files, and removing free text from their headers."""

from __future__ import annotations

import gzip
import io
import json
import math
import struct
import zlib
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Literal, NamedTuple

import nibabel as nib
import numpy as np
import numpy.typing as npt

from neuroptra.imaging.archive import InputFile, inflated
from neuroptra.imaging.dicom_headers import require_memory
from neuroptra.imaging.geometry import grid_distance_mm, is_usable, shear_degrees, spacing_of
from neuroptra.imaging.sniff import read_head
from neuroptra.imaging.types import Affine, DataWarning, ImagingError, of_the_server
from neuroptra.imaging.values import WIDEST, to_supported

_STATISTICS = {2: "correlation", 3: "t", 4: "f", 5: "z", 6: "chi2", 22: "p"}
_LABEL_INTENT = 1002
MAX_IMAGE_BYTES = 6 << 30  # the voxels of one image as they are stored
_MAX_BEFORE_VOXELS = 256 << 20  # header and extensions: what a file holds before its voxels


class Label(NamedTuple):
    """What a file says of one of its masks."""

    name: str
    structure: str | None = None  # the key that NeurOptra noted
    made: str = ""  # how NeurOptra says that it was made
    taken: int = 0  # voxels that masks after this one took over, because a voxel holds only one


@dataclass(slots=True)
class RawImage:
    """An image as stored, before its axes are re-ordered."""

    item: InputFile
    data: npt.NDArray[Any]  # [i, j, k] or [i, j, k, t]
    affine: Affine
    source_format: Literal["nifti", "nrrd"]
    intent: Literal["label", "statistic"] | None = None
    statistic: str | None = None
    warnings: list[DataWarning] = field(default_factory=list)
    metadata: dict[str, Any] = field(default_factory=dict)
    source_files: list[Path] = field(default_factory=list)
    segments: dict[int, Label] = field(default_factory=dict)  # by the value in the voxels
    # Overlapping segments of a seg.nrrd: the layer, the label value in it, and what the file says of it
    layers: list[tuple[npt.NDArray[Any], int, Label]] | None = None
    made: str = ""  # how NeurOptra says that all of its masks were made


def check_grid(affine: Affine, dims: tuple[int, ...]) -> list[DataWarning]:
    """Warnings about geometry that is legal but unusual."""
    warnings = []
    spacing = spacing_of(affine)
    skew = shear_degrees(affine)
    if skew > 0.1:
        warnings.append(
            DataWarning(
                "sheared_grid",
                "warning",
                f"The voxel axes are not at right angles ({skew:.1f} degrees off). Positions are correct, "
                "but the image was probably transformed by other software; check it before measuring.",
            )
        )
    if spacing.min() < 0.05 or spacing.max() > 20:
        warnings.append(
            DataWarning(
                "odd_spacing",
                "warning",
                f"The voxel size of {spacing[0]:.3g} x {spacing[1]:.3g} x {spacing[2]:.3g} mm is implausible "
                "for a clinical scan. The unit in the file may be wrong.",
            )
        )
    if spacing.max() / spacing.min() >= 4 and dims[int(np.argmax(spacing))] < 60:
        warnings.append(
            DataWarning(
                "thick_slices",
                "info",
                f"Slices are {spacing.max():.1f} mm apart. Models built from this series are coarse in "
                "that direction.",
            )
        )
    return warnings


def unknown_size() -> ImagingError:
    return ImagingError(
        "bad_header",
        "The file does not say how large its voxels are, so nothing can be measured in it. "
        "Export it again with the voxel size.",
    )


def _orientation(
    header: Any, sizes: npt.NDArray[np.float64], dims: tuple[int, ...], unit: float = 1.0
) -> tuple[Affine, list[DataWarning], str]:
    """Chooses the affine the way other viewers do and reports every doubt. ``unit`` of the file in mm.

    ``sizes`` are those of a voxel as the file has them. Only the sform does without: it holds them itself.
    """
    sized = bool((np.isfinite(sizes) & (sizes != 0)).all())
    to_mm = np.diag([unit, unit, unit, 1.0])
    warnings: list[DataWarning] = []
    candidates: dict[str, Affine] = {}
    if isinstance(header, nib.Nifti1Header):
        for name, code, getter in (
            ("sform", int(header["sform_code"]), header.get_sform),
            ("qform", int(header["qform_code"]), header.get_qform),
        ):
            if code <= 0:
                continue
            try:
                affine = to_mm @ np.asarray(getter(), dtype=np.float64)
            except (ValueError, nib.spatialimages.HeaderDataError):
                affine = np.zeros((4, 4))
            if is_usable(affine) and (sized or name == "sform"):
                candidates[name] = affine
            else:
                warnings.append(
                    DataWarning(
                        "bad_affine", "warning", f"The {name} of the file is unusable and was ignored."
                    )
                )
    if not candidates:
        if not sized:
            raise unknown_size()
        zooms = unit * np.abs(sizes)
        if zooms.min() < 1e-6 or zooms.max() > 1e6:
            raise ImagingError("damaged_file", "The NIfTI header is damaged and could not be read.")
        affine = np.diag([*zooms, 1.0])
        affine[:3, 3] = -zooms * (np.asarray(dims[:3]) - 1) / 2
        warnings.append(
            DataWarning(
                "no_orientation",
                "error",
                "The file does not say how the patient lies in the image. Left and right, front and back may "
                "be swapped. Do not plan on this series before its sides have been verified.",
            )
        )
        return affine, warnings, "none"
    if len(candidates) == 2:
        distance = grid_distance_mm(dims[:3], candidates["sform"], candidates["qform"])
        if distance > max(1.0, 0.5 * float(spacing_of(candidates["sform"]).min())):
            warnings.append(
                DataWarning(
                    "affine_conflict",
                    "warning",
                    f"The file contains two different positions for the patient, up to {distance:.1f} mm "
                    "apart. The sform was used, as in most other software. Compare with another series "
                    "before use.",
                )
            )
    used = "sform" if "sform" in candidates else "qform"
    return candidates[used], warnings, used


def _is_single(head: bytes) -> bool:
    """Whether a header is that of a file with its voxels, not of a pair of header and data file."""
    return head[344:347] == b"n+1" or head[4:7] == b"n+2"


def _image_class(head: bytes, single: bool) -> Any:
    second = 540 in (int.from_bytes(head[:4], "little"), int.from_bytes(head[:4], "big"))
    if single:
        return nib.Nifti2Image if second else nib.Nifti1Image
    return nib.Nifti2Pair if second else nib.Nifti1Pair if head[344:347] == b"ni1" else nib.AnalyzeImage


def _announced(head: bytes, single: bool, most: int | None = None) -> tuple[int, int]:
    """Where the voxels begin in their file and how many bytes they take, as the header says."""
    try:
        kind = _image_class(head, single).header_class
        # The fixed part only: extensions follow it, and they may be longer than what has been unpacked
        header = kind.from_fileobj(io.BytesIO(head[: kind.template_dtype.itemsize]))
        voxels = math.prod(int(n) for n in header.get_data_shape())
        size = header.get_data_dtype().itemsize * voxels
        offset = max(int(header.get_data_offset()), 0)
    except Exception as problem:  # nibabel raises many types for damaged headers
        raise ImagingError("damaged_file", "The NIfTI header is damaged and could not be read.") from problem
    if size > MAX_IMAGE_BYTES or offset > _MAX_BEFORE_VOXELS:
        raise ImagingError("too_large", "The image is too large to be opened here.")
    require_memory(min(size, WIDEST * voxels), most, 2 * voxels)
    return offset, size


def _load(path: Path, voxels: Path | None, most: int | None) -> tuple[Any, npt.NDArray[np.float64]]:
    """The image, and the size of its voxels as the file has it. nibabel takes 1 where there is a 0."""
    raw = plain_bytes(path, most)
    try:
        kind = _image_class(raw, voxels is None)
        layout = kind.header_class
        sizes = layout(raw[: layout.template_dtype.itemsize], check=False)["pixdim"][1:4].astype(np.float64)
        if voxels is None:
            return kind.from_bytes(raw), sizes
        files = {
            "header": nib.FileHolder(fileobj=io.BytesIO(raw)),
            "image": nib.FileHolder(fileobj=io.BytesIO(voxel_bytes(raw, voxels, most))),
        }
        return kind.from_file_map(files), sizes
    except ImagingError:
        raise
    except Exception as problem:  # nibabel raises many types for damaged headers
        if of_the_server(problem):
            raise
        raise ImagingError("damaged_file", "The NIfTI header is damaged and could not be read.") from problem


def foreign_voxels() -> ImagingError:
    """A header and a data file of different sizes. Reading on would show a part of another image."""
    return ImagingError(
        "mismatched_data_file",
        "The file with the voxels is larger than its header says, so the two do not belong together. "
        "Upload both files as they were exported.",
    )


def frames_in(path: Path) -> int:
    """How many images over time or direction a NIfTI or Analyze file announces, 0 if it is neither."""
    head = read_head(path)[0]
    layouts = {348: ("8h", 40), 540: ("8q", 16)}  # size of the header: type and place of its dimensions
    for order in "<>":
        size = struct.unpack_from(order + "i", head)[0] if len(head) >= 348 else 0
        if size in layouts:
            count, *dims = struct.unpack_from(order + layouts[size][0], head, layouts[size][1])
            return int(dims[3]) if count >= 4 else 1
    return 0


def _unpacked(raw: bytes, most: int) -> bytes:
    """Up to ``most`` bytes of compressed content, and one more if more would follow."""
    try:
        return inflated(raw, most)
    except (EOFError, zlib.error, OSError) as problem:
        raise ImagingError(
            "truncated_file", "The compressed file is incomplete. Copy or export it again."
        ) from problem


def _with_offset(raw: bytes, size: int) -> bytes:
    """A file whose header leaves open where its voxels begin, as the standard demands it.

    Read from the first byte on, the header would count as voxels and shift the image. Some programs write
    the voxels right behind it, others behind the four bytes that announce extensions. The length of the file
    tells which.
    """
    version2 = raw[4:7] == b"n+2"
    least, place, form = (540, 168, "q") if version2 else (348, 108, "f")
    missing = size + least + 4 - len(raw)
    if missing not in (0, 4):
        text = (
            "The file does not say where its voxels begin, and its length does not tell it. Export it again."
        )
        raise ImagingError("damaged_file", text)
    order = "<" if int.from_bytes(raw[:4], "little") == least else ">"
    begin, rest = struct.pack(order + form, least + 4), memoryview(raw)
    return b"".join((rest[:place], begin, rest[place + len(begin) : least], bytes(missing), rest[least:]))


def plain_bytes(path: Path, most: int | None = None) -> bytes:
    """A NIfTI or Analyze file, or the header file of a pair, without its compression.

    Of a compressed file only what its header announces is unpacked: the size of what comes out is
    not that of what was uploaded. A file with its voxels ends with them; what follows is no part of
    the image.
    """
    raw = path.read_bytes()
    packed = raw[:2] == b"\x1f\x8b"
    head = _unpacked(raw, 540) if packed else raw[:540]
    if _is_single(head):
        offset, size = _announced(head, True, most)
        if offset == 0:
            return _with_offset(_unpacked(raw, 544 + size) if packed else raw, size)
        return _whole(_unpacked(raw, offset + size)[: offset + size] if packed else raw, offset + size)
    if not packed:
        return raw
    content = _unpacked(raw, _MAX_BEFORE_VOXELS)
    if len(content) > _MAX_BEFORE_VOXELS:
        raise ImagingError("damaged_file", "The NIfTI header is damaged and could not be read.")
    return content


def voxel_bytes(header: bytes, path: Path, most: int | None = None) -> bytes:
    """The data file of a pair without its compression, as far as ``header`` announces it.

    A file that holds more does not belong to the header: reading on would show a part of another image.
    """
    offset, size = _announced(header, False, most)
    raw = path.read_bytes()
    if raw[:2] == b"\x1f\x8b":
        raw = _unpacked(raw, offset + size)
    if len(raw) > offset + size:
        raise foreign_voxels()
    return _whole(raw, offset + size)


def _whole(content: bytes, size: int) -> bytes:
    """Refuses a file that holds less than its header announces, before memory is taken for all of that."""
    if len(content) < size:
        raise _cut_off()
    return content


def _cut_off() -> ImagingError:
    return ImagingError(
        "truncated_file", "The file ends before all voxels were read. Copy or export it again."
    )


def read_nifti(
    item: InputFile, voxels: InputFile | None = None, *, statistic: bool = False, most: int | None = None
) -> RawImage:
    """Reads a NIfTI file, or a header and image pair. ``statistic`` marks an activation map.

    An image that needs more than ``most`` bytes of memory is refused before it is unpacked.
    """
    image, sizes = _load(item.path, voxels.path if voxels else None, most)
    header = image.header
    dims = tuple(int(n) for n in image.shape)
    while len(dims) > 3 and dims[-1] == 1:
        dims = dims[:-1]
    if len(dims) == 5 and dims[3] == 1:
        raise ImagingError("vector_image", "Vector and tensor images are not supported.")
    if len(dims) < 3 or min(dims[:3]) < 2 or len(dims) > 4:
        raise ImagingError(
            "not_a_volume", "The file holds a single slice or an unusual number of dimensions, not a volume."
        )
    if header.get_data_dtype().kind not in "iuf":
        raise ImagingError("bad_voxels", "Color and complex-valued images are not supported.")
    try:
        raw = np.asanyarray(image.dataobj.get_unscaled()).reshape(dims, order="A")
    except Exception as problem:
        if of_the_server(problem):
            raise
        raise _cut_off() from problem
    slope, intercept = image.dataobj.slope, image.dataobj.inter
    code = int(header["intent_code"]) if isinstance(header, nib.Nifti1Header) else 0
    background = 0.0 if statistic or code in _STATISTICS else None
    data, warnings = to_supported(raw, float(slope), float(intercept), fill=background)
    unit = str(header.get_xyzt_units()[0]) if isinstance(header, nib.Nifti1Header) else "unknown"
    scale = {"meter": 1000.0, "micron": 0.001}.get(unit, 1.0)
    affine, geometry_warnings, source = _orientation(header, sizes, dims, scale)
    if scale != 1.0:
        warnings.append(
            DataWarning("unit_converted", "info", f"Coordinates were converted from {unit}s to mm.")
        )
    warnings += geometry_warnings + check_grid(affine, dims)
    result = RawImage(item, data, affine, "nifti", warnings=warnings, source_files=[item.path])
    if voxels is not None:
        result.source_files.append(voxels.path)
    result.metadata["orientation_source"] = source
    described = bytes(header["descrip"]).decode("latin-1") if isinstance(header, nib.Nifti1Header) else ""
    result.made = described if described.startswith("NeurOptra") else ""
    if code == _LABEL_INTENT:
        result.intent = "label"
    elif code in _STATISTICS:
        result.intent, result.statistic = "statistic", _STATISTICS[code]
    if len(dims) == 4 and len(header.get_zooms()) > 3 and float(header.get_zooms()[3]) > 0:
        unit = str(header.get_xyzt_units()[1]) if isinstance(header, nib.Nifti1Header) else "unknown"
        seconds = {"sec": 1.0, "msec": 1e-3, "usec": 1e-6}.get(unit)
        if seconds is not None:  # without a unit the number may be anything
            result.metadata["frame_spacing_s"] = round(float(header.get_zooms()[3]) * seconds, 6)
    return result


def scrub_nifti(path: Path, target: Path) -> None:
    """Copies a NIfTI or Analyze file without its free text and extensions.

    Voxels, geometry and scaling stay bit for bit the same. A file with its voxels ends with them.
    """
    raw = bytearray(plain_bytes(path))
    if _is_single(raw):
        begin, size = _announced(bytes(raw[:540]), single=True)
        del raw[begin + size :]  # nothing says what follows the voxels, so it does not go into the copy
    order = "<" if struct.unpack_from("<i", raw)[0] in (348, 540) else ">"
    version2 = struct.unpack_from(order + "i", raw)[0] == 540
    if version2:
        text = ((240, 80), (320, 24), (508, 16))  # descrip, aux_file, intent_name
        header_size, offset = 540, struct.unpack_from(order + "q", raw, 168)[0]
    else:
        # data_type, db_name, descrip, aux_file, intent_name
        text = ((4, 10), (14, 18), (148, 80), (228, 24), (328, 16))
        header_size, offset = 348, int(struct.unpack_from(order + "f", raw, 108)[0])
    single = raw[344:347] == b"n+1" or raw[4:7] == b"n+2"
    if not version2 and raw[344:346] != b"n+" and raw[344:346] != b"ni":
        text = ((4, 10), (14, 18), (148, 80), (228, 24), (253, 95))  # Analyze: history block as well
    for start, length in text:
        raw[start : start + length] = bytes(length)
    # Extensions sit between the header and the voxels and may hold a whole DICOM header
    end = max(offset, header_size) if single else len(raw)
    raw[header_size:end] = bytes(end - header_size)
    target.write_bytes(gzip.compress(bytes(raw), 6, mtime=0) if target.suffix == ".gz" else bytes(raw))


def scrub_voxels(header: Path, voxels: Path, target: Path) -> None:
    """Copies the data file of a pair without compression: its voxels, and zeros where they begin later."""
    raw = plain_bytes(header)
    begin, _ = _announced(raw, single=False)
    target.write_bytes(bytes(begin) + voxel_bytes(raw, voxels)[begin:])


def read_sidecar(path: Path) -> dict[str, Any]:
    """Acquisition parameters from a BIDS JSON file, in DICOM units (ms). Free text is not returned."""
    try:
        content = json.loads(path.read_text(encoding="utf-8-sig"))
    except (ValueError, OSError):
        return {}
    if not isinstance(content, dict):
        return {}
    result: dict[str, Any] = {}
    for key in ("EchoTime", "RepetitionTime", "InversionTime"):
        value = content.get(key)
        if isinstance(value, (int, float)) and 0 < value < 100:
            result[key] = float(value) * 1000.0
    for key in ("FlipAngle", "MagneticFieldStrength", "SliceThickness"):
        if isinstance(content.get(key), (int, float)):
            result[key] = float(content[key])
    for key in ("Modality", "MRAcquisitionType", "Manufacturer", "ManufacturersModelName"):
        if isinstance(content.get(key), str):
            result[key] = content[key][:64]
    for key in ("ScanningSequence", "SequenceVariant", "ImageType"):
        value = content.get(key)
        if isinstance(value, str):
            result[key] = [part for part in value.replace("_", "\\").split("\\") if part]
        elif isinstance(value, list):
            result[key] = [str(part) for part in value]
    result["ContrastAgent"] = bool(
        content.get("ContrastBolusIngredient") or content.get("ContrastBolusAgent")
    )
    for key in ("SeriesDescription", "ProtocolName"):
        result[key] = content[key] if isinstance(content.get(key), str) else ""
    return result


def read_gradients(bval: Path | None, bvec: Path | None) -> tuple[list[float], list[list[float]]]:
    """FSL gradient tables as a list of b-values and a list of directions."""

    def rows(path: Path) -> npt.NDArray[np.float64]:
        lines = [line.split() for line in path.read_text().replace(",", " ").splitlines()]
        return np.array([[float(v) for v in line] for line in lines if line])

    values = rows(bval).reshape(-1).tolist() if bval else []
    directions: list[list[float]] = []
    if bvec:
        table = rows(bvec)
        directions = (table.T if table.shape[0] == 3 else table).tolist()
    return values, directions
