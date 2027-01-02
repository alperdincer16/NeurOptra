"""Orders DICOM slices into volumes.

Slices are placed by their position in space, never by their number. What cannot be put on a
regular grid without inventing anatomy is left empty and reported.
"""

from __future__ import annotations

import math
from bisect import bisect_left, bisect_right
from collections import Counter
from collections.abc import Callable, Hashable, Sequence
from dataclasses import dataclass, field
from datetime import datetime
from itertools import pairwise
from typing import Any

import numpy as np
import numpy.typing as npt
from pydicom.valuerep import DT

from neuroptra.imaging.classify import agent_given
from neuroptra.imaging.derived import content_of, unit_key
from neuroptra.imaging.dicom_headers import Frame, Groups, Vector
from neuroptra.imaging.dicom_tags import number_of, text_of, value_of
from neuroptra.imaging.types import DataWarning

FEWEST_SLICES = 4
_PARALLEL = 1 - 1e-5  # cosine of about a quarter of a degree
_THICKEST = 10.0  # mm, of the slices of a head
_MOST_PARTS = 5  # of a scan, each with a slice thickness of its own
_DETECTOR = 40.0  # mm, along the table: what a rotation of a sequential CT covers at most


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


class _Places(np.ndarray[Any, np.dtype[np.float64]]):
    """Where slices lie along the normal, in mm. It knows the slices; what is calculated from it does not."""

    slices: Sequence[Frame] = ()


def distances(frames: Sequence[Frame], normal: Vector) -> npt.NDArray[np.float64]:
    """Position of every slice along the normal, in mm, for ``blocks`` and ``layout`` with their headers."""
    places = np.array([float(frame.position @ normal) for frame in frames]).view(_Places)
    places.slices = frames
    return places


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


def _has_agent(frame: Frame) -> bool:
    return bool(agent_given(text_of(frame.file.dataset, "ContrastBolusAgent")))


_TYPE = _Key(_type_key, lambda frame: {"magnitude": "magnitude", "real": "real part"}.get(_kind(frame), ""))
_DIFFUSION = _Key(_diffusion_key)
_ACQUISITION = _Key(
    lambda frame: frame.acquisition if frame.file.modality == "CT" else None,
    lambda frame: "" if frame.acquisition is None else f"acquisition {frame.acquisition:.0f}",
)
_KEYS = (
    _Key(
        lambda frame: None if frame.echo is None else round(frame.echo, 1),
        lambda frame: "" if frame.echo is None else f"echo time {frame.echo:.4g} ms",
    ),
    # Free text, which may hold a name. Whoever names the volume adds it from the cleaned header
    _Key(lambda frame: frame.kernel, lambda frame: "kernel"),
    _ACQUISITION,
    # The same positions with and without contrast agent
    _Key(
        lambda frame: _has_agent(frame) if frame.file.modality == "CT" else None,
        lambda frame: "with contrast agent" if _has_agent(frame) else "",
    ),
    # Phase images whose header does not call them so
    _Key(lambda frame: frame.file.modality == "MR" and frame.intercept < 0, _of_offset),
)


def _volume_like(frames: Sequence[Frame]) -> bool:
    """Whether the temporal position counts volumes, and not slices or nothing."""
    values = {frame.temporal for frame in frames}
    return None not in values and len(frames) >= 2 * len(values)


def _unmixed(frames: list[Frame], name: str) -> list[tuple[list[Frame], str]]:
    """Splits images that take no position twice, if the header says that they show different things.

    They do when only a part of two volumes was uploaded, or when the slices of one lie between those of the
    other. The number of the acquisition is no such thing: the packages of one scan have some of their own.
    """
    echoes = sorted({frame.echo for frame in frames if frame.echo})
    longer = [later for before, later in pairwise(echoes) if later > 1.1 * before]
    timed, given = _volume_like(frames), _given_between(frames)
    keys = (
        _Key(_diffusion_key, _TYPE.name),
        _Key(lambda frame: bisect_right(longer, frame.echo or 0.0), _KEYS[0].name),
        _Key(
            lambda frame: given and _has_agent(frame),
            lambda frame: "with contrast agent" if _has_agent(frame) else "",
        ),
        _Key(
            lambda frame: frame.temporal if timed else None, lambda frame: f"time point {frame.temporal:.0f}"
        ),
    )
    found = [(frames, name)]
    for key in keys:
        found = [piece for part, words in found for piece in _by(key, part, words)]
    return found


def _given_between(frames: list[Frame]) -> bool:
    """Whether the contrast agent was given between two scans. Otherwise some headers of one lack it."""
    parts = [[frame for frame in frames if _has_agent(frame) == agent] for agent in (False, True)]
    return all(parts) and _are_two_scans(parts, (_seconds, _trigger_seconds))


def _are_two_scans(parts: list[list[Frame]], clocks: Sequence[Callable[[Frame], float | None]]) -> bool:
    """Whether two parts of a volume were scanned one by one.

    The numbers of the acquisitions tell it, unless every image has its own. Otherwise the images of the
    second scan do not follow those of the first one like these follow each other.
    """
    images = sum(map(len, parts))
    first, second = ({frame.acquisition for frame in part} for part in parts)
    if None not in first | second and images >= 2 * len(first | second) and first.isdisjoint(second):
        return True
    for clock in clocks:
        times = [[time for frame in part if (time := clock(frame)) is not None] for part in parts]
        if sum(map(len, times)) < images:
            continue
        before, after = sorted(sorted(one) for one in times)
        pause = after[0] - before[-1]
        step = max(later - one for part in (before, after) for one, later in pairwise([part[0], *part]))
        if pause > 1 or step > 0:  # they are often rounded to seconds
            return pause > max(1.0, 1.1 * step)
    return False


def _by(key: _Key, frames: list[Frame], name: str) -> list[tuple[list[Frame], str]]:
    """The images by what a key says of them, with their names."""
    parts: dict[Hashable, list[Frame]] = {}
    for frame in frames:
        parts.setdefault(key.of(frame), []).append(frame)
    if len(parts) == 1:
        return [(frames, name)]
    return [(part, ", ".join(word for word in (name, key.name(part[0])) if word)) for part in parts.values()]


def count_others(parts: Sequence[list[Frame]]) -> None:
    """Counts for every image of a series how many images of the other parts have smaller numbers.

    Two echoes can be numbered in turn, and each then skips the numbers of the other one. Without these, the
    numbers of a part only skip what is missing. Parts that share numbers were numbered each for itself.
    """
    own = [sorted({frame.instance for frame in part}) for part in parts]
    every = sorted({number for numbers in own for number in numbers})
    if len(every) < sum(map(len, own)):
        return
    for part, numbers in zip(parts, own, strict=True):
        for frame in part:
            frame.others = bisect_left(every, frame.instance) - bisect_left(numbers, frame.instance)


