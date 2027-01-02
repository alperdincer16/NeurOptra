"""MR images of the head: the brain and its parts, the ventricles, and the layers over the brain.

An average head is laid over the scan. It says where to look and how the brain is divided. Where
brain, fluid and skin end is decided by the brightness of this patient's voxels. Brightness has no
unit in MR; here it is always relative to the brain of the same patient, whose median is 1.
"""

from __future__ import annotations

from collections.abc import Callable, Sequence
from dataclasses import dataclass
from functools import cached_property, lru_cache
from typing import Any

import numpy as np
import numpy.typing as npt
from scipy import ndimage
from scipy.interpolate import BSpline
from scipy.special import ndtr
from skimage.segmentation import watershed

from neuroptra.imaging.geometry import Affine, apply_affine, bounding_box, spacing_of
from neuroptra.imaging.types import Companion, Progress, Volume
from neuroptra.segmentation import atlas as template
from neuroptra.segmentation import orientation
from neuroptra.segmentation.atlas import Placement, atlas, cavity_shape
from neuroptra.segmentation.collect import Algorithm, Collector
from neuroptra.segmentation.fields import (
    Bits,
    Box,
    Field,
    Points,
    Scan,
    Work,
    at_least,
    blur,
    close_gaps,
    depth_under,
    fill_holes,
    grow,
    label,
    largest,
    near_border,
    nearest,
    open_up,
    refine,
    shrink,
    signed_distance,
    touching,
)
from neuroptra.segmentation.vault import ANGLE, DARK_FAT, MOVED, THINNEST, Vault

COARSE = 3.0  # voxel size for laying the average head over the scan
DOUBTFUL = 0.5  # below this agreement the head is tilted and tried again
TURNED_BELOW = 0.55  # below this the head may lie another way than the image names
CLEARLY = 0.1  # by so much more the edges have to agree for a position that does not come from the brain
LAYERED = ("T1", "T1C")  # sequences that show bone as a dark layer under bright fat
THICK = 3.0  # mm; where thicker slices lie flat on the head, scalp, bone and brain run into each other
THICK_OTHER = 7.0  # mm; for other images, which only count where their slices do not lie flat on the head
CUT_OFF = 0.1  # share of the vault that may lie outside of the image
SHOWN = 0.7  # share of the vault where the borders of the bone must be visible
LOOSE = 100.0  # mm³; smaller pieces of the brain that hang on nothing are noise at its border

Part = tuple[Box, Bits]
Rule = Callable[..., Bits]


# ------------------------------------------------------------------ laying the average head over it


def _threshold(values: Field) -> float:
    """The brightness that separates a histogram best into two groups."""
    counts, edges = np.histogram(values, 128)
    middle = (edges[:-1] + edges[1:]) / 2
    weight, total = np.cumsum(counts), np.cumsum(counts * middle)
    with np.errstate(divide="ignore", invalid="ignore"):
        between = (total[-1] * weight / weight[-1] - total) ** 2 / (weight * (weight[-1] - weight))
    return float(middle[int(np.nanargmax(between[:-1]))])


def outline(values: Field, step: float) -> Bits:
    """The head without the air around it."""
    smooth = blur(values, 1.5, step)
    border = 0.5 * _threshold(np.minimum(smooth, np.percentile(smooth, 99.5)))
    head = close_gaps(largest(open_up(smooth > border, 2 * step, step)), 4 * step, step)
    for axis in range(3):  # cavities that are open at the edge of the image only
        for plane in np.moveaxis(head, axis, 0):
            plane[:] = ndimage.binary_fill_holes(plane)
    return head


def _about_contrast(sequence: str) -> list[str]:
    bright = "Parts of a tumor that take up much contrast agent are as bright as vessels and can be missing."
    return [bright] if sequence == "T1C" else []


def rough_brain(work: Work, values: Field, head: Bits, bright_fluid: bool) -> tuple[Bits, Points]:
    """About where the brain is, without the average head. Also returns the middle of the brain.

    Voxels as bright as the middle of the head, without everything that hangs on it by a thin bridge.
    """
    step, index = work.step, np.argwhere(head)
    places = work.points(index)
    middle = _middle_of(places)
    central = tuple(index[np.linalg.norm(places - middle, axis=1) < 45].T)
    even = _evened(values, head, step)
    usual = float(np.median(even[central])) if central[0].size else 1.0
    low, high = (0.6, 99.0) if bright_fluid else (0.62, 1.7)
    similar = head & (even > low * usual) & (even < high * usual)
    inside, found = near_border(similar, step, 16.0), similar
    for bridge in (4.0, 6.0, 8.0, 10.0, 12.0, 14.0):
        pieces, sizes = label(inside < -bridge)
        votes = np.bincount(pieces[central], minlength=len(sizes))
        votes[0] = 0
        if not votes.any():
            break
        second, first = np.partition(votes, -2)[-2:]
        if second > first / 3:  # the halves of the brain came apart
            break
        core = grow(pieces == int(votes.argmax()), bridge, step) & similar
        found = fill_holes(close_gaps(core, 6.0, step))
        if found.sum() * step**3 < 1_750_000:  # a larger piece is not the brain alone
            break
    return found, middle


def _middle_of(places: Points) -> Points:
    """About where the middle of the brain is in a head that fills these places and has its top up."""
    top = float(np.percentile(places[:, 2], 99.7))
    upper = places[places[:, 2] > top - 130]
    return np.array([np.median(upper[:, 0]), (upper[:, 1].min() + upper[:, 1].max()) / 2, top - 75])


