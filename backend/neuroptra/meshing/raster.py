"""Exact voxelization of closed surfaces.

Rays run along the first voxel axis through every voxel center. Each triangle that a ray
crosses contributes +1 or -1 depending on its orientation, and the running sum is the
winding number at the voxel centers behind it.

Rays that hit an edge or a vertex exactly are decided by symbolic perturbation: the ray is
treated as if shifted by an infinitesimal amount, with the same outcome for all triangles
that share the edge. No crossing is therefore counted twice or missed.

Besides its result, one byte for each voxel, the work takes memory for the surface only, however
large the image is: about 100 bytes for each triangle and up to about 60 MB for the rays that are
tested at once, whatever the size of a triangle. The sums along the rays are taken in place, where
the surface is.
"""

from __future__ import annotations

from collections.abc import Iterator, Sequence
from typing import Any

import numpy as np
import numpy.typing as npt

_CHUNK = 250_000  # pairs of a ray and a triangle that are tested at once; each takes up to 250 bytes


class TooManyPairs(Exception):  # an outcome, not an accident
    """More pairs of a ray and a triangle would have to be tested than the caller allows."""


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
    points: npt.NDArray[np.float64], faces: npt.NDArray[np.int64], ny: int, nz: int, most: int | None = None
) -> Iterator[tuple[npt.NDArray[Any], ...]]:
    """Yields (first index, j, k, sign) of ray and triangle crossings in chunks.

    With ``most`` it raises :class:`TooManyPairs` before it begins with more pairs than that.
    """
    py, pz = points[:, 1][faces], points[:, 2][faces]
    y0 = np.clip(np.ceil(py.min(axis=1)), 0, ny).astype(np.int64)
    y1 = np.clip(np.floor(py.max(axis=1)), -1, ny - 1).astype(np.int64)
    z0 = np.clip(np.ceil(pz.min(axis=1)), 0, nz).astype(np.int64)
    z1 = np.clip(np.floor(pz.max(axis=1)), -1, nz - 1).astype(np.int64)
    width = np.maximum(y1 - y0 + 1, 0)
    count = width * np.maximum(z1 - z0 + 1, 0)
    del py, pz, y1, z1  # each as long as the list of triangles, and not needed while the rays are tested
    order = np.flatnonzero(count)
    total = np.cumsum(count[order])  # pairs of a ray and a triangle, up to and with each triangle
    pairs = int(total[-1]) if total.size else 0
    if most is not None and pairs > most:
        raise TooManyPairs
    for begin in range(0, pairs, _CHUNK):
        end = min(begin + _CHUNK, pairs)
        # The triangles with rays in this portion. A large one goes on from one portion to the next
        first = int(np.searchsorted(total, begin, side="right"))
        last = int(np.searchsorted(total, end, side="left"))
        chosen = order[first : last + 1]
        earlier = total[first : last + 1] - count[chosen]  # pairs before each of these triangles
        skipped = np.maximum(begin - earlier, 0)  # its rays that earlier portions have tested
        n = np.minimum(end - earlier, count[chosen]) - skipped
        t = np.repeat(chosen, n)
        step = np.arange(end - begin) + np.repeat(skipped - (np.cumsum(n) - n), n)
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


def _changes(
    points: npt.NDArray[np.float64],
    faces: npt.NDArray[Any],
    dims: Sequence[int],
    dtype: type[np.signedinteger[Any]],
) -> tuple[npt.NDArray[Any], tuple[slice, slice, slice] | None, int]:
    """Where the winding number changes along the rays, and by how much.

    Returns the changes at all voxel centers, the part of the grid that has any, and the largest
    number of crossings on one ray. Sums wrap around in a small ``dtype``; no winding number is
    larger than the number of crossings on its ray.
    """
    nx, ny, nz = (int(n) for n in dims[:3])
    changes = np.zeros((nx, ny, nz), dtype=dtype)
    flat = changes.reshape(-1)
    crossed = np.zeros(ny * nz, dtype=np.int64)
    low, high = np.array([nx, ny, nz]), np.array([-1, -1, -1])
    for x, j, k, sign in _crossings(points, np.asarray(faces, dtype=np.int64), ny, nz):
        crossed += np.bincount(j * nz + k, minlength=crossed.size)
        first = np.clip(np.ceil(x), 0, nx).astype(np.int64)
        within = first < nx  # a crossing behind the last voxel changes nothing in the grid
        if not within.any():
            continue
        index = np.stack([first[within], j[within], k[within]])
        low, high = np.minimum(low, index.min(axis=1)), np.maximum(high, index.max(axis=1))
        # Seen along the ray the surface is entered through triangles that face backwards
        np.subtract.at(flat, (index[0] * ny + index[1]) * nz + index[2], sign[within].astype(dtype))
    most = int(crossed.max(initial=0))
    if high[0] < 0:
        return changes, None, most
    xs, ys, zs = (slice(int(a), int(b) + 1) for a, b in zip(low, high, strict=True))
    return changes, (xs, ys, zs), most


