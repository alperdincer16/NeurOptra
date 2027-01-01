"""Intensity statistics, display defaults, thumbnails and file output of volumes."""

from __future__ import annotations

import gzip
import io
from typing import Any, Literal

import nibabel as nib
import nrrd
import numpy as np
import numpy.typing as npt
from PIL import Image

from neuroptra.imaging.geometry import spacing_of
from neuroptra.imaging.types import Affine, ImagingError, Volume

_SAMPLE = 4_000_000  # voxels are subsampled beyond this many for percentiles


def _values(volume: Volume) -> npt.NDArray[np.float64]:
    """A sample of the voxels, in double precision: the sum of two large values may be too large for less."""
    flat = np.asarray(volume.data).reshape(-1)
    stride = max(flat.size // _SAMPLE, 1)
    values = flat[::stride].astype(np.float64)
    finite: npt.NDArray[np.float64] = values[np.isfinite(values)]
    return finite


def intensity_summary(volume: Volume) -> dict[str, float]:
    """Exact minimum and maximum, and percentiles over all voxels that have a value."""
    if volume.data.size == 0:
        raise ImagingError("empty_volume", "The image contains no voxels.")
    values = _values(volume)
    if values.size == 0:
        return {"min": 0.0, "max": 0.0, "p01": 0.0, "p50": 0.0, "p99": 0.0}
    p01, p50, p99 = np.percentile(values, [1, 50, 99])
    data = volume.data
    low, high = data.min(), data.max()
    if not np.isfinite([low, high]).all():
        valid = np.isfinite(data)
        low, high = data.min(where=valid, initial=np.inf), data.max(where=valid, initial=-np.inf)
    return {"min": float(low), "max": float(high), "p01": float(p01), "p50": float(p50), "p99": float(p99)}


def _foreground(values: npt.NDArray[np.float64]) -> npt.NDArray[np.float64]:
    """Values above the air background of an MR image."""
    top = float(np.percentile(values, 99))
    low = float(np.percentile(values, 1))
    inside = values[values > low + 0.05 * (top - low)]
    return inside if inside.size > 100 else values


def default_window(volume: Volume) -> tuple[float, float]:
    """Center and width for a first look: the header's window if usable, else by modality."""
    hounsfield = volume.modality == "CT" and volume.unit == "HU"
    if volume.window is not None and volume.window[1] > 0 and np.isfinite(volume.window).all():
        center, width = volume.window
        # Scans with an extended scale for metal carry windows that show no anatomy
        if not hounsfield or (width <= 4096 and -1000 <= center <= 2000):
            return float(center), float(width)
    if hounsfield:
        return (200.0, 700.0) if volume.sequence == "CTA" else (40.0, 160.0)
    values = _values(volume)
    if values.size == 0:
        return 0.0, 1.0
    if volume.unit == "z" or values.min() < 0 <= values.max():
        reach = float(np.percentile(np.abs(values), 99.5))
        return 0.0, max(2 * reach, 1e-6)
    inside = _foreground(values)
    low, high = np.percentile(inside, [2, 99.5])
    low = min(low, 0.25 * high)  # keep CSF and bone from clipping to black
    return float((low + high) / 2), float(max(high - low, 1e-6))


def _to_gray(plane: npt.NDArray[Any], window: tuple[float, float]) -> npt.NDArray[np.uint8]:
    center, width = window
    scaled = (plane.astype(np.float32) - (center - width / 2)) / width
    gray: npt.NDArray[np.uint8] = (np.clip(np.nan_to_num(scaled), 0, 1) * 255).astype(np.uint8)
    return gray


def _tile(plane: npt.NDArray[np.uint8], sizes: tuple[float, float], width: int, height: int) -> Image.Image:
    """A slice in physical proportions, centered on black. Rows of ``plane`` run left to right."""
    image = Image.fromarray(np.flipud(plane.T))
    mm = (plane.shape[0] * sizes[0], plane.shape[1] * sizes[1])
    scale = min(width / mm[0], height / mm[1])
    shape = (max(round(mm[0] * scale), 1), max(round(mm[1] * scale), 1))
    canvas = Image.new("L", (width, height))
    canvas.paste(
        image.resize(shape, Image.Resampling.LANCZOS), ((width - shape[0]) // 2, (height - shape[1]) // 2)
    )
    return canvas


def thumbnail_png(volume: Volume, size: int = 256) -> bytes:
    """Axial middle slice with a coronal and a sagittal one beside it.

    Angiograms are shown as maximum intensity projections. Drawn in radiological convention
    (the patient's right is on the left).
    """
    data = np.asarray(volume.data[..., 0] if volume.data.ndim == 4 else volume.data)
    spacing = spacing_of(volume.affine)
    window = default_window(volume)
    projected = volume.sequence in ("MRA", "MRV")

    def plane(axis: int) -> npt.NDArray[np.uint8]:
        cut = data.max(axis=axis) if projected else data.take(data.shape[axis] // 2, axis=axis)
        return _to_gray(cut, window)

    axial, coronal, sagittal = plane(2)[::-1], plane(1)[::-1], plane(0)[::-1]
    side = size * 5 // 8
    rest = size - side
    canvas = Image.new("L", (size, size))
    canvas.paste(_tile(axial, (spacing[0], spacing[1]), side, size), (0, 0))
    canvas.paste(_tile(coronal, (spacing[0], spacing[2]), rest, size // 2), (side, 0))
    canvas.paste(_tile(sagittal, (spacing[1], spacing[2]), rest, size - size // 2), (side, size // 2))
    buffer = io.BytesIO()
    canvas.save(buffer, format="PNG", optimize=True)
    return buffer.getvalue()


def write_volume(
    volume_data: npt.NDArray[Any], affine: Affine, fmt: Literal["nifti", "nrrd"]
) -> tuple[bytes, str]:
    """Encodes an image or mask. Returns the file content and its extension with leading dot."""
    if fmt == "nifti":
        return nifti_bytes(volume_data, affine), ".nii.gz"
    if fmt == "nrrd":
        return nrrd_bytes(volume_data, affine), ".nrrd"
    raise ImagingError("bad_option", f"Images cannot be written as '{fmt}'.")


def nifti_bytes(data: npt.NDArray[Any], affine: Affine, *, label: bool = False, about: str = "") -> bytes:
    """Compressed NIfTI-1 with the affine in both sform and qform (scanner coordinates).

    ``about`` is the description in the header, in ASCII and of at most 80 characters.
    """
    array = np.asarray(data)
    if array.dtype == bool:
        array = array.astype(np.uint8)
    image = nib.Nifti1Image(array, affine)
    image.header.set_xyzt_units("mm", "sec" if array.ndim == 4 else None)
    image.set_sform(affine, code=1)
    # The qform can only hold a rotation; leave it out if the grid is sheared
    image.set_qform(affine, code=1, strip_shears=True)
    if not np.allclose(image.get_qform(), affine, atol=1e-3):
        image.set_qform(None, code=0)
    if label:
        image.header.set_intent("label")
    if about:
        image.header["descrip"] = about.encode("ascii")
    # A fixed time stamp keeps repeated exports byte-identical
    return gzip.compress(image.to_bytes(), compresslevel=6, mtime=0)


def nrrd_bytes(
    data: npt.NDArray[Any], affine: Affine, extra: dict[str, Any] | None = None, vector_axis: bool = False
) -> bytes:
    """NRRD in LPS space, as 3D Slicer writes it. ``vector_axis`` marks a leading list axis.

    ``extra`` holds key/value pairs for the header. Their texts are written as UTF-8, which is what
    3D Slicer writes and expects there.
    """
    array = np.asarray(data)
    lps = np.diag([-1.0, -1.0, 1.0, 1.0]) @ affine
    directions = [lps[:3, axis].tolist() for axis in range(3)]
    header: dict[str, Any] = {
        "space": "left-posterior-superior",
        "kinds": ["domain", "domain", "domain"],
        "space origin": lps[:3, 3].tolist(),
        "encoding": "gzip",
        "endian": "little",
    }
    if vector_axis:
        header["kinds"] = ["list", *header["kinds"]]
        directions = [[np.nan] * 3, *directions]
    elif array.ndim == 4:
        header["kinds"] = [*header["kinds"], "time"]
        directions = [*directions, [np.nan] * 3]
    header["space directions"] = np.array(directions, dtype=float)
    header.update(extra or {})
    # pynrrd writes a header in ASCII only. A text that needs more goes through it as a question
    # mark and takes its place in the finished header afterwards.
    texts = {key: value for key, value in header.items() if isinstance(value, str) and not value.isascii()}
    header.update(dict.fromkeys(texts, "?"))
    buffer = io.BytesIO()
    nrrd.write(buffer, array, header, index_order="F", compression_level=6)
    content = buffer.getvalue()
    if not texts:
        return content
    end = content.index(b"\n\n") + 1  # an empty line ends the header
    head = content[:end]
    for key, value in texts.items():
        start = f"\n{key}:=".encode("ascii")
        if head.count(start + b"?\n") != 1:
            raise ValueError(f"The NRRD header has no key/value pair '{key}'")
        head = head.replace(start + b"?\n", start + value.encode("utf-8", "replace") + b"\n")
    return head + content[end:]
