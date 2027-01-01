"""From voxels to surfaces and back.

:func:`mesh_from_mask` builds the smoothest closed surface that still respects the voxels:

1. Marching cubes on the mask itself. Every vertex sits halfway between a voxel inside and a
   voxel outside, i.e. on a voxel face. These positions are the anchors.
2. Low-pass (Taubin) smoothing in which no vertex may leave a ball of less than half a voxel
   around its anchor. After each pass the locally averaged inward or outward drift is taken
   back, so that thin vessels and membranes keep their caliber instead of collapsing.
3. A uniform offset, usually a few hundredths of a millimeter, that matches the enclosed
   volume to the volume of the voxels.
4. Simplification by edge collapse.
5. A second smoothing on the simplified surface. Its longer edges reach across the wide, flat
   steps that voxels leave on gently curved surfaces such as the scalp or the skull. Then the
   surface is simplified once more, because a smooth surface needs far fewer triangles.
6. Verification: the result must be an oriented 2-manifold, and the deviation from the voxel
   surface is measured in both directions. The few places beyond the tolerance are corrected
   one by one; if that is not enough the surface is rebuilt with less smoothing.

Small and thin components are processed on a grid twice as fine, and thick slices are first
interpolated between the outlines of neighboring slices.
"""

from __future__ import annotations

import threading
import time
from collections.abc import Sequence
from dataclasses import dataclass
from typing import Any

import fast_simplification
import numpy as np
import numpy.typing as npt
from scipy import ndimage, sparse
from scipy.spatial import cKDTree
from skimage.measure import marching_cubes
from trimesh.triangles import closest_point, points_to_barycentric

from neuroptra.imaging.geometry import apply_affine, bounding_box, spacing_of
from neuroptra.imaging.types import (
    Affine,
    Deviation,
    ImagingError,
    MaskArray,
    MeshBuild,
    MeshGeometry,
    MeshMetrics,
    NullProgress,
    Progress,
)
from neuroptra.meshing import topology
from neuroptra.meshing.distance import OutOfTime, SurfaceDistance, VoxelSurfaceDistance
from neuroptra.meshing.overlap import shared_volume
from neuroptra.meshing.raster import inside_at_voxels

ALGORITHM = {"name": "Constrained voxel surface", "version": "1.2"}
PREVIEW_TRIANGLES = 20_000
TARGET_TRIANGLES = 150_000
# Two smooth surfaces of 300,000 triangles each take 10 to 15 seconds. Only surfaces of long triangles
# that lie across each other take longer than this, and then it could be hours.
COMPARISON_SECONDS = 60.0

Array = npt.NDArray[Any]
_FINE_FACES = 90_000  # voxel faces that may be processed on the finer grid
_FINE_VOXELS = 48_000_000
_EVERYWHERE = np.ones((3, 3, 3), dtype=bool)  # voxels touching at a corner belong together
_decimation_lock = threading.Lock()  # the decimation library keeps its state in globals


@dataclass(frozen=True, slots=True)
class _Settings:
    rounds: tuple[int, ...]  # smoothing iterations, each group followed by drift removal
    limit: float  # how far a vertex may move from its anchor, in voxels
    simplify: float  # tolerance of the simplification, in voxels


_SMOOTH = _Settings((14, 14), 0.4, 0.05)
_LIGHT = _Settings((6,), 0.28, 0.04)
_RAW = _Settings((), 0.0, 0.01)
# Tried from the first entry on until a result is within tolerance. When a preset is repeated,
# the vertices around the places that were off get less room to move.
_PLANS: dict[str, tuple[tuple[str, _Settings], ...]] = {
    "standard": (("standard", _SMOOTH), ("standard", _SMOOTH), ("light", _LIGHT), ("none", _RAW)),
    "light": (("light", _LIGHT), ("light", _LIGHT), ("none", _RAW)),
    "none": (("none", _RAW),),
}
DEFAULT_TOLERANCE_VOXELS = 0.6
_COARSEN = (0.15, 0.2, 0.25)  # tolerance of the last simplification, in voxels


@dataclass(slots=True)
class _WorkGrid:
    mask: MaskArray  # padded with empty layers
    step: npt.NDArray[np.float64]  # voxel size in mm
    origin: npt.NDArray[np.float64]  # center of voxel (0, 0, 0) in mm along the original axes
    fine: bool


# ------------------------------------------------------------------ preparing the voxels


def _bridge_table() -> npt.NDArray[np.bool_]:
    """For each filling of a 2x2x2 block: do the filled voxels fall apart into groups?"""
    table = np.zeros(256, dtype=bool)
    for code in range(256):
        block = np.array([(code >> bit) & 1 for bit in range(8)]).reshape(2, 2, 2)
        table[code] = ndimage.label(block)[1] > 1
    return table


