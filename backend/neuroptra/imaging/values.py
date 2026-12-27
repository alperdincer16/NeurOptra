"""Voxel values: rescaling without needless loss, and spotting label maps."""

from __future__ import annotations

from typing import Any

import numpy as np
import numpy.typing as npt

from neuroptra.imaging.types import DataWarning, ImagingError

INT16 = np.iinfo(np.int16)


def _fits_int16(low: float, high: float) -> bool:
    return INT16.min <= low and high <= INT16.max


def to_supported(
    raw: npt.NDArray[Any], slope: float = 1.0, intercept: float = 0.0, *, fill: float | None = None
) -> tuple[npt.NDArray[Any], list[DataWarning]]:
    """Applies a linear rescale and returns uint8, int16 or float32.

    Integers stay integers whenever that loses nothing; everything else becomes float32.
    Voxels without a valid number become ``fill``, by default the lowest value (air, background).
    """
    warnings: list[DataWarning] = []
    if raw.dtype.kind == "b":
        raw = raw.astype(np.uint8)
    if raw.dtype.kind not in "iuf":
        raise ImagingError("bad_voxels", "Color and complex-valued images are not supported.")
    if not np.isfinite(slope) or not np.isfinite(intercept) or slope == 0:
        slope, intercept = 1.0, 0.0
    if raw.dtype.kind in "iu":
        identity = slope == 1.0 and intercept == 0.0
        if raw.dtype == np.uint8 and identity:
            return raw, warnings
        low = float(raw.min()) if raw.size else 0.0
        high = float(raw.max()) if raw.size else 0.0
        ends = low * slope + intercept, high * slope + intercept
        if float(slope).is_integer() and float(intercept).is_integer() and _fits_int16(min(ends), max(ends)):
            if identity:
                return raw.astype(np.int16, copy=False), warnings
            return (raw.astype(np.int32) * int(slope) + int(intercept)).astype(np.int16), warnings
        if identity and max(abs(low), abs(high)) > 2**24:
            warnings.append(
                DataWarning("precision", "info", "Very large voxel values were rounded to 7 digits.")
            )
        return (raw.astype(np.float64) * slope + intercept).astype(np.float32), warnings

    scaled = raw if slope == 1.0 and intercept == 0.0 else raw.astype(np.float64) * slope + intercept
    finite = np.isfinite(scaled)
    if not finite.all():
        count = int(scaled.size - np.count_nonzero(finite))
        inside = scaled[finite]
        lowest = float(inside.min()) if inside.size else 0.0
        value = min(lowest, 0.0) if fill is None else fill
        scaled = np.where(finite, scaled, value)
        text = f"{count:,} voxels without a valid value were set to {value:g}."
        warnings.append(DataWarning("not_finite", "info", text))
    if scaled.size and _fits_int16(float(scaled.min()), float(scaled.max())):
        whole = np.rint(scaled)
        if np.array_equal(whole, scaled):
            return whole.astype(np.int16), warnings
    return scaled.astype(np.float32), warnings


def label_values(data: npt.NDArray[Any], most: int = 256) -> npt.NDArray[np.int64] | None:
    """The distinct non-zero labels if the image can be a label map, else None."""
    if data.dtype.kind == "f":
        sample = data.reshape(-1)[:: max(data.size // 200_000, 1)]
        if not np.array_equal(np.rint(sample), sample) or not np.array_equal(np.rint(data), data):
            return None
    if data.size == 0:
        return None
    low, high = float(data.min()), float(data.max())
    if low < 0 or high > 1_000_000:
        return None
    if high < 70_000:
        found = np.flatnonzero(np.bincount(data.reshape(-1).astype(np.int64)))
    else:
        found = np.unique(data).astype(np.int64)
    found = found[found > 0]
    return found.astype(np.int64) if 0 < found.size <= most else None


def looks_like_hounsfield(data: npt.NDArray[Any]) -> bool:
    """Whether the values are those of a CT scan: plenty of air at -1000 and soft tissue near 40."""
    sample = data.reshape(-1)[:: max(data.size // 500_000, 1)].astype(np.float32)
    if sample.size == 0 or not -4100 <= float(sample.min()) <= -900 or float(sample.max()) < 300:
        return False
    air = float(np.mean(sample < -850))
    soft = float(np.mean((sample > -40) & (sample < 120)))
    return air > 0.03 and soft > 0.03