def _evened(values: Field, head: Bits, step: float, sigma: float = 20.0) -> Field:
    """Brightness relative to its surroundings, which removes the shading of surface coils."""
    around = blur(np.where(head, values, 0), sigma, step) / np.maximum(blur(head, sigma, step), 0.05)
    usual = float(np.median(around[head]))
    return np.where(head, values / np.maximum(around, 0.15 * usual), values / max(usual, 1e-6))


def _scaled(values: Field, head: Bits) -> Field:
    top = float(np.percentile(values[head], 99))
    return np.clip(values / max(top, 1e-6), 0, 1.2).astype(np.float32)


@lru_cache(maxsize=4)
def _model(bright_fluid: bool, evened: bool) -> npt.NDArray[np.uint8]:
    """The image of the average head that is compared with the scan."""
    image = atlas().t2 if bright_fluid else atlas().t1
    if not evened:
        return image
    half = image[::2, ::2, ::2].astype(np.float32)
    head = half > 20
    even = _scaled(_evened(half, head, 2.0), head) * 200
    for axis in range(3):
        even = np.repeat(even, 2, axis=axis)
    return even[tuple(slice(0, n) for n in image.shape)].astype(np.uint8)


@lru_cache(maxsize=2)
def _softened(bright_fluid: bool) -> Field:
    """The image of the average head without its finest detail."""
    image = atlas().t2 if bright_fluid else atlas().t1
    return ndimage.gaussian_filter(image.astype(np.float32), 1.0)


def _slopes(values: Field, step: float) -> npt.NDArray[np.float32]:
    turns = np.eye(3, dtype=int)
    return np.stack([ndimage.gaussian_filter(values, 3.0 / step, order=tuple(turn)) for turn in turns])


def agreement(work: Work, values: Field, head: Bits, matrix: Affine, bright_fluid: bool) -> float:
    """How well the edges in the scan run along those of the average head, from 0 to 1.

    Only their direction counts, not which side is brighter. So it is a second opinion on an
    alignment that was found by comparing brightness.
    """
    placed = Placement(work, matrix)
    shape = cavity_shape()
    zone = head & (placed.carry(shape.values, shape.affine, fill=99.0) < 8)
    if zone.sum() * work.step**3 < 200_000:
        return 0.0
    other_head = placed.carry(_softened(bright_fluid), atlas().affine)
    here, there = _slopes(values, work.step), _slopes(other_head, work.step)
    size, other = (here**2).sum(axis=0)[zone], (there**2).sum(axis=0)[zone]
    size, other = size + 1e-12, other + 1e-12
    share, share_there = size / (size + np.median(size)), other / (other + np.median(other))
    along = (here * there).sum(axis=0)[zone] ** 2 / (size * other)
    return float((along * share * share_there).mean() / np.sqrt((share**2).mean() * (share_there**2).mean()))


@dataclass(slots=True)
class Head:
    scan: Scan
    work: Work
    values: Field  # brightness without shading, 1 = median of the brain
    shading: Field  # brightness of the brain at every place in the units of the scan
    seen: Bits  # voxels that the scan covers
    place: Placement
    matrix: Affine  # the affine part of the placement
    agreement: float
    turned: float  # degrees between the directions that the image names and those of the head
    bright_fluid: bool


def analyze(scan: Scan, bright_fluid: bool, step: float | None = None) -> Head | None:
    """Lays the average head over a scan. None when that does not fit anywhere."""
    if step is None:  # finer than the voxels brings nothing
        step = float(np.clip(np.prod(scan.spacing) ** (1 / 3), 1.0, 1.5))
    coarse = Work.around(scan, scan.box(), COARSE)
    values = np.maximum(coarse.sample(scan.data, scan.affine, fill=0.0), 0)
    head = outline(values, COARSE)
    if head.sum() * COARSE**3 < 800_000:  # less than 0.8 liters
        return None
    images = [_scaled(part, head) for part in (values, _evened(values, head, COARSE))]
    edge = np.pad(np.ones([n - 2 for n in coarse.dims], dtype=bool), 1)
    unseen = -signed_distance(edge, COARSE)
    known: dict[bytes, float] = {}

    def fit(placed: Affine) -> float:
        if (key := placed.tobytes()) not in known:
            known[key] = agreement(coarse, values, head, placed, bright_fluid)
        return known[key]

    def follow(start: Affine) -> Affine:
        """Where the average head comes to lie when it is moved, turned and stretched from a start."""
        models = [_model(bright_fluid, evened) for evened in (False, True)]
        ends = [
            template.align(coarse, image, head, model, start)[0]
            for image, model in zip(images, models, strict=True)
        ]
        return max(ends, key=fit)

    def lay(turn: orientation.Turn, tilts: Sequence[float] = ()) -> Affine | None:
        """The average head over the image, when that is turned first."""
        about = orientation.turning(turn)
        lying = Work(coarse.dims, about @ coarse.affine, COARSE)
        brain, middle = rough_brain(lying, values, head, bright_fluid)
        if not brain.any():
            return None
        first = template.fit_cavity(lying, signed_distance(brain, COARSE), unseen, middle).to_template
        found = max(first @ about, follow(first @ about), key=fit)
        # A brain that was not found as a whole can turn the head, and nothing tells. Mostly it lies upright.
        # With wrong headers neither fits well. So the upright one counts only if it is clearly better.
        nods = [_upright(middle) @ _tilted(nod, middle) @ about for nod in np.linspace(-0.5, 0.3, 9)]
        other = follow(max(nods, key=fit))
        if fit(other) > fit(found) + CLEARLY:
            found = other
        for tilt in tilts:
            if fit(found) <= DOUBTFUL:
                found = max(found, follow(first @ _tilted(tilt, middle) @ about), key=fit)
        return found

    matrix = lay(np.eye(3), tilts=(-0.2, 0.2))
    if matrix is None:
        return None
    if fit(matrix) <= TURNED_BELOW:
        # The headers can name wrong directions, for example when LPS was taken for RAS
        places = coarse.points(np.argwhere(head))

        def glance(turn: orientation.Turn) -> float:
            return fit(_upright(_middle_of(places @ turn.T)) @ orientation.turning(turn))

        ways = sorted(orientation.quarter_turns(), key=glance, reverse=True)[: orientation.TRIED]
        others = [other for turn in ways if (other := lay(turn)) is not None]
        best = max(others, key=fit, default=matrix)
        if fit(best) > fit(matrix) + CLEARLY:
            matrix = best

    # Uneven brightness is measured inside the brain, where the tissue is known
    cavity = cavity_shape()
    inside = Placement(coarse, matrix).carry(cavity.values, cavity.affine, fill=99.0)
    core = (inside < -4) & head & (values > 0.3 * np.median(values[(inside < -4) & head]))
    shading = _shading(coarse, values, core)
    even = values / shading
    zone = grow(inside < 0, 9.0, COARSE)
    shift, _ = template.bend(coarse, _scaled(even, head), zone, _model(bright_fluid, False), matrix)

    corners = np.array([[x, y, z] for x in (-92, 92) for y in (-130, 95) for z in (-100, 98)], dtype=float)
    around = apply_affine(np.linalg.inv(matrix), corners)
    work = Work.around(scan, scan.box(around.min(axis=0), around.max(axis=0)), step)
    fine = np.stack([work.sample(part, coarse.affine, fill=0.0) for part in shift])
    cover = work.sample(shading, coarse.affine, fill=1.0)
    raw = np.maximum(work.sample(scan.data, scan.affine, fill=0.0), 0)
    return Head(
        scan,
        work,
        raw / cover,
        cover,
        work.within(scan.affine, scan.dims),
        Placement(work, matrix, fine),
        matrix,
        fit(matrix),
        orientation.turned_by(matrix),
        bright_fluid,
    )


