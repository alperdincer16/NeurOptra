"""Distances to surfaces: exact against brute force, bounded in memory whatever the distance."""

from __future__ import annotations

import time
import tracemalloc

import numpy as np
import pytest
import trimesh

from neuroptra.imaging.types import Deviation, MeshGeometry
from neuroptra.meshing.build import mesh_deviation
from neuroptra.meshing.distance import MARGIN, MARGIN_MM, SurfaceDistance, VoxelSurfaceDistance

Array = np.ndarray


def to_triangle(p: Array, a: Array, b: Array, c: Array) -> Array:
    """Distance of every point to one triangle, by the regions of its corners, sides and inside."""
    normal = np.cross(b - a, c - a)
    best = np.full(len(p), np.inf)
    for start, end in ((a, b), (b, c), (c, a)):
        side = end - start
        t = np.clip((p - start) @ side / max(side @ side, 1e-300), 0, 1)
        best = np.minimum(best, np.linalg.norm(p - start - t[:, None] * side, axis=1))
    size = np.linalg.norm(normal)
    if size > 1e-12:
        normal = normal / size
        signs = [np.cross(end - start, p - start) @ normal for start, end in ((a, b), (b, c), (c, a))]
        over = np.all([sign >= 0 for sign in signs], axis=0)
        best[over] = np.abs((p[over] - a) @ normal)
    return best


def brute_force(p: Array, vertices: Array, faces: Array) -> Array:
    return np.min([to_triangle(p, *vertices[face]) for face in faces], axis=0)


def bumpy(subdivisions: int, size: float = 30.0) -> tuple[Array, Array]:
    ball = trimesh.creation.icosphere(subdivisions=subdivisions, radius=1.0)
    x, y, z = ball.vertices.T
    radius = size * (1 + 0.08 * np.sin(5 * x + 1) * np.sin(6 * y) * np.sin(4 * z))
    return ball.vertices * radius[:, None] * [1.0, 1.25, 0.9], np.asarray(ball.faces)


def slab() -> tuple[Array, Array]:
    """A long thin box: slivers of 200 x 0.05 mm next to large triangles."""
    box = trimesh.creation.box(extents=(200.0, 40.0, 0.05))
    return np.asarray(box.vertices), np.asarray(box.faces)


def with_empty_triangles() -> tuple[Array, Array]:
    vertices, faces = bumpy(1)
    vertices = np.vstack([vertices, [[50, 0, 0], [60, 0, 0], [70, 0, 0]]])
    n = len(vertices)
    return vertices, np.vstack([faces, [[n - 3, n - 2, n - 1], [n - 1, n - 1, n - 1]]])


@pytest.mark.parametrize("shape", [lambda: bumpy(2), lambda: bumpy(3), slab, with_empty_triangles])
@pytest.mark.parametrize("spread", [0.0, 0.3, 3.0, 40.0, 400.0])
def test_distances_agree_with_brute_force(shape: object, spread: float) -> None:
    vertices, faces = shape()  # type: ignore[operator]
    rng = np.random.default_rng(int(spread * 10))
    corners = vertices[faces[rng.integers(len(faces), size=250)]]
    weights = rng.dirichlet([1, 1, 1], size=len(corners))
    points = np.einsum("ij,ijk->ik", weights, corners) + rng.normal(0, 1, (len(corners), 3)) * spread
    points = np.vstack([points, vertices[:20], [[0, 0, 0]]])
    found, true = SurfaceDistance(vertices, faces)(points), brute_force(points, vertices, faces)
    assert (found >= true - 1e-9).all()  # never too small
    assert (found <= true * (1 + MARGIN) + MARGIN_MM + 1e-9).all()


@pytest.mark.parametrize("spacing", [(1.0, 1.0, 1.0), (0.5, 0.7, 3.0)])
@pytest.mark.parametrize("spread", [0.4, 5.0, 200.0])
def test_distances_to_voxels_agree_with_brute_force(spacing: tuple[float, ...], spread: float) -> None:
    rng = np.random.default_rng(3)
    mask = rng.random((9, 8, 7)) < 0.35
    step = np.array(spacing)
    surface = VoxelSurfaceDistance(mask, spacing)
    points = rng.uniform(-1, 9, (300, 3)) * step + rng.normal(0, spread, (300, 3))
    true = np.full(len(points), np.inf)
    padded = np.pad(mask, 1)
    for index in np.argwhere(mask):
        for axis in range(3):
            for side in (-1, 1):
                other = index + 1
                other[axis] += side
                if padded[tuple(other)]:
                    continue
                center, half = index * step, step / 2
                center[axis] += side * half[axis]
                half = np.where(np.arange(3) == axis, 0.0, half)
                gap = np.maximum(np.abs(points - center) - half, 0)
                true = np.minimum(true, np.linalg.norm(gap, axis=1))
    found = surface(points)
    assert (found >= true - 1e-9).all()
    assert (found <= true * (1 + MARGIN) + MARGIN_MM + 1e-9).all()


