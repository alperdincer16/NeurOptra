"""Head CT: bone, soft tissue, brain and ventricles from Hounsfield units."""

from __future__ import annotations

from collections.abc import Callable, Sequence
from dataclasses import dataclass, field
from functools import cached_property
from typing import Any

import numpy as np
import numpy.typing as npt
from scipy import ndimage
from scipy.special import ndtr

from neuroptra.imaging.geometry import bounding_box
from neuroptra.imaging.naming import mentions_contrast
from neuroptra.imaging.types import Progress, Volume
from neuroptra.segmentation import orientation
from neuroptra.segmentation.atlas import (
    VENTRICLES,
    Fit,
    below_foramen,
    distance_to,
    distance_to_cisterns,
    lay_over,
)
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
    open_up,
    refine,
    shrink,
    signed_distance,
    touching,
)

AIR = -1000.0
BONE = 200.0  # a voxel of 3 mm that holds a thin layer of bone still reaches this
COMPACT = 900.0  # compact bone of some thickness reaches this, contrast agent in a vessel does not
_ONE = np.ones((3, 3, 3), dtype=bool)


# ------------------------------------------------------------------------- finding the closed skull


def fillers(scan: Scan) -> list[float]:
    """Values that stand for "not measured" or for clipped air: the same number over large areas."""
    values, counts = np.unique(scan.data[::3, ::3, ::2], return_counts=True)
    order = np.argsort(-counts, kind="stable")[:3]
    return [float(values[i]) for i in order if counts[i] > 0.01 * counts.sum()]


def blank(scan: Scan, work: Work, values: list[float]) -> Bits:
    """Areas of a grid that hold nothing but one of these values."""
    found = np.zeros(work.dims, dtype=bool)
    for value in values:
        same = work.sample(scan.data, scan.affine, fill=value, order=0) == value
        solid = ndimage.binary_erosion(same, _ONE, border_value=1)
        if solid.mean() > 0.003:
            found |= ndimage.binary_dilation(solid, _ONE, iterations=2)
    return found


def directions(count: int) -> Points:
    """Unit vectors that are evenly spread over the sphere."""
    n = np.arange(count) + 0.5
    polar, turn = np.arccos(1 - 2 * n / count), np.pi * (1 + 5**0.5) * n
    return np.stack([np.cos(turn) * np.sin(polar), np.sin(turn) * np.sin(polar), np.cos(polar)], axis=1)


@dataclass(slots=True)
class Enclosure:
    """What surrounds a point: rays in all directions, and what each of them meets first."""

    center: Points  # voxel coordinates
    closed: float  # share of the rays that end at bone, of those that stay in the image
    unseen: float  # share of the rays that leave the image
    radius: float  # median distance to the bone in mm
    ends: Points  # where bone was met


_RAYS = directions(600)


def enclosure(values: Field, center: Points, step: float, reach: float = 130.0) -> Enclosure:
    """Casts rays from a point until they meet bone, fat, air or the edge of the image."""
    steps = np.arange(0, reach, 0.7 * step) / step
    places = center + steps[None, :, None] * _RAYS[:, None]
    index = np.rint(places).astype(int)
    inside = np.all((index >= 0) & (index < np.array(values.shape)), axis=-1)
    index[~inside] = 0
    found = np.where(inside, values[tuple(np.moveaxis(index, -1, 0))], np.nan)

    def first(hits: Bits) -> npt.NDArray[np.intp]:
        return np.where(hits.any(axis=1), hits.argmax(axis=1), hits.shape[1])

    bone, edge = first(found > BONE), first(np.isnan(found))
    thin = found < -60.0
    lost = first(thin & np.roll(thin, -1, axis=1))  # two samples in a row; one is noise
    hit = (bone < edge) & (bone < lost)
    unseen = (edge < bone) & (edge <= lost)
    ends = places[np.flatnonzero(hit), bone[hit]]
    radius = float(np.median(steps[bone[hit]])) * step if hit.any() else 0.0
    return Enclosure(center, float(hit.sum() / max((~unseen).sum(), 1)), float(unseen.mean()), radius, ends)