def separate(frames: list[Frame]) -> list[tuple[list[Frame], str]]:
    """Splits a group by image type, echo and so on, mostly where positions are taken twice.

    Returns the images of every part and what tells it from the others, if that has a name.
    """
    # Some scanners write a b-value of zero into every image, so its presence alone says nothing
    diffusion = any((frame.b_value or 0.0) > 0 for frame in frames)
    return _separate(frames, (_DIFFUSION if diffusion else _TYPE, *_KEYS), "")


def _separate(frames: list[Frame], keys: Sequence[_Key], name: str) -> list[tuple[list[Frame], str]]:
    if not _repeats(frames):
        return _unmixed(frames, name)
    if not keys:
        return [(frames, name)]
    parts: dict[Hashable, list[Frame]] = {}
    for frame in frames:
        parts.setdefault(keys[0].of(frame), []).append(frame)
    if keys[0] is _ACQUISITION and len(parts) > 1 and _are_table_positions(list(parts.values())):
        parts = {None: frames}
    found = []
    for part in parts.values():
        words = [name, keys[0].name(part[0]) if len(parts) > 1 else ""]
        found += _separate(part, keys[1:], ", ".join(word for word in words if word))
    return found


def _are_table_positions(scans: list[list[Frame]]) -> bool:
    """Whether the acquisitions of a CT are positions of its table, of which some were scanned again.

    Such an acquisition is no longer than the detector is wide. It lies beside the others or where another
    one was. Only a few positions were scanned again, or all of them as often. Otherwise the scan came back
    to a region, for example after contrast agent was given, and each acquisition is a volume.
    """
    frames = [frame for scan in scans for frame in scan]
    along, levels = np.asarray(distances(frames, frames[0].normal)), _levels(frames)
    parts = [slice(a, b) for a, b in pairwise(np.cumsum([0, *map(len, scans)]))]
    if max(float(np.ptp(along[part])) for part in parts) > _DETECTOR:
        return False
    place_of: dict[int, int] = {}  # which position of the table a slice position belongs to
    times: list[int] = []  # how often each position of the table was scanned
    # The fullest acquisition first, so that one that lost an image is found to lie in it
    for taken in sorted((set(levels[part].tolist()) for part in parts), key=len, reverse=True):
        found = {place_of.get(level, len(times)) for level in taken}
        if len(found) > 1:  # it overlaps with others
            return False
        [place] = found
        if place == len(times):
            times.append(0)
            place_of |= dict.fromkeys(taken, place)
        times[place] += 1
    few = 4 * (len(scans) - len(times)) <= len(times)
    if not few and (len(times) < 4 or len(set(times)) > 1):
        return False
    every, first = np.unique(levels, return_index=True)
    return len(blocks(along[first], np.zeros(every.size))) == 1


_Image = tuple[int, Frame]  # number of the slice position, and an image there
_Mark = Callable[[Frame], Hashable]


def _order(frame: Frame) -> tuple[Any, ...]:
    """The order of the images at one position, by time where their numbers are missing or the same."""
    numbers = (frame.b_value or 0.0, frame.temporal or 0.0, frame.acquisition or 0.0, frame.instance)
    return *numbers, _trigger(frame) or 0.0, _moment(frame) or ("", "")


def are_told_apart(volumes: Sequence[list[Frame]]) -> bool:
    """Whether the header tells the images at every position apart. If not, the files give their order."""
    return all(
        len({(_order(frame), frame.b_vector) for frame in images}) == len(images)
        for images in zip(*volumes, strict=True)
    )


def _weighting(frame: Frame) -> tuple[float, tuple[float, ...] | None]:
    return frame.b_value or 0.0, frame.b_vector


def _trigger(frame: Frame) -> float | None:
    return number_of(frame.file.dataset, "TriggerTime")


def _trigger_seconds(frame: Frame) -> float | None:
    return None if (time := _trigger(frame)) is None else time / 1000


def _moment(frame: Frame) -> tuple[str, str] | None:
    """Date and time of the acquisition as the header writes them, None if it has no time."""
    dataset = frame.file.dataset
    content = Groups(dataset, frame.index or 0).item("FrameContentSequence")
    both = text_of(content, "FrameAcquisitionDateTime") or text_of(dataset, "AcquisitionDateTime")
    clock = both or text_of(dataset, "AcquisitionTime")
    return (text_of(dataset, "AcquisitionDate"), clock) if clock else None


def _seconds(frame: Frame) -> float | None:
    """The same as a number, None also for a time that cannot be read."""
    day, clock = _moment(frame) or ("", "")
    try:
        # Without a date, times can still be compared within a day
        moment = DT(clock if len(clock.partition(".")[0]) > 8 else (day or "20000101") + clock)
    except ValueError:
        return None
    return (moment.replace(tzinfo=None) - datetime(1900, 1, 1)).total_seconds() if clock and moment else None


# What an "enhanced" object can count its slices by: position, location, stack and place in the stack
_PLACE_FIELDS = (0x00200032, 0x00201041, 0x00209056, 0x00209057)


def _index(frame: Frame) -> tuple[int, ...] | None:
    """How an "enhanced" object counts an image, apart from its slice."""
    dataset = frame.file.dataset
    content = Groups(dataset, frame.index or 0).item("FrameContentSequence")
    values = value_of(content, "DimensionIndexValues")
    numbers = [values] if isinstance(values, int) else list(values or [])
    fields = [
        number_of(item, "DimensionIndexPointer") for item in value_of(dataset, "DimensionIndexSequence") or []
    ]
    if len(fields) != len(numbers):
        return None
    return tuple(n for field, n in zip(fields, numbers, strict=True) if field not in _PLACE_FIELDS) or None


def _acquisition(frame: Frame) -> float | None:
    return frame.acquisition


def _number(frame: Frame) -> Hashable:
    """Stands for the number of an image. What it says depends on the others, see ``_by_number``."""


# What tells the volumes of one series apart, in the order in which it is trusted
_MARKS: tuple[_Mark, ...] = (
    lambda frame: frame.temporal,
    _weighting,
    _acquisition,
    _trigger,
    _number,
    _moment,
    _index,
)


def _nothing(_: Frame) -> Hashable:
    return 0


_UNCLEAR = "images are missing, and the header does not say from which of them"
_CROWDED = (
    "some positions hold more images than others, and the header does not say which of these belong together"
)


@dataclass(slots=True)
class _Volumes:
    """What became of images that were sorted into volumes."""

    whole: list[list[Frame]] = field(default_factory=list)
    lost: int = 0  # volumes that were left out because they lack images
    why: str = ""  # or because the header leaves open which images belong to them
    extra: int = 0  # images left out at positions that were already taken


