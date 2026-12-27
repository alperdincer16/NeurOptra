"""Exact voxelization of closed surfaces.

Rays run along the first voxel axis through every voxel center. Each triangle that a ray
crosses contributes +1 or -1 depending on its orientation, and the running sum is the
winding number at the voxel centers behind it.

Rays that hit an edge or a vertex exactly are decided by symbolic perturbation: the ray is
treated as if shifted by an infinitesimal amount, with the same outcome for all triangles
that share the edge. No crossing is therefore counted twice or missed.
"""

from __future__ import annotations

from collections.abc import Iterator, Sequence
from typing import Any

import numpy as np
import numpy.typing as npt

_CHUNK = 4_000_000


def _edge_side(
    points: npt.NDArray[np.float64], u: npt.NDArray[Any], v: npt.NDArray[Any], y: Any, z: Any
) -> npt.NDArray[np.bool_]:
    """Whether (y, z) lies to the left of the directed edges u -> v, never undecided."""
    low, high = np.minimum(u, v), np.maximum(u, v)
    ay, az = points[low, 1], points[low, 2]
    dy, dz = points[high, 1] - ay, points[high, 2] - az
    value = dy * (z - az) - dz * (y - ay)
    # Shift of the query by (eps, eps^2) where the point is exactly on the line
    tie = np.where(dz != 0, dz < 0, dy > 0)
    left = np.where(value != 0, value > 0, tie)
    result: npt.NDArray[np.bool_] = left == (u < v)
    return result


def _crossings(
    points: npt.NDArray[np.float64], faces: npt.NDArray[np.int64], ny: int, nz: int
) -> Iterator[tuple[npt.NDArray[Any], ...]]:
    """Yields (first index, j, k, sign) of ray and triangle crossings in chunks."""
    py, pz = points[:, 1][faces], points[:, 2][faces]
    y0 = np.clip(np.ceil(py.min(axis=1)), 0, ny).astype(np.int64)
    y1 = np.clip(np.floor(py.max(axis=1)), -1, ny - 1).astype(np.int64)
    z0 = np.clip(np.ceil(pz.min(axis=1)), 0, nz).astype(np.int64)
    z1 = np.clip(np.floor(pz.max(axis=1)), -1, nz - 1).astype(np.int64)
    width = np.maximum(y1 - y0 + 1, 0)
    count = width * np.maximum(z1 - z0 + 1, 0)
    order = np.flatnonzero(count)
    total = np.cumsum(count[order])
    start = 0
    while start < len(order):
        done = total[start - 1] if start else 0
        end = max(int(np.searchsorted(total, done + _CHUNK, side="right")), start + 1)
        chosen = order[start:end]
        start = end
        n = count[chosen]
        t = np.repeat(chosen, n)
        step = np.arange(int(n.sum())) - np.repeat(np.cumsum(n) - n, n)
        j = y0[t] + step % width[t]
        k = z0[t] + step // width[t]
        a, b, c = faces[t, 0], faces[t, 1], faces[t, 2]
        ab = _edge_side(points, a, b, j, k)
        bc = _edge_side(points, b, c, j, k)
        ca = _edge_side(points, c, a, j, k)
        hit = np.flatnonzero((ab == bc) & (bc == ca))
        if hit.size == 0:
            continue
        a, b, c, j, k, sign = a[hit], b[hit], c[hit], j[hit], k[hit], np.where(ab[hit], 1, -1)
        # Depth of the crossing from the plane of the triangle
        e1, e2 = points[b] - points[a], points[c] - points[a]
        normal = np.cross(e1, e2)
        with np.errstate(divide="ignore", invalid="ignore"):
            x = (
                points[a, 0]
                - (normal[:, 1] * (j - points[a, 1]) + normal[:, 2] * (k - points[a, 2])) / normal[:, 0]
            )
        corners = np.stack([points[a, 0], points[b, 0], points[c, 0]])
        x = np.where(np.isfinite(x), x, corners.mean(axis=0))
        x = np.clip(x, corners.min(axis=0), corners.max(axis=0))
        yield x, j, k, sign


def winding_at_voxels(
    points: npt.NDArray[np.float64], faces: npt.NDArray[Any], dims: Sequence[int]
) -> npt.NDArray[np.int32]:
    """Winding number of a closed surface at all voxel centers. ``points`` are voxel coordinates."""
    nx, ny, nz = (int(n) for n in dims[:3])
    change = np.zeros((nx + 1) * ny * nz, dtype=np.float64)
    for x, j, k, sign in _crossings(points, np.asarray(faces, dtype=np.int64), ny, nz):
        first = np.clip(np.ceil(x), 0, nx).astype(np.int64)
        flat = (first * ny + j) * nz + k
        change += np.bincount(flat, weights=sign, minlength=change.size)
    # Seen along the ray the surface is entered through triangles that face backwards
    steps = np.rint(change).astype(np.int32).reshape(nx + 1, ny, nz)
    return -np.cumsum(steps, axis=0)[:nx]