def _upright(middle: Points) -> Affine:
    """The average head in the directions of the images, with its brain where the one of the scan is."""
    place = np.diag([template.SCALE] * 3 + [1.0])
    place[:3, 3] = template.MIDDLE - template.SCALE * middle
    return place


def _tilted(angle: float, middle: Points) -> Affine:
    """Nods the head about its middle."""
    turn = np.eye(4)
    turn[1:3, 1:3] = [[np.cos(angle), -np.sin(angle)], [np.sin(angle), np.cos(angle)]]
    turn[:3, 3] = middle - turn[:3, :3] @ middle
    return turn


def _shading(work: Work, values: Field, core: Bits, gap: float = 60.0) -> Field:
    """The brightness that brain has or would have at every place, from the voxels of ``core``.

    The coils show some places brighter than others. That changes gradually, while the borders of
    tissues and tumors are sharp. So a smooth map is fitted to the gradual changes only, and a large
    tumor or edema keeps its brightness. ``gap`` is the distance of the map's control points in mm.
    """
    step = work.step
    smooth = blur(np.where(core, values, 0), 3.0, step) / np.maximum(blur(core, 3.0, step), 1e-3)
    level = np.log(np.maximum(smooth, 1e-3 * float(np.median(values[core])))).astype(np.float64)
    ends = [(np.flatnonzero(core.any(axis=tuple({0, 1, 2} - {axis})))[[0, -1]]) * step for axis in range(3)]
    waves = [_waves(np.arange(n) * step, *end, gap) for n, end in zip(core.shape, ends, strict=True)]
    size = [wave.shape[1] for wave in waves]
    chance = np.random.default_rng(11)
    slopes, designs, bends = [], [], []
    for axis in range(3):
        inner = core & np.roll(core, 1, axis) & np.roll(core, -1, axis)
        inner[tuple([0, -1] if a == axis else slice(None) for a in range(3))] = False
        places = np.argwhere(inner)
        places = places[chance.permutation(len(places))[:12_000]]
        after, before = places.copy(), places.copy()
        after[:, axis] += 1
        before[:, axis] -= 1
        slopes.append((level[tuple(after.T)] - level[tuple(before.T)]) / (2 * step))
        along = [waves[a][places[:, a]] for a in range(3)]
        along[axis] = (waves[axis][after[:, axis]] - waves[axis][before[:, axis]]) / (2 * step)
        designs.append(np.einsum("pi,pj,pk->pijk", *along).reshape(len(places), -1))
        kinks = [np.eye(n) for n in size]
        kinks[axis] = np.diff(np.eye(size[axis]), 2, axis=0)
        bends.append(np.einsum("ai,bj,ck->abcijk", *kinks).reshape(-1, int(np.prod(size))))
    slope, design, bend = np.concatenate(slopes), np.concatenate(designs), np.concatenate(bends)
    share = len(slope) / design.shape[1]
    stiff = 1e-5 * share * bend.T @ bend + 1e-7 * share * np.eye(design.shape[1])
    rest, found = slope, np.zeros(design.shape[1])
    for limit in np.geomspace(0.04, 0.01, 8):  # changes per mm that still count as gradual
        weight = 1 / (1 + (rest / limit) ** 2) ** 2
        found = np.linalg.solve(design.T @ (design * weight[:, None]) + stiff, design.T @ (weight * slope))
        rest = slope - design @ found
    field = np.einsum("ai,bj,ck,ijk->abc", *waves, found.reshape(size), optimize=True)
    field = np.exp(np.clip(field, *np.percentile(field[core], [0.5, 99.5])))
    return (field * np.median(values[core] / field[core])).astype(np.float32)


