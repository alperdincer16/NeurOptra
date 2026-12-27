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
   steps that voxels leave on gently curved surfaces such as the scalp or the skull.
6. Verification: the result must be an oriented 2-manifold, and the deviation from the voxel
   surface is measured in both directions. Where it exceeds the tolerance step 5 is undone; if
   that is not enough the surface is rebuilt with less smoothing.

Small and thin components are processed on a grid twice as fine, and thick slices are first
interpolated between the outlines of neighboring slices.
"""

from __future__ import annotations

import threading
from collections.abc import Sequence
from dataclasses import dataclass
from typing import Any

import fast_simplification
import numpy as np
import numpy.typing as npt
from scipy import ndimage, sparse
from scipy.spatial import cKDTree
from skimage.measure import marching_cubes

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
from neuroptra.meshing.distance import SurfaceDistance, VoxelSurfaceDistance
from neuroptra.meshing.raster import winding_at_voxels

ALGORITHM = {"name": "Constrained voxel surface", "version": "1.1"}
PREVIEW_TRIANGLES = 20_000
TARGET_TRIANGLES = 150_000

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


def _level_terraces(
    vertices: Array, faces: Array, reference: VoxelSurfaceDistance, target: float, voxel: float
) -> Array:
    """Smooths the simplified surface along its normals, never beyond half a voxel from the voxels."""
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
    for _ in range(3):
        off = reference(moved) > 0.5 * voxel
        if not off.any():
            break
        moved[off] = 0.5 * (moved[off] + vertices[off])
    return moved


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
        self._faces, self._reference, self._tolerance = faces, reference, tolerance
        self._points = np.concatenate([vertices, vertices[faces].mean(axis=1)])
        surface = SurfaceDistance(vertices, faces)
        self._from_voxels = surface(reference.centers, exact_above=0.6 * tolerance)
        self._from_mesh = reference(self._points)

    def update(self, vertices: Array, moved: npt.NDArray[np.bool_]) -> None:
        """Measures again where vertices were moved."""
        touched = moved[self._faces].any(axis=1)
        changed = np.concatenate([moved, touched])
        corners = vertices[self._faces[touched]]
        centers = corners.mean(axis=1)
        self._points[changed] = np.concatenate([vertices[moved], centers])
        self._from_mesh[changed] = self._reference(self._points[changed])
        reach = float(np.linalg.norm(corners - centers[:, None], axis=2).max()) + 2.0 * self._tolerance
        near, _ = cKDTree(centers).query(self._reference.centers, distance_upper_bound=reach)
        again = np.isfinite(near)
        surface = SurfaceDistance(vertices, self._faces)
        self._from_voxels[again] = surface(self._reference.centers[again], exact_above=0.6 * self._tolerance)

    @property
    def largest(self) -> float:
        return float(max(self._from_voxels.max(), self._from_mesh.max()))

    @property
    def mean(self) -> float:
        return float((self._from_voxels.mean() + self._from_mesh.mean()) / 2.0)

    @property
    def off(self) -> Array:
        """Positions where the deviation is too large."""
        return np.concatenate(
            [
                self._reference.centers[self._from_voxels > self._tolerance],
                self._points[self._from_mesh > self._tolerance],
            ]
        )


def _undo_where_off(vertices: Array, before: Array, check: _Check, reach: float) -> Array:
    """Takes the second smoothing back around the places where it went too far."""
    undone = np.zeros(len(vertices), dtype=bool)
    for _ in range(3):
        off = check.off
        if not len(off):
            break
        distance, _ = cKDTree(off).query(vertices, distance_upper_bound=reach)
        near = np.isfinite(distance) & ~undone
        if not near.any():
            break  # the surface was off before the second smoothing already
        vertices = np.where(near[:, None], before, vertices)
        check.update(vertices, near)
        undone |= near
    return vertices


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
        before = vertices
        if settings.rounds:
            progress.report(start + 0.11, "Smoothing the surface")
            vertices = _level_terraces(before, faces, reference, target_volume, float(spacing.min()))
        progress.report(start + 0.14, "Checking the surface")
        check = _Check(vertices, faces, reference, tolerance)
        if settings.rounds:
            vertices = _undo_where_off(vertices, before, check, 3.0 * float(spacing.max()))
        tight = check.off
        largest, mean = check.largest, check.mean
        if best is None or largest < best[0]:
            best = (largest, mean, vertices, faces, preset, refined)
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
    return topology.measure(geometry)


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
    winding = winding_at_voxels(points, geometry.faces, dims)
    return (winding != 0).astype(np.uint8)


def mesh_deviation(a: MeshGeometry, b: MeshGeometry, tolerance_mm: float) -> Deviation:
    """Symmetric surface distance between two meshes.

    Measured from the vertices and from evenly spread points of each surface to the exact
    closest point of the other one. The mean is weighted by area.
    """
    if len(a.faces) == 0 or len(b.faces) == 0:
        raise ImagingError("empty_mesh", "Both meshes need at least one triangle to be compared.")
    surfaces = SurfaceDistance(a.vertices, a.faces), SurfaceDistance(b.vertices, b.faces)
    largest, means = 0.0, []
    for this, other, mesh in ((surfaces[0], surfaces[1], a), (surfaces[1], surfaces[0], b)):
        samples, weights = this.samples()
        distance = other(samples)
        used = np.unique(mesh.faces.reshape(-1))
        largest = max(largest, float(distance.max()), float(other(mesh.vertices[used]).max()))
        means.append(float(np.average(distance, weights=np.maximum(weights, 1e-30))))
    return Deviation(largest, sum(means) / 2.0, float(tolerance_mm))
