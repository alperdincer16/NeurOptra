"""Vessels on scans that show them bright.

- Arteries on an MR angiogram, where blood that flows fast is bright and everything else is gray.
- Arteries and veins together on a CT with contrast agent. Both are denser than the brain, but bone is denser
  still.
- The large venous sinuses on a T1 image with contrast agent. Fat, many tumors and the lining of the nose are
  bright there as well, so only what lies along the usual course of the sinuses counts.

How vessels are told from the tissue around them is described in :mod:`neuroptra.segmentation.tubes`. A scan
that does not show vessels ends with a reason instead of a mask. What was measured decides that, and not only
the label of the scan. There is no method for MR venograms, because none was at hand to check it with.
"""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass, replace
from functools import lru_cache
from itertools import pairwise

import numpy as np
import numpy.typing as npt
from scipy import ndimage
from scipy.spatial import cKDTree

from neuroptra.imaging.geometry import apply_affine, bounding_box
from neuroptra.imaging.types import Progress
from neuroptra.segmentation import ct, mr
from neuroptra.segmentation.atlas import cavity_shape
from neuroptra.segmentation.collect import Algorithm, Collector
from neuroptra.segmentation.fields import (
    Bits,
    Box,
    Field,
    Points,
    Scan,
    Work,
    _corners,
    blur,
    close_gaps,
    depth_under,
    fill_holes,
    grow,
    label,
    near_border,
    open_up,
    refine,
    signed_distance,
)
from neuroptra.segmentation.tubes import (
    Image,
    Map,
    Pieces,
    Rules,
    Values,
    Vessels,
    blocks,
    by_shape,
    connect,
    stand_out,
)

COARSE = 3.0  # mm; the grid on which the head is found in an angiogram
MOST_VOXELS = 36e6  # of a fine grid; a whole head gets larger voxels than a slab

# The thickest slices that are worth trying, and those above which the mask comes with a warning, in mm.
# MR angiograms: slices of 2 mm showed 82 to 90% of the arteries that thin ones had shown in four public
# scans, 3 mm only 65 to 78%. CT with contrast agent, one scan: 91% with 0.9 mm, 79% with 1.5, 63% with 2.1.
THICKEST, THICK = 2.0, 1.2
CT_THICKEST, CT_THICK = 1.5, 1.0
THIN = 2.0  # for sinuses on a T1 image; in thicker slices they run into the tissue around them

# The unit of contrast is the brightness of tissue in MR and 100 HU in CT
MR = Rules(reach=(5.0, 5.0, 3.0), brightest_tissue=1.8, least_spread=0.06, contrast=(0.35, 0.2, 0.1))
CT = Rules(reach=(8.0, 8.0, 8.0), brightest_tissue=0.6, least_spread=0.05, contrast=(0.2, 0.12, 0.08))
SINUS = replace(MR, reach=(6.0, 6.0, 6.0), length=20.0)

Part = tuple[Box, Bits]


# -------------------------------------------------------------------------------------- the grids


def _fine(scan: Scan, coarse: Work, zone: Bits, steps: tuple[float, float]) -> Work:
    """A cubic grid over a zone of a coarser one, about as fine as the voxels of the scan."""
    box = bounding_box(zone, margin=1)
    assert box is not None
    ends = _corners([2, 2, 2]) * [p.stop - p.start - 1 for p in box] + [p.start for p in box]
    part = scan.covering(coarse.points(ends))
    size = float(np.prod([(p.stop - p.start) * s for p, s in zip(part, scan.spacing, strict=True)]))
    step = float(np.clip(np.prod(scan.spacing) ** (1 / 3), *steps))
    return Work.around(scan, part, max(step, (size / MOST_VOXELS) ** (1 / 3)))


def _head(values: Field, seen: Bits) -> Bits:
    """The head on the coarse grid, up to the skin also where the coils show it dark."""
    # Wide vessels are so bright that tissue would count as air beside them
    plain = np.minimum(values, np.percentile(values, 97))
    found = _without_cavities(mr.outline(plain, COARSE)) & seen
    if not found.any():
        return found
    # The skull is dark and the scalp is thin, so the outline may have ended under the skull
    rim = grow(found, 15.0, COARSE) & (blur(plain, 1.5, COARSE) > 0.3 * np.median(plain[found]))
    return _without_cavities(fill_holes(close_gaps(found | rim, 9.0, COARSE))) & seen