_BRIDGES = _bridge_table()


def _block_codes(mask: MaskArray) -> npt.NDArray[np.uint8]:
    nx, ny, nz = mask.shape
    codes = np.zeros((nx - 1, ny - 1, nz - 1), dtype=np.uint8)
    for bit in range(8):
        a, b, c = (bit >> 2) & 1, (bit >> 1) & 1, bit & 1
        codes |= (mask[a : nx - 1 + a, b : ny - 1 + b, c : nz - 1 + c] << bit).astype(np.uint8)
    return codes


def _double(mask: MaskArray) -> MaskArray:
    """Doubles the resolution and joins voxels of thin parts that touch only at an edge or corner."""
    core = ndimage.binary_opening(mask, ndimage.generate_binary_structure(3, 1)).astype(np.uint8)
    fine = mask.repeat(2, axis=0).repeat(2, axis=1).repeat(2, axis=2)
    places = np.argwhere(_BRIDGES[_block_codes(mask)] & (_block_codes(core) == 0))
    for bit in range(8):
        at = 2 * places + 1 + np.array([(bit >> 2) & 1, (bit >> 1) & 1, bit & 1])
        fine[at[:, 0], at[:, 1], at[:, 2]] = 1
    return fine


def _interpolate_slices(mask: MaskArray, axis: int, factor: int) -> MaskArray | None:
    """Shape-based interpolation: blends the outlines of neighboring slices."""
    slices = np.moveaxis(mask, axis, 0) > 0
    signed = np.empty(slices.shape, dtype=np.float32)
    for index, plane in enumerate(slices):
        if plane.any():
            signed[index] = ndimage.distance_transform_edt(plane) - ndimage.distance_transform_edt(~plane)
        else:
            signed[index] = -np.inf
    count = len(slices)
    position = (np.arange(count * factor) + 0.5) / factor - 0.5
    lower = np.clip(np.floor(position).astype(int), 0, count - 1)
    upper = np.minimum(lower + 1, count - 1)
    weight = np.clip(position - lower, 0.0, 1.0)[:, None, None].astype(np.float32)
    with np.errstate(invalid="ignore"):
        blended = (1 - weight) * signed[lower] + weight * signed[upper]
    # Next to an empty slice the outline simply ends halfway
    nearest = signed[np.where(weight[:, 0, 0] < 0.5, lower, upper)]
    ends = ~np.isfinite(blended)
    blended[ends] = nearest[ends]
    fine = blended > 0
    if ndimage.label(fine, _EVERYWHERE)[1] > ndimage.label(slices, _EVERYWHERE)[1]:
        return None  # a thin oblique structure would fall apart
    return np.moveaxis(fine, 0, axis).astype(np.uint8)


def _count_faces(mask: MaskArray) -> int:
    return sum(int(np.count_nonzero(np.diff(mask.view(np.int8), axis=axis))) for axis in range(3))


def _delicate(mask: MaskArray) -> npt.NDArray[np.bool_]:
    """Voxels of components that are too small or too thin for smoothing on their own grid."""
    labels, count = ndimage.label(mask, _EVERYWHERE)
    size = np.bincount(labels.reshape(-1), minlength=count + 1)
    core = ndimage.binary_opening(mask, ndimage.generate_binary_structure(3, 1))
    solid = np.bincount(labels[core], minlength=count + 1)
    chosen = (size < 3_000) | ((solid < 0.88 * size) & (size < 60_000))
    chosen[0] = False
    # Small ones first, as far as the budget goes (a component has at most 6 faces per voxel)
    order = np.argsort(size, kind="stable")
    order = order[chosen[order]]
    within = np.cumsum(np.minimum(6.0 * size[order], 3.0 * size[order] + 600)) <= 2.0 * _FINE_FACES
    keep = np.zeros(count + 1, dtype=bool)
    keep[order[within]] = True
    result: npt.NDArray[np.bool_] = keep[labels]
    return result


