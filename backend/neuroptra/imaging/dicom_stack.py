"""Orders DICOM slices into volumes.

Slices are placed by their position in space, never by their number. What cannot be put on a
regular grid without inventing anatomy is left empty and reported.
"""

from __future__ import annotations

import math
from collections.abc import Callable, Hashable, Sequence
from dataclasses import dataclass, field
from itertools import pairwise

import numpy as np
import numpy.typing as npt

from neuroptra.imaging.derived import content_of, unit_key
from neuroptra.imaging.dicom_headers import Frame, Vector
from neuroptra.imaging.types import DataWarning

FEWEST_SLICES = 4
_PARALLEL = 1 - 1e-5  # cosine of about a quarter of a degree


@dataclass(slots=True)
class Stack:
    """Slices of one volume: one list per time frame or diffusion weighting, sorted along the normal."""

    frames: list[list[Frame]]
    warnings: list[DataWarning] = field(default_factory=list)
    part: str = ""  # what tells this volume from others of the same series

    @property
    def first(self) -> Frame:
        return self.frames[0][0]


@dataclass(slots=True)
class Layout:
    """How sorted slices map onto a regular grid along the slice normal."""

    start: float  # mm along the normal
    step: float
    count: int
    # For every output slice the input slices and their weights; empty where nothing was acquired
    weights: list[list[tuple[int, float]]]
    warnings: list[DataWarning] = field(default_factory=list)


def _same_geometry(a: Frame, b: Frame) -> bool:
    return (
        a.file.series == b.file.series
        and a.file.frame_of_reference == b.file.frame_of_reference
        and (a.file.rows, a.file.columns) == (b.file.rows, b.file.columns)
        and np.allclose(a.spacing, b.spacing, rtol=2e-3)
        and float(a.along_columns @ b.along_columns) > _PARALLEL
        and float(a.along_rows @ b.along_rows) > _PARALLEL
    )


def geometry_groups(frames: list[Frame]) -> list[list[Frame]]:
    """Slices that are parallel, equally sized and from the same series."""
    groups: list[list[Frame]] = []
    for frame in frames:
        for group in reversed(groups):
            if _same_geometry(group[0], frame):
                group.append(frame)
                break
        else:
            groups.append([frame])
    return groups


def distances(frames: Sequence[Frame], normal: Vector) -> npt.NDArray[np.float64]:
    """Position of every slice along the normal, in mm."""
    return np.array([float(frame.position @ normal) for frame in frames])


def lateral(
    frames: Sequence[Frame], normal: Vector
) -> tuple[npt.NDArray[np.float64] | None, tuple[int, int], npt.NDArray[np.float64]]:
    """In-plane displacement of the slices relative to a stack at right angles.

    Returns the shift of every slice in pixels (None if there is none), the pixels to add, and
    the position of the first voxel of the resulting grid.
    """
    first = frames[0]
    offset = np.array([frame.position - first.position for frame in frames])
    u = offset @ first.along_columns / first.spacing[0]
    v = offset @ first.along_rows / first.spacing[1]
    if max(np.abs(u).max(), np.abs(v).max()) <= 0.1:
        return None, (0, 0), first.position
    low_u, low_v = float(u.min()), float(v.min())
    extra = int(np.ceil(u.max() - low_u - 1e-6)), int(np.ceil(v.max() - low_v - 1e-6))
    origin = (
        first.position
        + first.along_columns * low_u * first.spacing[0]
        + first.along_rows * low_v * first.spacing[1]
    )
    return np.stack([u - low_u, v - low_v], axis=1), extra, origin


def _levels(frames: list[Frame]) -> npt.NDArray[np.int64]:
    """Number of the slice position of every image, counted along the normal."""
    along = distances(frames, frames[0].normal)
    order = np.argsort(along, kind="stable")
    gaps = np.diff(along[order])
    real = gaps[gaps > 0.005]
    tolerance = max(0.01, 0.1 * float(np.median(real))) if real.size else 0.01
    levels = np.empty(len(frames), dtype=np.int64)
    levels[order] = np.concatenate([[0], np.cumsum(gaps > tolerance)])
    return levels


def _repeats(frames: list[Frame]) -> bool:
    return bool(np.bincount(_levels(frames)).max() > 1)


def _kind(frame: Frame) -> str:
    """What the image shows if it is not the plain signal, in the words of ``CONTENTS``."""
    content = content_of(frame.image_type, frame.unit)
    return content.name if content is not None else ""


def _type_key(frame: Frame) -> Hashable:
    return frame.image_type, unit_key(frame.unit)