def find_skull(values: Field, step: float) -> Enclosure | None:
    """The point from which bone is seen in almost every direction.

    No other part of the body is closed in like that: rays from the chest or the belly pass between
    the ribs, through fat or into the lungs.
    """
    known = np.where(np.isnan(values), AIR, values)
    soft = (known > -20) & (known < 110)
    depth = blur(np.maximum(-signed_distance(soft, step), 0), step, step)
    size = 2 * int(12 / step) + 1
    peaks = np.argwhere((ndimage.maximum_filter(depth, size=size) == depth) & (depth > 18))
    peaks = peaks[np.argsort(-depth[tuple(peaks.T)], kind="stable")][:80]
    best: Enclosure | None = None
    score = 0.0
    for peak in peaks:
        found = enclosure(values, peak.astype(float), step)
        if found.closed < 0.5 or found.unseen > 0.7:
            continue
        for _ in range(4):  # moves to the middle of what it sees
            if len(found.ends) < 60:
                break
            middle = (found.ends.min(axis=0) + found.ends.max(axis=0)) / 2
            again = enclosure(values, 0.5 * (middle + found.center), step)
            if again.closed < found.closed - 0.02:
                break
            found = again
        value = found.closed * (1 - 0.5 * found.unseen) * min(found.radius / 55.0, 1.0)
        if value > score:
            best, score = found, value
    return best


# ------------------------------------------------------------------------------ the head in layers


@dataclass(slots=True)
class Head:
    """The head on a cubic grid of 1 mm, split into the inside of the skull, bone and the rest."""

    scan: Scan
    work: Work
    values: Field
    known: Bits  # where something was measured
    bone: Bits  # everything as dense as bone, with table and head holder
    inside: Bits  # what the inner table encloses, down to the foramen magnum
    fit: Fit
    openings: Bits = field(repr=False)  # border of the inside where bone is missing
    opening_mm2: float = 0.0  # the largest one above the skull base
    turned: float = 0.0  # degrees between the directions that the image names and those of the head
    contrast: bool | None = None  # what the header or the description say about contrast agent

    def template(self) -> tuple[Field, Field, Field]:
        """Position of every voxel on the template."""
        return self.work.coordinates(self.fit.to_template)


def contrast_said(volume: Volume) -> bool | None:
    """What the header or the description of a CT say about contrast agent. None when both are silent."""
    if volume.sequence == "CTA":
        return True
    known = volume.metadata.get("contrast_agent")
    return known if isinstance(known, bool) else mentions_contrast(volume.description)


def with_contrast(volume: Volume) -> bool:
    """Whether the header or the description of a CT say that contrast agent was given."""
    return contrast_said(volume) is True


def base_height(y: Field) -> Field:
    """Where the vault of the template ends and the skull base begins, as z for every y.

    Above the orbits in front, below the squama of the temporal bone at the side, at the inion behind.
    """
    found: Field = np.interp(y, [-120, -70, 5, 40, 90], [-26, -40, -40, -14, -10]).astype(np.float32)
    return found


def above_base(x: Field, y: Field, z: Field) -> Field:
    """Height above the border between vault and base, on the template.

    The petrous bone and the sella rise higher than the side wall but belong to the base.
    """
    side = base_height(y)
    medial = np.clip((64 - np.abs(x)) / 6, 0, 1) * np.clip((y + 78) / 8, 0, 1)
    found: Field = z - (side + medial * np.maximum(-8 - side, 0))
    return found


def _cavity(values: Field, step: float, bone: Bits, known: Bits, center: Points, ends: Points) -> Bits:
    """The space inside the skull.

    It starts where bone is at least 10 mm away and returns to the bone in smaller and smaller
    steps. So it fills the corners but does not run out through the openings of the skull base.
    ``center`` is a point in it, ``ends`` are points on the bone around it.
    """
    low = np.maximum(np.floor(ends.min(axis=0) - 15 / step).astype(int), 0)
    high = np.minimum(np.ceil(ends.max(axis=0) + 15 / step).astype(int), values.shape)
    box = tuple(slice(int(a), int(b)) for a, b in zip(low, high, strict=True))
    result = np.zeros_like(bone)
    values, bone, known, center = values[box], bone[box], known[box], center - low
    smooth = blur(values, 0.8, step)
    soft = (smooth > -10) & (smooth < 150) & ~bone & known
    soft |= fill_holes(soft) & ~bone
    depth = -signed_distance(soft, step)
    places = np.ogrid[: soft.shape[0], : soft.shape[1], : soft.shape[2]]
    middle = sum((axis - c) ** 2 for axis, c in zip(places, center, strict=True)) < (25 / step) ** 2
    found = grow(touching(depth > 10, middle), 10.0, step) & soft
    for reach, further in ((5.0, 6.0), (2.0, 3.0)):
        found = touching(grow(depth > reach, reach, step) & soft & grow(found, further, step), found)
    result[box] = fill_holes(found)
    return result


