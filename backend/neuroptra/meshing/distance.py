"""Distances from points to surfaces, without a compiled spatial index.

A surface consists of flat pieces: triangles, the large ones cut into parts, or the faces of voxels.
A k-d tree of their centers proposes the closest pieces, and the exact distance to these settles
almost every point near the surface. Far away from it, thousands of pieces are almost equally close.
Such points go down a tree of groups of pieces instead. A flat cylinder encloses each group, and a
group that cannot be closer is skipped as a whole.

The result is the distance to a real point of the surface, so it is never too small. It is too large
by at most ``MARGIN_MM`` plus ``MARGIN`` times the distance. Memory does not depend on how far apart
the points and the surface are: at most ``_PAIRS`` pairs are worked on at once.

Time does depend on the surface. Where long triangles lie across each other, no group can be skipped,
and a few thousand of them take minutes. A search can therefore be given a moment at which it ends.
"""

from __future__ import annotations

import math
import time
from typing import Any

import numpy as np
import numpy.typing as npt
from scipy.spatial import cKDTree

Points = npt.NDArray[np.float64]
Index = npt.NDArray[np.int64]

MARGIN_MM = 0.001
MARGIN = 0.001

_THREADS = 2
_NEAREST = (16, 128)  # pieces proposed by the k-d tree, more for a few leftovers
_NEARBY = 4.0  # and how far it looks for them, in sizes of the largest piece
_BLOCK = 50_000  # points searched together
# Distances a k-d tree may have to look at for them. That takes half a second when its points are in one
# place, and up to ten times as long when they lie on a sphere around the points of the other surface.
_LOOKS = 200_000_000
_OVERVIEW = 3  # levels above the last one that give the first idea of a distance
_PAIRS = 1_000_000  # pairs of a point and a group, about 150 bytes each
_PIECES = 2_000_000  # pieces a surface is cut into at most
_TOGETHER = 8  # neighboring pieces that share one measurement far from the other surface
_FAR = 0.125  # far means that they extend over at most this part of the distance


class OutOfTime(Exception):  # an outcome, not an accident
    """A search did not end before the moment it was given."""


def _limit(best: Points) -> Points:
    """Only what is closer than this can improve a distance noticeably."""
    return best * (1.0 - MARGIN) - MARGIN_MM


def _bounds(points: Points, cylinders: Points) -> tuple[Points, Points]:
    """Smallest possible distance to what flat cylinders enclose, and the distance to their centers.

    A cylinder is a row of nine numbers: center (a point of the surface), axis, radius, and how far it
    reaches along the axis, from and to.
    """
    offset = points - cylinders[..., :3]
    squared = np.einsum("...i,...i->...", offset, offset)
    axial = np.einsum("...i,...i->...", offset, cylinders[..., 3:6])
    radial = np.maximum(np.sqrt(np.maximum(squared - axial * axial, 0.0)) - cylinders[..., 6], 0.0)
    axial = np.maximum(np.maximum(axial - cylinders[..., 8], cylinders[..., 7] - axial), 0.0)
    return np.sqrt(axial * axial + radial * radial), np.sqrt(squared)