def to_stack(frames: list[Frame]) -> Stack:
    """Sorts slices along the normal, and the images of repeated positions into volumes."""
    levels = _levels(frames)
    images = list(zip(levels.tolist(), frames, strict=True))
    count = int(levels.max()) + 1
    found = _sort_out(images, count, _MARKS)
    stack = Stack(found.whole, _left_out(found)) if found.whole else _incomplete(images, count)
    stack.warnings += _about_packages(stack.frames[0])
    if len(stack.frames) > 1 and _hold_two_times(stack.frames) is None:
        text = (
            "The numbers and times of the images do not show for certain which of them belong together. If "
            "only a part of the series was uploaded, each volume can hold images of two points in time. "
            "Upload the complete series if you have it."
        )
        stack.warnings.append(DataWarning("uncertain_frames", "warning", text))
    elif len(stack.frames) == 1 and _joins_two(stack.frames[0], bool(found.extra)):
        text = (
            "The numbers of the images begin in the middle of the volume and go on from its other end, where "
            "a later scan began. If only a part of the series was uploaded, the volume holds images of two "
            "points in time. Upload the complete series if you have it."
        )
        stack.warnings.append(DataWarning("uncertain_frames", "warning", text))
    elif _hold_an_agent_in_part(stack.frames):
        text = (
            "Only some of the images that form one volume name a contrast agent, and nothing tells whether "
            "all of them are of one scan. If only a part of the series was uploaded, the volume can hold "
            "images from before and after the agent was given. Upload the complete series if you have it."
        )
        stack.warnings.append(DataWarning("uncertain_frames", "warning", text))
    return stack


def _joins_two(volume: list[Frame], more: bool = False) -> bool:
    """Whether a volume can be the end of one and the beginning of the next, as of a part of a series.

    The images reach one end of it and go on from the other one, in a second scan or with contrast agent. Or
    there are ``more`` of them than positions, and no time says that they are of one scan.
    """
    numbered = None if _begin_a_volume(volume, len(volume)) else _by_number(list(enumerate(volume)))
    if numbered is None and _begin_within([volume]):  # every second slice first, numbered as they were taken
        return any(
            all(halves) and _are_two_scans(halves, (_seconds, _trigger_seconds))
            for halves in (_halves(volume, first) for first in (1, 0))
        )
    if numbered is None or len(set(numbered.values())) != 2:
        return False
    parts: dict[int, list[Frame]] = {}
    for frame in sorted(volume, key=lambda frame: frame.turn):
        parts.setdefault(numbered[id(frame)], []).append(frame)
    first, second = parts.values()
    if {id(first[-1]), id(second[0])} != {id(volume[0]), id(volume[-1])}:
        return False
    place = {id(frame): n for n, frame in enumerate(volume)}
    places = {number: [place[id(frame)] for frame in part] for number, part in parts.items()}
    step, begun = _step(volume), min(frame.turn for frame in volume) - 1
    # One of two kinds of images of a scan in two packages, unless the numbers begin within a volume
    if step > 1 and begun // step % len(volume) == 0 and not _apart(places):
        return False
    agents = [{_has_agent(frame) for frame in part} for part in (first, second)]
    if agents == [{False}, {True}] or _are_two_scans([first, second], (_seconds, _trigger_seconds)):
        return True
    return more and all(_seconds(frame) is None and _trigger_seconds(frame) is None for frame in volume)