def _diffusion_key(frame: Frame) -> Hashable:
    """The weightings of a diffusion series are typed differently but belong together."""
    kind = _kind(frame)
    return kind if kind not in ("magnitude", "real") else ""


@dataclass(frozen=True, slots=True)
class _Key:
    """Something that tells images at the same position apart, and how to say it."""

    of: Callable[[Frame], Hashable]
    name: Callable[[Frame], str] = lambda frame: ""


def _of_offset(frame: Frame) -> str:
    if frame.intercept >= 0:
        return ""
    half_turns = (math.pi, 1000 * math.pi, 180.0, 4096.0)  # as radians, milliradians, degrees or integers
    likely = any(abs(frame.intercept + value) <= 0.002 * value for value in half_turns)
    return "values below zero, probably phase" if likely else "values below zero"


_TYPE = _Key(_type_key, lambda frame: {"magnitude": "magnitude", "real": "real part"}.get(_kind(frame), ""))
_DIFFUSION = _Key(_diffusion_key)
_KEYS = (
    _Key(
        lambda frame: None if frame.echo is None else round(frame.echo, 1),
        lambda frame: "" if frame.echo is None else f"echo time {frame.echo:.4g} ms",
    ),
    _Key(lambda frame: frame.kernel),
    _Key(lambda frame: frame.acquisition if frame.file.modality == "CT" else None),
    # Phase images whose header does not call them so
    _Key(lambda frame: frame.file.modality == "MR" and frame.intercept < 0, _of_offset),
)


def separate(frames: list[Frame]) -> list[tuple[list[Frame], str]]:
    """Splits a group by image type, echo and so on, but only where positions are taken twice.

    Returns the images of every part and what tells it from the others, if that has a name.
    """
    # Some scanners write a b-value of zero into every image, so its presence alone says nothing
    diffusion = any((frame.b_value or 0.0) > 0 for frame in frames)
    return _separate(frames, (_DIFFUSION if diffusion else _TYPE, *_KEYS), "")


def _separate(frames: list[Frame], keys: Sequence[_Key], name: str) -> list[tuple[list[Frame], str]]:
    if not keys or not _repeats(frames):
        return [(frames, name)]
    parts: dict[Hashable, list[Frame]] = {}
    for frame in frames:
        parts.setdefault(keys[0].of(frame), []).append(frame)
    found = []
    for part in parts.values():
        words = [name, keys[0].name(part[0]) if len(parts) > 1 else ""]
        found += _separate(part, keys[1:], ", ".join(word for word in words if word))
    return found


def _order(frame: Frame) -> tuple[float, float, float, float]:
    return (frame.b_value or 0.0, frame.temporal or 0.0, frame.acquisition or 0.0, frame.instance)


def _consistent(sets: list[list[Frame]]) -> bool:
    """Whether every time frame has a single diffusion weighting and direction."""
    return all(len({(frame.b_value, frame.b_vector) for frame in frames}) == 1 for frames in sets)


def to_stack(frames: list[Frame]) -> Stack:
    """Sorts slices along the normal and repeated positions into time frames."""
    levels = _levels(frames)
    buckets: list[list[Frame]] = [[] for _ in range(int(levels.max()) + 1)]
    for frame, level in zip(frames, levels, strict=True):
        buckets[level].append(frame)
    for bucket in buckets:
        bucket.sort(key=_order)
    counts = np.array([len(bucket) for bucket in buckets])
    if counts.max() == 1:
        return Stack([[bucket[0] for bucket in buckets]])

    if counts.min() != counts.max():
        if (stack := _by_time(frames, levels, len(buckets))) is not None:
            return stack
        kept = int(counts.min()) if np.median(counts) > 1 else 1
        left_out = int(np.sum(counts - kept))
        warning = DataWarning(
            "extra_images",
            "warning",
            f"{left_out} further images at positions that were already taken were left out.",
        )
        return Stack([[bucket[t] for bucket in buckets] for t in range(kept)], [warning])

    sets = [[bucket[t] for bucket in buckets] for t in range(int(counts[0]))]
    if frames[0].b_value is not None and not _consistent(sets):
        for bucket in buckets:
            bucket.sort(key=lambda frame: (frame.b_value or 0.0, frame.b_vector or (), *_order(frame)[1:]))
        sets = [[bucket[t] for bucket in buckets] for t in range(int(counts[0]))]
    return Stack(sets)