def _without_cavities(head: Bits) -> Bits:
    """Fills cavities that open to the lower or upper end of a slab, like the nose behind a face."""
    found = head.copy()
    for axis in (0, 1):
        for plane in np.moveaxis(found, axis, 0):
            ends = np.pad(plane, ((0, 0), (1, 1)), constant_values=True)
            plane |= ndimage.binary_fill_holes(ends)[:, 1:-1]
    return found


def _brightness_of_tissue(values: Field, head: Bits, step: float) -> Field:
    """How bright the tissue is within some centimeters of every place.

    Air, vessels and fat are left out in rounds: what differs much from the rest does not count.
    """
    usual = max(float(np.median(values[head])), 1e-6)
    found = np.full(values.shape, usual, np.float32)
    for low, high in ((0.25, 4.0), (0.4, 2.5), (0.5, 2.0), (0.5, 1.7), (0.5, 1.7)):
        counted = head & (values > low * found) & (values < high * found)
        share = blur(counted, 20.0, step)
        level = blur(np.where(counted, values, 0), 20.0, step) / np.maximum(share, 1e-3)
        found = np.where(share > 1e-3, level, usual).astype(np.float32)
    return np.maximum(found, np.float32(1e-3 * usual))


def _angiogram(scan: Scan) -> Image | None:
    """The head in an MR angiogram on a fine grid. None when there is no head."""
    coarse = Work.around(scan, scan.box(), COARSE)
    values = np.maximum(coarse.sample(scan.data, scan.affine, fill=0.0), 0)
    seen = coarse.within(scan.affine, scan.dims)
    head = _head(values, seen)
    if head.sum() * COARSE**3 < 200_000:  # less than 0.2 liters
        return None
    coarsest = max(0.5, 0.75 * float(np.prod(scan.spacing)) ** (1 / 3))
    work, noise = _fine(scan, coarse, head, (0.4, coarsest)), 0.45
    around = blocks(work)

    def carry(field: Field, fill: float) -> Map:
        return Map(around.sample(field, coarse.affine, fill=fill), work.dims)

    # Where the scan ends there is no skin: arteries of the skull base reach the end of a slab
    depth = carry(np.minimum(depth_under(~head & seen, COARSE), 200.0), 0.0)
    inside = carry(head.astype(np.float32), 0.0)
    unit = carry(_brightness_of_tissue(values, head, COARSE), float(np.median(values[head])))
    smooth = blur(work.sample(scan.data, scan.affine, fill=0.0), noise, work.step)
    image = Image(work, smooth, noise, np.zeros(work.dims, dtype=bool), unit, depth)
    for slab in image.slabs():
        planes = slab.start, slab.stop
        image.usable[slab] = (inside.planes(*planes) > 0.5) & (depth.planes(*planes) > 1.5)
    return image


# -------------------------------------------------------------------------------------- MR angiogram

SKIN = 13.0  # mm; vessels that mostly run closer to the skin belong to the scalp
NEAR_SKULL = 25.0  # mm under the skin; the large sinuses run in this layer, the large arteries below it


def _bright_vessels(image: Image) -> Vessels | None:
    """The vessels of an angiogram, without fat, the lining of the nose and the vessels of the scalp."""
    pieces = stand_out(image, MR)
    found = None if pieces is None else connect(pieces, MR, *by_shape(pieces, MR))
    if pieces is None or found is None or not found.contrast:
        return None
    # A vessel that is wider than a few voxels shows the full brightness of the blood. What is as wide and
    # much darker is fat, marrow or a vein with slow flow.
    dim = (pieces.contrast < 0.65 * found.contrast) & (pieces.clear < 8)
    found.keep(found.share(dim & (found.radius > 1.1))[found.part] <= 0.5)
    found.keep(~_dark_and_alone(found, dim & (pieces.contrast < 0.4 * found.contrast)))
    found.keep(found.share(pieces.depth < SKIN)[found.part] <= 0.5)
    return found if found.member.any() else None