def _waves(places: npt.NDArray[np.float64], low: float, high: float, gap: float) -> npt.NDArray[np.float64]:
    """The cubic splines of a row of control points at every place, constant beyond both ends."""
    count = max(int(np.ceil((high - low) / gap)), 1)
    knots = low + (high - low) / count * np.arange(-3, count + 4)
    found: npt.NDArray[np.float64] = BSpline.design_matrix(np.clip(places, low, high), knots, 3).toarray()
    return found


# ------------------------------------------------------------------------------------ the layers


class Layers:
    """The structures of a head in one MR image. Other aligned images help where it shows too little."""

    def __init__(self, head: Head, others: Sequence[Companion] = ()) -> None:
        self.head, self.others = head, others
        self.borrowed: list[str] = []  # names of those that the outside of the bone comes from
        self.work, self.step = head.work, head.work.step
        self.smooth = blur(head.values, 0.8, self.step)

    @property
    def position(self) -> npt.NDArray[np.float32]:
        """Where every voxel lies on the average head, in mm."""
        return self.head.place.position

    @cached_property
    def rim(self) -> Field:
        """Distance to the inside of the average skull, negative in it."""
        shape = cavity_shape()
        return self.head.place.carry(shape.values, shape.affine, fill=99.0)

    @cached_property
    def fluid_nearby(self) -> Field:
        """Distance to the ventricles of the average head."""
        shape = template.distance_to(template.VENTRICLES)
        return self.head.place.carry(shape.values, shape.affine, fill=99.0)

    @cached_property
    def cisterns(self) -> Field:
        """Distance to the fluid around the average brain."""
        shape = template.distance_to_cisterns()
        return self.head.place.carry(shape.values, shape.affine, fill=0.0)

    @cached_property
    def levels(self) -> tuple[float, float, float]:
        """Brightness of fluid, gray matter and white matter.

        The fluid is measured in the ventricles. For the brain a mixture of two classes is fitted to
        the voxels inside the skull; the average head says which of them to expect where.
        """
        core = self.smooth[(self.fluid_nearby < -1) & self.head.seen]
        fluid = float(np.percentile(core, 90 if self.head.bright_fluid else 10)) if core.size else 0.0
        inside = np.flatnonzero((self.rim < -3) & self.head.seen)
        chosen = np.random.default_rng(3).choice(inside, min(150_000, len(inside)), replace=False)
        values = self.smooth.reshape(-1)[chosen].astype(np.float64)
        source = atlas().affine
        expected = np.stack([self.head.place.carry(part, source, only=chosen) for part in _classes()])
        expected = np.maximum(expected, 0.02) / np.maximum(expected, 0.02).sum(axis=0)
        means = np.array([fluid, 1.3, 0.8] if self.head.bright_fluid else [fluid, 0.85, 1.1])
        spread = np.array([0.15 * abs(1 - fluid), 0.15, 0.1])
        for _ in range(25):
            fits = np.exp(-0.5 * ((values - means[:, None]) / spread[:, None]) ** 2) / spread[:, None]
            likely = expected * fits
            share = likely / (likely.sum(axis=0) + 0.05)  # tumor, blood and vessels belong to no class
            weight = share.sum(axis=1)
            means[1:] = ((share * values).sum(axis=1) / weight)[1:]
            moved = np.sqrt((share * (values - means[:, None]) ** 2).sum(axis=1) / weight)
            spread[1:] = moved[1:].clip(0.04, 0.25)
        return fluid, float(means[1]), float(means[2])

    @cached_property
    def basins(self) -> tuple[npt.NDArray[np.int32], Box]:
        """The fluid inside the skull, divided at its narrow places."""
        fluid, gray, white = self.levels
        wet = (self.smooth - fluid) / ((gray + white) / 2 - fluid) < 0.5
        wet &= (self.fluid_nearby < 40) & (self.rim < -6) & self.head.seen
        box = bounding_box(wet, margin=1) or (slice(0, 1),) * 3
        depth = blur(np.maximum(-near_border(wet[box], self.step, 12.0), 0), 0.7, self.step)
        size = 2 * round(3 / self.step) + 1
        peaks = (ndimage.maximum_filter(depth, size=size) == depth) & wet[box]
        found = watershed(-depth, ndimage.label(peaks, np.ones((3, 3, 3)))[0], mask=wet[box])
        return found.astype(np.int32), box

    @cached_property
    def fluid(self) -> Bits:
        """The ventricles: pools of fluid that lie where the average head has ventricles.

        A pool belongs to them as a whole or not at all. So ventricles may be much larger than usual.
        """
        pools, box = self.basins
        near, away = self.fluid_nearby[box], self.cisterns[box]
        number = np.arange(1, pools.max() + 1)
        found = np.zeros_like(self.head.seen)
        if not number.size:
            return found
        far, other = ndimage.mean(near, pools, number), ndimage.mean(away, pools, number)
        chosen = (other > 1.8 * np.maximum(far, 0) + 1) & (ndimage.minimum(near, pools, number) < 3)
        # Above the third ventricle lies a narrow cistern. A wide pool there is the ventricle itself.
        x, y, z = (part[box] for part in self.position)
        above = (np.abs(x) < 9) & (y > -34) & (y < 8) & (z > 0) & (z < 24)
        depth = -near_border(pools > 0, self.step, 6.0)
        chosen |= (ndimage.mean(above, pools, number) > 0.5) & (ndimage.maximum(depth, pools, number) > 2.8)
        found[box] = np.concatenate([[False], chosen])[pools]
        found = touching(found, (self.fluid_nearby < 0) & found)
        # The choroid plexus lies in the ventricles
        found |= close_gaps(found, 3.0, self.step) & (self.fluid_nearby < 0)
        return at_least(found, 150 / self.step**3)

    @cached_property
    def vault(self) -> Vault | None:
        """Skin and surfaces of the skull, in images that show them."""
        if self.head.scan.volume.sequence not in LAYERED:
            return None
        vault = Vault(self.head, self._matter | self.fluid)
        if vault.brightness_of_fat() < DARK_FAT:
            # Read one after the other, since each may take much memory
            self.borrowed = vault.borrow(item.load() for item in self.others if _may_show_fat(item.header))
        return vault

    @cached_property
    def no_vault(self) -> str | None:
        """Why the surfaces of the skull are of no use here, or None when they are.

        One answer for all structures: where scalp or skull are shown, the brain ends at the bone too.
        """
        if self.vault is None:
            return "Scalp and bone can only be told apart in T1 images."
        missing, clear = self.vault.missing(), self.vault.bounded()
        if missing > CUT_OFF:
            return f"The image ends before the skin over about {missing:.0%} of the vault."
        if clear >= SHOWN:
            return None
        reason = f"The border between scalp and bone is clear over only {_below(clear)} of the vault"
        needed = f"At least {SHOWN:.0%} are needed."
        if self.vault.brightness_of_fat() >= DARK_FAT:
            return f"{reason}. {needed}"
        reason += ", because the scalp is dark in this image (fat suppression or little fat)"
        if self.borrowed:
            return (
                f"{reason}, even with the help of other images: {', '.join(self.borrowed)}. {needed} One "
                "more T1 image without fat suppression, taken in another direction, may show the rest."
            )
        return (
            f"{reason}. {needed} A T1 image without fat suppression in the same case, aligned with this one, "
            "can show the rest."
        )

    @cached_property
    def bone_side(self) -> Field:
        """Positive outside of the inner surface of the vault, negative in the brain and below the rim."""
        if self.vault is None or self.no_vault:
            return np.full(self.work.dims, -1.0, dtype=np.float32)
        found: Field = np.minimum(self.vault.beyond(self.vault.inner), self.vault.over_rim)
        return found

    @property
    def tissue(self) -> Bits:
        """The brain without the fluid around it, as far as it lies inside the skull."""
        return self._matter & (self.bone_side < 0)

    @cached_property
    def _matter(self) -> Bits:
        """Everything that looks like brain in the place where the brain is.

        Bridges to the tissue outside of the skull, such as vessels and nerves, are cut by taking off
        a shell and putting it back. The further out a place is on the average head, the thicker.
        """
        fluid, gray, white = self.levels
        shape = template.distance_to(*range(1, 17))
        beyond = self.head.place.carry(shape.values, shape.affine, fill=99.0)  # the average brain
        wet = (self.smooth - gray) / (fluid - gray)
        height = self.position[2]
        found = (wet < 0.5) & (beyond < np.interp(height, [-30, 0], [2.5, 6])) & self.head.seen
        found &= (self.smooth < 1.25 * max(gray, white)) | (self.rim < -6)  # fat and dura are brighter
        if self.head.bright_fluid:
            found &= self.smooth > 0.5 * min(gray, white)
            # The marrow of the skull is as bright as brain. Only a thin dark table lies between them.
            size = 2 * round(3 / self.step) + 1
            dark = np.minimum(self.smooth, min(gray, white))
            found &= (ndimage.grey_closing(dark, size=size) - dark < 0.15) | (self.rim < -8)
        shell = np.interp(self.rim, [-8, 0, 8], [0.5, 2.0, 3.0]).astype(np.float32)
        core = largest(near_border(found, self.step, 4.0) < -shell)
        found &= near_border(core, self.step, 4.0) <= shell + 0.5 * self.step
        pools, box = self.basins  # a tumor can look like fluid
        number = np.arange(1, pools.max() + 1)
        if number.size:
            deep = ndimage.mean(self.cisterns[box], pools, number) > 4.0
            found[box] |= np.concatenate([[False], deep])[pools]
        found |= close_gaps(found, 1.5, self.step) & (wet < 0.5) & (self.rim < -3)  # small dark spots
        found |= fill_holes(found | self.fluid)  # vessels, tumor and cysts inside the brain
        return found & ~self.fluid

    def cut(self, near: Bits, fields: Sequence[Field], rule: Rule) -> Part | None:
        """Decides at the voxels of the scan. The rule gets the relative brightness and the fields."""

        def decide(gray: npt.NDArray[Any], shading: Field, *values: Field) -> Bits:
            return rule(gray / shading, *values)

        return refine(self.work, self.head.scan, near, [self.head.shading, *fields], decide)

    # Structures

    def _in_ventricle(self, value: Field, near: Field) -> Bits:
        """Decides at a voxel of the scan, from its brightness and the distance to ``fluid``."""
        fluid, gray, white = self.levels
        border = (fluid + (gray + white) / 2) / 2
        wet = value > border if self.head.bright_fluid else value < border
        return (near < -1.0) | ((near < 1.0) & wet)

    def ventricles(self) -> Part | None:
        near = near_border(self.fluid, self.step)
        return self.cut(grow(self.fluid, 1.0, self.step), [near], self._in_ventricle)

    def brain(self) -> Part | None:
        fluid, gray, white = self.levels
        border = (fluid + gray) / 2
        limit = 1.25 * max(gray, white)

        def rule(value: Field, near: Field, pool: Field, bone: Field) -> Bits:
            dry = value < border if self.head.bright_fluid else (value > border) & (value < limit)
            found = (near < -1.0) | ((near < 0.7) & dry)
            return found & (bone < 0) & ~self._in_ventricle(value, pool)

        fields = [near_border(self._matter, self.step), near_border(self.fluid, self.step), self.bone_side]
        found = self.cut(grow(self._matter, 0.7, self.step), fields, rule)
        # Single voxels at the border that hang on nothing are noise
        voxel = float(np.prod(self.head.scan.spacing))
        return found and (found[0], at_least(found[1], LOOSE / voxel, corners=True))

    def skull(self) -> Part | None:
        """The vault between its two surfaces."""
        if self.vault is None or self.no_vault:
            return None
        outer = self.vault.beyond(self.vault.outer)
        near = (self.bone_side > -2) & (outer < 2)
        found = self.cut(near, [self.bone_side, outer], lambda value, bone, outer: (bone >= 0) & (outer < 0))
        return found and (found[0], largest(found[1]))

    @cached_property
    def body(self) -> Bits:
        """The head without the air around it, up to the skin."""
        if self.vault is None:
            return np.zeros(self.work.dims, dtype=bool)
        found = largest(open_up(self.smooth > self.vault.spread(self.vault.limit), 1.5, self.step))
        # What lies under the skin is filled, whatever its brightness
        found |= (self.vault.beyond(self.vault.skin) < -1) & (self.vault.over_rim > 0)
        return fill_holes(close_gaps(found, 3.0, self.step)) & self.head.seen

    def scalp(self) -> Part | None:
        """Soft tissue from the skin to the vault, and the outer 8 mm of face and neck."""
        if self.vault is None or self.no_vault:
            return None
        depth = depth_under(~self.body & self.head.seen, self.step)
        outer, bone = self.vault.beyond(self.vault.outer), self.bone_side
        brain = near_border(self._matter | self.fluid, self.step)
        limit = self.vault.spread(self.vault.limit)

        def rule(value: Field, skin: Field, bone: Field, outer: Field, *other: Field) -> Bits:
            height, depth, rim, brain, limit = other
            inside = (skin < -1.0) | ((skin < 0.7) & (value > limit))
            below = (height < 0) & (rim > 2) & (brain > 1.0) & (depth < 8) & (value > limit)
            return inside & (((bone >= 0) & (outer >= 0)) | below)

        near = grow(self.body, 1.0, self.step) & (((bone > -2) & (outer > -2)) | (depth < 10))
        fields = [near_border(self.body, self.step), bone, outer, self.vault.over_rim]
        return self.cut(near, [*fields, depth, self.rim, brain, limit], rule)

    def territory(self, box: Box) -> npt.NDArray[np.uint8]:
        """The part of the brain that every voxel in a box of the scan belongs to."""
        labels = self.head.place.carry(template.territories(), atlas().affine, order=0).astype(np.uint8)
        found: npt.NDArray[np.uint8] = nearest(self.work, self.head.scan, box, labels)
        return found

    # What the result is worth

    def outlined(self) -> float:
        """Share of the surface of the brain where the image itself shows a border."""
        whole = self.tissue | self.fluid
        beyond = grow(whole, 1.5, self.step) & ~whole & self.head.seen
        fluid, gray, white = self.levels
        wet = (self.smooth - gray) / (fluid - gray)
        other = (wet > 0.35) | (self.smooth > 1.25 * max(gray, white))
        if self.head.bright_fluid:
            other |= self.smooth < 0.6 * min(gray, white)
        return float((beyond & other).sum() / max(beyond.sum(), 1))

    def separation(self) -> float:
        """Share of the voxels that noise leaves on the right side between fluid and brain."""
        fluid, gray, white = self.levels
        core = shrink(self.tissue, 3.0, self.step)
        rough = self.head.values - self.smooth  # what smoothing takes away is mostly noise
        spread = 1.4826 * float(np.median(np.abs(rough[core]))) if core.any() else 99.0
        return float(ndtr(abs((gray + white) / 2 - fluid) / 2 / max(spread, 1e-3)))

    def overlap(self) -> float:
        """Dice coefficient of the brain in this scan and the average brain laid over it."""
        average = self.head.place.carry(atlas().labels, atlas().affine, order=0) > 0
        found = self.tissue | self.fluid
        return float(2 * (average & found).sum() / max(average.sum() + found.sum(), 1))

    def covered(self) -> float:
        """Share of the average brain that lies in the image."""
        labels = atlas().labels[::4, ::4, ::4]
        places = apply_affine(atlas().affine, 4.0 * np.argwhere(labels > 0))
        there = apply_affine(np.linalg.inv(self.head.scan.affine) @ np.linalg.inv(self.head.matrix), places)
        inside = np.all((there > -0.5) & (there < np.array(self.head.scan.dims) - 0.5), axis=1)
        return float(inside.mean())