def _work_grids(
    mask: MaskArray, spacing: npt.NDArray[np.float64], smooth: bool
) -> tuple[list[_WorkGrid], str | None]:
    """Splits a cropped mask into the grids on which its surface is built."""
    margin = 3
    work = np.pad((mask > 0).astype(np.uint8), margin)
    origin = -margin * spacing
    if not smooth:
        return [_WorkGrid(work, spacing, origin, False)], None
    ratio = np.rint(spacing / spacing.min()).astype(int)
    axis = int(np.argmax(spacing))
    if spacing[axis] / spacing.min() >= 1.75 and work.size * ratio[axis] <= 80_000_000:
        interpolated = _interpolate_slices(work, axis, int(ratio[axis]))
        if interpolated is not None:
            step = spacing.copy()
            step[axis] /= ratio[axis]
            return [_WorkGrid(interpolated, step, origin + (step - spacing) / 2, False)], "slices"
    delicate = _delicate(work)
    grids = []
    box = bounding_box(delicate, margin)
    if box is not None:
        part = (work[box] & delicate[box]).astype(np.uint8)
        if part.size * 8 <= _FINE_VOXELS and _count_faces(part) <= _FINE_FACES:
            start = np.array([axis_range.start for axis_range in box])
            grids.append(_WorkGrid(_double(part), spacing / 2, origin + start * spacing - spacing / 4, True))
            work = (work & ~delicate).astype(np.uint8)
    if work.any():
        grids.append(_WorkGrid(work, spacing, origin, False))
    return grids, "fine" if grids[0].fine else None


# ---------------------------------------------------------------------- smoothing


def _averaging(vertex_count: int, faces: Array) -> sparse.csr_matrix:
    """Row-stochastic matrix that replaces a vertex by the mean of its neighbors."""
    start = faces.reshape(-1)
    end = faces[:, [1, 2, 0]].reshape(-1)
    matrix = sparse.csr_matrix(
        (np.ones(len(start), dtype=np.float32), (start, end)), shape=(vertex_count, vertex_count)
    )
    degree = np.maximum(np.asarray(matrix.sum(axis=1)).reshape(-1), 1.0)
    return (sparse.diags(1.0 / degree).astype(np.float32) @ matrix).tocsr()


def _pull_back(moved: Array, anchors: Array, reach: Array) -> Array:
    """Keeps every vertex inside the ellipsoid with semi-axes ``reach`` around its anchor."""
    offset = moved - anchors
    scaled = offset / reach
    relative = np.sqrt(np.einsum("ij,ij->i", scaled, scaled))
    far = relative > 1.0
    moved[far] = anchors[far] + offset[far] / relative[far, None]
    return moved


def _smooth(anchors: Array, faces: Array, reach: Array, rounds: tuple[int, ...], spread: int) -> Array:
    average = _averaging(len(anchors), faces)
    anchors = anchors.astype(np.float32)
    reach = reach.astype(np.float32)
    moved = anchors.copy()
    for iterations in rounds:
        for _ in range(iterations):
            for weight in (0.8, -0.82):  # shrink, then inflate: keeps large shapes in place
                moved += np.float32(weight) * (average @ moved - moved)
            moved = _pull_back(moved, anchors, reach)
        normals = topology.vertex_normals(moved, faces).astype(np.float32)
        drift = np.einsum("ij,ij->i", moved - anchors, normals)
        for _ in range(spread):
            drift = 0.5 * drift + 0.5 * (average @ drift)
        moved = _pull_back(moved - drift[:, None] * normals, anchors, reach)
    moved += np.float32(0.5) * (average @ moved - moved)
    return _pull_back(moved, anchors, reach)


def _match_volume(vertices: Array, faces: Array, target: float, anchors: Array, reach: Array) -> Array:
    """Moves the surface along its normals by the same amount everywhere until the volume fits."""
    result = vertices.astype(np.float64)
    for _ in range(3):
        missing = target - topology.signed_volume(result, faces)
        area = topology.surface_area(result, faces)
        if area <= 0 or abs(missing) < 1e-4 * target:
            break
        result = _pull_back(result + missing / area * topology.vertex_normals(result, faces), anchors, reach)
    return result


_TERRACE_REACH = 0.28  # how far the second smoothing may move a vertex, in voxels
_TERRACE_LIMIT = 0.45  # and how far it may be from its voxel face afterwards