def _dark_and_alone(found: Vessels, dark: Bits, least: float = 50.0) -> Bits:
    """Wide dark pieces that hang on no bright artery, and the dark ones that touch them.

    An aneurysm in which blood flows slowly is dark as well, but it hangs on a bright artery and stays.
    """
    pieces, passes, bright = found.pieces, found.passes, 0.5 * found.contrast
    wide = found.member & dark & (found.radius > 1.0)
    group, count = passes.parts(wide), len(pieces)
    beside = np.zeros(count, np.float32)
    np.maximum.at(beside, group[wide], passes.brightest_beside(pieces.contrast, found.member)[wide])
    volume = np.bincount(group, found.size * wide, minlength=count) * pieces.image.work.step**3
    alone = wide & (beside[group] < bright) & (volume[group] > least)
    alone |= dark & (passes.brightest_beside(alone.astype(np.float32), alone) > 0)
    # Where nothing of a part is as bright as blood, the rest of it is no artery either
    best = np.zeros(count, np.float32)
    np.maximum.at(best, found.part[found.member], pieces.contrast[found.member])
    return alone | ((found.share(alone) > 0) & (best < bright))[found.part]


def _brightest_in(found: Vessels) -> float:
    """Share of the brightest tissue of the head that lies in the vessels.

    On an angiogram nothing is as bright as blood. On other images fat or fluid is.
    """
    image, step = found.pieces.image, found.pieces.image.work.step
    near = grow(found.level() > 1, 2 * step, step)
    bright = inside = 0
    for slab in image.slabs():
        planes = slab.start, slab.stop
        limit = (1 + 0.7 * found.contrast) * image.unit.planes(*planes)
        brightest = image.usable[slab] & (image.smooth[slab] > limit)
        bright += int(brightest.sum())
        inside += int((brightest & near[slab]).sum())
    return inside / max(bright, 1)


def _along_the_skull(found: Vessels) -> float:
    """Share of the wide bright vessels that runs close to the skull, as venous sinuses do."""
    wide = found.member & (found.radius > 1.4)
    wide &= found.pieces.contrast > 0.5 * found.contrast
    size = found.size * wide
    return float(size[found.pieces.depth < NEAR_SKULL].sum() / max(size.sum(), 1))


def _cut(scan: Scan, work: Work, level: Field) -> Part | None:
    """Decides at the voxels of the scan, where a level of 1 is the border."""
    return refine(work, scan, level > 0, [level], lambda gray, level: level > 1)


# ------------------------------------------------------------------- venous sinuses by their course

# The large sinuses on the average head, in mm to the right, forward and up. The first two lie in the
# midplane: the superior sagittal sinus from front to back, and the straight sinus.
_MIDDLE = (
    (
        (0, 72, 10),
        (0, 66, 30),
        (0, 50, 53),
        (0, 25, 71),
        (0, 0, 79),
        (0, -30, 82),
        (0, -60, 71),
        (0, -80, 50),
    ),
    ((0, -80, 50), (0, -93, 25), (0, -98, 0), (0, -97, -17)),
    ((0, -42, 2), (0, -60, -4), (0, -80, -12), (0, -97, -17)),
)
# The transverse sinus and the sigmoid sinus of the right side. The left side mirrors them.
_SIDE = (
    ((0, -97, -17), (20, -93, -20), (40, -83, -20), (55, -64, -19), (58, -48, -20)),
    ((58, -48, -20), (55, -42, -32), (45, -42, -48), (34, -43, -56)),
)
# How far, in mm, a sinus may lie from its place on the average head, and outside of the average skull. On the
# sides muscle and the carotid canal lie close behind the skull, in the midplane there is only bone.
MIDDLE_NEAR, MIDDLE_OUTSIDE = 12.0, 8.0
SIDE_NEAR, SIDE_OUTSIDE = 15.0, 5.5
MIDDLE_AWAY = 6.0  # mm; how far a sinus of the midplane reaches to the side
WIDEST = 6.0  # mm, half the width of the widest sinus; what is wider is a tumor or a pool of fluid
FOUND = 8.0  # mm; closer than this to its place on the average head, a sinus counts as found there
FOLLOWS = 20.0  # mm of the course; parts of sinuses ran along 30 mm and more, a piece of an artery along 8