def _below(share: float) -> str:
    """A share that was too small, never rounded up to what is needed."""
    return f"{int(100 * share)}%"


def _may_show_fat(image: Volume) -> bool:
    """Whether another image of the head can say where the scalp ends."""
    thick = float(spacing_of(image.affine).max())
    return image.sequence in LAYERED and image.frames == 1 and thick <= THICK_OTHER and min(image.dims) >= 10


@lru_cache(maxsize=1)
def _classes() -> tuple[Field, Field, Field]:
    """How likely fluid, gray and white matter are at every place of the average head."""
    image = atlas().t1.astype(np.float32) / 255 * 1.6
    near = [np.exp(-0.5 * ((image - level) / 0.12) ** 2) for level in (0.3, 0.85, 1.17)]
    near[0] = np.where(image < 0.3, 1.0, near[0])
    total = near[0] + near[1] + near[2] + 1e-3
    fluid, gray, white = (blur(part / total, 2.0) for part in near)
    return fluid, gray, white


# ------------------------------------------------------------------------------------ the masks

BRAIN_ALGORITHM = Algorithm("Brain from relative brightness", "classical", "1.5")
FLUID_ALGORITHM = Algorithm("Pools of fluid in the brain", "classical", "1.1")
PARTS_ALGORITHM = Algorithm("Brain divided by an average head", "atlas", "1.6")
SCALP_ALGORITHM = Algorithm("Bright layer between air and bone", "classical", "1.2")
SKULL_ALGORITHM = Algorithm("Dark layer between scalp and brain", "classical", "1.2")

