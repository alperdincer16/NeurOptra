"""Voxel values: rescaling without needless loss, and spotting label maps."""

from __future__ import annotations

from typing import Any

import numpy as np
import numpy.typing as npt

from neuroptra.imaging.types import DataWarning, ImagingError

INT16 = np.iinfo(np.int16)
FLOAT32 = np.finfo(np.float32)
WIDEST = 4  # bytes that a voxel takes at most once it has been read


def _fits_int16(low: float, high: float) -> bool:
    return INT16.min <= low and high <= INT16.max


def without_invalid(
    values: npt.NDArray[Any], fill: float | None = None, *, scaled_up: bool = False
) -> tuple[npt.NDArray[Any], list[DataWarning]]:
    """Replaces what is not a number, infinite or too large for float32, and reports how much that was.

    ``fill`` takes its place, by default the lowest valid value (air, background) or 0 if that is lower.
    ``scaled_up`` says that infinite values were numbers until they were scaled.
    """
    if values.dtype.kind != "f" or not values.size:
        return values, []
    if FLOAT32.min <= values.min() and values.max() <= FLOAT32.max:  # never true if one is not a number
        return values, []
    valid = (values >= FLOAT32.min) & (values <= FLOAT32.max)
    inside = values[valid]
    if fill is None:
        fill = min(float(inside.min()), 0.0) if inside.size else 0.0
    count = values.size - inside.size
    one, too_large = count == 1, scaled_up or np.count_nonzero(np.isfinite(values)) > inside.size
    if too_large:
        text = f"{'voxel has' if one else 'voxels have'} no valid value or one that is too large. "
        text += "It was" if one else "They were"
    else:
        text = f"{'voxel' if one else 'voxels'} without a valid value {'was' if one else 'were'}"
    severity = "warning" if too_large else "info"
    note = DataWarning("not_finite", severity, f"{count:,} {text} set to {fill:g}.")
    return np.where(valid, values, fill), [note]


def to_supported(
    raw: npt.NDArray[Any], slope: float = 1.0, intercept: float = 0.0, *, fill: float | None = None
) -> tuple[npt.NDArray[Any], list[DataWarning]]:
    """Applies a linear rescale and returns uint8, int16 or float32.

    Integers stay integers whenever that loses nothing; everything else becomes float32.
    Voxels without a valid number become ``fill``, by default the lowest value (air, background). A
    number that is too large for float32 after the rescale is not valid either.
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
        if max(abs(end) for end in ends) <= float(FLOAT32.max):
            return (raw.astype(np.float64) * slope + intercept).astype(np.float32), warnings

    with np.errstate(over="ignore", invalid="ignore"):
        scaled = raw if slope == 1.0 and intercept == 0.0 else raw.astype(np.float64) * slope + intercept
    scaled, notes = without_invalid(scaled, fill, scaled_up=raw.dtype.kind in "iu")
    warnings += notes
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