@dataclass(frozen=True, slots=True)
class Course:
    """Places along the sinuses of the average head, 2 mm apart."""

    places: Points
    middle: Bits  # those in the midplane
    near: Bits  # (places, places), whether two of them are close to each other


@lru_cache(maxsize=1)
def course() -> Course:
    left = tuple(tuple((-x, y, z) for x, y, z in line) for line in _SIDE)
    found, middle = [], []
    for line in (*_MIDDLE, *_SIDE, *left):
        ends = np.array(line, dtype=np.float64)
        for a, b in pairwise(ends):
            count = max(int(np.linalg.norm(b - a) / 2), 1)
            found.append(a + (b - a) * np.arange(count)[:, None] / count)
            middle += [line in _MIDDLE] * count
    places = np.concatenate(found)
    near = np.linalg.norm(places[:, None] - places[None], axis=2) < 35
    return Course(places, np.array(middle), near)


Locate = Callable[[Points], Points]  # from a patient to the average head, RAS in mm


def _midplane(places: Points, weight: Values) -> Callable[[Points], npt.NDArray[np.float64]]:
    """Where the midplane of a patient lies on the average head, as x for every y and z.

    Fitted to the bright pieces near it by the sum of the distances, not of their squares. So a tumor on
    one side of the falx does not pull it over.
    """

    def terms(places: Points) -> Points:
        return np.stack([np.ones(len(places)), places[:, 1] / 50, places[:, 2] / 50], axis=1)

    design, counted, found = terms(places), weight.astype(np.float64), np.zeros(3)
    for _ in range(25):
        square = design.T @ (design * counted[:, None]) + np.diag([1e-6, 0.02, 0.02]) * (counted.sum() + 1e-6)
        found = np.linalg.solve(square, design.T @ (counted * places[:, 0]))
        counted = weight / np.maximum(np.abs(places[:, 0] - design @ found), 0.7)
    return lambda places: np.asarray(terms(places) @ found)


def _usual_along(at: npt.NDArray[np.intp], contrast: Values, chosen: Bits) -> npt.NDArray[np.float64]:
    """How bright the sinuses are near every place of their course: the usual value of the brightest
    pieces. It changes along the way, since the agent does not reach all of them at the same time."""
    line = course()
    best = np.zeros(len(line.places))
    np.maximum.at(best, at[chosen], contrast[chosen])
    known = best > 0
    return np.array([np.median(best[near & known]) if (near & known).any() else np.inf for near in line.near])


def _sinuses(pieces: Pieces, rules: Rules, locate: Locate, beyond: Values) -> Vessels | None:
    """The large sinuses: bright pieces that lie where the average head has them and hang together.

    ``beyond`` is the distance of every piece to the inside of the skull, negative inside.
    """
    line = course()
    places = locate(pieces.image.work.points(pieces.places[pieces.summit]))
    contrast = pieces.contrast
    to_middle, middle = cKDTree(line.places[line.middle]).query(places)
    to_side, side = cKDTree(line.places[~line.middle]).query(places)
    first = to_middle <= to_side
    at = np.where(first, np.flatnonzero(line.middle)[middle], np.flatnonzero(~line.middle)[side])

    clear = (contrast > rules.contrast[1]) & (pieces.clear > rules.clear[2])
    central = clear & (to_middle < MIDDLE_NEAR) & (np.abs(places[:, 0]) < 9) & (beyond < 0)
    away = np.abs(places[:, 0] - _midplane(places[central], contrast[central])(places))
    near = (to_middle < MIDDLE_NEAR) & (away < MIDDLE_AWAY) & (beyond < MIDDLE_OUTSIDE)
    near = clear & (near | ((to_side < SIDE_NEAR) & (beyond < SIDE_OUTSIDE)))

    # Seeds lie well inside. What hangs on them may lie further out, but bone keeps it apart from fat
    usual = _usual_along(at, contrast, near & (beyond < 0))
    seeds = near & (beyond < 0) & (contrast > 0.8 * usual[at])
    none = np.zeros(len(pieces), dtype=bool)
    found = connect(pieces, rules, seeds, near & (contrast > 0.6 * usual[at]), none)
    if found is None:
        return None
    # Now that the sinuses are known, so is their brightness. A tumor or the dura beside them is darker
    usual = _usual_along(at, contrast, found.member)
    found.keep(contrast > 0.7 * usual[at])
    return found if found.member.any() else None