PARTS: dict[str, tuple[int, ...]] = {
    "hemisphere_left": (1, 3, 5, 7, 9, 11),
    "hemisphere_right": (2, 4, 6, 8, 10, 12),
    "cerebellum": template.CEREBELLUM,
    "brainstem": (template.BRAINSTEM,),
    **{f"{lobe}_lobe_left": sides[:1] for lobe, sides in template.LOBES.items()},
    **{f"{lobe}_lobe_right": sides[1:] for lobe, sides in template.LOBES.items()},
}
STRUCTURES = ("scalp", "skull", "brain", "ventricles", *PARTS)
AGREES = 0.36  # below this the average head does not lie where it should
# Below this it may lie the wrong way round, and the parts that it places do not show that to anybody.
# Right matches reached 0.49 to 0.73 on 34 series. Wrong ones reached 0.35 to 0.46, in five of 36 tests with
# headers that named a wrong direction on purpose. These five were of one head with a large tumor.
AGREES_WELL = 0.48
NO_HEAD = (
    "The average head could not be matched with this image. The image must show most of the head, "
    "in the direction that its headers say."
)
NO_PARTS = (
    "The average head fits this image only weakly, so the parts of the brain cannot be placed reliably. "
    "Check that front, back, top and bottom of the image are where its markers say. If they are, outline "
    "the parts by hand."
)
NO_SIDES = (
    "A head does not show whether its image is mirrored as well, so nothing tells left from right, and no "
    "parts of the brain are placed. Import this series again with the right directions."
)
WEAK_MATCH = (
    "The average head fits this image only weakly. Check that front, back, top and bottom of the image are "
    "where its markers say before you use this mask."
)