class _Groups:
    """A tree with four branches everywhere: level 0 is the whole surface, the last level a few pieces."""

    def __init__(self, discs: Points) -> None:
        centers, normals, radii = discs[:, :3], discs[:, 3:6], discs[:, 6]
        self.depth = max(0, int(math.log(max(len(centers) / 2, 1), 4)))
        size = math.ceil(len(centers) / 4**self.depth)
        total = size * 4**self.depth
        members = (np.arange(total) * len(centers) // total).reshape(1, -1)  # a few appear twice
        for _ in range(2 * self.depth):  # halves every group across its longest side
            place = centers[members]
            longest = np.ptp(place, axis=1).argmax(axis=1)
            along = np.take_along_axis(place, longest[:, None, None], axis=2)[..., 0]
            half = members.shape[1] // 2
            order = np.argpartition(along, half, axis=1)
            members = np.take_along_axis(members, order, axis=1).reshape(-1, half)
        self.members: Index = members
        self.levels = [
            self._enclose(centers, normals, radii, members.reshape(4**level, -1))
            for level in range(self.depth + 1)
        ]
        # A few of the centers far down give a first idea of the distance
        self.overview = cKDTree(self.levels[max(0, self.depth - _OVERVIEW)][:, :3])

    @staticmethod
    def _enclose(centers: Points, normals: Points, radii: Points, members: Index) -> Points:
        """A cylinder around each group."""
        place, normal, radius = centers[members], normals[members], radii[members]
        offset = place - place.mean(axis=1, keepdims=True)
        # Spread of the centers and of the discs around them; its smallest direction is the axis
        spread = np.einsum("gsi,gsj->gij", offset, offset)
        disc = radius * radius / 4.0
        spread += disc.sum(axis=1)[:, None, None] * np.eye(3)
        spread -= np.einsum("gs,gsi,gsj->gij", disc, normal, normal)
        axis = np.linalg.eigh(spread)[1][:, :, 0]
        # The center of the piece in the middle, because that is a point of the surface
        middle = np.einsum("gsi,gsi->gs", offset, offset).argmin(axis=1)
        center = place[np.arange(len(place)), middle]
        offset = place - center[:, None]
        axial = np.einsum("gsi,gi->gs", offset, axis)
        radial = np.sqrt(np.maximum(np.einsum("gsi,gsi->gs", offset, offset) - axial * axial, 0.0))
        tilt = np.sqrt(np.maximum(1.0 - np.einsum("gsi,gi->gs", normal, axis) ** 2, 0.0))
        low, high = (axial - radius * tilt).min(axis=1), (axial + radius * tilt).max(axis=1)
        return np.column_stack([center, axis, (radial + radius).max(axis=1), low, high])


class _Pieces:
    """Flat pieces of a surface: ``radii`` reach from the centers to the farthest point of each piece.

    ``corners`` are further points of the surface that queries often coincide with.
    """

    until = math.inf  # when a search has to end, on the clock of time.monotonic

    def __init__(
        self, centers: Points, normals: Points, radii: Points, corners: Points | None = None
    ) -> None:
        self._centers, self._radii = centers, radii * 1.0001
        self._discs = np.column_stack([centers, normals, self._radii, np.zeros((len(centers), 2))])
        self._reach = float(self._radii.max())
        self._tree = cKDTree(centers)
        self._known = self._tree if corners is None else cKDTree(np.concatenate([centers, corners]))
        self._groups: _Groups | None = None

    def _exact(self, points: Points, pieces: Index) -> Points:
        """Distance of each point to the piece in the same row."""
        raise NotImplementedError

    def _check_time(self) -> None:
        """Between steps of a second or less, or of a few seconds for the largest surfaces."""
        if time.monotonic() > self.until:
            raise OutOfTime

    def _closest(self, tree: cKDTree, query: Points, count: int, reach: float) -> tuple[Points, Index]:
        """Distances to the closest points of a tree, infinite where fewer are in reach, and which they are.

        A tree cannot divide points in the same place, and looks at all of them for every query. So it is
        never asked for more at once than it could answer in time if all its points were in one place.
        """
        distance, point = np.empty((len(query), count)), np.empty((len(query), count), dtype=np.int64)
        step = min(_BLOCK, _LOOKS // tree.n + 1)
        for start in range(0, len(query), step):
            self._check_time()
            part = slice(start, start + step)
            found = tree.query(query[part], k=count, distance_upper_bound=reach, workers=_THREADS)
            distance[part], point[part] = (values.reshape(-1, count) for values in found)
        return distance, point

    def _search(self, points: npt.NDArray[Any], enough: float) -> Points:
        query = np.asarray(points, dtype=np.float64).reshape(-1, 3)
        # Edited surfaces are mostly identical with the original, and that is quickly found out
        result = self._closest(self._known, query, 1, MARGIN_MM)[0][:, 0]
        rest = np.flatnonzero(np.isinf(result))
        for start in range(0, len(rest), _BLOCK):
            part = rest[start : start + _BLOCK]
            result[part] = self._search_block(query[part], enough)
        return result

    def _search_block(self, query: Points, enough: float) -> Points:
        best = np.full(len(query), np.inf)
        rest = np.arange(len(query))
        for count in _NEAREST:
            best[rest], unseen = self._look_around(query[rest], best[rest], count)
            rest = rest[(unseen < _limit(best[rest])) & (best[rest] > enough)]
            # More neighbors only for a few leftovers close by; otherwise the groups are faster
            if len(rest) * 50 > len(self._centers) or np.isinf(best[rest]).any():
                break
        if rest.size:
            best[rest] = self._descend(query[rest], best[rest])
        return best

    def _look_around(self, query: Points, best: Points, count: int) -> tuple[Points, Points]:
        """Distances to the pieces with the closest centers, and how far away all others are at least."""
        count = min(count, len(self._centers))
        reach = _NEARBY * self._reach
        distance, piece = self._closest(self._tree, query, count, reach)
        best = np.minimum(best, distance[:, 0])  # the centers are part of the surface
        some = np.flatnonzero(np.isfinite(distance[:, 0]))
        if some.size:
            points, piece = query[some], np.minimum(piece[some], len(self._centers) - 1)
            lower, _ = _bounds(points[:, None], self._discs[piece])
            lower[~np.isfinite(distance[some])] = np.inf  # fewer pieces are that close
            # The most promising piece often excludes all others
            row, first = np.arange(len(some)), lower.argmin(axis=1)
            found = np.minimum(best[some], self._exact(points, piece[row, first]))
            lower[row, first] = np.inf
            row, column = np.nonzero(lower < _limit(found)[:, None])
            self._improve(found, row, self._exact(points[row], piece[row, column]))
            best[some] = found
        return best, np.minimum(distance[:, -1], reach) - self._reach

    @staticmethod
    def _improve(best: Points, row: Index, found: Points) -> None:
        """Enters the smallest distance of each row; equal rows follow each other."""
        if len(row):
            start = np.flatnonzero(np.r_[True, row[1:] != row[:-1]])
            row = row[start]
            best[row] = np.minimum(best[row], np.minimum.reduceat(found, start))

    def _descend(self, query: Points, best: Points) -> Points:
        """Follows all branches of the tree that may still lead to something closer."""
        if self._groups is None:
            self._groups = _Groups(self._discs)
        groups = self._groups
        far = np.flatnonzero(np.isinf(best))
        if far.size:
            best[far], _ = groups.overview.query(query[far], k=1, workers=_THREADS)
        waiting = [(0, np.arange(len(query)), np.zeros(len(query), dtype=np.int64))]
        while waiting:
            self._check_time()
            level, row, group = waiting.pop()
            last = level == groups.depth
            width = groups.members.shape[1] if last else 4
            if len(row) * width > _PAIRS and len(row) > 1:
                half = len(row) // 2
                waiting += [(level, row[half:], group[half:]), (level, row[:half], group[:half])]
                continue
            row = np.repeat(row, width)
            if last:
                branch, table = groups.members[group].reshape(-1), self._discs
            else:
                branch = (group[:, None] * 4 + np.arange(4)).reshape(-1)
                table = groups.levels[level + 1]
            lower, upper = _bounds(query[row], table[branch])
            self._improve(best, row, upper)
            keep = lower < _limit(best[row])
            row, branch = row[keep], branch[keep]
            if last:
                self._improve(best, row, self._exact(query[row], branch))
            elif len(row):
                waiting.append((level + 1, row, branch))
        return best


def _cut(corners: Points, largest: float) -> tuple[Points, Index]:
    """Halves triangles across their longest side until none reaches farther than ``largest``."""
    owner = np.arange(len(corners))
    pieces, owners = [], []
    while len(corners):
        big = np.linalg.norm(corners - corners.mean(axis=1, keepdims=True), axis=2).max(axis=1) > largest
        pieces.append(corners[~big])
        owners.append(owner[~big])
        corners, owner = corners[big], owner[big]
        side = np.linalg.norm(np.roll(corners, -1, axis=1) - corners, axis=2).argmax(axis=1)
        row = np.arange(len(corners))
        a, b, c = (corners[row, (side + i) % 3] for i in range(3))
        middle = (a + b) / 2.0
        corners = np.concatenate([np.stack([a, middle, c], axis=1), np.stack([middle, b, c], axis=1)])
        owner = np.concatenate([owner, owner])
    return np.concatenate(pieces), np.concatenate(owners)


class SurfaceDistance(_Pieces):
    """Distances to a triangle mesh. A search that is not done at ``until`` raises :class:`OutOfTime`."""

    def __init__(
        self, vertices: npt.NDArray[Any], faces: npt.NDArray[Any], *, until: float = math.inf
    ) -> None:
        if len(faces) == 0:
            raise ValueError("The surface has no triangles.")
        self.until = until
        self._vertices = np.asarray(vertices, dtype=np.float64)
        self._faces = np.asarray(faces, dtype=np.int64)
        corners = self._vertices[self._faces]
        start = corners[:, 0]
        ab, ac = corners[:, 1] - start, corners[:, 2] - start
        across = np.cross(ab, ac)
        double = np.linalg.norm(across, axis=1)
        d00, d01, d11 = (np.einsum("ij,ij->i", p, q) for p, q in ((ab, ab), (ab, ac), (ac, ac)))
        # Triangles without a noticeable area are treated as their three sides
        solid = double > 1e-7 * np.maximum(np.maximum(d00, d11), 1e-30)
        double_or_one = np.where(solid, double, 1.0)
        scale = np.where(solid, 1.0 / double_or_one**2, np.nan)
        inverse = np.stack([d11, -d01, d00], axis=1) * scale[:, None]
        self._triangles = np.column_stack([start, ab, ac, inverse])
        normals = np.where(solid[:, None], across / double_or_one[:, None], 0.0)

        radius = np.linalg.norm(corners - corners.mean(axis=1, keepdims=True), axis=2).max(axis=1)
        step = max(1.4 * float(np.median(radius)), math.sqrt(float(double.sum()) / 600_000), 1e-9)
        while np.where(radius > step, double / step**2 + 6.0 * radius / step, 1.0).sum() > max(
            _PIECES, 1.2 * len(radius)
        ):
            step *= 1.4
        pieces, self._owner = _cut(corners, step)
        centers = pieces.mean(axis=1)
        self._weights = 0.5 * np.linalg.norm(
            np.cross(pieces[:, 1] - pieces[:, 0], pieces[:, 2] - pieces[:, 0]), axis=1
        )
        radii = np.linalg.norm(pieces - centers[:, None], axis=2).max(axis=1)
        super().__init__(centers, normals[self._owner], radii, self._vertices[np.unique(self._faces)])

    def __call__(self, points: npt.NDArray[Any], exact_above: float = 0.0) -> Points:
        """Distances of the points. Below ``exact_above`` they may be larger than the margin allows."""
        return self._search(points, exact_above)

    def deviation_from(self, other: SurfaceDistance, largest: float = 0.0) -> tuple[float, float]:
        """Largest and mean distance of this surface from another one.

        The largest is that of all vertices and pieces, or the given value if none exceeds it. The mean
        is weighted by area. Far from the other surface, neighboring pieces are represented by their
        common center. The distance there differs from their average only in second order.
        """
        order = self._tree.indices  # neighbors in space follow each other
        first = np.arange(0, len(order), _TOGETHER)
        group = np.arange(len(order)) // _TOGETHER
        place, weight = self._centers[order], np.maximum(self._weights[order], 1e-30)
        middle = np.add.reduceat(place * weight[:, None], first) / np.add.reduceat(weight, first)[:, None]
        extent = np.linalg.norm(place - middle[group], axis=1) + self._radii[order]
        extent = np.maximum.reduceat(extent, first)
        rough = other(middle)

        # What no point of a piece exceeds: distances change by no more than the way between two points
        distance, bound = rough[group], (rough + extent)[group]
        measured = (extent > _FAR * rough)[group]

        def measure(chosen: npt.NDArray[np.bool_]) -> float:
            found = other(place[chosen])
            distance[chosen], bound[chosen] = found, found + self._radii[order[chosen]]
            return float(found.max(initial=largest))

        largest = measure(measured)
        mean = float(np.average(distance, weights=weight))
        # Far pieces matter for the largest distance only. The most promising ones usually settle it
        for share in (0.98, 0.0):
            chosen = ~measured & (bound > largest)
            if chosen.any():
                chosen &= bound >= np.quantile(bound[chosen], share)
                measured |= chosen
                largest = measure(chosen)
        limit = np.zeros(len(self._faces))
        np.maximum.at(limit, self._owner[order], bound)
        corners = np.unique(self._faces[limit > largest])
        return float(other(self._vertices[corners]).max(initial=largest)), mean

    def _exact(self, points: Points, pieces: Index) -> Points:
        triangle = self._triangles[self._owner[pieces]]
        ap, ab, ac, inverse = points - triangle[:, :3], triangle[:, 3:6], triangle[:, 6:9], triangle[:, 9:]
        d20, d21 = np.einsum("ij,ij->i", ap, ab), np.einsum("ij,ij->i", ap, ac)
        v = inverse[:, 0] * d20 + inverse[:, 1] * d21
        w = inverse[:, 1] * d20 + inverse[:, 2] * d21
        inside = (v >= 0) & (w >= 0) & (v + w <= 1)  # false where the area vanishes
        residual = ap - v[:, None] * ab - w[:, None] * ac
        squared = np.einsum("ij,ij->i", residual, residual)
        outside = np.flatnonzero(~inside)
        if outside.size:
            ab, ac, ap = ab[outside], ac[outside], ap[outside]
            best = np.full(outside.size, np.inf)
            for start, side in ((ap, ab), (ap, ac), (ap - ab, ac - ab)):
                length = np.einsum("ij,ij->i", side, side)
                along = np.einsum("ij,ij->i", start, side) / np.where(length > 0, length, 1.0)
                gap = start - np.clip(along, 0.0, 1.0)[:, None] * side
                best = np.minimum(best, np.einsum("ij,ij->i", gap, gap))
            squared[outside] = best
        return np.sqrt(squared)


class VoxelSurfaceDistance(_Pieces):
    """Distances to the outer faces of a set of voxels, in millimeters.

    Works in scaled index coordinates: voxel ``(i, j, k)`` is a box around
    ``(i, j, k) * spacing``.
    """

    def __init__(self, mask: npt.NDArray[Any], spacing: npt.ArrayLike) -> None:
        self.spacing = np.asarray(spacing, dtype=np.float64)
        padded = np.pad(np.asarray(mask) > 0, 1)
        centers, axes = [], []
        for axis in range(3):
            lower = np.take(padded, range(padded.shape[axis] - 1), axis=axis)
            upper = np.take(padded, range(1, padded.shape[axis]), axis=axis)
            found = np.argwhere(lower != upper).astype(np.float64) - 1.0
            found[:, axis] += 0.5
            centers.append(found)
            axes.append(np.full(len(found), axis))
        self.centers = np.concatenate(centers) * self.spacing
        self._axis = np.concatenate(axes)
        self._half = np.repeat(self.spacing[None, :] / 2, 3, axis=0)
        np.fill_diagonal(self._half, 0.0)
        super().__init__(self.centers, np.eye(3)[self._axis], np.linalg.norm(self._half, axis=1)[self._axis])

    def __call__(self, points: npt.NDArray[Any]) -> Points:
        return self._search(points, 0.0)

    def _exact(self, points: Points, pieces: Index) -> Points:
        beyond = np.abs(points - self._centers[pieces]) - self._half[self._axis[pieces]]
        beyond = np.maximum(beyond, 0.0)
        return np.sqrt(np.einsum("ij,ij->i", beyond, beyond))