def _wide_level(found: Vessels, thin: float = 1.25, least: float = 300.0) -> Field | None:
    """The level of the sinuses without the thin layers of dura and the thin veins that end in them.

    Without anything that is too wide for a sinus as well.
    """
    level, step = found.level(), found.pieces.image.work.step
    held = level > 1
    held &= ~grow(open_up(held, WIDEST, step), 2.0, step)
    labels, sizes = label(open_up(held, thin, step), corners=True)
    wide = (sizes * step**3 >= least)[labels]
    if not wide.any():
        return None
    return np.where(grow(wide, 0.8 * step, step), level, np.float32(0))


def _following(level: Field, work: Work, locate: Locate) -> tuple[Field, float]:
    """The parts that follow the course of the sinuses, and the share of it along which there is one.

    A carotid artery in the skull base comes close to the end of the course but does not follow it.
    """
    line, (labels, sizes) = course().places, label(level > 1, corners=True)
    held = np.argwhere(labels)[::5]
    part, places = labels[tuple(held.T)], locate(work.points(held))
    distance, at = cKDTree(line).query(places)
    near = distance < SIDE_NEAR
    beside = np.unique(np.stack([part[near], at[near]]), axis=1)[0]  # every part once for every place
    follows = np.bincount(beside, minlength=len(sizes)) * 2.0 >= FOLLOWS  # places are 2 mm apart
    if not follows[part].any():
        return np.zeros_like(level), 0.0
    follows[0] = True  # the values around the sinuses stay, because they decide where the border lies
    distance, _ = cKDTree(places[follows[part]]).query(line)
    return np.where(follows[labels], level, np.float32(0)), float((distance < FOUND).mean())


# -------------------------------------------------------------------------------- T1 with contrast


def _t1_sinuses(scan: Scan, head: mr.Head) -> tuple[Field, Work, float] | None:
    """The level of the sinuses on a T1 image with contrast agent, its grid, and how much was found."""
    shape, grid = cavity_shape(), head.work
    beyond = head.place.carry(shape.values, shape.affine, fill=99.0)
    zone = (beyond < 14) & (beyond > -40)
    work, noise = _fine(scan, grid, zone, (0.7, 1.0)), 0.6
    smooth = blur(work.sample(scan.data, scan.affine, fill=0.0), noise, work.step)
    usable = (work.sample(beyond, grid.affine, fill=99.0) < 12) & work.within(scan.affine, scan.dims)
    around = blocks(work)
    unit = Map(around.sample(head.shading, grid.affine, fill=float(np.median(head.shading))), work.dims)
    deep = Map(np.full(around.dims, 99, np.float32), work.dims)  # the place decides here, not the depth
    pieces = stand_out(Image(work, smooth, noise, usable, unit, deep), SINUS)
    if pieces is None:
        return None

    def at(field: Field, points: Points) -> Values:
        index = grid.index(points).T
        found: Values = ndimage.map_coordinates(field, index, order=1, mode="nearest", output=np.float32)
        return found

    def locate(points: Points) -> Points:
        return np.stack([at(axis, points) for axis in head.place.position], axis=1).astype(np.float64)

    tops = work.points(pieces.places[pieces.summit])
    found = _sinuses(pieces, SINUS, locate, at(beyond, tops))
    level = None if found is None else _wide_level(found)
    if level is None:
        return None
    level, covered = _following(level, work, locate)
    return level, work, covered


# --------------------------------------------------------------------------------- CT with contrast

