"""Finds the bright vessels of an angiogram on a cubic grid.

A voxel is compared with the tissue within a few millimeters and not with one value for the whole image,
because coils shade an image and the slabs of an angiogram meet in steps. What stands out is divided into
pieces, one around every brightest voxel. A piece is a vessel when it is clearly brighter than the tissue
and falls off to both sides, or when it leads from one vessel to the next. It ends halfway between its own
brightness and that of the tissue, so a vessel keeps its width whether it is bright or not.

Only a few of a hundred voxels stand out. They are kept as a list, which saves time and memory.
"""

from __future__ import annotations

from collections.abc import Iterator
from dataclasses import dataclass, field
from itertools import product
from typing import Any

import numpy as np
import numpy.typing as npt
from scipy import ndimage
from scipy.sparse import coo_matrix
from scipy.sparse.csgraph import connected_components, minimum_spanning_tree
from scipy.spatial import cKDTree

from neuroptra.segmentation.fields import Bits, Field, Work, _linear, blur

BLOCK = 6  # edge of the blocks in which the tissue is measured, in voxels of the grid
WIDTHS = (0.6, 1.0, 1.6)  # mm; at these widths the curvature of the brightness is measured
PLANES = 24  # planes that are worked on at a time

Numbers = npt.NDArray[np.intp]
Values = npt.NDArray[np.float32]


@dataclass(frozen=True, slots=True)
class Rules:
    """What counts as a vessel.

    ``clear`` is the height above the tissue as a multiple of how much the tissue itself varies.
    ``contrast`` is the same height in the unit of the image. Three values each: for a vessel that stands
    for itself, for one that has to touch such a vessel, and for a link between two of them.
    """

    reach: tuple[float, float, float]  # mm along the three axes; how far the tissue around is looked at
    tissue: tuple[float, float]  # in units; darker voxels are bone or air, brighter ones blood or fat
    least_spread: float  # in units; the tissue never counts as more even than this
    contrast: tuple[float, float, float]
    clear: tuple[float, float, float] = (5.0, 3.5, 1.8)
    roundness: tuple[float, float, float] = (0.45, 0.45, 0.3)
    certain: float = 10.0  # so clear that the shape does not matter, as in a wide aneurysm
    link: float = 8.0  # mm; longest stretch that may be bridged
    length: float = 8.0  # mm; shorter parts are left out
    depth: float = 8.0  # mm; what lies closer to the surface is left out


class Map:
    """Something that changes slowly, kept on blocks of a grid."""

    def __init__(self, values: Field, dims: tuple[int, int, int]) -> None:
        self.values, self.dims = values, dims

    def planes(self, start: int, stop: int) -> Field:
        """On some planes of the grid."""
        matrix = np.diag([1 / BLOCK, 1 / BLOCK, 1 / BLOCK, 1.0])
        matrix[:3, 3] = -(BLOCK - 1) / 2 / BLOCK
        matrix[0, 3] += start / BLOCK
        return _linear(self.values, matrix, (stop - start, self.dims[1], self.dims[2]))

    def at(self, places: npt.NDArray[Any]) -> Values:
        """At voxels of the grid."""
        index = (places - (BLOCK - 1) / 2) / BLOCK
        found: Values = ndimage.map_coordinates(
            self.values, index.T, order=1, mode="nearest", output=np.float32
        )
        return found