def _level_terraces(
    vertices: Array, faces: Array, reference: VoxelSurfaceDistance, target: float, voxel: float
) -> Array:
    """Smooths the simplified surface along its normals.

    No vertex ends up farther than ``_TERRACE_LIMIT`` above or below its nearest voxel face:
    otherwise narrow ridges and grooves would melt away.
    """
    upright = topology.vertex_normals(vertices, faces)
    _, nearest = cKDTree(reference.centers).query(vertices)
    height = np.einsum("ij,ij->i", vertices - reference.centers[nearest], upright)
    average = _averaging(len(vertices), faces)
    anchors = vertices.astype(np.float32)
    moved = anchors.copy()
    normals = topology.vertex_normals(moved, faces).astype(np.float32)
    # The reach of the filter grows with the edge length and with the root of the iterations
    edge = float(np.linalg.norm(anchors[faces[:, 0]] - anchors[faces[:, 1]], axis=1).mean())
    iterations = int(np.clip(32 * (2.5 * voxel / edge) ** 2, 16, 72))
    for iteration in range(iterations):
        if iteration % 8 == 7:
            normals = topology.vertex_normals(moved, faces).astype(np.float32)
        for weight in (0.6, -0.62):
            step = np.einsum("ij,ij->i", average @ moved - moved, normals)
            moved += np.float32(weight) * step[:, None] * normals
    drift = np.einsum("ij,ij->i", moved - anchors, normals)
    for _ in range(6):
        drift = 0.5 * drift + 0.5 * (average @ drift)
    reach = np.full((len(anchors), 3), _TERRACE_REACH * voxel, dtype=np.float32)
    moved = _pull_back(moved - drift[:, None] * normals, anchors, reach)
    moved = _match_volume(moved, faces, target, anchors, 1.2 * reach)
    lift = np.einsum("ij,ij->i", moved - vertices, upright)
    limit = _TERRACE_LIMIT * voxel
    lift = np.clip(lift, np.minimum(-limit - height, 0.0), np.maximum(limit - height, 0.0))
    return vertices + lift[:, None] * upright


def _surface(
    grid: _WorkGrid, spacing: Array, settings: _Settings, target: float, tight: Array
) -> tuple[Array, Array]:
    """Smoothed surface of one grid, in mm along the voxel axes of the original mask."""
    # Meshing the outside joins voxels that touch along an edge instead of separating them
    vertices, faces, _, _ = marching_cubes(
        1.0 - grid.mask.astype(np.float32), 0.5, method="lorensen", allow_degenerate=True
    )
    faces = faces.astype(np.int64)
    anchors = vertices * grid.step + grid.origin
    voxel = 2.0 * grid.step if grid.fine else grid.step
    room = np.ones((len(anchors), 1))
    if len(tight):
        distance, _ = cKDTree(tight).query(anchors, distance_upper_bound=2.5 * float(spacing.max()))
        room[np.isfinite(distance)] = 0.5
    smooth = anchors
    if settings.rounds:
        reach = settings.limit * room * voxel
        # Twice the resolution needs more iterations for the same smoothing length
        rounds = tuple(2 * n for n in settings.rounds) if grid.fine else settings.rounds
        smooth = _smooth(anchors, faces, reach, rounds, 20 if grid.fine else 8)
    allowed = (0.5 if grid.fine else settings.limit + 0.05) * room * voxel
    return _match_volume(smooth, faces, target, anchors, allowed), faces


# ------------------------------------------------------------------------- simplification


def _simplify(vertices: Array, faces: Array, tolerance: float) -> tuple[Array, Array]:
    """Edge collapse to the given tolerance, or to about twice that for very large meshes."""
    if tolerance <= 0:
        return vertices, faces
    solid = topology.to_manifold(vertices, faces)
    if solid is None:
        return vertices, faces
    if len(faces) > 2 * TARGET_TRIANGLES:
        tolerance *= 2.0
    simpler = solid.simplify(tolerance)
    if simpler.num_tri() > TARGET_TRIANGLES:
        simpler = simpler.simplify(tolerance * 1.3)
    if simpler.is_empty() or simpler.volume() <= 0:
        return vertices, faces
    return topology.from_manifold(simpler)


def _coarsen(vertices: Array, faces: Array, voxel: float, target: float) -> tuple[Array, Array]:
    """Removes vertices that a smooth surface does not need. Large meshes are simplified more."""
    solid = topology.to_manifold(vertices, faces)
    if solid is None:
        return vertices, faces
    for share in _COARSEN:
        simpler = solid.simplify(share * voxel)
        if simpler.num_tri() <= TARGET_TRIANGLES:
            break
    if simpler.is_empty() or simpler.volume() <= 0:
        return vertices, faces
    vertices, faces = topology.from_manifold(simpler)
    missing = target - topology.signed_volume(vertices, faces)
    offset = float(np.clip(missing / topology.surface_area(vertices, faces), -0.05 * voxel, 0.05 * voxel))
    return vertices + offset * topology.vertex_normals(vertices, faces), faces


def _decimate(vertices: Array, faces: Array, target: int) -> tuple[Array, Array]:
    with _decimation_lock:
        points, triangles = fast_simplification.simplify(
            np.asarray(vertices, dtype=np.float64), np.asarray(faces, dtype=np.int32), target_count=target
        )
    return np.asarray(points), np.asarray(triangles)