def geometry(vertices: Array, faces: Array) -> MeshGeometry:
    return MeshGeometry(np.asarray(vertices, dtype=np.float32), np.asarray(faces, dtype=np.uint32))


def test_the_largest_deviation_is_that_of_the_farthest_vertex() -> None:
    vertices, faces = bumpy(3)
    other_vertices, other_faces = bumpy(2, size=11.0)
    a, b = geometry(vertices, faces), geometry(other_vertices + np.array([3, 1, -2]), other_faces)
    there = brute_force(a.vertices.astype(float), b.vertices.astype(float), b.faces.astype(int)).max()
    back = brute_force(b.vertices.astype(float), a.vertices.astype(float), a.faces.astype(int)).max()
    true = max(there, back)
    for deviation in (mesh_deviation(a, b, 1.0), mesh_deviation(b, a, 1.0)):
        assert true - 1e-6 <= deviation.max_mm <= true * (1 + MARGIN) + 2 * MARGIN_MM


def test_the_mean_deviation_of_two_spheres() -> None:
    small = trimesh.creation.icosphere(subdivisions=5, radius=20.0)
    for radius in (20.5, 60.0):
        large = trimesh.creation.icosphere(subdivisions=5, radius=radius)
        found = mesh_deviation(
            geometry(small.vertices, small.faces), geometry(large.vertices, large.faces), 1
        )
        assert found.mean_mm == pytest.approx(radius - 20, rel=0.003, abs=0.01)
        assert found.max_mm == pytest.approx(radius - 20, rel=0.003, abs=0.03)


def test_the_same_surface_has_no_deviation() -> None:
    surface = geometry(*bumpy(4))
    deviation = mesh_deviation(surface, surface, 1.0)
    assert deviation.max_mm == 0 and deviation.mean_mm == 0


def cut_away() -> tuple[MeshGeometry, MeshGeometry]:
    """A structure of which only the uppermost part is left, as after a large resection."""
    vertices, faces = bumpy(6, size=70.0)
    whole = trimesh.Trimesh(vertices, faces, process=False)
    rest = whole.submesh([whole.triangles_center[:, 2] > 52], append=True)
    return geometry(rest.vertices, rest.faces), geometry(vertices, faces)


def around_the_center() -> tuple[MeshGeometry, MeshGeometry]:
    """The worst case for a search: every part of the outer surface is equally close."""
    inner = trimesh.creation.icosphere(subdivisions=3, radius=0.5)
    outer = trimesh.creation.icosphere(subdivisions=6, radius=60.0)
    return geometry(inner.vertices, inner.faces), geometry(outer.vertices, outer.faces)


def watched(a: MeshGeometry, b: MeshGeometry) -> Deviation:
    """The deviation, which may take neither much memory nor much time."""
    tracemalloc.start()
    began = time.monotonic()
    try:
        deviation = mesh_deviation(a, b, 1.0)
        _, peak = tracemalloc.get_traced_memory()
    finally:
        tracemalloc.stop()
    assert peak < 400e6
    assert time.monotonic() - began < 30
    return deviation


@pytest.mark.parametrize("surfaces", [cut_away, around_the_center])
def test_memory_stays_small_far_apart(surfaces: object) -> None:
    a, b = surfaces()  # type: ignore[operator]
    deviation = watched(a, b)
    lowest = b.vertices[np.argsort(b.vertices[:, 2])[:100]].astype(float)  # farthest from what is left
    farthest = brute_force(lowest, a.vertices.astype(float), a.faces.astype(int)).max()
    assert farthest - 1e-6 <= deviation.max_mm <= farthest * (1 + MARGIN) + 0.01


def test_memory_stays_small_with_a_gap_between_fine_surfaces() -> None:
    ball = trimesh.creation.uv_sphere(radius=40.0, count=[225, 225])
    assert len(ball.faces) > 200_000
    away = [0, 0, 280]  # 200 mm of air between the balls
    deviation = watched(geometry(ball.vertices, ball.faces), geometry(ball.vertices + away, ball.faces))
    assert 280 - 1e-4 <= deviation.max_mm <= 280 * (1 + MARGIN) + 0.01