def analyze(scan: Scan, step: float | None = None) -> Head | None:
    """Finds the head in a CT. None when there is no closed skull."""
    if step is None:  # finer than the voxels brings nothing
        step = float(np.clip(np.prod(scan.spacing) ** (1 / 3), 1.0, 1.5))
    constant = fillers(scan)
    grid = Work.around(scan, scan.box(), 3.0)
    coarse = grid.sample(scan.data, scan.affine, fill=np.nan)
    coarse[blank(scan, grid, constant)] = np.nan
    skull = find_skull(coarse, grid.step)
    if skull is None:
        return None
    center = grid.points(skull.center)
    below, above = np.array([105, 130, 130]), np.array([105, 145, 105])
    work = Work.around(scan, scan.box(center - below, center + above), step)
    values = work.sample(scan.data, scan.affine, fill=AIR)
    known = work.within(scan.affine, scan.dims) & ~blank(scan, work, constant)
    bone = at_least(values > BONE, 2000 / step**3, corners=True)
    inside = _cavity(values, step, bone, known, work.index(center), work.index(grid.points(skull.ends)))
    if inside.sum() * step**3 < 200_000:
        return None
    distance = signed_distance(inside, step)
    unseen = signed_distance(np.pad(~known, 1, constant_values=True), step)[1:-1, 1:-1, 1:-1]
    fit = orientation.match(work, distance, unseen, center)
    head = Head(scan, work, values, known, bone, inside, fit, np.zeros_like(inside))
    head.turned = orientation.turned_by(fit.to_template)
    head.contrast = contrast_said(scan.volume)
    x, y, z = head.template()
    below = below_foramen(y, z)
    rim = inside & (distance > -1.01 * step)
    head.openings = rim & ~grow(bone, 4.0, step) & (unseen > 4) & (below < -8)
    _, sizes = label(head.openings & (above_base(x, y, z) > 8), corners=True)
    head.opening_mm2 = float(sizes.max(initial=0)) * step**2
    head.inside = inside & (below < 0)
    return head


# ------------------------------------------------------------------------------------ the layers


Part = tuple[Box, Bits]
Rule = Callable[..., Bits]


