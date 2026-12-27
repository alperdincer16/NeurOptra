"""Exact distances from points to surfaces, without a compiled spatial index.

Both searches work the same way: a k-d tree over sample points of the surface proposes
candidates, the distance to each candidate element is computed exactly, and the result is
accepted once no element outside the candidates can be closer. Otherwise the search widens.
"""

from __future__ import annotations

from typing import Any

import numpy as np
import numpy.typing as npt
from scipy.spatial import cKDTree

Points = npt.NDArray[np.float64]
_THREADS = 2
_FIRST_K = 6


def _segment_parameter(ap: Points, ab: Points) -> Points:
    length = np.einsum("ij,ij->i", ab, ab)
    t = np.einsum("ij,ij->i", ap, ab) / np.where(length > 0, length, 1.0)
    return np.clip(t, 0.0, 1.0)


def points_to_triangles(p: Points, a: Points, b: Points, c: Points) -> Points:
    """Distance of each point to the triangle in the same row."""
    ab, ac, ap = b - a, c - a, p - a
    d00 = np.einsum("ij,ij->i", ab, ab)
    d01 = np.einsum("ij,ij->i", ab, ac)
    d11 = np.einsum("ij,ij->i", ac, ac)
    d20 = np.einsum("ij,ij->i", ap, ab)
    d21 = np.einsum("ij,ij->i", ap, ac)
    denominator = d00 * d11 - d01 * d01
    safe = np.where(denominator > 0, denominator, 1.0)
    v = (d11 * d20 - d01 * d21) / safe
    w = (d00 * d21 - d01 * d20) / safe
    inside = (denominator > 0) & (v >= 0) & (w >= 0) & (v + w <= 1)
    residual = ap - v[:, None] * ab - w[:, None] * ac
    squared = np.einsum("ij,ij->i", residual, residual)
    outside = np.flatnonzero(~inside)
    if outside.size:
        best = np.full(outside.size, np.inf)
        ab, ac, ap = ab[outside], ac[outside], ap[outside]
        bc, bp = ac - ab, ap - ab
        for origin, edge in ((ap, ab), (ap, ac), (bp, bc)):
            r = origin - _segment_parameter(origin, edge)[:, None] * edge
            best = np.minimum(best, np.einsum("ij,ij->i", r, r))
        squared[outside] = best
    return np.sqrt(np.maximum(squared, 0.0))


class SurfaceDistance:
    """Distances to a triangle mesh."""

    def __init__(self, vertices: npt.NDArray[Any], faces: npt.NDArray[Any]) -> None:
        self._v = np.asarray(vertices, dtype=np.float64)
        self._f = np.asarray(faces, dtype=np.int64)
        if len(self._f) == 0:
            raise ValueError("The surface has no triangles.")
        corners = self._v[self._f]
        centers = corners.mean(axis=1)
        radius = np.linalg.norm(corners - centers[:, None, :], axis=2).max(axis=1)
        area = 0.5 * np.linalg.norm(
            np.cross(corners[:, 1] - corners[:, 0], corners[:, 2] - corners[:, 0]), axis=1
        )
        # Large triangles get several samples so that every point has one within ``step``
        step = max(1.05 * float(np.median(radius)), float(np.sqrt(area.sum() / 600_000)), 1e-9)
        level = np.clip(np.ceil(radius / step - 1e-9).astype(np.int64), 1, 256)
        samples, owners, weights_mm2 = [], [], []
        for n in np.unique(level):
            chosen = np.flatnonzero(level == n)
            if n == 1:
                samples.append(centers[chosen])
                owners.append(chosen)
                weights_mm2.append(area[chosen])
                continue
            # Centers of the n*n similar sub-triangles
            i, j = np.meshgrid(np.arange(n), np.arange(n), indexing="ij")
            upward = i + j < n
            downward = i + j < n - 1
            u = np.concatenate([(i[upward] + 1 / 3) / n, (i[downward] + 2 / 3) / n])
            v = np.concatenate([(j[upward] + 1 / 3) / n, (j[downward] + 2 / 3) / n])
            weights = np.stack([1 - u - v, u, v], axis=1)
            samples.append(np.einsum("sk,tkd->tsd", weights, corners[chosen]).reshape(-1, 3))
            owners.append(np.repeat(chosen, len(weights)))
            weights_mm2.append(np.repeat(area[chosen] / len(weights), len(weights)))
        self._samples = np.concatenate(samples)
        self._owner = np.concatenate(owners)
        self._weights = np.concatenate(weights_mm2)
        # No point of a triangle is farther than this from the nearest of its samples
        self._radius = (radius / level)[self._owner] * 1.0001
        self._reach = float(self._radius.max())
        self._tree = cKDTree(self._samples)

    def samples(self) -> tuple[Points, Points]:
        """Points spread evenly over the surface and the area each of them stands for."""
        return self._samples, self._weights

    def __call__(self, points: npt.NDArray[Any], exact_above: float = 0.0) -> Points:
        """Distances of the points. Below ``exact_above`` they may be slightly too large, never too small."""
        query = np.asarray(points, dtype=np.float64).reshape(-1, 3)
        result = np.empty(len(query))
        for start in range(0, len(query), 100_000):
            block = slice(start, min(start + 100_000, len(query)))
            result[block] = self._block(query[block], exact_above)
        return result

    def _block(self, query: Points, exact_above: float) -> Points:
        best = np.full(len(query), np.inf)
        pending = np.arange(len(query))
        k = min(_FIRST_K, len(self._samples))
        while pending.size:
            distance, index = self._tree.query(query[pending], k=k, workers=_THREADS)
            distance, index = distance.reshape(len(pending), -1), index.reshape(len(pending), -1)
            # Samples lie on the surface: a triangle can only win if it reaches below the first distance
            row, column = np.nonzero(distance - self._radius[index] <= distance[:, :1])
            triangles = self._f[self._owner[index[row, column]]]
            exact = points_to_triangles(
                query[pending[row]],
                self._v[triangles[:, 0]],
                self._v[triangles[:, 1]],
                self._v[triangles[:, 2]],
            )
            closest = np.minimum.reduceat(exact, np.flatnonzero(np.r_[True, row[1:] != row[:-1]]))
            best[pending] = np.minimum(best[pending], closest)
            if k >= len(self._samples):
                break
            uncertain = distance[:, -1] < best[pending] + self._reach
            pending = pending[uncertain & (best[pending] > exact_above)]
            k = min(k * 4, len(self._samples))
        return best


class VoxelSurfaceDistance:
    """Distances to the outer faces of a set of voxels, in millimetres.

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
        self._reach = float(np.linalg.norm(self._half, axis=1).max()) * 1.0001
        self._tree = cKDTree(self.centers)

    def __call__(self, points: npt.NDArray[Any]) -> Points:
        query = np.asarray(points, dtype=np.float64).reshape(-1, 3)
        best = np.full(len(query), np.inf)
        pending = np.arange(len(query))
        k = min(_FIRST_K, len(self.centers))
        while pending.size:
            distance, index = self._tree.query(query[pending], k=k, workers=_THREADS)
            distance, index = distance.reshape(len(pending), -1), index.reshape(len(pending), -1)
            offset = np.abs(query[pending][:, None, :] - self.centers[index]) - self._half[self._axis[index]]
            exact = np.linalg.norm(np.maximum(offset, 0.0), axis=2)
            best[pending] = np.minimum(best[pending], exact.min(axis=1))
            if k >= len(self.centers):
                break
            pending = pending[distance[:, -1] < best[pending] + self._reach]
            k = min(k * 4, len(self.centers))
        return best
