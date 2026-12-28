"""Which way the triangles of an imported surface face.

The volume of a closed surface adds up only if its solids face outward and the cavities in them
inward. Files do not always keep to that: single triangles or whole parts can be inside out. Here such
triangles are found. Nothing is moved.

A cavity is a part that faces inward and lies within the solid of another part. On its own the same
part would be inside out, so it matters what is around it. This is counted along straight lines: a
line that starts within a solid leaves it once more often than it enters it.

Triangles belong to the same part if they share an edge. A common point is not enough: two balls that
touch are two parts, also in an STL file, which does not tell which of them a point belongs to.
"""

from __future__ import annotations

import math
from collections.abc import Iterator
from typing import Any

import numpy as np
import numpy.typing as npt
from scipy import sparse
from scipy.sparse import csgraph

Points = npt.NDArray[np.float64]
Index = npt.NDArray[np.int64]
Mask = npt.NDArray[np.bool_]

_SAMPLES = 9  # points of a part that are looked at. Most of them decide, because parts may touch
_DEEPEST = 5  # parts within parts that are told apart
_TOGETHER = 2_500  # triangles that are held against the lines at once
_PAIRS = 250_000  # pairs of a line and a triangle that are tested at once, about 400 bytes each
_SIDES = 25_000  # sides of triangles that are sorted out at once where parts touch, about 100 bytes each


class Effort:
    """How many comparisons may still be made for a file, all its surfaces together.

    A skull with thousands of pores needs less than 10 for each of its triangles. In a surface made for it
    each line meets all of them, and a small file could take hours.
    """

    def __init__(self, triangles: int) -> None:
        self.left = 10_000_000 + 50 * triangles  # 10,000,000 take two or three seconds

    def spend(self, comparisons: int) -> None:
        self.left -= comparisons
        if self.left < 0:
            raise _TooMuch


class _TooMuch(Exception):
    pass


def against_neighbors(points: int, faces: Index) -> Mask:
    """The triangles to turn so that neighbors face the same way: of each part, the fewer ones.

    Neighbors are two triangles that share an edge with no others. A surface with a single side, such
    as a Möbius strip, has no solution and stays as it is.
    """
    order, first, upward = _edges(points, faces)
    pairs = first[np.diff(np.append(first, order.size)) == 2]
    one, other = order[pairs] // 3, order[pairs + 1] // 3
    differ = upward[pairs] == upward[pairs + 1]  # neighbors pass their edge in opposite directions
    # Each triangle has two states, as it is and turned. Joined are the states that fit each other
    count = len(faces)
    rows = np.concatenate([one, one + count])
    columns = np.concatenate([other + count * differ, other + count * ~differ])
    joined = sparse.coo_matrix((np.ones(len(rows), dtype=np.uint8), (rows, columns)), (2 * count, 2 * count))
    groups, group = csgraph.connected_components(joined, directed=False)
    as_is, turned = group[:count], group[count:]
    votes = np.bincount(as_is, minlength=groups)
    result: Mask = (votes[turned] > votes[as_is]) | ((votes[turned] == votes[as_is]) & (turned < as_is))
    return result


def inside_out(vertices: npt.NDArray[Any], faces: Index, effort: Effort) -> tuple[Mask, int] | None:
    """The triangles to turn so that every closed part that faces inward is a cavity, and how many parts
    were inside out. None if this would take too long to find out.

    What lies in such a part is turned with it: a solid with its cavities is inside out as a whole. A
    part with a rim has no volume and is left alone, but what is a cavity in it stays one.
    """
    part, closed = _parts(len(vertices), faces)
    count = len(closed)
    volume, size = _volumes(vertices, faces, part, count)
    negative = closed & (volume < -1e-9 * size)  # the volume of a flat part is nothing but rounding
    turned = np.zeros(count, dtype=bool)
    if count == 1 or not negative.any():  # nothing is around a single part
        return negative[part], int(negative.sum())
    # What was turned with the part around it may have been right before. So the result is looked at again
    try:
        for _ in range(_DEEPEST):
            inward = closed & (negative ^ turned)
            points, owner = _samples(vertices, faces, part, inward)
            solid = _windings(points, owner, vertices, faces, part, effort) > 0
            wrong = inward & ~_mostly(solid, owner, count)
            if not wrong.any():
                break
            chosen = wrong[part]
            points, owner = _samples(vertices, faces, part, closed & ~wrong)
            within = _windings(points, owner, vertices, faces[chosen], part[chosen], effort) != 0
            turn = wrong | _mostly(within, owner, count)
            turned ^= turn
            faces = np.where(turn[part, None], faces[:, ::-1], faces)
    except _TooMuch:
        return None
    return turned[part], int((turned & negative).sum())