class Layers:
    """The structures of a head CT.

    Bone is decided first, from the gray values of the scan itself. Everything else is what lies
    outside of it, or inside. So two structures never share a voxel, whichever of them are made.
    """

    def __init__(self, head: Head) -> None:
        self.head = head
        self.work, self.step = head.work, head.work.step
        self.position = head.template()

    # Maps on the working grid that several structures need

    @cached_property
    def inner(self) -> Field:
        """Distance to the inside of the skull, negative in it."""
        return signed_distance(self.head.inside, self.step)

    @cached_property
    def body(self) -> Bits:
        """The patient without table and head holder, which touch the skin at most along thin strips."""
        head = self.head
        tissue = (head.values > -300) & head.known
        thick = touching(open_up(tissue, 3.0, self.step), head.inside)
        return fill_holes(tissue & grow(thick, 3.0, self.step))

    @cached_property
    def spine(self) -> Bits:
        """The part of the bone below the foramen magnum that belongs to the cervical spine."""
        x, y, z = self.position
        below, side = below_foramen(y, z), np.abs(x)
        # The occipital condyles reach further down than the rim of the foramen
        condyles = (side > 11) & (side < 34) & (y > -58) & (y < -18)
        under = self.head.bone & self.body
        under &= (below > np.where(condyles, 8.0, 2.5)) & ~((side > 44) & (below < 45))
        return touching(under, (side < 32) & (y > -100) & (y < -15))

    @cached_property
    def dense(self) -> Bits:
        """Everything in the head that is as dense as bone and hangs together with the skull."""
        bone = self.head.bone & self.body & ~self.spine
        # Calcifications and vessels in the brain have no connection to the skull
        return bone & ~((self.inner < -3) & ~touching(bone & (self.inner < 0), bone & (self.inner >= 0)))

    @cached_property
    def reaching(self) -> Bits:
        """Dense parts that reach from the skull more than 3 mm into its inside.

        Vessels filled with contrast agent do, and so do a catheter and thin bone such as the tip of a
        clinoid process. Density alone does not tell them apart. Only what is as dense as compact bone,
        or lies right next to it, is certainly bone.
        """
        found = np.zeros_like(self.head.inside)
        box = bounding_box(self.head.inside, margin=int(np.ceil(6 / self.step)))
        if box is None:
            return found
        # Closed over everything thinner than 8 mm, the inside ends at the wall and not around a vessel
        closed = fill_holes(close_gaps(self.head.inside[box], 4.0, self.step))
        thin = ndimage.maximum_filter(self.head.values[box], size=3) < COMPACT
        found[box] = self.dense[box] & (signed_distance(closed, self.step) < -3) & thin
        return found

    @cached_property
    def vessels(self) -> Bits:
        """What was as dense as bone and is left out, because the series was made with contrast agent."""
        return self.reaching if self.head.contrast else np.zeros_like(self.head.inside)

    @cached_property
    def bone(self) -> Bits:
        """Bone of the head."""
        bone = self.dense & ~self.vessels
        x, y, z = self.position
        away = (below_foramen(y, z) < -3) | (np.abs(x) > 40) | (y > -15)  # not a rest of the first vertebra
        return at_least(touching(bone, away, corners=True), 500 / self.step**3, corners=True)

    @cached_property
    def solid(self) -> Bits:
        """Bone with the marrow between its tables, which may be no denser than soft tissue."""
        # A skull without an opening encloses the brain as well, and the vessels that were left out
        outside = ~(self.head.inside | self.vessels)
        gaps = close_gaps(self.bone, 2.0, self.step) & outside
        return self.bone | (fill_holes(self.bone | gaps) & outside & (self.head.values > -120))

    @cached_property
    def _bone_fields(self) -> list[Field]:
        """The border of bone lies halfway between its density and that of the tissue beside it.

        Thin bone does not reach its full density in a voxel, so what counts there is half of what
        it does reach.
        """
        dense = np.where(self.bone, self.head.values, 0)
        peak = ndimage.maximum_filter(dense, size=2 * round(2.5 / self.step) + 1)
        border = np.clip((peak + 40.0) / 2, 130.0, 300.0).astype(np.float32)
        return [near_border(self.bone, self.step), near_border(self.solid, self.step), border]

    def cut(self, near: Bits, fields: Sequence[Field], rule: Rule) -> Part | None:
        """Decides at the voxels of the scan. The rule gets gray values, bone, and the fields."""

        def decide(gray: npt.NDArray[Any], *values: Field) -> Bits:
            close, solid, border = values[:3]
            bone = ((close < 1.2) & (gray > border)) | ((solid < -1.2) & (gray > -120))
            return rule(gray, bone, *values[3:])

        return refine(self.work, self.head.scan, near, [*self._bone_fields, *fields], decide)

    # Structures

    @cached_property
    def _base(self) -> Field:
        """Positive in the skull base: under the brain, and below the vault of the template."""
        found: Field = np.minimum(-above_base(*self.position), 24.0 - self.inner)
        return found

    def skull(self, *, without_base: bool = False) -> Part | None:
        near = self._bone_fields[0] < 2
        if not without_base:
            return self.cut(near, [], lambda gray, bone: bone)
        return self.cut(near, [self._base], lambda gray, bone, base: bone & (base <= 0))

    def skull_base(self) -> Part | None:
        near = (self._bone_fields[0] < 2) & (self._base > -2)
        return self.cut(near, [self._base], lambda gray, bone, base: bone & (base > 0))

    @cached_property
    def skin_depth(self) -> Field:
        """Distance from the skin inward. Where the image was cut off there is no skin."""
        scanned = self.work.within(self.head.scan.affine, self.head.scan.dims)
        air = scanned & self.head.known & ~self.body
        beside = grow(self.body, 1.0, self.step) & ~self.body & scanned
        if (air & beside).sum() < 0.3 * beside.sum():  # an image without noise, or clipped air
            air = scanned & ~self.body
        return depth_under(air, self.step)

    @cached_property
    def _outer(self) -> Bits:
        """Soft tissue from the skin to the skull; where no skull follows, the outer 8 mm."""
        height = np.clip(above_base(*self.position) / 10, 0, 1)
        opening = grow(self.head.openings, 12.0, self.step)
        depth = np.where(opening, 5.0, 8.0 + 24.0 * height)
        return self.body & ~self.solid & (self.inner > 2) & (self.skin_depth < depth)

    @cached_property
    def fat(self) -> Bits:
        """Fat under the skin."""
        smooth = blur(self.head.values, 0.7, self.step)
        found = self._outer & (smooth < -25) & (smooth > -190) & (self.skin_depth > 1.2)
        return at_least(found, 1000 / self.step**3)

    def covered(self) -> float:
        """Share of the vault that has skin above it in the image."""
        over = grow(self.solid, 1.5, self.step) & ~self.solid & (self.inner > 3)
        over &= (above_base(*self.position) > 10) & self.work.within(
            self.head.scan.affine, self.head.scan.dims
        )
        return float((over & self._outer).sum() / max(over.sum(), 1))

    def scalp(self, without: Sequence[Bits] = ()) -> Part | None:
        region = self._outer.copy()
        for other in without:
            region &= ~other
        others = [near_border(other, self.step) for other in without]
        return self.cut(
            region,
            [near_border(region, self.step), self.inner, *others],
            lambda gray, bone, near, inner, *others: (
                (near < 0.7) & (inner > 1.5) & ~bone & (gray > -300) & np.all([o > 0 for o in others], axis=0)
            ),
        )

    def subcutaneous_tissue(self) -> Part | None:
        return self._region(self.fat)

    @cached_property
    def temporalis(self) -> Bits:
        """Muscle on the side of the skull above the zygomatic arch, under skin and fat.

        Thin remains of a muscle cannot be told apart from the fascia, so small pieces are left out.
        """
        x, y, z = self.position
        fossa = (y > -55) & (y < 52) & (z > -42) & (z < 50) & (np.abs(x) > 46 + 0.35 * np.clip(y - 32, 0, 20))
        smooth = blur(self.head.values, 0.7, self.step)
        muscle = self.body & ~self.solid & fossa & (self.inner > 1.5) & (self.skin_depth > 2.5)
        muscle = open_up(muscle & (smooth > 10) & (smooth < 130), 1.5, self.step)
        found = np.zeros_like(muscle)
        for side in (x < 0, x > 0):
            found |= at_least(
                largest(muscle & side), 10_000 / self.step**3
            )  # thin remains are not told apart
        return found

    def temporalis_muscle(self) -> Part | None:
        return self._region(self.temporalis)

    @cached_property
    def gray(self) -> tuple[float, float]:
        """Typical density of the fluid in the ventricles and of the brain."""
        smooth = blur(self.head.values, 1.2, self.step)
        deep = smooth[(self.inner < -8) & (self.head.values < 100)]
        counts, edges = np.histogram(deep, bins=np.arange(-20.0, 81.0))
        brain = float(edges[ndimage.gaussian_filter1d(counts.astype(float), 1.5).argmax()]) + 0.5
        inside = smooth[lay_over(distance_to(VENTRICLES), self.work, self.head.fit.to_template) < 0]
        # Narrow ventricles never reach the density of pure fluid, which is 12 HU at most
        return min(float(np.percentile(inside, 5)), 12.0), brain

    @cached_property
    def fluid(self) -> Bits:
        """The ventricles: fluid at the place of the ventricles of the template and connected to it."""
        water, brain = self.gray
        to_template = self.head.fit.to_template
        near = lay_over(distance_to(VENTRICLES), self.work, to_template)
        cisterns = lay_over(distance_to_cisterns(), self.work, to_template)
        smooth = blur(self.head.values, 1.2, self.step)
        reach = np.where(self.position[2] > -15, 14.0, 4.0)  # the fourth ventricle lies next to cisterns
        found = (smooth < (water + brain) / 2) & (near < reach) & (near < cisterns) & (self.inner < -6)
        found = touching(found, (near < 1) & (smooth < water + 0.4 * (brain - water)))
        # Calcified choroid plexus lies in the ventricles
        found |= close_gaps(found, 4.0, self.step) & (self.head.values > 55) & (near < 3)
        return at_least(found, 150 / self.step**3)

    def ventricles(self) -> Part | None:
        return self._region(self.fluid)

    @cached_property
    def tissue(self) -> Bits:
        """The brain without the fluid around it, and without falx, tentorium and large vessels."""
        water, brain = self.gray
        smooth = blur(self.head.values, 1.0, self.step)
        found = (smooth > water + 0.4 * (brain - water)) & (smooth < brain + 32)
        found &= (self.inner < -1) & ~self.fluid
        found = largest(open_up(found, 1.0, self.step))
        holes = fill_holes(found) & ~found
        return found | (holes & ~self.fluid & ~touching(holes, self.fluid))

    def brain(self) -> Part | None:
        return self._region(self.tissue)

    def dura(self) -> Part | None:
        """A layer of one millimeter on the inner table."""
        _, y, z = self.position
        lined = grow(self.solid, 2.0, self.step) & (below_foramen(y, z) < -2)
        near = np.abs(self.inner) < 2
        return self.cut(
            near & lined,
            [self.inner, lined.astype(np.float32)],
            lambda gray, bone, inner, lined: (inner < 0.5) & (inner >= -1) & ~bone & (lined > 0.5),
        )

    def _region(self, region: Bits) -> Part | None:
        field = near_border(region, self.step)
        return self.cut(region, [field], lambda gray, bone, near: (near < 0) & ~bone)

    # What the result is worth

    def lined(self) -> float:
        """Share of the inner surface of the skull where bone was seen."""
        rim = self.head.inside & (self.inner > -1.01 * self.step)
        _, y, z = self.position
        rim &= (below_foramen(y, z) < -8) & self.head.known
        return 1.0 - float((rim & self.head.openings).sum() / max(rim.sum(), 1))

    def separation(self) -> float:
        """Share of the voxels that noise leaves on the right side between fluid and brain."""
        water, brain = self.gray
        smooth = blur(self.head.values, 1.0, self.step)
        core = shrink(self.tissue, 4.0, self.step)
        spread = (
            1.4826 * float(np.median(np.abs(smooth[core] - np.median(smooth[core])))) if core.any() else 99
        )
        return float(ndtr((brain - water) / 2 / max(spread, 0.1)))