HU = 100.0  # what counts as 1 in the contrast of a CT
BRAIN = 40.0  # HU of the tissue around the vessels
# As a multiple of the contrast of the vessels: nothing in a vessel is brighter than its blood, but calcium
# is. Fresh blood in the cisterns is brighter than the brain as well, but far less than a vessel.
CALCIUM, BLED = 1.6, 0.2
PALE = 0.8  # a vessel of more than 3 mm is as dense as the blood in it, a tumor with contrast agent is not
BESIDE_BONE = 0.8  # mm; closer to dense bone, its blur makes everything bright


def _soft_tissue(work: Work, values: Field, soft: Bits, plain: Bits | None = None) -> Image:
    """An image without bone. It must not shine into the tissue beside it when noise is evened out."""
    noise = 0.6
    share = blur(soft, noise, work.step)
    smooth = blur(np.where(soft, values, 0), noise, work.step) / np.maximum(share, 0.05)
    smooth[~soft] = 0
    dims = blocks(work).dims
    unit, deep = np.full(dims, HU, np.float32), np.full(dims, 99, np.float32)
    return Image(work, smooth, noise, soft, Map(unit, work.dims), Map(deep, work.dims), plain)


def _found_in(image: Image) -> Vessels | None:
    pieces = stand_out(image, CT)
    found = None if pieces is None else connect(pieces, CT, *by_shape(pieces, CT))
    return found if found is not None and found.contrast else None


def _dense_bone(layers: ct.Layers, inner: Field) -> float | None:
    """The density above which something is bone and not a vessel, in HU. None without vessels.

    Vessels that lie away from bone say how dense they are in this scan.
    """
    away = (inner < -1) & (near_border(layers.bone, layers.step, 6.0) > 1.0)
    values = layers.head.values
    found = _found_in(_soft_tissue(layers.work, values, away & (values > -50) & (values < ct.COMPACT)))
    if found is None:
        return None
    return float(np.clip(1.4 * (BRAIN + HU * found.contrast), 200, 800))


def _room_for_vessels(work: Work, values: Field, wall: Bits, inner: Field, average: Field) -> Bits:
    """The inside of the skull with everything in front of dense bone.

    Vessels as dense as bone that touch the skull are missing in what :func:`ct.analyze` finds as the
    inside. From there, this goes on through openings of more than 2.4 mm until it meets dense bone, but
    never far beyond the inside of an average skull.
    """
    neck = 1.2
    free = ~wall & (values > -50) & (inner < 10) & (average < 4.5)
    labels, sizes = label(free & (near_border(~free, work.step, 4.0) > neck))
    begun = np.zeros(len(sizes), dtype=bool)
    begun[np.unique(labels[inner < -3])] = True
    begun[0] = False
    return free & (grow(begun[labels], neck, work.step) | (inner < -1))


def _ct_vessels(scan: Scan, layers: ct.Layers) -> Vessels | None:
    """The vessels inside the skull in a CT with contrast agent. None when nothing stands out."""
    grid, step = layers.work, layers.step
    inner = signed_distance(fill_holes(close_gaps(layers.head.inside, 4.0, step)), step)
    dense = _dense_bone(layers, inner)
    if dense is None:
        return None
    average = np.where(inner < 0, np.float32(-99), np.float32(99))
    around = np.argwhere((inner > -3) & (inner < 13))
    places = apply_affine(layers.head.fit.to_template, grid.points(around))
    average[tuple(around.T)] = cavity_shape().at(places)
    work = _fine(scan, grid, inner < 3, (0.6, 0.8))
    values = work.sample(scan.data, scan.affine, fill=ct.AIR)
    inner = work.sample(inner, grid.affine, fill=99.0)
    wall = blur(values, 0.35, work.step) > dense
    room = _room_for_vessels(work, values, wall, inner, work.sample(average, grid.affine, fill=99.0))
    to_wall = near_border(wall, work.step, 6.0)
    free = room & (to_wall > BESIDE_BONE)
    found = _found_in(_soft_tissue(work, values, free, free & (inner < -1) & (to_wall > 1.5)))
    if found is None:
        return None
    # Bone that is not dense enough to count as wall is thin and lies right behind a dense layer
    pieces, tops = found.pieces, tuple(found.pieces.places[found.pieces.summit].T)
    bone = (inner[tops] > -1) & (to_wall[tops] < 2.5) & (found.radius < 1.5)
    bright = pieces.contrast / found.contrast
    found.keep(~bone & (bright > BLED) & (bright < CALCIUM))
    found.keep(~_masses(found))
    return found if found.member.any() else None