def _halves(volume: list[Frame], first: int) -> tuple[list[Frame], list[Frame]]:
    """The images before and after the last end of a volume in their numbers, which count from ``first``."""
    numbers = [(frame.turn - first) // len(volume) for frame in volume]
    before, last = [], []
    for frame, number in zip(volume, numbers, strict=True):
        (last if number == max(numbers) else before).append(frame)
    return before, last


def _hold_an_agent_in_part(volumes: list[list[Frame]]) -> bool:
    """Whether only some images of a volume name a contrast agent, and nothing tells that it is one scan.

    It is one if those with the agent and those without take turns in time or have the same time, or if the
    images are numbered from the first one on in the order in which they were taken.
    """
    if len(volumes) > 1 and _are_complete([frame for volume in volumes for frame in volume]):
        return False
    numbers = [{frame.acquisition for frame in volume} for volume in volumes]
    for volume, own in zip(volumes, numbers, strict=True):
        given = [_has_agent(frame) for frame in volume]
        if len(set(given)) == 1:
            continue
        others = [number for number in numbers if number is not own]
        if others and len(own) == 1 and None not in own and all(own.isdisjoint(other) for other in others):
            continue  # the scanner has counted the scans, and this is one of them
        timed = False
        for clock in (_seconds, _trigger_seconds):
            taken = [(time, frame.turn) for frame in volume if (time := clock(frame)) is not None]
            if len(taken) < len(volume):
                continue
            timed |= clock is _seconds  # a trigger time can begin anew in every scan, so it joins none
            parts = [
                [time for (time, _), one in zip(taken, given, strict=True) if one == agent]
                for agent in (False, True)
            ]
            before, after = sorted(parts, key=min)
            turns = [turn for _, turn in sorted(taken)]
            # Two times alone are those of two parts, and not of the images
            whole = _are_complete(volume) and turns == sorted(turns) and len({*before, *after}) > 2
            if min(after) > max(before) and not whole:
                return True
        if not timed:
            return True
    return False


def _about_packages(volume: list[Frame]) -> list[DataWarning]:
    """What there is to say about slices of several acquisitions that lie between each other."""
    numbers = [frame.acquisition for frame in volume]
    changes = sum(one != other for one, other in pairwise(numbers))
    if None in numbers or changes < len(set(numbers)):  # one after the other, as the parts of a long scan
        return []
    text = (
        f"Its slices were taken in {len(set(numbers))} acquisitions and lie between each other. If the "
        "patient moved in the meantime, neighboring slices do not fit together."
    )
    return [DataWarning("interleaved_acquisitions", "info", text)]


def _sort_out(images: list[_Image], count: int, marks: Sequence[_Mark]) -> _Volumes:
    """The volumes that have an image at each of the ``count`` positions.

    If every position holds the same number of images, they are counted off. With one image missing,
    that would put all that follow at its position into the wrong volumes. The header then has to say
    which images belong together, by the first of the ``marks`` that yields a whole volume. A second copy
    of an image is left out.
    """
    held = Counter(level for level, _ in images)
    most, usual = max(held.values()), float(np.median(list(held.values())))
    if len(held) < count:
        return _Volumes(lost=most)
    if whole := _counted_off(images, count):
        return _Volumes(whole)
    crowded = min(held.values()) == usual  # nothing is missing, but some positions hold more
    single = _without_copies(images) if crowded else []
    if len(single) == usual * count and (whole := _counted_off(single, count)):
        return _Volumes(whole, extra=len(images) - len(single))
    told = most == 1
    for number, mark in enumerate(marks, 1):
        parts = _parts(images, mark)
        if len(parts) == 1:
            continue
        # One part for each volume, and not one for each slab or slice
        told |= len(parts) == most and 2 * min(map(len, parts)) > count
        found = [_sort_out(part, count, marks[number:]) for part in parts]
        if whole := [volume for part in found for volume in part.whole]:
            told_by = mark if mark in (_moment, _index) else _nothing
            return _Volumes(
                sorted(whole, key=lambda volume: (told_by(volume[0]), _order(volume[0]))),
                sum(part.lost for part in found),
                next((part.why for part in found if part.why), ""),
                sum(part.extra for part in found),
            )
    if usual == 1 and _fullest(images, count, _MARKS[:2]) is images:
        # Slabs that overlap, or a slice that was taken again
        return _Volumes([_one_each(images)], extra=len(images) - count)
    if told:
        return _Volumes(lost=most)
    return _Volumes(lost=int(usual), why=_CROWDED) if crowded else _Volumes(lost=most, why=_UNCLEAR)


def _without_copies(images: list[_Image]) -> list[_Image]:
    """The images without those that say the same of themselves as another one at their position."""
    single: dict[Hashable, _Image] = {}
    for level, frame in images:
        single.setdefault((level, _order(frame), frame.b_vector), (level, frame))
    return list(single.values())


def _counted_off(images: list[_Image], count: int) -> list[list[Frame]]:
    """Volumes by the order of the images, if every position holds the same number of them."""
    buckets: list[list[Frame]] = [[] for _ in range(count)]
    for level, frame in images:
        buckets[level].append(frame)
    if len({len(bucket) for bucket in buckets}) > 1:
        return []

    def volumes(order: Callable[[Frame], Any]) -> list[list[Frame]]:
        for bucket in buckets:
            bucket.sort(key=order)
        return [[bucket[t] for bucket in buckets] for t in range(len(buckets[0]))]

    sets = volumes(_order)
    if any(map(_is_mixture, sets)):
        sets = volumes(lambda frame: (frame.b_value or 0.0, frame.b_vector or (), *_order(frame)[1:]))
    return [] if any(map(_is_mixture, sets)) or _are_shifted(sets) else sets


def _are_shifted(sets: list[list[Frame]]) -> bool:
    """Whether volumes that were counted off hold images of different ones, as the header tells them apart.

    Of a part of a series, every position can hold as many images as the others, but not the same ones. A
    value that comes back at a position belongs to a slice or to a part of the scan and not to a volume.
    """
    if len(sets) == 1:
        return False
    images = [frame for volume in sets for frame in volume]
    if _volume_like(images) and any(len({frame.temporal for frame in volume}) > 1 for volume in sets):
        return True
    marks: list[_Mark] = [_acquisition, _index]
    # Times are often rounded to seconds, so that the end of a volume shares one with the start of the next
    numbered = None if _are_complete(images) else _numbered(sets)
    if not _are_complete(images):
        told = numbered is None or not _are_parts(numbered, sets)
        marks += [mark for mark in (_trigger, _moment) if told or _of_volumes(images, mark)]
    for mark in marks:
        found: dict[Hashable, list[tuple[int, int]]] = {}
        for number, volume in enumerate(sets):
            for level, frame in enumerate(volume):
                found.setdefault(mark(frame), []).append((number, level))
        if None in found:
            continue
        for places in found.values():
            volumes, levels = {number for number, _ in places}, {level for _, level in places}
            whole = len(sets[0]) if mark in (_trigger, _moment) else 2
            if len(volumes) > 1 and whole <= len(levels) == len(places):
                return True
    return _hold_two_times(sets) is True


def _of_volumes(images: list[Frame], mark: _Mark) -> bool:
    """Whether the times are those of whole volumes, and not those of the images, rounded to seconds."""
    clock = _trigger_seconds if mark is _trigger else _seconds
    times = {time for frame in images if (time := clock(frame)) is not None}
    return len(times) > 1 and min(later - one for one, later in pairwise(sorted(times))) > 1


def _are_complete(images: list[Frame]) -> bool:
    """Whether the images are numbered from the first one on without a gap. Then none is missing."""
    numbers = {frame.turn for frame in images if frame.index is None}
    return any(numbers == set(range(first, first + len(images))) for first in (0, 1))


def _numbered(sets: list[list[Frame]]) -> dict[int, int] | None:
    return _by_number([(level, frame) for volume in sets for level, frame in enumerate(volume)])


def _hold_two_times(sets: list[list[Frame]]) -> bool | None:
    """Whether volumes that were counted off hold the end of one volume and the beginning of the next.

    The numbers of the images say so if they make up other volumes, or if they only begin within a volume. It
    is true if the images of these other volumes lie closer together in time, and not if they lie further
    apart. None if neither the numbers nor a time decide it.
    """
    images = [frame for volume in sets for frame in volume]
    if _are_complete(images):
        return False
    counted = {id(frame): number for number, volume in enumerate(sets) for frame in volume}
    numbered = _numbered(sets)
    if _are_parts(numbered, sets) if numbered else not _begin_within(sets):
        return False
    for clock in (lambda frame: frame.temporal, _acquisition, _trigger, _seconds):
        times = {id(frame): time for frame in images if (time := clock(frame)) is not None}
        if len(times) < len(images):
            continue
        told = {(counted[key], time) for key, time in times.items()}
        if len(told) == len({time for _, time in told}) == len(sets):
            return False  # every volume has one of its own
        rounding = 1.0 if clock is _seconds and all(time.is_integer() for time in times.values()) else 0.0
        if numbered is None:
            if _are_taken_apart(counted, times, rounding):
                return False
            continue
        longest, shortest = max(_spans(numbered, times)), min(_spans(counted, times))
        if longest + rounding < 0.9 * shortest and not _are_paused_between(counted, numbered, times):
            return None if _can_be_whole(sets, numbered, times) else True
        if longest > 1.1 * shortest + rounding:
            return False
    return False if numbered and _begin_a_volume(images, len(sets[0])) else None


def _begin_within(sets: list[list[Frame]]) -> bool:
    """Whether the numbers run on from one within a volume, if the volumes are counted from 1 or 0.

    Then every volume has to begin where a scan does: at an end of the stack, or beside it if every second
    slice is taken first. Otherwise the numbers were not counted from there and say nothing.
    """
    size, images = len(sets[0]), [frame for volume in sets for frame in volume if frame.index is None]
    if len(images) < size * len(sets) or len({_weighting(frame) for frame in images}) > 1:
        return False  # the number is the place in a file, or weightings can be numbered in turn
    numbers = sorted({frame.instance for frame in images})
    steps_between = {later - one for one, later in pairwise(numbers)}
    if len(numbers) < len(images) or len(steps_between) != 1 or (between := int(steps_between.pop())) < 1:
        return False
    # Counted without those of the other kinds, where these were numbered in turn
    own = {id(frame): (int(frame.instance) - 1) // between + 1 for frame in images}
    first = min(own.values())
    if first % size in (0, 1) or (between > 1 and first > size):
        return False  # a volume begins with it, or the numbers of several kinds were not counted from 1
    places = {own[id(frame)]: place for volume in sets for place, frame in enumerate(volume)}
    steps = {number: abs(places[number + 1] - places[number]) for number in sorted(places)[:-1]}
    usual = Counter(steps.values()).most_common(1)[0][0]
    begun = [min(number for number in places if number % size == first) for first in (0, 1)]
    return any(
        min(places[number], size - 1 - places[number]) <= (usual == 2)
        and steps.get(number) == usual != steps[number - 1]
        for number in begun
    )


def _are_taken_apart(counted: dict[int, int], times: dict[int, float], rounding: float) -> bool:
    """Whether the volumes were taken one by one, with longer pauses between them than within."""
    taken = sorted(times, key=times.__getitem__)
    gaps = [(counted[one] != counted[later], times[later] - times[one]) for one, later in pairwise(taken)]
    between, within = ([gap for ended, gap in gaps if ended == which] for which in (True, False))
    return len(between) < len(set(counted.values())) and min(between) > 1.1 * max(within) + rounding


def _can_be_whole(sets: list[list[Frame]], numbered: dict[int, int], times: dict[int, float]) -> bool:
    """Whether volumes that were counted off can be whole, although those of the numbers took less time.

    The numbers can make up parts of volumes only, like those of one of two echoes that was sent alone. And a
    scanner can pause between the halves of every volume and not between the volumes. That the pauses are the
    ends of volumes is certain if numbers are missing in between, or if the next one begins a volume when the
    numbers are counted from 1.
    """
    size, images = len(sets[0]), [frame for volume in sets for frame in volume]
    [(whole, held)] = Counter(numbered.values()).most_common(1)
    if held < size:
        return True
    halves = [max(Counter(numbered[id(frame)] for frame in volume).values()) for volume in sets]
    spans = sorted((min(taken), max(taken)) for taken in ([times[id(f)] for f in volume] for volume in sets))
    if 2 * max(halves) > size + 1 or any(one[1] > later[0] for one, later in pairwise(spans)):
        return False
    first = [frame for frame in images if numbered[id(frame)] == whole]
    return _step(images) > 0 and not _begin_a_volume(first, size)


def _step(images: list[Frame]) -> int:
    """By how much the numbers of the images grow from one to the next, 0 if not always by the same."""
    numbers = sorted(frame.turn for frame in images)
    steps = {later - one for one, later in pairwise(numbers)}
    return steps.pop() if len(steps) == 1 else 0


def _run_on(images: list[Frame]) -> bool:
    """Whether the numbers of the images run on without a gap."""
    numbers = {frame.instance for frame in images}
    first = int(min(numbers))
    return numbers == set(range(first, first + len(images)))


def _begin_a_volume(images: list[Frame], size: int) -> bool:
    """Whether the numbers run on from one with which a volume of ``size`` images begins."""
    return _run_on(images) and min(frame.instance for frame in images) % size in (0, 1)


def _are_paused_between(counted: dict[int, int], numbered: dict[int, int], times: dict[int, float]) -> bool:
    """Whether the scanner paused between the volumes that were counted off, within those of the numbers.

    It can pause within a volume as well, for example between its halves. Then the times do not decide it.
    """
    taken = sorted(times, key=times.__getitem__)
    ends = [(one, later) for one, later in pairwise(taken) if counted[one] != counted[later]]
    if len(ends) >= len(set(counted.values())):  # those that were counted off overlap in time
        return False
    usual = float(np.median(np.diff([times[key] for key in taken])))
    pauses = [times[later] - times[one] for one, later in ends if numbered[one] == numbered[later]]
    return min(pauses, default=0.0) > 2 * usual


def _are_parts(numbered: dict[int, int], sets: list[list[Frame]]) -> bool:
    """Whether the numbers tell the same volumes or only parts of them, like the slabs of a scan."""
    owners: dict[int, set[int]] = {}
    for number, volume in enumerate(sets):
        blocks: dict[int, list[int]] = {}
        for level, frame in enumerate(volume):
            blocks.setdefault(numbered[id(frame)], []).append(level)
            owners.setdefault(numbered[id(frame)], set()).add(number)
        if not _apart(blocks):
            return False
    return all(len(owner) == 1 for owner in owners.values())


def _spans(volumes: dict[int, int], times: dict[int, float]) -> list[float]:
    """How long it took until all images of a volume were there, for every volume."""
    found: dict[int, list[float]] = {}
    for key, volume in volumes.items():
        found.setdefault(volume, []).append(times[key])
    return [max(one) - min(one) for one in found.values()]


def _by_number(images: list[_Image], sure: bool = False) -> dict[int, int] | None:
    """The volume of every image, by its id, as its number and its slice tell it. None if they do not.

    ``sure`` asks for proof, see ``_are_kept``.
    """
    if any(frame.index is not None for _, frame in images):
        return None  # the index is the place in a file
    return _counted_through(images, sure) or _counted_from_one(images)


def _counted_from_one(images: list[_Image]) -> dict[int, int] | None:
    """The volume of every image, if they were numbered from 1 or 0 on, in the order in which they were taken.

    A volume then has as many numbers as there are slices. The times have to confirm it: the scanner paused
    at every end of a volume and nowhere else. Pauses alone do not tell it, as every second slice can be taken
    after one. A lost image leaves one as well.
    """
    size, levels = len({level for level, _ in images}), {id(frame): level for level, frame in images}
    for clock in (_trigger, _seconds):
        taken = sorted(
            (time, frame.turn, id(frame)) for _, frame in images if (time := clock(frame)) is not None
        )
        gaps = [later[0] - one[0] for one, later in pairwise(taken)]
        run_on = all(later[1] - one[1] == 1 for one, later in pairwise(taken))
        if len(taken) < len(images) or min(gaps, default=0) <= 0 or not run_on:
            continue
        longer = 2 * float(np.median(gaps))
        begun = [number for (_, number, _), gap in zip(taken[1:], gaps, strict=True) if gap > longer]
        for first in (1, 0):
            if begun and begun == [number for _, number, _ in taken[1:] if (number - first) % size == 0]:
                found = {key: (number - first) // size for _, number, key in taken}
                once = len({(volume, levels[key]) for key, volume in found.items()}) == len(images)
                return found if once else None
    return None


def _counted_through(images: list[_Image], sure: bool) -> dict[int, int] | None:
    """The volume of every image, if they are numbered through their volumes or through their slices.

    That is, through the slices of one volume after the other, or through the images of one slice after the
    other. Either way the number grows by the same amount from slice to slice within a volume, and the images
    keep their numbers where others were not uploaded.
    """
    numbers = {id(frame): frame.turn for _, frame in images}
    along = distances([frame for _, frame in images], images[0][1].normal)
    levels = {level: float(place) for (level, _), place in zip(images, along, strict=True)}
    if len(set(numbers.values())) < len(images) or len(levels) < 2:
        return None
    gaps = np.diff(sorted(levels.values()))
    close = gaps[gaps <= 1.5 * np.percentile(gaps, 10, method="lower")]
    lowest, step, slabs = min(levels.values()), float(np.median(close)), 1 + gaps.size - close.size
    order = {level: n for n, level in enumerate(sorted(levels, key=lambda level: levels[level]))}
    # Slices that were not uploaded leave a gap in the numbers as well. The gap between two slabs does not
    grid = {level: round((place - lowest) / step) for level, place in levels.items()}
    ways = [
        _growing([(places[level], frame) for level, frame in images], numbers, sure)
        for places in ((order, grid) if slabs * FEWEST_SLICES <= len(levels) else (grid,))
    ]
    return min((way for way in ways if way), key=lambda way: len(set(way.values())), default=None)


def _growing(images: list[_Image], numbers: dict[int, int], sure: bool) -> dict[int, int] | None:
    slices: dict[int, list[int]] = {}
    for place, frame in images:
        slices.setdefault(place, []).append(numbers[id(frame)])
    in_turn = sorted((numbers[id(frame)], place) for place, frame in images)
    steps = [(b - a) / (up - low) for (a, low), (b, up) in pairwise(in_turn) if up != low]
    ends = [(place, end(slices[place])) for end in (min, max) for place in sorted(slices)]
    best: dict[int, int] | None = None
    for way in (steps, [(b - a) / (up - low) for (low, a), (up, b) in pairwise(ends) if up > low]):
        growth = Counter(way).most_common(1)[0][0]
        if growth != int(growth) or not growth:
            continue
        found = {id(frame): numbers[id(frame)] - int(growth) * place for place, frame in images}
        # As far as each volume would reach with all slices. The packages of a scan overlap then
        reach = [int(growth) * place for place in (min(slices), max(slices))]
        volumes = {volume: [volume + number for number in reach] for volume in set(found.values())}
        # Counted through one slice after the other, each has the same numbers for its volumes
        by_slices = _apart(slices) and max(volumes) - min(volumes) < abs(growth)
        if 2 * len(volumes) > len(images) or not (_apart(volumes) or by_slices):
            continue
        begun = min(volumes) + min(0, int(growth) * max(slices))
        if begun < 0 or (sure and not _are_kept(numbers, sorted(volumes), int(growth), sorted(slices))):
            continue  # there is none before the first image
        if best is None or len(volumes) < len(set(best.values())):
            best = found
    return best


def _are_kept(numbers: dict[int, int], volumes: list[int], growth: int, places: list[int]) -> bool:
    """Whether the images still have the numbers that the scanner gave them, and these count its volumes.

    Where images are missing, only these numbers tell which. But a series can be numbered anew after it lost
    one, and then nothing shows whose place the next image took. And where the upper half of a volume is taken
    first, its lower half and the upper half of the next one are numbered like one volume. Scanners count from
    1, seldom from 0: then it is known with which numbers the volumes begin, or the images of a slice. It is
    known as well if the first volume lacks less than a quarter of its slices before the first image.
    """
    taken = set(numbers.values())
    first, last = min(taken), max(taken)
    begun = volumes[0] + min(0, growth * places[-1])  # what the first volume or slice begins with
    if _apart({volume: [volume, volume + growth * places[-1]] for volume in volumes}):
        size, step = abs(growth) * (places[-1] + 1), abs(growth)
        between = any((later - one) % size for one, later in pairwise(volumes))  # numbers nobody has
        return between or begun % size <= step or 4 * (first - begun) < size
    size, step = abs(growth), min((later - one for one, later in pairwise(volumes)), default=1)
    every = {volume + growth * place for volume in volumes for place in places}
    gaps = any(first < number < last for number in every - taken)
    whole = first <= step or 1 <= first % size <= step  # a slice begins with the first number
    return gaps or (begun % size <= step and not whole)


def _apart(groups: dict[int, list[int]]) -> bool:
    """Whether the numbers of each group lie before or behind those of every other one."""
    ranges = sorted((min(group), max(group)) for group in groups.values())
    return all(last < first for (_, last), (first, _) in pairwise(ranges))


def _is_mixture(volume: list[Frame]) -> bool:
    """Whether the images of a volume differ in their b-value or direction by more than rounding."""
    values = {frame.b_value or 0.0 for frame in volume}
    vectors = {frame.b_vector for frame in volume}
    if max(values) - min(values) > 1 + 0.01 * max(values) or (None in vectors and len(vectors) > 1):
        return True
    return None not in vectors and float(np.ptp(np.array(list(vectors)), axis=0).max()) > 0.1


def _parts(images: list[_Image], mark: _Mark) -> list[list[_Image]]:
    """The images by what the header says of them; all together if it does not say it of each."""
    uneven = mark is _number and len(set(Counter(level for level, _ in images).values())) > 1
    numbered = (_by_number(images, sure=uneven) or {}) if mark is _number else None
    if (
        numbered
        and (owners := _whole_times(images))
        and any(
            len({owners[id(frame)] for _, frame in images if numbered[id(frame)] == volume}) > 1
            for volume in set(numbered.values())
        )
    ):
        numbered = {}  # the times of the volumes contradict the numbers
    if mark is _moment and _can_share_seconds(images):
        return [images]
    parts: dict[Hashable, list[_Image]] = {}
    for image in images:
        told = mark(image[1]) if numbered is None else numbered.get(id(image[1]))
        parts.setdefault(told, []).append(image)
    return [images] if None in parts or len(parts) == 1 else list(parts.values())


def _can_share_seconds(images: list[_Image]) -> bool:
    """Whether a time can be that of the end of one volume and of the start of the next: in whole seconds.

    It is that of one volume if there are no more times than images at a position, and none has two there.
    """
    taken = Counter((time, level) for level, frame in images if (time := _seconds(frame)) is not None)
    times = sorted({time for time, _ in taken})
    if not all(time.is_integer() for time in times) or all(b - a > 1 for a, b in pairwise(times)):
        return False
    held = Counter(level for level, _ in images)
    timed = [[image for image in images if _seconds(image[1]) == time] for time in times]
    whole = [len({level for level, _ in one}) == len(held) for one in timed]
    if all(whole) and len(times) == np.median(list(held.values())):
        return False  # also if an image is there twice
    if max(taken.values()) > 1:
        return True
    # Of a part of a series, the first volume lacks its first images and the last one its last images
    numbers = [[frame.instance for _, frame in one] for one in timed]
    part = max(numbers[0]) == max(numbers[1]) and min(numbers[-1]) == min(numbers[-2])
    return len(times) != max(held.values()) and not (part and all(whole[1:-1]))


def _whole_times(images: list[_Image]) -> dict[int, float]:
    """The time of the volume of every image, if the header has one and at least one volume is whole."""
    frames, count = [frame for _, frame in images], len({level for level, _ in images})
    for mark, clock in ((_trigger, _trigger_seconds), (_moment, _seconds)):
        times = {id(frame): time for frame in frames if (time := clock(frame)) is not None}
        if len(times) < len(frames) or not _of_volumes(frames, mark):
            continue
        held = Counter((times[id(frame)], level) for level, frame in images)
        if max(held.values()) == 1 and count in Counter(times.values()).values():
            return times
    return {}


def _fullest(images: list[_Image], count: int, marks: Sequence[_Mark]) -> list[_Image]:
    """The images of the volume with the most positions, as far as the header tells volumes apart."""

    def reach(part: list[_Image]) -> int:
        return len({level for level, _ in part})

    for mark in marks:
        parts = _parts(images, mark)
        parts.sort(key=lambda part: min(_order(frame) for _, frame in part))
        best = max(parts, key=reach)
        places = sorted({level for level, _ in best})
        # Every second slice can be a package of a volume, if one of two kinds of images was sent alone
        package = mark is _number and {later - one for one, later in pairwise(places)} == {2}
        # A number that never reaches over half of the positions counts slabs or slices, not volumes
        if mark is _weighting or (2 * reach(best) > count and not package):
            images = best
    return images


def _one_each(images: list[_Image]) -> list[Frame]:
    """The first image at every position."""
    first: dict[int, Frame] = {}
    for level, frame in sorted(images, key=lambda image: _order(image[1])):
        first.setdefault(level, frame)
    return [first[level] for level in sorted(first)]


def _left_out(found: _Volumes) -> list[DataWarning]:
    """What there is to say about images that are in none of the volumes."""
    warnings = []
    if found.lost:
        if found.why:
            what = f"{'was' if found.lost == 1 else 'were'} left out: {found.why}."
        else:
            what = f"{'is incomplete and was' if found.lost == 1 else 'are incomplete and were'} left out."
        text = f"{found.lost} of {len(found.whole) + found.lost} volumes of this series {what}"
        warnings.append(DataWarning("incomplete_frames", "warning", text))
    if found.extra == 1:
        text = "1 further image of this series was left out. Its position was already taken."
        warnings.append(DataWarning("extra_images", "warning", text))
    elif found.extra:
        text = (
            f"{found.extra} further images of this series were left out. Their positions were already taken."
        )
        warnings.append(DataWarning("extra_images", "warning", text))
    return warnings


def _incomplete(images: list[_Image], count: int) -> Stack:
    """One volume from a series without a whole one. What the header tells apart is not mixed."""
    together = _fullest(images, count, _MARKS)
    counted = _by_number(together) or {}
    volumes: dict[int, list[_Image]] = {}
    for image in together:
        volumes.setdefault(counted.get(id(image[1]), 0), []).append(image)
    ranges = {volume: [frame.turn for _, frame in part] for volume, part in volumes.items()}
    # If the numbers begin within a volume, the first images at all positions are of two volumes
    within = _apart(ranges) and (min(map(min, ranges.values())) - 1) % count
    likely = max(volumes.values(), key=len)
    volume = _one_each(likely if within and len(likely) == count else together)
    rest = len(images) - len(volume)
    if len(together) > len(volume):
        code = "extra_images"
        text = (
            "Positions of this series hold different numbers of images, and the header does not say which of "
            "them belong together. One image per position was kept, and these can be of two points in time. "
            f"Images left out: {rest}."
        )
    else:
        code = "incomplete_frames"
        text = (
            "No volume of this series is complete. The one with the most images was kept. "
            f"Images left out: {rest}."
        )
    text += " Upload the complete series if you have it."
    return Stack([volume], [DataWarning(code, "warning", text)])


def _thickness(slices: Sequence[Frame]) -> npt.NDArray[np.float64] | None:
    """The thickness of every slice in mm, None unless all headers give a plausible one."""
    found = []
    for frame in slices:
        dataset = frame.file.dataset
        size = number_of(dataset, "SliceThickness")
        if size is None:
            measures = Groups(dataset, frame.index or 0).item("PixelMeasuresSequence")
            size = number_of(measures, "SliceThickness")
        if size is None or not 0.1 <= size <= 100:
            return None
        found.append(size)
    return np.array(found) if found else None


def _image_steps(
    numbers: npt.NDArray[np.float64], gaps: npt.NDArray[np.float64]
) -> npt.NDArray[np.float64] | None:
    """By how many images the numbers go on from slice to slice, None if they do not follow the slices.

    They have to run on where the slices are closest. If every second slice was measured first and the
    images were numbered in that order, they do not.
    """
    steps = np.abs(np.diff(numbers))
    if not steps.all():
        return None
    steps = np.rint(steps / np.percentile(steps, 10, method="lower"))
    close = gaps <= 1.1 * np.percentile(gaps, 10, method="lower")
    return steps if steps.all() and np.median(steps[close]) == 1 else None


def _agreed(gaps: npt.NDArray[np.float64]) -> tuple[npt.NDArray[np.int64], npt.NDArray[np.float64]]:
    """Where three neighboring gaps are equally wide, and how wide."""
    size = min(gaps.size, 3)
    trios = np.lib.stride_tricks.sliding_window_view(gaps, size)
    even = np.flatnonzero(trios.max(axis=1) <= 1.1 * trios.min(axis=1))
    return even + size // 2, np.median(trios[even], axis=1)


def _normal_in_part(
    gaps: npt.NDArray[np.float64],
    steps: npt.NDArray[np.float64] | None,
    thickness: float | None,
    touching: bool,
) -> tuple[npt.NDArray[np.float64], bool]:
    """The normal distance to the next slice at every gap between slices of one thickness, in mm.

    That is the distance on which neighboring gaps agree: a lost slice leaves a single wider one. Slices
    that were taken farther apart agree on a wider distance, but so do the gaps of a stretch that lost
    every second slice. The numbers of the images tell the two apart: they run on, or they skip some. If
    they do not follow the slices, those of a stretch are lost where there is space for one or two between
    the others. ``touching`` says that the scan has parts of different thickness, whose slices should touch.

    Also returns whether the header leaves open if slices are missing.
    """
    middle, distance = _agreed(gaps)
    # Where the numbers run on, nothing is lost
    each = gaps if steps is None else gaps[steps == 1] if (steps == 1).any() else gaps / steps
    own = min([float(np.median(each) if each.size > 2 else each.min()), *distance.tolist()])
    least, unsure = own, False
    if touching and thickness is not None and own > 1.5 * thickness:
        least = thickness
    if steps is not None:
        # The numbers that are skipped belong to lost slices if there is room for these
        middle, distance = _agreed(np.where(gaps >= 0.9 * steps * least, gaps / steps, gaps))
    else:
        times = np.rint(distance / own)
        lost = (times > 1) & (times <= 3) & (np.abs(distance - times * own) <= 0.1 * own)
        lost &= distance > 1.1 * (thickness or np.inf)
        unsure = least < own or bool((~lost & (distance > 1.5 * own)).any())
        distance = np.where(lost, own, distance)
    # Farther apart than any slice of a head is thick, they are single slices and no part of the scan
    near = distance <= max(1.05 * _THICKEST, 1.1 * least)
    middle, distance = middle[near], distance[near]
    if not distance.size:
        middle, distance = np.zeros(1, dtype=np.int64), np.array([least])
    # A gap where the distance changes is measured by the wider one
    place = np.arange(gaps.size)
    before = np.searchsorted(middle, place, side="right").clip(min=1) - 1
    after = np.searchsorted(middle, place).clip(max=middle.size - 1)
    return np.maximum(distance[before], distance[after]), unsure


def _normal_distances(
    along: npt.NDArray[np.float64], numbers: npt.NDArray[np.float64] | None
) -> tuple[npt.NDArray[np.float64], bool]:
    """The distance to the next slice that is normal at every place of a series, in mm.

    Some scans have parts with slices of another thickness, for example thin ones through the base of the
    skull and thicker ones above. So every gap is measured by its own part.

    Also returns whether the header leaves open if slices are missing.
    """
    gaps = np.diff(np.asarray(along))
    steps = None if numbers is None else _image_steps(numbers, gaps)
    thickness = _thickness(getattr(along, "slices", ()))
    edges: list[int] = []  # gaps between two parts
    if thickness is not None:
        thinner = np.minimum(thickness[1:], thickness[:-1])
        edges = np.flatnonzero(np.abs(np.diff(thickness)) > 0.1 * thinner).tolist()
        if len(edges) >= _MOST_PARTS:
            edges, thickness = [], None
    normal, unsure = np.empty(gaps.size), False
    ends: list[tuple[float, float]] = []  # the distance at the first and at the last slice of each part
    for start, stop in pairwise([-1, *edges, gaps.size]):
        size = None if thickness is None else float(thickness[stop])
        part = slice(start + 1, stop)
        if start + 1 < stop:
            inside = None if steps is None else steps[part]
            normal[part], doubt = _normal_in_part(gaps[part], inside, size, bool(edges))
            unsure |= doubt
            ends.append((normal[start + 1], normal[stop - 1]))
        elif size is not None:
            ends.append((size, size))
    for edge, (_, below), (above, _) in zip(edges, ends[:-1], ends[1:], strict=True):
        gap, step = gaps[edge], 1 if steps is None else steps[edge]
        if gap <= 1.1 * max(below, above):
            normal[edge] = max(below, above)
        elif step > 1 and gap >= 0.9 * step * min(below, above):
            normal[edge] = gap / step
        else:
            normal[edge] = (below + above) / 2
    return normal, unsure


def blocks(along: npt.NDArray[np.float64], numbers: npt.NDArray[np.float64]) -> list[slice]:
    """Separately scanned blocks in one series, for example one per disc.

    A gap counts as a block boundary when it is wide and the image numbers run on across it,
    so that no file can be missing, or when it is wider than any plausible loss.
    """
    if along.size < 3:
        return [slice(0, along.size)]
    gaps = np.diff(np.asarray(along))
    consecutive = np.abs(np.diff(numbers)) <= 1
    apart = gaps > 3.5 * _normal_distances(along, numbers)[0]
    cuts = np.flatnonzero((apart & consecutive) | (gaps > max(15 * float(np.median(gaps)), 40.0)))
    edges = [0, *(cuts + 1).tolist(), along.size]
    return [slice(a, b) for a, b in pairwise(edges)]


def layout(along: npt.NDArray[np.float64], thickness: float | None) -> Layout:
    """Regular positions for slices at ``along`` (sorted, mm), without inventing anything.

    ``thickness`` is that of the first slice. The others are known if ``along`` comes from ``distances``.
    """
    slices: Sequence[Frame] = getattr(along, "slices", ())
    n = along.size
    start, length = float(along[0]), float(along[-1] - along[0])
    step = length / (n - 1)
    drift = np.abs(along - (start + np.arange(n) * step)).max()
    if drift <= 0.05 * step + 0.01:
        return Layout(start, step, n, [[(i, 1.0)] for i in range(n)])

    gaps = np.diff(np.asarray(along))
    numbers = np.array([frame.instance for frame in slices]) if slices else None
    normal, unsure = _normal_distances(along, numbers)
    whole = np.maximum(np.rint(gaps / normal), 1)
    # Lost slices leave gaps that are multiples of the normal distance. Others are hardly wider than that,
    # but for single ones, as where two parts of a scan do not meet
    excess = gaps - whole * normal
    fits = np.where(whole > 1, np.abs(excess) <= 0.1 * np.minimum(whole, 2) * normal, excess <= 0.2 * normal)
    regular = np.count_nonzero(~fits) <= max(1, round(0.02 * gaps.size))
    wide = (whole > 1) & fits & regular
    missing = int((whole - 1)[wide].sum())
    warnings: list[DataWarning] = []
    # A few of them can stay empty
    lost = 1 <= np.count_nonzero(wide) <= max(1, round(0.2 * gaps.size))
    if lost:
        text = "1 slice is" if missing == 1 else f"{missing} slices are"
        text = (
            f"{text} missing from the middle of the series. The gap was left empty at its true position. "
            "Upload the complete series; models and measurements across the gap are not reliable."
        )
        warnings.append(DataWarning("missing_slices", "error", text))
        index = np.concatenate([[0], np.cumsum(whole)]).astype(int)
        step = length / int(index[-1])
        if np.abs(along - (start + index * step)).max() <= 0.1 * step + 0.01:
            weights: list[list[tuple[int, float]]] = [[] for _ in range(int(index[-1]) + 1)]
            for i, k in enumerate(index):
                weights[k] = [(i, 1.0)]
            return Layout(start, step, len(weights), weights, warnings)

    # As close as the closest slices of the scan. A gap with lost slices counts for each distance it spans
    each = np.where(wide, whole, 1).astype(np.int64)
    step = max(float(np.percentile(np.repeat(gaps / each, each), 10)), 0.2)
    count = max(round(length / step), 1) + 1
    step = length / (count - 1)
    thick = _thickness(slices)
    covered = thickness or 0.0 if thick is None else np.minimum(thick[1:], thick[:-1])
    joined = (whole == 1) | (gaps <= np.maximum(2.5 * normal, 1.5 * covered))
    near = np.full(gaps.size, 0.5 * step)
    if lost:
        joined &= ~wide
        # So that at least one slice stays empty, however the grid falls
        near[wide] = np.clip((gaps[wide] - step) / 2, 0.0, 0.4 * step)
    weights = []
    empty = 0
    for k in range(count):
        place = start + k * step
        i = int(np.clip(np.searchsorted(along, place, side="right") - 1, 0, n - 2))
        share = float(np.clip((place - along[i]) / gaps[i], 0.0, 1.0))
        if share < 1e-3 or share > 1 - 1e-3:
            weights.append([(i if share < 0.5 else i + 1, 1.0)])
        elif joined[i]:
            weights.append([(i, 1.0 - share), (i + 1, share)])
        elif min(share, 1 - share) * gaps[i] <= near[i]:
            weights.append([(i if share < 0.5 else i + 1, 1.0)])
        else:
            weights.append([])
            empty += not (lost and wide[i])
    if lost:
        gaps = gaps[~wide] if np.ptp(gaps[~wide]) > 0.01 else gaps  # the wide ones were named above
    text = (
        f"The slices are {gaps.min():.2f} to {gaps.max():.2f} mm apart. They were interpolated to an even "
        f"spacing of {step:.2f} mm."
    )
    if missing and not lost:
        where = "" if (wide[1:] & wide[:-1]).any() else ", spread over the whole series"
        text = f"{missing} of {n + missing} slices seem to be missing{where}. {text}"
        text += " Upload the complete series if you have it."
    if unsure:
        text += " The header does not say whether slices are missing where they are farther apart."
    if empty:
        text += " 1 slice in a wider gap was" if empty == 1 else f" {empty} slices in wider gaps were"
        text += " left empty."
    warnings.append(DataWarning("uneven_spacing", "error" if empty else "warning", text))
    return Layout(start, step, count, weights, warnings)