BONE_ALGORITHM = Algorithm("Bone from Hounsfield units", "classical")
SOFT_ALGORITHM = Algorithm("Soft tissue between skin and skull", "classical")
INSIDE_ALGORITHM = Algorithm("Contents of the skull from Hounsfield units", "classical")
LAYER_ALGORITHM = Algorithm("Layer on the inner table", "classical")

STRUCTURES = (
    "skull",
    "skull_base",
    "scalp",
    "subcutaneous_tissue",
    "temporalis_muscle",
    "brain",
    "ventricles",
    "dura",
)
OPEN_MM2 = 500.0  # a burr hole has 150 mm², a small bone flap 1000 mm²
TURNED = 45.0  # degrees; beyond half a quarter turn, other names for the directions would fit the head better
NO_SKULL = (
    "No closed skull was found in this CT. The image must show a large part of the inside of the skull, "
    "surrounded by bone."
)
# The skull base is marked as estimated for this border. The rest of the skull shares it and must say so
VAULT_ENDS = (
    "The bone was found in this patient. Where this part ends and the skull base begins was taken from an "
    "average head."
)
WITH_CONTRAST = "This series was made with contrast agent, which makes vessels as dense as bone."
LEFT_OUT = (
    "Dense parts that reach more than 3 mm into the inside of the skull were left out as vessels (about "
    "{} mL) where they could be told apart from bone. Thin bone there may be missing too, such as the tip of "
    "a clinoid process."
)
NOT_TOLD_APART = (
    "Vessels that run in the bone or along it cannot be told apart from it and are part of this mask: the "
    "carotid arteries below the skull, in its base and beside the sella, arteries in front of the brainstem, "
    "and venous sinuses on the inner table. Compare the mask with the images before you use it."
)
# What is said when neither the header nor the description tell about contrast agent. Most such images were
# made without it, but a venous sinus that is filled with it looks like a thicker inner table
CONTRAST_UNKNOWN = (
    "It is not known whether this series was made with contrast agent. If it was, venous sinuses and "
    "arteries next to the bone are part of this mask: set its sequence to CT angiography and segment again."
)
MAY_BE_VESSELS = (
    "Dense parts reach from the bone into the inside of the skull (about {} mL) and are part of this mask. "
    "They may be vessels with contrast agent, a catheter or thin bone. If this series was made with contrast "
    "agent, venous sinuses and arteries next to the bone are part of this mask too: set its sequence to CT "
    "angiography and segment again."
)
NOTABLE_ML = 1.0  # tips of thin bone alone stay below this
LINED = "Share of the inner surface of the skull where the image shows bone"