def _winding(
    points: npt.NDArray[np.float64],
    faces: npt.NDArray[Any],
    dims: Sequence[int],
    dtype: type[np.signedinteger[Any]],
) -> tuple[npt.NDArray[Any], int]:
    """Winding numbers counted in ``dtype``, and the largest number of crossings on one ray.

    The numbers are right if ``dtype`` can count that many crossings.
    """
    winding, box, most = _changes(points, faces, dims, dtype)
    if box is not None:
        part = winding[box]
        np.cumsum(part, axis=0, dtype=dtype, out=part)
        if part[-1].any():  # the surface goes on behind the grid: its rays keep what they have collected
            winding[box[0].stop :, box[1], box[2]] = part[-1]
    return winding, most


def ways_through(
    points: npt.NDArray[np.float64], faces: npt.NDArray[Any], ny: int, nz: int, most: int
) -> tuple[npt.NDArray[np.int64], npt.NDArray[np.int64], npt.NDArray[np.float64]]:
    """The rays through a closed surface, cut where they cross it.

    Returns for each piece the ray, which is ``j * nz + k``, the winding number there, and the length.
    Raises :class:`TooManyPairs` when ``most`` pairs of a ray and a triangle are not enough. It takes
    up to about 100 bytes for each crossing.
    """
    found = [
        (x, j * nz + k, sign.astype(np.int8))
        for x, j, k, sign in _crossings(points, np.asarray(faces, dtype=np.int64), ny, nz, most)
    ]
    if not found:
        return np.zeros(0, dtype=np.int64), np.zeros(0, dtype=np.int64), np.zeros(0)
    x, ray, sign = (np.concatenate(part) for part in zip(*found, strict=True))
    order = np.lexsort((x, ray))
    x, ray = x[order], ray[order]
    # Seen along the ray the surface is entered through triangles that face backwards. Behind the last
    # crossing of a ray the sum is zero again
    winding = -np.cumsum(sign[order], dtype=np.int64)
    return ray[:-1], winding[:-1], np.where(ray[1:] == ray[:-1], np.diff(x), 0.0)


def winding_at_voxels(
    points: npt.NDArray[np.float64], faces: npt.NDArray[Any], dims: Sequence[int]
) -> npt.NDArray[np.signedinteger[Any]]:
    """Winding number of a closed surface at all voxel centers. ``points`` are voxel coordinates.

    Takes one byte per voxel: the numbers come as int8. Only where a ray crosses the surface more
    than 127 times, which no sound model does, they come as int32 and take four.
    """
    winding, most = _winding(points, faces, dims, np.int8)
    if most > np.iinfo(np.int8).max:  # a sum along such a ray may have left what one byte counts
        del winding
        winding, _ = _winding(points, faces, dims, np.int32)
    return winding


def inside_at_voxels(
    points: npt.NDArray[np.float64], faces: npt.NDArray[Any], dims: Sequence[int]
) -> npt.NDArray[np.uint8]:
    """1 at the voxel centers inside a closed surface, where its winding number is not zero.

    ``points`` are voxel coordinates. Takes one byte per voxel, which is the result.
    """
    changes, box, most = _changes(points, faces, dims, np.int8)
    inside: npt.NDArray[np.uint8]
    if most > 255:  # a winding number of 256 would look like zero in one byte
        del changes
        inside = (_winding(points, faces, dims, np.int32)[0] != 0).astype(np.uint8)
        return inside
    inside = changes.view(np.uint8)
    if box is None:
        return inside
    part = changes[box]
    winding = np.zeros(part.shape[1:], dtype=np.int8)
    for plane in part:  # one after the other along the rays, so that nothing else is as large as the grid
        winding += plane
        plane[...] = winding != 0
    if winding.any():  # the surface goes on behind the grid: its rays keep what they have collected
        inside[box[0].stop :, box[1], box[2]] = winding != 0
    return inside