def _cluster(vertices: Array, faces: Array, target: int) -> tuple[Array, Array]:
    """Merges all vertices within grid cells. Crude, but reaches any triangle count."""
    low = vertices.min(axis=0)
    size = float(np.sqrt(topology.surface_area(vertices, faces) / target))
    while True:
        cells = np.floor((vertices - low) / size).astype(np.int64)
        _, index = np.unique(cells, axis=0, return_inverse=True)
        index = index.reshape(-1)
        counts = np.bincount(index)
        merged = np.stack([np.bincount(index, vertices[:, a]) / counts for a in range(3)], axis=1)
        triangles = index[faces]
        keep = (
            (triangles[:, 0] != triangles[:, 1])
            & (triangles[:, 1] != triangles[:, 2])
            & (triangles[:, 2] != triangles[:, 0])
        )
        if keep.sum() <= target:
            return merged, triangles[keep]
        size *= 1.25


def preview_mesh(geometry: MeshGeometry) -> MeshGeometry:
    """At most 20 000 triangles, for display while the full mesh loads. Never measure on it."""
    if len(geometry.faces) <= PREVIEW_TRIANGLES:
        return MeshGeometry(geometry.vertices.copy(), geometry.faces.copy())
    vertices, faces = _decimate(geometry.vertices, geometry.faces, PREVIEW_TRIANGLES - 200)
    if len(faces) > PREVIEW_TRIANGLES or len(faces) == 0:
        vertices, faces = _cluster(
            geometry.vertices.astype(np.float64), geometry.faces.astype(np.int64), PREVIEW_TRIANGLES
        )
    vertices, faces = topology.compact(vertices, faces)
    return topology.as_geometry(vertices, faces)


# ---------------------------------------------------------------------------- the pipeline


class _Check:
    """Deviation between a mesh and the voxel surface, measured in both directions."""

    def __init__(
        self, vertices: Array, faces: Array, reference: VoxelSurfaceDistance, tolerance: float
    ) -> None:
        self.vertices, self.faces, self.tolerance = vertices, faces, tolerance
        self.centers = reference.centers  # of the voxel faces
        self._reference = reference
        self.from_voxels = SurfaceDistance(vertices, faces)(self.centers, exact_above=0.6 * tolerance)
        self.from_corners = reference(vertices)
        self.from_triangles = reference(vertices[faces].mean(axis=1))

    def replace(self, vertices: Array, faces: Array, moved: npt.NDArray[np.bool_]) -> None:
        """Measures again around ``moved`` vertices. New vertices and triangles are at the ends."""
        touched = moved[faces].any(axis=1)
        middle = vertices[faces].mean(axis=1)
        radius = np.linalg.norm(vertices[faces] - middle[:, None], axis=2).max(axis=1)
        self.from_corners = np.resize(self.from_corners, len(vertices))
        self.from_triangles = np.resize(self.from_triangles, len(faces))
        self.from_corners[moved] = self._reference(vertices[moved])
        self.from_triangles[touched] = self._reference(middle[touched])
        # Voxel faces whose closest point can have changed, and all triangles that can be closest now
        changed = cKDTree(middle[touched])
        reach = float(radius[touched].max()) + 2.0 * self.tolerance
        near, _ = changed.query(self.centers, distance_upper_bound=reach)
        again = np.isfinite(near)
        around, _ = changed.query(middle, distance_upper_bound=2.0 * reach + float(radius.max()))
        nearby = around <= 2.0 * reach + radius
        self.from_voxels[again] = SurfaceDistance(vertices, faces[nearby])(
            self.centers[again], exact_above=0.6 * self.tolerance
        )
        self.vertices, self.faces = vertices, faces

    @property
    def largest(self) -> float:
        return float(max(part.max() for part in (self.from_voxels, self.from_corners, self.from_triangles)))

    @property
    def mean(self) -> float:
        points = np.concatenate([self.from_corners, self.from_triangles])
        return float((self.from_voxels.mean() + points.mean()) / 2.0)

    @property
    def off(self) -> Array:
        """Positions where the deviation is too large."""
        middle = self.vertices[self.faces].mean(axis=1)
        return np.concatenate(
            [
                self.centers[self.from_voxels > self.tolerance],
                self.vertices[self.from_corners > self.tolerance],
                middle[self.from_triangles > self.tolerance],
            ]
        )

    def errors(self) -> tuple[Array, Array, Array, Array]:
        """The places that are too far away: triangle, weights of its corners, the way to go, and
        whether it leads to a voxel face that the surface has missed (or else back to any)."""
        vertices, faces = self.vertices, self.faces
        middle = vertices[faces].mean(axis=1)
        # Voxel faces that are too far from the surface: from the closest point of the surface
        goals = self.centers[self.from_voxels > self.tolerance]
        count = min(48, len(faces))
        _, near = cKDTree(middle).query(goals, k=count)
        near = near.reshape(len(goals), count)
        candidates = vertices[faces[near]].reshape(-1, 3, 3)
        closest = closest_point(candidates, np.repeat(goals, count, axis=0)).reshape(-1, count, 3)
        best = np.linalg.norm(closest - goals[:, None], axis=2).argmin(axis=1)
        row = np.arange(len(goals))
        triangle, point = near[row, best], closest[row, best]
        weights = np.clip(points_to_barycentric(vertices[faces[triangle]], point), 0.0, 1.0)
        # Parts of the surface that are too far from any voxel face: to the closest one
        corners = np.flatnonzero(self.from_corners > self.tolerance)
        inner = np.flatnonzero(self.from_triangles > self.tolerance)
        owner = np.zeros(len(vertices), dtype=np.int64)
        owner[faces] = np.arange(len(faces))[:, None]
        starts = np.concatenate([vertices[corners], middle[inner]])
        apart = np.concatenate([self.from_corners[corners], self.from_triangles[inner]])
        _, nearest = cKDTree(self.centers).query(starts)
        way = self.centers[nearest] - starts
        way *= (apart / np.maximum(np.linalg.norm(way, axis=1), 1e-9))[:, None]
        single = (faces[owner[corners]] == corners[:, None]).astype(np.float64)
        return (
            np.concatenate([triangle, owner[corners], inner]),
            np.concatenate([weights, single, np.full((len(inner), 3), 1.0 / 3.0)]),
            np.concatenate([goals - point, way]),
            np.arange(len(goals) + len(way)) < len(goals),
        )