def _parts(points: int, faces: Index) -> tuple[Index, Mask]:
    """The part that each triangle belongs to, and which parts are closed.

    More than two triangles have an edge in common where parts touch. A closed part passes such an edge as
    often upward as downward. Triangles that belong together anyway and do so need no others there. The
    rest is joined in pairs in the order of the file, where one part usually follows the other.
    """
    order, first, upward = _edges(points, faces)
    sides = np.diff(np.append(first, order.size))  # triangles at each edge
    pairs, crowded = first[sides == 2], np.flatnonzero(sides > 2)
    one, other = order[pairs] // 3, order[pairs + 1] // 3
    rim = np.concatenate([order[first[sides == 1]] // 3, one[upward[pairs] == upward[pairs + 1]]])

    def where_parts_touch() -> Iterator[tuple[Index, Index, Mask]]:
        for some in _portions(sides[crowded], _SIDES):
            edge, side = _each(first[crowded[some]], sides[crowded[some]])
            yield edge, order[side] // 3, upward[side]

    count, part = _joined(len(faces), one, other)
    if crowded.size:
        found = [_partners(edge, part[triangle], up) for edge, triangle, up in where_parts_touch()]
        one, other = (np.concatenate(some) for some in zip(*found, strict=True))
        count, joined = _joined(count, one, other)
        part = joined[part]
    closed = np.ones(count, dtype=bool)
    closed[part[rim]] = False
    for edge, triangle, up in where_parts_touch():
        closed[part[triangle[_unbalanced(edge, part[triangle], up)]]] = False
    return part, closed


def _joined(count: int, one: Index, other: Index) -> tuple[int, Index]:
    """The groups that ``count`` things form if ``one[n]`` and ``other[n]`` belong together."""
    links = sparse.coo_matrix((np.ones(len(one), dtype=np.uint8), (one, other)), (count, count))
    groups, group = csgraph.connected_components(links, directed=False)
    return int(groups), group.astype(np.int64)


def _partners(edge: Index, part: Index, upward: Mask) -> tuple[Index, Index]:
    """The parts to join, given the sides of triangles at some edges: those that pass an edge upward and
    those that pass it downward, the first with the first and so on."""
    left = np.flatnonzero(_unbalanced(edge, part, upward))
    ways = []
    for some in (left[upward[left]], left[~upward[left]]):
        number = np.arange(len(some)) - np.searchsorted(edge[some], edge[some])  # among those at the edge
        ways.append((edge[some] * len(edge) + number, part[some]))
    (up, one), (down, other) = ways
    _, these, those = np.intersect1d(up, down, assume_unique=True, return_indices=True)
    return one[these], other[those]


def _unbalanced(edge: Index, part: Index, upward: Mask) -> Mask:
    """The sides of triangles whose part does not pass their edge as often upward as downward."""
    _, which = np.unique(edge * (int(part.max()) + 1) + part, return_inverse=True)
    result: Mask = np.bincount(which, np.where(upward, 1, -1))[which] != 0
    return result


def _edges(points: int, faces: Index) -> tuple[Index, Index, Mask]:
    """The sides of the triangles sorted by edge, where each edge begins, and which sides run upward.

    Side ``n`` belongs to triangle ``n // 3``. Upward means toward the point with the higher number.
    """
    start, end = faces.reshape(-1), np.roll(faces, -1, axis=1).reshape(-1)
    key = np.minimum(start, end) * points + np.maximum(start, end)
    order = np.argsort(key, kind="stable")
    key = key[order]
    first = np.flatnonzero(np.append(True, key[1:] != key[:-1]))
    return order, first, (start < end)[order]


def _volumes(vertices: npt.NDArray[Any], faces: Index, part: Index, count: int) -> tuple[Points, Points]:
    """The signed volume of each part, and what it would be if all its terms had the same sign."""
    origin = np.zeros((count, 3))
    origin[part] = vertices[faces[:, 0]]  # some point of the part, which keeps the terms small
    volume, size = np.zeros(count), np.zeros(count)
    for begin in range(0, len(faces), _PAIRS):
        some = slice(begin, begin + _PAIRS)
        a, b, c = (vertices[faces[some, corner]] - origin[part[some]] for corner in range(3))
        terms = np.einsum("ij,ij->i", np.cross(a, b), c) / 6.0
        volume += np.bincount(part[some], terms, count)
        size += np.bincount(part[some], np.abs(terms), count)
    return volume, size


def _samples(vertices: npt.NDArray[Any], faces: Index, part: Index, asked: Mask) -> tuple[Points, Index]:
    """A few points of each part that is asked about, spread over its triangles, and their parts."""
    order = np.argsort(part, kind="stable")
    count = np.bincount(part, minlength=len(asked))
    parts = np.flatnonzero(asked)
    taken = np.minimum(count[parts], _SAMPLES)
    owner = np.repeat(parts, taken)
    _, number = _each(np.zeros_like(taken), taken)
    step = (number + 0.5) / np.repeat(taken, taken) * count[owner]
    triangle = order[(np.cumsum(count) - count)[owner] + step.astype(np.int64)]
    return vertices[faces[triangle]].mean(axis=1, dtype=np.float64), owner


def _mostly(yes: Mask, owner: Index, count: int) -> Mask:
    """Whether a condition holds at more than half of the points of each part."""
    result: Mask = 2 * np.bincount(owner, yes, count) > np.bincount(owner, minlength=count)
    return result


def _windings(
    points: Points, owner: Index, vertices: npt.NDArray[Any], faces: Index, part: Index, effort: Effort
) -> Index:
    """How often other parts than its own go around each point: 0 outside of all, 1 in a solid.

    Counted both ways along a line in the first direction. What closed parts add is the same both ways.
    A part with a rim may be open to one side, so the larger number is taken.
    """
    ahead, behind = np.zeros(len(points), dtype=np.int64), np.zeros(len(points), dtype=np.int64)
    if not len(points):
        return ahead
    low, high = points.min(axis=0), points.max(axis=0)
    scale = 1.0 / np.maximum(high - low, 1e-9)
    strips = min(int(math.sqrt(len(points))) + 1, 512)  # of the third direction, in which points are sorted

    def strip(z: Points) -> Index:
        return np.clip((z - low[2]) * scale[2] * strips, 0, strips - 1).astype(np.int64)

    def key(strip: Index, y: Points) -> Points:
        return strip + np.clip((y - low[1]) * scale[1], 0.0, 1.0) * 0.5

    keys = key(strip(points[:, 2]), points[:, 1])
    order = np.argsort(keys)
    keys = keys[order]
    for begin in range(0, len(faces), _TOGETHER):
        corners = vertices[faces[begin : begin + _TOGETHER]].astype(np.float64)
        least, most = corners.min(axis=1), corners.max(axis=1)
        met = np.flatnonzero(((most >= low) & (least <= high))[:, 1:].all(axis=1))
        lowest = strip(least[met, 2])
        which, number = _each(lowest, strip(most[met, 2]) - lowest + 1)
        triangle = met[which]
        start = np.searchsorted(keys, key(number, least[triangle, 1]))
        count = np.searchsorted(keys, key(number, most[triangle, 1]), side="right") - start
        effort.spend(len(triangle) + int(count.sum()))
        for some in _portions(count, _PAIRS):
            which, place = _each(start[some], count[some])
            point, passed = order[place], triangle[some][which]
            others = np.flatnonzero(owner[point] != part[begin + passed])
            point, passed = point[others], passed[others]
            x, sign = _crossings(points[point], corners[passed])
            there = (sign != 0) & (x > points[point, 0])
            np.add.at(ahead, point[there], sign[there])
            there = (sign != 0) & (x < points[point, 0])
            np.subtract.at(behind, point[there], sign[there])
    return np.maximum(ahead, behind)


def _crossings(points: Points, corners: Points) -> tuple[Points, Index]:
    """Where the line through each point passes the triangle beside it in the list, and in which way.

    The way is 1 out of the solid, -1 into it, and 0 if the line misses the triangle.
    """
    y, z = points[:, 1], points[:, 2]
    crossed = np.zeros(len(points), dtype=bool)
    with np.errstate(divide="ignore", invalid="ignore"):
        for corner in range(3):
            u, v = corners[:, corner], corners[:, corner - 2]
            below = u[:, 2] <= z
            # From the lower end upward, so that both triangles at an edge come to the same answer
            lower, upper = np.where(below, u.T, v.T), np.where(below, v.T, u.T)
            share = (z - lower[2]) / (upper[2] - lower[2])
            crossed ^= (below != (v[:, 2] <= z)) & (lower[1] + share * (upper[1] - lower[1]) > y)
        normal = np.cross(corners[:, 1] - corners[:, 0], corners[:, 2] - corners[:, 0])
        offset = points - corners[:, 0]
        x = corners[:, 0, 0] - (normal[:, 1] * offset[:, 1] + normal[:, 2] * offset[:, 2]) / normal[:, 0]
    return x, (np.sign(normal[:, 0]) * crossed).astype(np.int64)


def _each(first: Index, count: Index) -> tuple[Index, Index]:
    """The ``count[n]`` numbers from ``first[n]`` on for every ``n``, in one list, and the ``n`` of each."""
    which = np.repeat(np.arange(len(count)), count)
    return which, np.arange(len(which)) + np.repeat(first - (np.cumsum(count) - count), count)


def _portions(count: Index, most: int) -> Iterator[slice]:
    """Cuts a list of numbers into pieces that add up to ``most`` or less, unless a single one is larger."""
    total = np.cumsum(count)
    begin = 0
    while begin < len(count):
        done = int(total[begin - 1]) if begin else 0
        end = max(int(np.searchsorted(total, done + most, side="right")), begin + 1)
        yield slice(begin, end)
        begin = end