def segment_head(scan: Scan, collector: Collector, progress: Progress) -> None:
    """Fills in what was asked for of :data:`STRUCTURES`."""
    asked = collector.open(*STRUCTURES)
    if not asked:
        return
    progress.report(0.02, "Looking for the skull")
    head = analyze(scan)
    if head is None:
        for key in asked:
            collector.skip(key, NO_SKULL)
        return
    layers = Layers(head)
    thick = float(scan.spacing.max())
    notes = _notes(head, thick)
    params: dict[str, Any] = {
        "working_grid_mm": round(head.work.step, 2),
        "distance_to_template_mm": round(head.fit.error, 2),
    }
    if head.turned > TURNED:
        params["head_turned_deg"] = round(head.turned)
    is_open = head.opening_mm2 > OPEN_MM2
    missing = f"A part of the skull is missing (about {head.opening_mm2 / 100:.0f} cm²)"

    progress.report(0.3, "Separating bone")
    plain = head.contrast is False
    seen = (layers.lined(), f"{LINED}." if plain else f"{LINED}, or a vessel as dense as bone.")
    base_too = "skull_base" in asked
    doubts, left_out = _vessels(layers) if base_too or "skull" in asked else ([], {})
    # Where vessels are as dense as bone, the method has no measure of how much of the mask is bone
    bone_seen = None if doubts else seen
    if not doubts and head.contrast is None:
        doubts = [CONTRAST_UNKNOWN]
    if "skull" in asked:
        collector.add(
            "skull",
            layers.skull(without_base=base_too),
            BONE_ALGORITHM.describe(border_hu=[130, 300], **left_out, **params),
            name="Skull without its base" if base_too else None,
            confidence=bone_seen,
            limitations=[
                *doubts,
                *([VAULT_ENDS] if base_too else []),
                "The jaw is included as far as the image shows it.",
                "The cervical spine was cut off along a plane taken from an average head. A part of the "
                "first vertebra may remain.",
                "Very thin bone may have holes: roof of the orbits, cribriform plate, walls of the sinuses.",
                "Dental metal causes streaks that look like bone.",
                *([f"{missing}. The mask shows the gap as it is."] if is_open else []),
                *notes,
            ],
        )
    if base_too:
        collector.add(
            "skull_base",
            layers.skull_base(),
            BONE_ALGORITHM.describe(border_hu=[130, 300], **left_out, **params),
            method="estimated",
            confidence=bone_seen,
            limitations=[
                *doubts,
                "The bone was found in this patient. Where the base ends and the vault begins was taken "
                "from an average head.",
                "A skull that is made on its own contains this part too.",
                "Very thin bone may have holes: roof of the orbits, cribriform plate, walls of the sinuses.",
                *notes,
            ],
        )

    progress.report(0.5, "Separating soft tissue")
    parts: list[Bits] = []
    if "temporalis_muscle" in asked:
        parts.append(layers.temporalis)
        x = layers.position[0]
        sides = [
            name for name, side in (("left", x < 0), ("right", x > 0)) if (layers.temporalis & side).any()
        ]
        collector.add(
            "temporalis_muscle",
            layers.temporalis_muscle(),
            SOFT_ALGORITHM.describe(range_hu=[10, 130], **params),
            name="Temporalis muscles" if len(sides) == 2 else f"Temporalis muscle, {''.join(sides)}",
            limitations=[
                "Only the part above the zygomatic arch.",
                "The fascia is included. Where the muscle is thin or streaked with fat, parts are missing.",
                *([f"Only the muscle on the {sides[0]} could be told apart."] if len(sides) == 1 else []),
                *notes,
            ],
            otherwise="The muscle is too thin to be told apart from the tissue around it. Draw it by hand.",
        )
    if "subcutaneous_tissue" in asked:
        parts.append(layers.fat)
        collector.add(
            "subcutaneous_tissue",
            layers.subcutaneous_tissue(),
            SOFT_ALGORITHM.describe(range_hu=[-190, -25], **params),
            limitations=["Only the fat. Below the level of the skull the outer 8 mm were searched.", *notes],
            otherwise="The layer of fat is too thin for the voxels of this image.",
        )
    if "scalp" in asked:
        collector.add(
            "scalp",
            layers.scalp(parts),
            SOFT_ALGORITHM.describe(
                depth_beside_skull_mm=8, without=[k for k in asked if k in _SOFT], **params
            ),
            confidence=(
                layers.covered(),
                "Share of the outside of the skull where the image shows the skin above it.",
            ),
            limitations=[
                "Contains skin, fat and muscle down to the bone"
                + (", except what was made as a structure of its own." if parts else "."),
                "On face and neck only the outer 8 mm.",
                *(["Over the gap in the skull only the outer 5 mm."] if is_open else []),
                "Pads or bandages that touch the skin may be included in places.",
                *notes,
            ],
        )
    if not collector.open("brain", "ventricles", "dura"):
        return

    progress.report(0.7, "Separating brain and fluid")
    water, brain = layers.gray
    sure = (
        layers.separation(),
        f"Expected share of correct voxels between fluid ({water:.0f} HU) and brain ({brain:.0f} HU) "
        "at the noise of this image.",
    )
    if is_open:
        reason = f"{missing}, so the image does not show where the brain ends there. Draw it by hand."
        collector.skip("brain", reason)
        collector.skip("dura", reason)
    if collector.open("ventricles"):
        if brain - water < 12 or sure[0] < 0.9:
            collector.skip("ventricles", "Fluid and brain differ too little in this CT to separate them.")
        else:
            collector.add(
                "ventricles",
                layers.ventricles(),
                INSIDE_ALGORITHM.describe(border_hu=round((water + brain) / 2, 1), **params),
                confidence=sure,
                minimum_ml=2.0,
                limitations=[
                    "Fluid next to the place where an average head has its ventricles. Shifted or very "
                    "large ventricles may be incomplete.",
                    "Narrow parts are missing, above all the temporal horns and the aqueduct.",
                    *notes,
                ],
                otherwise="The ventricles are too narrow for the voxels of this image. Draw them by hand.",
            )
    if collector.open("brain"):
        collector.add(
            "brain",
            layers.brain(),
            INSIDE_ALGORITHM.describe(from_hu=round(water + 0.4 * (brain - water), 1), **params),
            name="Brain with cerebellum and brainstem",
            confidence=sure,
            limitations=[
                "Cerebellum and brainstem are included, down to the foramen magnum.",
                "Fluid was left out where it can be seen. Narrow sulci are filled.",
                "Blood, tumor and edema count as brain.",
                *notes,
            ],
        )
    if collector.open("dura"):
        if (coarse := too_thick_for_dura(thick)) is not None:
            collector.skip("dura", coarse)
        else:
            collector.add(
                "dura",
                layers.dura(),
                LAYER_ALGORITHM.describe(thickness_mm=1.0, **params),
                method="estimated",
                confidence=seen,
                limitations=[
                    "CT does not show the dura. This is a layer of 1 mm on the inside of the skull, "
                    "where the dura normally lies.",
                    "Falx and tentorium are missing.",
                    "Does not show where the dura is detached, thickened or opened.",
                    *notes,
                ],
            )