def _masses(found: Vessels) -> Bits:
    """Wide pieces that are less dense than blood, and the less dense ones that touch them."""
    pale = found.member & (found.pieces.contrast < PALE * found.contrast)
    wide = pale & (found.radius > 1.5)
    return wide | (pale & (found.passes.brightest_beside(wide.astype(np.float32), wide) > 0))


# -------------------------------------------------------------------------------------- the masks

STRUCTURES = ("arteries", "venous_sinuses")
IN_VESSELS = 0.5  # share of the brightest tissue; 0.99 and more on eight angiograms, 0.14 at most on others
LIKE_SINUSES = 0.4  # share of the wide vessels along the skull; 0.15 at most on eight images of arteries
LEAST_ML = 0.3  # less than this is no tree of arteries
# Share of the usual course of the sinuses along which one must be found. It was 0.90 and more in four public
# scans, 0.72 without one side, and 0.26 at most in images that do not show sinuses
LEAST_COURSE = 0.5
# Share of the inside of the skull. Vessels filled 1.2% of it in a CT with contrast agent, and what was taken
# for vessels in the CT of the same head without it 0.05%
LEAST_FILLED = 0.002

ARTERY_ALGORITHM = Algorithm("Vessels brighter than the tissue around them", "classical")
SINUS_ALGORITHM = Algorithm("Bright vessels along the usual course of the sinuses", "classical")
CT_ALGORITHM = Algorithm("Vessels denser than the brain around them", "classical")

NO_HEAD = "No head was found in this image."
NO_VESSELS = (
    "No vessels stand out from the tissue around them in this image. Flowing blood must be much brighter "
    "than the tissue, as in a time-of-flight angiogram."
)
NO_ANGIOGRAM = (
    "The brightest tissue in this image does not lie in vessels, so this does not look like an angiogram. "
    "Check the sequence of this series."
)
NO_SINUSES = (
    "No bright sinuses were found along most of their usual course. They must lie inside the image and be "
    "filled with contrast agent. Draw them by hand."
)
NOT_FILLED = (
    "No vessels filled with contrast agent stand out in this CT. They must be clearly denser than the brain."
)
LOOKS_VENOUS = (
    "The wide vessels in this image run along the skull as venous sinuses do, so this does not look like an "
    "image of arteries. Draw them by hand."
)


def segment_vessels(
    scan: Scan,
    collector: Collector,
    progress: Progress,
    skull: Callable[[], ct.Head | None],
    placed: Callable[[], mr.Head | None],
) -> None:
    """Fills in what was asked for of :data:`STRUCTURES`, as far as the kind of image allows.

    ``skull`` finds the head in a CT, ``placed`` lays the average head over an MR image.
    """
    if scan.volume.modality == "CT" and collector.open("arteries"):
        _add_ct_vessels(scan, collector, progress, skull)
    if scan.volume.sequence == "MRA" and collector.open("arteries"):
        _add_arteries(scan, collector, progress)
    if scan.volume.sequence == "T1C" and collector.open("venous_sinuses"):
        _add_sinuses(scan, collector, progress, placed)


def _coarse(scan: Scan, limit: float) -> list[str]:
    """What slices above a limit in mm cost."""
    thick = float(scan.spacing.max())
    cost = f"Slices of {thick:.1f} mm: more small vessels are missing than in thin slices."
    return [cost] if thick > limit else []