def _pull(vertices: Array, corners: Array, weights: Array, step: Array) -> tuple[Array, Array]:
    """Moves points of triangles by ``step``, with the least movement of the corners."""
    part = weights / (weights**2).sum(axis=1, keepdims=True)
    total = np.bincount(corners.ravel(), part.ravel(), len(vertices))
    moved = total > 0
    result = vertices.copy()
    for axis in range(3):
        shift = np.bincount(corners.ravel(), (part**2 * step[:, axis, None]).ravel(), len(vertices))
        result[moved, axis] += shift[moved] / total[moved]
    return result, moved


def _insert(
    vertices: Array, faces: Array, triangle: Array, weights: Array, step: Array
) -> tuple[Array, Array, Array]:
    """Moves single points of the surface, which become vertices unless they are one already."""
    count = len(vertices)
    start = faces.reshape(-1) * count + faces[:, [1, 2, 0]].reshape(-1)
    order = np.argsort(start)
    used: set[int] = set()
    vertices, moved = vertices.copy(), np.zeros(count + len(triangle), dtype=bool)
    changed, added, new_vertices = {}, [], []
    for t, share, way in zip(triangle.tolist(), weights, step, strict=True):
        big, small = int(share.argmax()), int(share.argmin())
        if share[big] > 0.85:
            corner = int(faces[t, big])
            if not moved[corner]:
                vertices[corner] += way
                moved[corner] = True
            continue
        a, b, c = (int(faces[t, (small + 1 + k) % 3]) for k in range(3))  # c has the least weight
        split = [t]
        if share[small] < 0.1:  # on the edge from a to b, which a second triangle shares
            other = int(order[np.searchsorted(start, b * count + a, sorter=order)])
            split.append(other // 3)
        if used.intersection(split):
            continue
        used.update(split)
        new = count + len(new_vertices)
        new_vertices.append(share @ vertices[faces[t]] + way)
        moved[new] = True
        if len(split) == 2:
            across = int(faces[other // 3, (other + 2) % 3])
            changed[t], changed[split[1]] = (a, new, c), (b, new, across)
            added += [(new, b, c), (new, a, across)]
        else:
            changed[t] = (a, b, new)
            added += [(b, c, new), (c, a, new)]
    if new_vertices:
        vertices = np.concatenate([vertices, np.array(new_vertices)])
        faces = np.concatenate([faces, np.array(added, dtype=faces.dtype)])
        faces[list(changed)] = np.array(list(changed.values()), dtype=faces.dtype)
    return vertices, faces, moved[: len(vertices)]


def _bring_back(check: _Check, voxel: float) -> None:
    """Corrects the surface at the places where it is beyond the tolerance.

    First its vertices are pulled. What remains are details that have no vertex left, such as
    ridges one voxel wide. They get one again, the largest errors first.
    """
    for attempt in range(16):
        if check.largest <= check.tolerance:
            break
        vertices, faces = check.vertices, check.faces
        triangle, weights, way, to_voxel = check.errors()
        distance = np.maximum(np.linalg.norm(way, axis=1), 1e-9)
        if attempt < 2:
            step = way * np.maximum(1.0 - 0.96 * check.tolerance / distance, 0.0)[:, None]
            vertices, moved = _pull(vertices, faces[triangle], weights, step)
        else:
            goals = np.einsum("ij,ijk->ik", weights, vertices[faces[triangle]]) + way
            neighbors = cKDTree(goals).query_ball_point(goals, 1.5 * voxel)
            chosen = np.zeros(len(goals), dtype=bool)
            waiting = ~chosen
            for index in np.argsort(-distance):
                if waiting[index]:
                    chosen[index] = True
                    waiting[neighbors[index]] = False
            step = way * np.maximum(1.0 - 0.5 * check.tolerance / distance, 0.0)[:, None]
            lost, stray = chosen & to_voxel, chosen & ~to_voxel
            vertices, pulled = _pull(vertices, faces[triangle[stray]], weights[stray], step[stray])
            vertices, faces, moved = _insert(vertices, faces, triangle[lost], weights[lost], step[lost])
            moved[: len(pulled)] |= pulled
        check.replace(vertices, faces, moved)


def mesh_from_mask(
    mask: MaskArray,
    affine: Affine,
    *,
    smoothing: str = "standard",
    max_deviation_mm: float | None = None,
    progress: Progress | None = None,
) -> MeshBuild:
    """Builds a closed, manifold, outward oriented surface of a mask.

    ``deviation`` compares the surface with the faces of the voxels: how far the center of any
    voxel face is from the mesh, and how far the mesh is from the voxel faces. The voxel faces
    themselves are uncertain by half a voxel, so the default tolerance is a little more than that
    (0.6 of the largest voxel dimension). Meshes typically stay within 0.15 voxels on average.
    """
    progress = progress or NullProgress()
    if smoothing not in _PLANS:
        raise ImagingError("bad_option", "Smoothing must be 'none', 'light' or 'standard'.")
    if mask.ndim != 3:
        raise ImagingError("bad_mask", "The segmentation must be three-dimensional.")
    affine = np.asarray(affine, dtype=np.float64)
    spacing = spacing_of(affine)
    tolerance = (
        float(max_deviation_mm) if max_deviation_mm else DEFAULT_TOLERANCE_VOXELS * float(spacing.max())
    )
    progress.report(0.02, "Preparing the segmentation")
    box = bounding_box(mask)
    if box is None:
        raise ImagingError("empty_mask", "The segmentation is empty, so there is no surface to build.")
    # Everything below works in mm along the voxel axes of the cropped mask; the affine comes last
    cropped = mask[box]
    reference = VoxelSurfaceDistance(cropped, spacing)
    voxel_volume = float(np.prod(spacing))
    target_volume = float(np.count_nonzero(cropped)) * voxel_volume

    best: tuple[float, float, Array, Array, str, str | None] | None = None
    plan = _PLANS[smoothing]
    tight = np.zeros((0, 3))
    for number, (preset, settings) in enumerate(plan):
        start = 0.05 + 0.8 * number / len(plan)
        progress.report(start, "Extracting and smoothing the surface")
        grids, refined = _work_grids(cropped, spacing, smooth=bool(settings.rounds))
        parts, vertex_count = [], 0
        for grid in grids:
            inside = np.count_nonzero(grid.mask) * float(np.prod(grid.step))
            target = target_volume if len(grids) == 1 else inside
            part_vertices, part_faces = _surface(grid, spacing, settings, target, tight)
            parts.append((part_vertices, part_faces + vertex_count))
            vertex_count += len(part_vertices)
        vertices = np.concatenate([part[0] for part in parts])
        faces = np.concatenate([part[1] for part in parts])
        progress.report(start + 0.08, "Simplifying the surface")
        vertices, faces = _simplify(vertices, faces, settings.simplify * float(spacing.min()))
        if settings.rounds:
            progress.report(start + 0.11, "Smoothing the surface")
            vertices = _level_terraces(vertices, faces, reference, target_volume, float(spacing.min()))
            vertices, faces = _coarsen(vertices, faces, float(spacing.min()), target_volume)
        progress.report(start + 0.14, "Checking the surface")
        check = _Check(vertices, faces, reference, tolerance)
        if settings.rounds:
            _bring_back(check, float(spacing.max()))
        tight = check.off
        largest, mean = check.largest, check.mean
        if best is None or largest < best[0]:
            best = (largest, mean, check.vertices, check.faces, preset, refined)
        if largest <= tolerance:
            break
    assert best is not None
    largest, mean, vertices, faces, preset, refined = best

    notes: list[str] = []
    if preset != smoothing:
        notes.append(
            f"Smoothing was reduced from '{smoothing}' to '{preset}' to stay close to the segmentation."
        )
    if largest > tolerance:
        notes.append(
            f"The surface departs from the segmentation by up to {largest:.2f} mm, more than the "
            f"tolerance of {tolerance:.2f} mm."
        )
    if refined == "slices":
        notes.append("Outlines were interpolated between slices because the slices are thick.")

    world = apply_affine(affine, vertices / spacing + np.array([part.start for part in box]))
    if np.linalg.det(affine[:3, :3]) < 0:
        faces = faces[:, ::-1]
    geometry = topology.as_geometry(world, faces)
    if not topology.is_solid(geometry):
        raise ImagingError("mesh_failed", "No closed surface could be built from this segmentation.")
    metrics = topology.measure(geometry)
    if metrics.volume_mm3 is not None:
        voxels = float(np.count_nonzero(cropped)) * float(abs(np.linalg.det(affine[:3, :3])))
        difference = metrics.volume_mm3 / voxels - 1.0
        metrics.extra["voxel_volume_mm3"] = voxels
        metrics.extra["volume_difference_percent"] = round(100.0 * difference, 3)
        if abs(difference) > 0.05:
            notes.append(
                "The structure is only one or two voxels thick: the volume of the surface differs "
                f"from the segmentation by {100 * difference:+.0f}%."
            )
    metrics.extra["algorithm"] = {**ALGORITHM, "smoothing": preset, "refinement": refined}
    progress.report(0.9, "Preparing the preview")
    preview = preview_mesh(geometry)
    progress.report(1.0, "Surface ready")
    return MeshBuild(geometry, preview, metrics, Deviation(largest, mean, tolerance), notes)


# --------------------------------------------------------------------- mesh to mask, comparison


def mesh_metrics(geometry: MeshGeometry) -> MeshMetrics:
    """All metrics of a surface whose parts can overlap. Its volume is the space inside: what parts share
    counts once, and what cavities share is taken off once.

    ``extra["overlap_mm3"]`` tells how much was taken off for that, less than 0 when something was added for
    the cavities. It is None when that could not be measured, so that the volume may count something more
    than once, and missing when nothing was found.
    """
    metrics = topology.measure(geometry)
    if metrics.volume_mm3 is None or metrics.components < 2:
        return metrics
    shared = shared_volume(geometry)
    if shared is None or shared != 0:
        metrics.extra["overlap_mm3"] = shared
        metrics.volume_mm3 -= shared or 0.0
    return metrics


def mask_from_mesh(geometry: MeshGeometry, dims: Sequence[int], affine: Affine) -> MaskArray:
    """Marks the voxels whose center lies inside a closed surface."""
    metrics = topology.edge_report(len(geometry.vertices), geometry.faces)
    if len(geometry.faces) == 0:
        raise ImagingError("empty_mesh", "The mesh is empty.")
    if metrics.boundary or metrics.non_manifold or metrics.misoriented:
        raise ImagingError(
            "mesh_not_closed", "Only a closed surface has an inside. Repair the holes in this mesh first."
        )
    points = apply_affine(np.linalg.inv(affine), geometry.vertices)
    return inside_at_voxels(points, geometry.faces, dims)


def mesh_deviation(a: MeshGeometry, b: MeshGeometry, tolerance_mm: float) -> Deviation:
    """Surface distance between two meshes, measured in both directions.

    Measured from the vertices and from evenly spread points of each surface to the closest point of
    the other one. The largest distance is never too small and at most 0.1 % plus 0.001 mm too large.
    The mean is weighted by area.

    Raises ``comparison_too_long`` after ``COMPARISON_SECONDS``. There is no preliminary result: the
    largest distance found by then would be too small.
    """
    if len(a.faces) == 0 or len(b.faces) == 0:
        raise ImagingError("empty_mesh", "Both meshes need at least one triangle to be compared.")
    until = time.monotonic() + COMPARISON_SECONDS
    first, second = (SurfaceDistance(mesh.vertices, mesh.faces, until=until) for mesh in (a, b))
    try:
        largest, mean = first.deviation_from(second)
        largest, back = second.deviation_from(first, largest)
    except OutOfTime:
        raise ImagingError(
            "comparison_too_long", "The distance between these surfaces could not be measured in time."
        ) from None
    return Deviation(largest, (mean + back) / 2.0, float(tolerance_mm))