def _caution(head: Head) -> list[str]:
    """What comes first among the limits of a mask when the average head may lie the wrong way round, or when
    it does not lie the way that the image names."""
    turned = orientation.lies_turned(head.turned)
    return [
        *([WEAK_MATCH] if head.agreement < AGREES_WELL else []),
        *([f"{turned} Check left and right, front and back."] if turned else []),
    ]


def segment_head(
    scan: Scan, collector: Collector, progress: Progress, others: Sequence[Companion] = ()
) -> None:
    """Fills in what was asked for of :data:`STRUCTURES`."""
    asked = collector.open(*STRUCTURES)
    if not asked:
        return
    progress.report(0.02, "Laying an average head over the image")
    head = analyze(scan, scan.volume.sequence == "T2")
    if head is None or head.agreement < AGREES:
        for key in asked:
            collector.skip(key, NO_HEAD)
        return
    layers = Layers(head, others)
    covered = layers.covered()
    if covered < 0.6:
        for key in asked:
            collector.skip(
                key, f"The image covers only about {covered:.0%} of the brain. At least 60% are needed."
            )
        return
    turned = orientation.lies_turned(head.turned)
    if head.agreement < AGREES_WELL or turned:
        for key in collector.open(*PARTS):
            collector.skip(key, NO_PARTS if head.agreement < AGREES_WELL else f"{turned} {NO_SIDES}")
    thick = float(scan.spacing.max())
    notes = []
    if covered < 0.98:
        notes.append("The image does not cover the whole brain. The mask ends where the image ends.")
    if thick > THICK:
        notes.append(f"Slices of {thick:.1f} mm: the surface has steps and fine detail is missing.")
    fluid, gray, white = (round(level, 2) for level in layers.levels)
    params = {
        "working_grid_mm": round(head.work.step, 2),
        "edges_agree_with_average_head": round(head.agreement, 2),
        "brightness": {"fluid": fluid, "gray_matter": gray, "white_matter": white},
    }
    if turned:
        params["head_turned_deg"] = round(head.turned)

    around = params
    if collector.open("scalp", "skull", "brain", *PARTS):
        progress.report(0.45, "Tracing skin and bone")
        if not layers.no_vault and layers.borrowed:
            around = params | {"scalp_and_bone_told_apart_with": layers.borrowed}
    if collector.open("scalp", "skull"):
        _outer_layers(layers, collector, around, notes)
    progress.report(0.6, "Separating brain and fluid")
    if collector.open("ventricles"):
        clear = layers.separation()
        if clear < 0.9:
            collector.skip("ventricles", "Fluid and brain differ too little in this image to separate them.")
        else:
            collector.add(
                "ventricles",
                layers.ventricles(),
                FLUID_ALGORITHM.describe(**params),
                confidence=(
                    clear,
                    "Expected share of correct voxels between fluid and brain at the noise of this image.",
                ),
                minimum_ml=1.0,
                limitations=[
                    *_caution(head),
                    "Fluid next to the place where an average head has its ventricles. A cyst or an old "
                    "cavity that is open to them may be included.",
                    "Narrow parts are missing, above all the temporal horns and the aqueduct.",
                    *notes,
                ],
                otherwise="The ventricles are too narrow for the voxels of this image. Draw them by hand.",
            )
    if not collector.open("brain", *PARTS):
        return
    if thick > THICK:
        notes.append("Slices this thick may put the top of the brain several millimeters off.")
    progress.report(0.75, "Finding the surface of the brain")
    whole = layers.brain()
    if whole is None:
        return
    if "brain" in asked:
        collector.add(
            "brain",
            whole,
            BRAIN_ALGORITHM.describe(**around),
            name="Brain with cerebellum and brainstem",
            confidence=(
                layers.outlined(),
                "Share of the surface of the brain where the image shows a change of brightness. Elsewhere "
                "the average head set the limit.",
            ),
            limitations=[
                *_caution(head),
                "Cerebellum and brainstem are included, down to the foramen magnum.",
                "Fluid was left out where it can be seen. Narrow sulci are filled.",
                "Tumor and edema count as brain. Dura and vessels that touch the brain may be included.",
                *_about_contrast(head.scan.volume.sequence),
                *notes,
            ],
        )
    parts = collector.open(*PARTS)
    if not parts:
        return
    progress.report(0.9, "Dividing the brain")
    box, bits = whole
    labels = layers.territory(box)
    fits = (layers.overlap(), "Overlap of the average brain with the brain found in this image (Dice).")
    for key in parts:
        collector.add(
            key,
            (box, bits & np.isin(labels, PARTS[key])),
            PARTS_ALGORITHM.describe(template="ICBM 152 2009c", **around),
            method="estimated",
            confidence=fits,
            limitations=[
                "The outer surface comes from this patient, the borders to the other parts of the brain from "
                "an average head. They do not follow the sulci of this patient.",
                "A tumor that displaces brain makes the borders less reliable. Not a map of function.",
                *notes,
            ],
        )