def _add_arteries(scan: Scan, collector: Collector, progress: Progress) -> None:
    """Arteries from an MR angiogram."""
    progress.report(0.02, "Looking for the head")
    image = _angiogram(scan)
    if image is None:
        return collector.skip("arteries", NO_HEAD)
    progress.report(0.25, "Comparing vessels with the tissue around them")
    found = _bright_vessels(image)
    if found is None:
        return collector.skip("arteries", NO_VESSELS)
    progress.report(0.7, "Checking what the vessels are")
    if _brightest_in(found) < IN_VESSELS:
        return collector.skip("arteries", NO_ANGIOGRAM)
    if _along_the_skull(found) > LIKE_SINUSES:
        return collector.skip("arteries", LOOKS_VENOUS)
    progress.report(0.8, "Drawing the vessels")
    collector.add(
        "arteries",
        _cut(scan, image.work, found.level()),
        ARTERY_ALGORITHM.describe(
            working_grid_mm=round(image.work.step, 2),
            border="halfway between blood and tissue",
            blood_relative_to_tissue=round(1 + found.contrast, 1),
        ),
        minimum_ml=LEAST_ML,
        limitations=[
            "Shows only blood that flows fast. Slow blood and clot are missing. This can be most of a "
            "large aneurysm.",
            "Small arteries are missing. A vessel that is not in this mask may still be there. Veins with "
            "fast flow may be included.",
            "The border is where the brightness is halfway between blood and tissue. It is not the wall of "
            "the vessel. Arteries of 1 mm look about 1.5 mm wide.",
            *_coarse(scan, THICK),
        ],
        otherwise=NO_VESSELS,
    )


def _add_sinuses(
    scan: Scan, collector: Collector, progress: Progress, placed: Callable[[], mr.Head | None]
) -> None:
    """The large venous sinuses from a T1 image with contrast agent."""
    progress.report(0.02, "Laying an average head over the image")
    head = placed()
    if head is None or head.agreement < mr.AGREES_WELL:
        return collector.skip("venous_sinuses", mr.NO_HEAD)
    progress.report(0.6, "Following the sinuses")
    found = _t1_sinuses(scan, head)
    if found is None or found[2] < LEAST_COURSE:
        return collector.skip("venous_sinuses", NO_SINUSES)
    level, work, covered = found
    progress.report(0.9, "Drawing the sinuses")
    collector.add(
        "venous_sinuses",
        _cut(scan, work, level),
        SINUS_ALGORITHM.describe(
            working_grid_mm=round(work.step, 2),
            border="halfway between blood and tissue",
            edges_agree_with_average_head=round(head.agreement, 2),
        ),
        name="Large venous sinuses",
        confidence=(covered, "Share of the usual course of the large sinuses along which one was found."),
        limitations=[
            "Shows the sagittal, straight, transverse and sigmoid sinuses, where an average head has them. "
            "Smaller sinuses and veins are missing.",
            "A bright tumor that touches a sinus can be included: one of up to about 15 mm as a whole, a "
            "larger one in part. A gap does not mean that the sinus is closed.",
            "The border is where the brightness is halfway between blood and tissue. It is not the wall of "
            "the sinus.",
        ],
        otherwise=NO_SINUSES,
    )


def _add_ct_vessels(
    scan: Scan, collector: Collector, progress: Progress, skull: Callable[[], ct.Head | None]
) -> None:
    """Arteries and veins together from a CT with contrast agent, which makes both of them dense."""
    progress.report(0.02, "Looking for the skull")
    head = skull()
    if head is None:
        return collector.skip("arteries", ct.NO_SKULL)
    progress.report(0.3, "Comparing vessels with the brain")
    found = _ct_vessels(scan, ct.Layers(head))
    if found is None:
        return collector.skip("arteries", NOT_FILLED)
    progress.report(0.9, "Drawing the vessels")
    work = found.pieces.image.work
    inside = float(head.inside.sum()) * head.work.step**3 / 1000
    collector.add(
        "arteries",
        _cut(scan, work, found.level()),
        CT_ALGORITHM.describe(
            working_grid_mm=round(work.step, 2),
            border="halfway between blood and brain",
            blood_above_brain_hu=round(HU * found.contrast),
        ),
        name="Arteries and veins",
        minimum_ml=LEAST_FILLED * inside,
        limitations=[
            "Holds arteries as well as veins and does not tell them apart. Wide veins with much less "
            "contrast agent than the other vessels are missing.",
            "Vessels in bone and right next to it are missing, such as the carotid arteries in the skull "
            "base. So are small vessels.",
            "Parts of other tissue that takes up much contrast agent, such as a dense tumor, can be "
            "included. So can fresh blood.",
            *_coarse(scan, CT_THICK),
        ],
        otherwise=NOT_FILLED,
    )