def blocks(work: Work) -> Work:
    """The grid of the blocks."""
    inner = np.diag([BLOCK, BLOCK, BLOCK, 1.0])
    inner[:3, 3] = (BLOCK - 1) / 2
    x, y, z = (-(-n // BLOCK) for n in work.dims)
    return Work((x, y, z), work.affine @ inner, work.step * BLOCK)


@dataclass(slots=True)
class Image:
    """An image on a cubic grid in which vessels are bright."""

    work: Work
    smooth: Field  # without most of the noise
    sigma: float  # mm; how much it was smoothed
    usable: Bits  # where a vessel may be
    unit: Map  # what counts as 1: the brightness of tissue within some centimeters
    depth: Map  # distance to the skin

    def slabs(self) -> Iterator[slice]:
        for start in range(0, self.work.dims[0], PLANES):
            yield slice(start, min(start + PLANES, self.work.dims[0]))


# ------------------------------------------------------------------------------ the tissue around


def _tissue(image: Image, rules: Rules) -> tuple[Map, Map]:
    """Brightness of the tissue around every place, and how much it varies there. Both in units.

    Vessels must not count. They are taken out in rounds: whatever is far above the tissue around it is
    left out when the tissue is measured again. Bone and air do not count either, or else the tissue would
    seem uneven wherever it ends, and no artery on the surface of the brain would be clear.
    """
    work, half = image.work, BLOCK // 2  # every second voxel is enough
    dims = tuple(-(-n // BLOCK) * half for n in work.dims)
    values, inside = np.zeros(dims, np.float32), np.zeros(dims, dtype=bool)
    for slab in image.slabs():
        part = image.smooth[slab][::2, ::2, ::2] / image.unit.planes(slab.start, slab.stop)[::2, ::2, ::2]
        there = (slice(slab.start // 2, slab.start // 2 + part.shape[0]), *map(slice, part.shape[1:]))
        values[there], inside[there] = part, image.usable[slab][::2, ::2, ::2]
    width = np.array(rules.reach) / (BLOCK * work.step)
    size = [n // half for n in dims]

    def around(field: npt.NDArray[Any]) -> Field:
        parts = field.reshape(size[0], half, size[1], half, size[2], half)
        return blur(parts.mean(axis=(1, 3, 5), dtype=np.float32), 1.0, 1 / width)

    possible = inside & (values > rules.tissue[0]) & (values < rules.tissue[1])
    counted = possible
    usual = float(np.median(values[counted])) if counted.any() else 1.0
    level, spread = np.zeros(size, np.float32), np.zeros(size, np.float32)
    # Where nothing counts, as in the middle of a wide vessel, the tissue of the whole image does
    few, varies = 0.03, 0.15
    for _ in range(5):
        weight = around(counted) + few
        level = (around(np.where(counted, values, 0)) + few * usual) / weight
        square = (around(np.where(counted, values * values, 0)) + few * (usual**2 + varies**2)) / weight
        spread = np.sqrt(np.maximum(square - level * level, 0))
        matrix = np.diag([1 / half, 1 / half, 1 / half, 1.0])
        matrix[:3, 3] = -(half - 1) / 2 / half
        counted = possible & (values < _linear(level + 2.5 * spread, matrix, dims))
    return Map(level, work.dims), Map(np.maximum(spread, rules.least_spread), work.dims)


# --------------------------------------------------------------------------------- bright voxels


@dataclass(slots=True)
class Pieces:
    """The voxels that stand out, divided into the surroundings of every brightest one."""

    image: Image
    places: npt.NDArray[np.int32]  # (voxels, 3)
    flat: Numbers  # the same as one number each
    neighbors: npt.NDArray[np.int32]  # (26, voxels), as places in these lists, -1 where nothing is
    height: Values  # above the tissue around, in units
    up: Numbers  # the brightest neighbor of every voxel, or itself when none is brighter
    owner: Numbers  # the piece that a voxel belongs to
    summit: Numbers  # the brightest voxel of every piece
    clear: Values = field(repr=False)  # of the summit
    contrast: Values = field(repr=False)
    depth: Values = field(repr=False)
    roundness: Values = field(repr=False)

    def __len__(self) -> int:
        return len(self.summit)

    def beside(self, *, once: bool = False) -> Iterator[tuple[Numbers, npt.NDArray[np.int32]]]:
        """For every direction, the voxels that have a neighbor there, and this neighbor. ``once`` leaves
        out the opposite directions."""
        for there in self.neighbors[13 if once else 0 :]:
            here = np.flatnonzero(there >= 0)
            yield here, there[here]


def _neighbors(places: npt.NDArray[np.int32], dims: tuple[int, int, int]) -> npt.NDArray[np.int32]:
    """The 26 neighbors of every voxel in a list, as places in this list."""
    wide = tuple(n + 2 for n in dims)  # so that voxels at the end of the image have neighbors as well
    flat = np.ravel_multi_index(tuple((places + 1).T), wide)
    number = np.full(int(np.prod(wide)), -1, np.int32)
    number[flat] = np.arange(flat.size, dtype=np.int32)
    turns = [turn for turn in product((-1, 0, 1), repeat=3) if any(turn)]
    return np.stack([number[flat + (i * wide[1] + j) * wide[2] + k] for i, j, k in turns])


def stand_out(image: Image, rules: Rules) -> Pieces | None:
    """Everything that is brighter than the tissue around it, in pieces."""
    level, spread = _tissue(image, rules)
    dims = image.work.dims
    chosen = np.zeros(dims, dtype=bool)
    for slab in image.slabs():
        values = image.smooth[slab] / image.unit.planes(slab.start, slab.stop) - level.planes(
            slab.start, slab.stop
        )
        chosen[slab] = image.usable[slab] & (
            values > np.maximum(0.5 * rules.clear[2] * spread.planes(slab.start, slab.stop), 0.05)
        )
    flat = np.flatnonzero(chosen)
    if not flat.size:
        return None
    places = np.stack(np.unravel_index(flat, dims), axis=1).astype(np.int32)
    height = image.smooth.reshape(-1)[flat] / image.unit.at(places) - level.at(places)
    beside = _neighbors(places, dims)
    pieces = Pieces(image, places, flat, beside, height, flat, flat, flat, height, height, height, height)
    pieces.up, pieces.owner, pieces.summit = _climb(pieces)
    tops = places[pieces.summit]
    pieces.contrast = height[pieces.summit]
    pieces.clear = pieces.contrast / spread.at(tops)
    pieces.depth = image.depth.at(tops)
    pieces.roundness = np.full(len(pieces), -1, np.float32)
    worth = (pieces.clear > rules.clear[2]) & (pieces.depth > rules.depth)
    pieces.roundness[worth] = _roundness(image, tops[worth])
    return pieces


def _climb(pieces: Pieces) -> tuple[Numbers, Numbers, Numbers]:
    """Goes from every voxel to its brightest neighbor until there is none. What ends at the same voxel
    is one piece. Returns the first step of every voxel, its piece, and where the pieces end."""
    best, target = pieces.height.copy(), np.arange(len(pieces.flat))
    for here, there in pieces.beside():
        value = pieces.height[there]
        up = (value > best[here]) | ((value == best[here]) & (there > target[here]))
        best[here[up]], target[here[up]] = value[up], there[up]
    first = target
    while True:
        further = target[target]
        if np.array_equal(further, target):
            break
        target = further
    summit, owner = np.unique(target, return_inverse=True)
    return first, owner, summit


def _roundness(image: Image, places: npt.NDArray[np.int32]) -> Values:
    """How evenly the brightness falls off across a vessel: 1 in a tube or a ball, 0 in a sheet.

    The ratio of the two strongest curvatures, at the width at which the weaker of them is strongest.
    """
    step, last = image.work.step, np.array(image.work.dims) - 1
    found, strongest = np.zeros(len(places), np.float32), np.full(len(places), -np.inf)
    axes = np.eye(3, dtype=int)
    for width in WIDTHS:
        more = np.sqrt(max(width**2 - image.sigma**2, 0.0))
        values = blur(image.smooth, more, step) if more > 0.1 * step else image.smooth
        far = max(1, round(width / step))

        def at(turn: npt.NDArray[Any], values: Field = values, far: int = far) -> npt.NDArray[np.float64]:
            index = np.clip(places + turn * far, 0, last)
            taken: npt.NDArray[np.float64] = values[tuple(index.T)].astype(np.float64)
            return taken

        middle, curves = at(np.zeros(3, dtype=int)), np.zeros((len(places), 3, 3))
        for a in range(3):
            curves[:, a, a] = at(axes[a]) + at(-axes[a]) - 2 * middle
            for b in range(a):
                same = at(axes[a] + axes[b]) + at(-axes[a] - axes[b])
                curves[:, a, b] = curves[:, b, a] = (same - at(axes[a] - axes[b]) - at(axes[b] - axes[a])) / 4
        first, second, _ = np.linalg.eigvalsh(curves).T  # the strongest fall comes first
        better = -second > strongest
        strongest = np.maximum(strongest, -second)
        found[better] = np.clip(second / np.minimum(first, -1e-9), -1, 1)[better]
    return found


# -------------------------------------------------------------------------- which pieces are vessels


def _groups(one: Numbers, other: Numbers, member: Bits) -> Numbers:
    """Numbers the groups of members that hang together by some of these pairs."""
    both, count = member[one] & member[other], len(member)
    links = coo_matrix(
        (np.ones(int(both.sum()), dtype=np.int8), (one[both], other[both])), shape=(count, count)
    )
    found: Numbers = connected_components(links, directed=False)[1]
    return found


@dataclass(slots=True)
class Passes:
    """Pairs of pieces that touch, and how high the brightness stays between them."""

    one: Numbers
    other: Numbers
    height: Values
    at_one: Numbers  # the voxels where they touch
    at_other: Numbers
    count: int  # of all pieces

    def parts(self, member: Bits) -> Numbers:
        """Numbers the groups of pieces that hang together."""
        return _groups(self.one, self.other, member)

    def brightest_beside(self, values: Values, member: Bits) -> Values:
        """For every piece the largest value among the members that it touches, 0 without any."""
        found = np.zeros(self.count, np.float32)
        for one, other in ((self.one, self.other), (self.other, self.one)):
            both = member[other]
            np.maximum.at(found, one[both], values[other[both]])
        return found

    def beside(self, member: Bits) -> Bits:
        """The pieces that touch a member."""
        return np.asarray(self.brightest_beside(member.astype(np.float32), member) > 0)


def _passes(pieces: Pieces, member: Bits) -> Passes:
    """Where one piece goes over into the next. Between two vessels that merely lie side by side, the
    brightness falls below half of the darker one: they stay apart."""
    top, owner, pairs = pieces.contrast, pieces.owner, []
    for here, there in pieces.beside(once=True):
        apart = (owner[here] != owner[there]) & member[owner[here]] & member[owner[there]]
        here, there = here[apart], there[apart].astype(np.intp)
        turned = owner[here] > owner[there]
        pairs.append(np.stack([np.where(turned, there, here), np.where(turned, here, there)]))
    at_one, at_other = np.concatenate(pairs, axis=1)
    height = np.minimum(pieces.height[at_one], pieces.height[at_other])
    enough = height >= 0.5 * np.minimum(top[owner[at_one]], top[owner[at_other]])
    at_one, at_other, height = at_one[enough], at_other[enough], height[enough]
    order = np.lexsort((-height, owner[at_other], owner[at_one]))  # the highest pass of a pair comes first
    at_one, at_other, height = at_one[order], at_other[order], height[order]
    one, other = owner[at_one], owner[at_other]
    first = np.ones(len(one), dtype=bool)
    first[1:] = (one[1:] != one[:-1]) | (other[1:] != other[:-1])
    return Passes(one[first], other[first], height[first], at_one[first], at_other[first], len(pieces))


def _links(pieces: Pieces, passes: Passes, vessels: Bits, weak: Bits, longest: float) -> Bits:
    """Weak pieces that lead from one vessel to another along the brightest way.

    So a vessel is not cut where it is darker over a few millimeters, and a dark twig that ends in the
    tissue is not followed.
    """
    count = len(pieces)
    allowed = vessels | weak
    use = allowed[passes.one] & allowed[passes.other]
    cost = 1 / np.maximum(passes.height[use], 1e-6)
    tree = minimum_spanning_tree(
        coo_matrix((cost, (passes.one[use], passes.other[use])), shape=(count, count)).tocsr()
    ).tocoo()
    one, other = tree.row, tree.col
    alive, edge = allowed.copy(), np.ones(len(one), dtype=bool)
    while True:  # loose ends are cut back until only ways between vessels are left
        ends = np.bincount(one[edge], minlength=count) + np.bincount(other[edge], minlength=count)
        loose = alive & ~vessels & (ends <= 1)
        if not loose.any():
            break
        alive &= ~loose
        edge &= alive[one] & alive[other]
    found = alive & ~vessels
    chain = _groups(one[edge], other[edge], found)
    size = _extent(pieces.places[pieces.summit[found]], chain[found], count) * pieces.image.work.step
    return np.asarray(found & (size[chain] <= longest))


def _extent(places: npt.NDArray[np.int32], group: Numbers, count: int) -> npt.NDArray[np.float64]:
    """Diagonal of the box around every group of places, in voxels."""
    low, high = np.full((count, 3), np.inf), np.full((count, 3), -np.inf)
    for axis in range(3):
        np.minimum.at(low[:, axis], group, places[:, axis])
        np.maximum.at(high[:, axis], group, places[:, axis])
    size: npt.NDArray[np.float64] = np.linalg.norm(np.maximum(high - low + 1, 0), axis=1)
    return size


def _borders(pieces: Pieces, passes: Passes, vessels: Bits) -> Values:
    """How high a voxel has to be to belong to its vessel: half of the summit of its piece.

    Near a darker neighbor half of the neighbor's height counts. Otherwise a thin branch would end
    before it reaches the wide vessel that it comes from, and a vessel would be cut where it gets darker.
    """
    half = (0.5 * pieces.contrast).astype(np.float32)
    start = np.where(vessels[pieces.owner], half[pieces.owner], np.inf).astype(np.float32)
    border, way = start.copy(), np.zeros(len(start), dtype=bool)
    both = vessels[passes.one] & vessels[passes.other]
    for at, beside in ((passes.at_one, passes.other), (passes.at_other, passes.one)):
        here, lower = at[both], half[beside[both]]
        while here.size:  # from where they touch up to where the brighter one begins
            np.minimum.at(border, here, lower)
            way[here] = True
            below = pieces.height[here] <= start[here]
            here, lower = pieces.up[here[below]], lower[below]
    for _ in range(max(1, round(0.8 / pieces.image.work.step))):
        lower = border.copy()
        for here, there in pieces.beside():
            lower[here] = np.minimum(lower[here], border[there])
        border = np.where(np.isfinite(start), lower, np.inf).astype(np.float32)
    return np.where(way, 0.6 * border, border)  # so that it stays connected on the voxels of the scan


def _radii(pieces: Pieces, held: Bits) -> Values:
    """Distance from every voxel of the vessels to their border in mm, 0 elsewhere."""
    grid = pieces.image.work
    found = np.zeros(len(pieces.flat), np.float32)
    if not held.any():
        return found
    mask = np.zeros(grid.dims, dtype=bool)
    mask.reshape(-1)[pieces.flat[held]] = True
    outside = []
    for axis in range(3):
        for turn in (-1, 1):
            beside = pieces.places[held].copy()
            beside[:, axis] += turn
            # Where the image ends, a vessel goes on
            beside = beside[(beside[:, axis] >= 0) & (beside[:, axis] < grid.dims[axis])]
            outside.append(beside[~mask[tuple(beside.T)]])
    distance, _ = cKDTree(np.concatenate(outside)).query(pieces.places[held])
    found[held] = (distance - 0.5) * grid.step
    return found


# ------------------------------------------------------------------------------------- the result


@dataclass(slots=True)
class Vessels:
    """The vessels of an image, in parts that hang together."""

    pieces: Pieces
    passes: Passes
    height: Values  # of every bright voxel, as a multiple of what the border of its vessel has
    part: Numbers  # the part that every piece belongs to
    member: Bits  # the pieces that belong to a vessel
    radius: Values  # the largest one in every piece, in mm
    size: npt.NDArray[np.float64]  # voxels in every piece
    contrast: float  # of vessels that are wide enough to show how bright the blood is, 0 without any
    shortest: float  # mm; no part is shorter

    def share(self, pieces: Bits) -> npt.NDArray[np.float64]:
        """For every part, the share of its volume that lies in some of the pieces."""
        count = len(self.part)
        size = np.where(self.member, self.size, 0)
        whole = np.bincount(self.part, size, minlength=count)
        chosen = np.bincount(self.part, size * pieces, minlength=count)
        share: npt.NDArray[np.float64] = chosen / np.maximum(whole, 1)
        return share

    def keep(self, pieces: Bits) -> None:
        """Drops the other pieces, and what is too short without them."""
        self.member &= pieces
        self.part = self.passes.parts(self.member)
        length = _lengths(self.pieces, self.height > 1, self.part, self.member)
        self.member &= length[self.part] >= self.shortest

    def bring_back(self, pieces: Bits, longest: float) -> None:
        """Takes in those of some other pieces that lead from one vessel to another."""
        self.member |= _links(self.pieces, self.passes, self.member, pieces & ~self.member, longest)
        self.part = self.passes.parts(self.member)

    def count(self) -> int:
        """Of the parts."""
        return len(np.unique(self.part[self.member]))

    def milliliters(self) -> float:
        return float(self.size[self.member].sum() * self.pieces.image.work.step**3 / 1000)

    def level(self) -> Field:
        """On the grid: more than 1 in a vessel, 1 on its border."""
        found = np.zeros(self.pieces.image.work.dims, np.float32)
        chosen = self.member[self.pieces.owner]
        found.reshape(-1)[self.pieces.flat[chosen]] = self.height[chosen]
        return found


def _lengths(pieces: Pieces, held: Bits, part: Numbers, member: Bits) -> npt.NDArray[np.float64]:
    """Of every part in mm."""
    held = held & member[pieces.owner]
    return _extent(pieces.places[held], part[pieces.owner[held]], len(pieces)) * pieces.image.work.step


def by_shape(pieces: Pieces, rules: Rules) -> tuple[Bits, Bits, Bits]:
    """Vessels that stand for themselves, those that have to touch one, and possible links."""

    def fulfil(number: int) -> Bits:
        shaped = (pieces.roundness >= rules.roundness[number]) | (pieces.clear >= rules.certain)
        bright = (pieces.clear >= rules.clear[number]) & (pieces.contrast >= rules.contrast[number])
        return np.asarray(shaped & bright & (pieces.depth > rules.depth))

    strong, medium, weak = fulfil(0), fulfil(1), fulfil(2)
    return strong, medium | strong, weak


def connect(pieces: Pieces, rules: Rules, strong: Bits, medium: Bits, weak: Bits) -> Vessels | None:
    """Vessels from their pieces: strong ones, medium ones that hang on them, and weak ones that link them.

    None when nothing is left that is long enough.
    """
    passes = _passes(pieces, strong | medium | weak)

    def beside_strong(member: Bits) -> tuple[Bits, Numbers]:
        part = passes.parts(member)
        found = np.zeros(len(pieces), dtype=bool)
        found[part[strong & member]] = True
        return member & found[part], part

    vessels, _ = beside_strong(medium)
    if not vessels.any():
        return None
    vessels, part = beside_strong(vessels | _links(pieces, passes, vessels, weak, rules.link))
    height = pieces.height / _borders(pieces, passes, vessels)
    vessels &= _lengths(pieces, height > 1, part, vessels)[part] >= rules.length
    held, count = (height > 1) & vessels[pieces.owner], len(pieces)
    if not held.any():
        return None
    radius = np.zeros(count, np.float32)
    np.maximum.at(radius, pieces.owner, _radii(pieces, held))
    size = np.bincount(pieces.owner[held], minlength=count).astype(np.float64)
    wide = vessels & (radius > 0.9) & (radius < 2.6) & (pieces.roundness > 0.6) & (pieces.clear > 6)
    usual = float(np.percentile(pieces.contrast[wide], 90)) if wide.sum() > 5 else 0.0
    return Vessels(pieces, passes, height, part, vessels, radius, size, usual, rules.length)
