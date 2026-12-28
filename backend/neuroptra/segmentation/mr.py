"""MR images of the head: the brain and its parts, the ventricles and the scalp.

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
import SimpleITK as sitk
from scipy import ndimage
from skimage.segmentation import watershed

from neuroptra.imaging.geometry import Affine, apply_affine, bounding_box, to_sitk
from neuroptra.segmentation import atlas as template
from neuroptra.segmentation.atlas import Placement, atlas, cavity_shape
from neuroptra.segmentation.fields import (
    THREADS,
    Bits,
    Box,
    Field,
    Scan,
    Work,
    at_least,
    blur,
    close_gaps,
    fill_holes,
    grow,
    largest,
    near_border,
    open_up,
    refine,
    touching,
)

COARSE = 3.0  # voxel size for laying the average head over the scan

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


def _slopes(values: Field, step: float) -> npt.NDArray[np.float32]:
    turns = np.eye(3, dtype=int)
    return np.stack([ndimage.gaussian_filter(values, 3.0 / step, order=tuple(turn)) for turn in turns])


def agreement(work: Work, values: Field, head: Bits, matrix: Affine, bright_fluid: bool) -> float:
    """How well the edges in the scan run along those of the average head, from 0 to 1.

    Only their direction counts, not which side is brighter. So it is a second opinion on an
    alignment that was found by comparing brightness.
    """
    placed = Placement(work, matrix)
    source = atlas()
    image = ndimage.gaussian_filter((source.t2 if bright_fluid else source.t1).astype(np.float32), 1.0)
    shape = cavity_shape()
    zone = head & (placed.carry(shape.values, shape.affine, fill=99.0) < 8)
    if zone.sum() * work.step**3 < 200_000:
        return 0.0
    here, there = _slopes(values, work.step), _slopes(placed.carry(image, source.affine), work.step)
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
    agreement: float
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
    best: tuple[float, Affine] | None = None
    for evened in (False, True):
        image = _scaled(_evened(values, head, COARSE) if evened else values, head)
        matrix, _ = template.align(coarse, image, head, _model(bright_fluid, evened))
        fits = agreement(coarse, values, head, matrix, bright_fluid)
        if best is None or fits > best[0]:
            best = fits, matrix
    assert best is not None
    fits, matrix = best

    # Uneven brightness is measured inside the brain, where the tissue is known
    shape = cavity_shape()
    inside = Placement(coarse, matrix).carry(shape.values, shape.affine, fill=99.0)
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
        fits,
        bright_fluid,
    )


def _shading(work: Work, values: Field, core: Bits) -> Field:
    """The brightness that brain has or would have at every place, from the voxels of ``core``."""
    image = to_sitk(np.maximum(values, 1e-3 * float(np.median(values[core]))), work.affine)
    correction = sitk.N4BiasFieldCorrectionImageFilter()
    correction.SetNumberOfThreads(THREADS)
    correction.SetMaximumNumberOfIterations([20, 15, 10])
    correction.SetNumberOfControlPoints([4, 4, 4])
    correction.SetConvergenceThreshold(1e-4)
    correction.Execute(image, to_sitk(core.astype(np.uint8), work.affine))
    field = sitk.GetArrayFromImage(correction.GetLogBiasFieldAsImage(image)).transpose(2, 1, 0)
    field = np.clip(field, *np.percentile(field[core], [0.5, 99.5]))  # outside it was only extrapolated
    found: Field = np.exp(blur(field, 6.0, work.step))
    return found * float(np.median(values[core] / found[core]))


# ------------------------------------------------------------------------------------ the layers


class Layers:
    """The structures of a head in one MR image."""

    def __init__(self, head: Head) -> None:
        self.head = head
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
        shape = template.distance_to_cisterns()
        cisterns = self.head.place.carry(shape.values, shape.affine, fill=0.0)
        pools, box = self.basins
        near, away = self.fluid_nearby[box], cisterns[box]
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
    def tissue(self) -> Bits:
        """The brain without the fluid around it.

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
        shell = np.interp(self.rim, [-8, 0, 8], [0.5, 2.0, 3.0]).astype(np.float32)
        core = largest(near_border(found, self.step, 4.0) < -shell)
        found &= near_border(core, self.step, 4.0) <= shell + 0.5 * self.step
        found |= fill_holes(found | self.fluid)  # vessels, tumor and cysts inside the brain
        return found & ~self.fluid

    def cut(self, near: Bits, fields: Sequence[Field], rule: Rule) -> Part | None:
        """Decides at the voxels of the scan. The rule gets the relative brightness and the fields."""

        def decide(gray: npt.NDArray[Any], shading: Field, *values: Field) -> Bits:
            return rule(gray / shading, *values)

        return refine(self.work, self.head.scan, near, [self.head.shading, *fields], decide)

    # Structures

    def ventricles(self) -> Part | None:
        fluid, gray, white = self.levels
        border = (fluid + (gray + white) / 2) / 2
        side = 1.0 if self.head.bright_fluid else -1.0

        def rule(value: Field, near: Field) -> Bits:
            return (near < -1.0) | ((near < 1.0) & (side * (value - border) > 0))

        return self.cut(grow(self.fluid, 1.0, self.step), [near_border(self.fluid, self.step)], rule)

    def brain(self) -> Part | None:
        fluid, gray, white = self.levels
        border = (fluid + gray) / 2
        side = -1.0 if self.head.bright_fluid else 1.0
        limit = 1.25 * max(gray, white)

        def rule(value: Field, near: Field, wet: Field) -> Bits:
            dry = (side * (value - border) > 0) & (value < limit)
            return ((near < -1.0) | ((near < 0.7) & dry)) & (wet > 0)

        near = near_border(self.tissue, self.step)
        return self.cut(grow(self.tissue, 0.7, self.step), [near, near_border(self.fluid, self.step)], rule)


@lru_cache(maxsize=1)
def _classes() -> tuple[Field, Field, Field]:
    """How likely fluid, gray and white matter are at every place of the average head."""
    image = atlas().t1.astype(np.float32) / 255 * 1.6
    near = [np.exp(-0.5 * ((image - level) / 0.12) ** 2) for level in (0.3, 0.85, 1.17)]
    near[0] = np.where(image < 0.3, 1.0, near[0])
    total = near[0] + near[1] + near[2] + 1e-3
    fluid, gray, white = (blur(part / total, 2.0) for part in near)
    return fluid, gray, white