def _by_time(frames: list[Frame], levels: npt.NDArray[np.int64], count: int) -> Stack | None:
    """Complete time frames of an interrupted dynamic series, if the header numbers them."""
    if any(frame.temporal is None for frame in frames):
        return None
    sets: dict[float, dict[int, Frame]] = {}
    for frame, level in zip(frames, levels, strict=True):
        sets.setdefault(frame.temporal or 0.0, {}).setdefault(int(level), frame)
    complete = [sets[time] for time in sorted(sets) if len(sets[time]) == count]
    if not complete:
        return None
    warning = DataWarning(
        "incomplete_frames",
        "warning",
        f"{len(sets) - len(complete)} of {len(sets)} time frames are incomplete and were left out.",
    )
    return Stack([[found[level] for level in range(count)] for found in complete], [warning])


def blocks(along: npt.NDArray[np.float64], numbers: npt.NDArray[np.float64]) -> list[slice]:
    """Separately scanned blocks in one series, for example one per disc.

    A gap counts as a block boundary when it is wide and the image numbers run on across it,
    so that no file can be missing, or when it is wider than any plausible loss.
    """
    if along.size < 3:
        return [slice(0, along.size)]
    gaps = np.diff(along)
    nominal = float(np.median(gaps))
    consecutive = np.abs(np.diff(numbers)) <= 1
    cuts = np.flatnonzero(((gaps > 3.5 * nominal) & consecutive) | (gaps > max(15 * nominal, 40.0)))
    edges = [0, *(cuts + 1).tolist(), along.size]
    return [slice(a, b) for a, b in pairwise(edges)]


def layout(along: npt.NDArray[np.float64], thickness: float | None) -> Layout:
    """Regular positions for slices at ``along`` (sorted, mm), without inventing anything."""
    n = along.size
    start = float(along[0])
    step = float(along[-1] - along[0]) / (n - 1)
    drift = np.abs(along - (start + np.arange(n) * step)).max()
    if drift <= 0.05 * step + 0.01:
        return Layout(start, step, n, [[(i, 1.0)] for i in range(n)])

    gaps = np.diff(along)
    nominal = float(np.median(gaps))
    whole = np.maximum(np.rint(gaps / nominal), 1)
    regular = np.abs(gaps - whole * nominal) <= 0.1 * nominal
    holes = int(np.count_nonzero(whole > 1))
    if regular.all() and holes <= max(1, round(0.2 * gaps.size)):
        index = np.concatenate([[0], np.cumsum(whole)]).astype(int)
        count = int(index[-1]) + 1
        weights: list[list[tuple[int, float]]] = [[] for _ in range(count)]
        for i, k in enumerate(index):
            weights[k] = [(i, 1.0)]
        missing = count - n
        slices = "1 slice is" if missing == 1 else f"{missing} slices are"
        warning = DataWarning(
            "missing_slices",
            "error",
            f"{slices} missing from the middle of the series. The gap was left empty at its true position. "
            "Upload the complete series; models and measurements across the gap are not reliable.",
        )
        return Layout(start, float(along[-1] - along[0]) / (count - 1), count, weights, [warning])

    step = max(min(nominal, float(np.percentile(gaps, 10))), 0.2)
    count = max(round(float(along[-1] - along[0]) / step), 1) + 1
    step = float(along[-1] - along[0]) / (count - 1)
    widest = max(2.5 * nominal, 1.5 * (thickness or 0.0))
    weights = []
    empty = 0
    for k in range(count):
        place = start + k * step
        i = int(np.clip(np.searchsorted(along, place, side="right") - 1, 0, n - 2))
        share = float(np.clip((place - along[i]) / gaps[i], 0.0, 1.0))
        if share < 1e-3 or share > 1 - 1e-3:
            weights.append([(i if share < 0.5 else i + 1, 1.0)])
        elif gaps[i] <= widest:
            weights.append([(i, 1.0 - share), (i + 1, share)])
        elif min(share, 1 - share) * gaps[i] <= 0.5 * step:
            weights.append([(i if share < 0.5 else i + 1, 1.0)])
        else:
            weights.append([])
            empty += 1
    text = (
        f"The slices are {gaps.min():.2f} to {gaps.max():.2f} mm apart. They were interpolated to an even "
        f"spacing of {step:.2f} mm."
    )
    wide = whole > 1
    if regular.all() and not (wide[1:] & wide[:-1]).any():  # not just a part with thicker slices
        missing = int(whole.sum()) + 1 - n
        text = f"{missing} of {n + missing} slices seem to be missing, spread over the whole series. {text}"
        text += " Upload the complete series if you have it."
    if empty:
        text += f" {empty} slices in wider gaps were left empty."
    return Layout(
        start, step, count, weights, [DataWarning("uneven_spacing", "error" if empty else "warning", text)]
    )