def _outer_layers(layers: Layers, collector: Collector, params: dict[str, Any], notes: Sequence[str]) -> None:
    """Scalp and vault of the skull."""
    vault = layers.vault
    asked = collector.open("scalp", "skull")
    if vault is None or layers.no_vault:
        for key in asked:
            collector.skip(key, layers.no_vault or "The skin was not found.")
        return
    missing, fat = vault.missing(), vault.brightness_of_fat()
    notes = [note for note in notes if "whole brain" not in note]
    if missing > 0.005:
        notes.append(
            f"The image ends before the skin over about {missing:.0%} of the vault. It is open there."
        )
    if layers.borrowed:
        notes.append(
            "The scalp is dark in this image. Where that left the border to the bone open, other images "
            f"decided: {', '.join(layers.borrowed)}. They show the skin within {MOVED:.0f} mm of its place "
            "here in nine of ten places."
        )
    elif fat < DARK_FAT:
        notes.append(
            "The scalp is dark in this image. Where that left the border to the bone open, the thickness of "
            "the bone around it decided. Another T1 image without fat suppression would show it."
        )
    params = params | {"ray_distance_degrees": ANGLE, "brightness_of_fat": round(fat, 2)}
    if "scalp" in asked:
        collector.add(
            "scalp",
            layers.scalp(),
            SCALP_ALGORITHM.describe(depth_below_vault_mm=8, **params),
            confidence=(
                vault.bounded(),
                "Share of the vault where the images show the skin and the border between scalp and bone.",
            ),
            limitations=[
                *_caution(layers.head),
                "Contains skin, fat and muscle down to the bone of the vault. On face and neck only the "
                "outer 8 mm.",
                "Galea and periosteum are as dark as bone and may be missing.",
                "Compared with the CT of two public heads (slices of 5 to 6.6 mm in MR), its surfaces were "
                "1.1 to 1.5 mm off on average, and it came out 16 to 63% too large. Thinner slices could not "
                "be checked against a CT.",
                "Markers and pads that touch the skin may be included.",
                *notes,
            ],
        )
    if not collector.open("skull"):
        return
    shown = vault.shown()
    if shown < SHOWN:
        collector.skip(
            "skull",
            f"Both sides of the bone are visible over only {_below(shown)} of the vault. At least "
            f"{SHOWN:.0%} are needed for an estimate. For work on the bone use a CT.",
        )
    else:
        deep = vault.unusually_thick()
        if deep > 0.02:
            notes.append(
                f"The dark layer is thicker than bone usually is over {deep:.0%} of the vault. Air, a plate "
                "or blood under the bone may be included there."
            )
        collector.add(
            "skull",
            layers.skull(),
            SKULL_ALGORITHM.describe(at_least_mm=THINNEST, **params),
            method="estimated",
            name="Vault of the skull, estimated from MR",
            confidence=(
                shown,
                "Share of the vault where the images show a change of brightness on both sides of the bone. "
                "Elsewhere its surroundings and the usual thickness decided.",
            ),
            limitations=[
                *_caution(layers.head),
                "MR does not show bone. This is the dark layer between the scalp and the dura or brain. Its "
                "thickness is an estimate and its inside is unknown. Use a CT for any work on the bone.",
                "Compared with the CT of two public heads (slices of 5 to 6.6 mm in MR), the surfaces were "
                "0.8 to 1.6 mm off on average, and 95% of them within 1.7 to 3.7 mm. Thinner slices could "
                "not be checked against a CT.",
                "Only the vault. It ends above the frontal sinus, the orbits, the air cells behind the ear "
                "and the skull base, because air is as dark as bone.",
                "Gaps from earlier operations are closed in this mask. Air directly under the bone counts as "
                "bone.",
                *notes,
            ],
        )