_SOFT = ("temporalis_muscle", "subcutaneous_tissue")


def _vessels(layers: Layers) -> tuple[list[str], dict[str, Any]]:
    """What a mask of bone must say when vessels with contrast agent may be part of it, and what was
    left out of it as a vessel. Nothing when the image gives no reason."""
    volume = float(layers.reaching.sum()) * layers.step**3 / 1000
    amount = f"{volume:.1f}" if volume < 10 else f"{volume:.0f}"
    if layers.head.contrast:
        said = WITH_CONTRAST + (f" {LEFT_OUT.format(amount)}" if volume >= 0.1 else "")
        return [said, NOT_TOLD_APART], {"left_out_as_vessels_ml": round(volume, 1)}
    return ([MAY_BE_VESSELS.format(amount)] if volume >= NOTABLE_ML else []), {}


DURA_SLICES_MM = 2.0


def too_thick_for_dura(spacing_mm: float) -> str | None:
    """Why the dura cannot be drawn on slices this far apart, or None. Known before anything is computed."""
    if spacing_mm < DURA_SLICES_MM + 5e-3:  # what reads like the limit with two decimals is no more than that
        return None
    thick = f"{spacing_mm:.1f}"
    if float(thick) == DURA_SLICES_MM:
        thick = f"{spacing_mm:.2f}"
    return f"Slices of {thick} mm are too thick for a layer of one millimeter."


def _notes(head: Head, thick: float) -> list[str]:
    notes = []
    if head.turned > TURNED:
        notes.append(
            f"In this image the head lies turned by about {5 * round(head.turned / 5)} degrees against the "
            "directions that the image names. Where its parts lie was taken from the shape of the skull. "
            "Check left and right, front and back."
        )
    edge = head.inside & ~ndimage.binary_erosion(head.known, border_value=0)
    if edge.sum() * head.work.step**2 > 300:
        notes.append("The image does not cover the whole head. The mask ends where the image ends.")
    if thick > 3.0:
        notes.append(f"Slices of {thick:.1f} mm: the surface has steps and fine detail is missing.")
    return notes
