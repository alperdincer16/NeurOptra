"""Surfaces from masks: closed, true to the voxels, in the right place, and back to voxels."""

from __future__ import annotations

import time

import manifold3d
import numpy as np
import pytest
from imaging_helpers import ball, centroid, dice, world
from scipy.spatial.transform import Rotation

from neuroptra.imaging.types import ImagingError, MeshBuild, MeshGeometry, NullProgress
from neuroptra.meshing import topology
from neuroptra.meshing.build import (
    DEFAULT_TOLERANCE_VOXELS,
    PREVIEW_TRIANGLES,
    _insert,
    mask_from_mesh,
    mesh_deviation,
    mesh_from_mask,
    mesh_metrics,
    preview_mesh,
)
from neuroptra.meshing.codec import decode_npmg, decode_npst, encode_npmg, encode_npst
from neuroptra.meshing.raster import winding_at_voxels

QUIET = NullProgress()


def solid(geometry: MeshGeometry) -> manifold3d.Manifold:
    """The judgment of an independent library: a valid solid, or the test fails."""
    mesh = manifold3d.Mesh(np.asarray(geometry.vertices, np.float32), np.asarray(geometry.faces, np.uint32))
    result = manifold3d.Manifold(mesh)
    assert result.status() == manifold3d.Error.NoError
    return result


def checked(mask: np.ndarray, affine: np.ndarray, **options: object) -> MeshBuild:
    """Builds a mesh and checks everything that must hold for every mesh."""
    build = mesh_from_mask(mask, affine, progress=QUIET, **options)  # type: ignore[arg-type]
    metrics = build.metrics
    assert metrics.watertight and metrics.manifold
    assert metrics.boundary_edges == metrics.non_manifold_edges == metrics.degenerate_triangles == 0
    shape = solid(build.geometry)
    voxels = np.count_nonzero(mask) * abs(np.linalg.det(affine[:3, :3]))
    assert metrics.volume_mm3 is not None and metrics.volume_mm3 > 0
    assert shape.volume() == pytest.approx(metrics.volume_mm3, rel=1e-3)
    assert build.deviation.max_mm <= build.deviation.tolerance_mm
    assert len(build.preview.faces) <= PREVIEW_TRIANGLES
    assert metrics.extra["voxel_volume_mm3"] == pytest.approx(voxels)
    return build


OBLIQUE = np.eye(4)
OBLIQUE[:3, :3] = Rotation.from_euler("xyz", [25, -10, 40], degrees=True).as_matrix() @ np.diag(
    [0.9, 1.1, 1.4]
)
OBLIQUE[:3, 3] = [-20, 5, -30]
MIRRORED = np.diag([-1.0, 1, 1, 1])
MIRRORED[:3, 3] = [40, -20, 0]


@pytest.mark.parametrize(
    ("affine", "radius"),
    [(np.eye(4), 15.0), (OBLIQUE, 15.0), (MIRRORED, 12.0), (np.diag([0.5, 0.5, 0.5, 1]), 6.0)],
)
def test_a_ball_keeps_volume_place_and_shape(affine: np.ndarray, radius: float) -> None:
    dims = (45, 45, 45)
    center = (affine @ [22, 22, 22, 1])[:3]
    mask = ball(dims, affine, center, radius)
    build = checked(mask, affine)
    np.testing.assert_allclose(centroid(build.geometry), center, atol=0.1)
    true = 4 / 3 * np.pi * radius**3
    assert build.metrics.volume_mm3 == pytest.approx(true, rel=0.012)
    distance = np.linalg.norm(build.geometry.vertices - center, axis=1)
    spacing = np.linalg.norm(affine[:3, :3], axis=0).max()
    assert np.abs(distance - radius).max() < 0.7 * spacing
    assert np.abs(distance - radius).mean() < 0.2 * spacing
    # A true sphere has 4 pi r^2; a staircase would have half as much again
    assert build.metrics.area_mm2 == pytest.approx(4 * np.pi * radius**2, rel=0.04)
    if affine is not MIRRORED:
        assert dice(mask_from_mesh(build.geometry, dims, affine), mask) > 0.985


@pytest.mark.parametrize("radius", [0.6, 0.9, 1.4, 2.5])
def test_thin_vessels_survive(radius: float) -> None:
    dims, affine = (50, 40, 60), np.eye(4)
    points = world(dims, affine)
    height = points[..., 2]
    x, y = 25 + 8 * np.sin(height / 9), 20 + 6 * np.cos(height / 7)
    mask = ((points[..., 0] - x) ** 2 + (points[..., 1] - y) ** 2 <= radius**2).astype(np.uint8)
    mask[:, :, :4] = mask[:, :, -4:] = 0
    build = checked(mask, affine)
    from scipy import ndimage

    pieces = ndimage.label(mask, np.ones((3, 3, 3)))[1]
    assert build.metrics.components == pieces
    assert abs(build.metrics.extra["volume_difference_percent"]) < 6


def test_a_membrane_of_one_voxel_stays_closed() -> None:
    dims, affine = (60, 60, 60), np.eye(4)
    distance = np.linalg.norm(world(dims, affine) - 30, axis=-1)
    from scipy import ndimage

    outer = distance <= 24
    shell = (outer & ~ndimage.binary_erosion(outer, np.ones((3, 3, 3)))).astype(np.uint8)
    build = checked(shell, affine)
    assert build.metrics.extra["volume_difference_percent"] == pytest.approx(0, abs=3)
    # An outer and an inner wall
    assert build.metrics.components == 2


def _rough_block() -> np.ndarray:
    """A solid body with ridges and grooves that are one voxel wide, like the crowns of narrow gyri."""
    mask = np.zeros((64, 60, 44), dtype=np.uint8)
    mask[8:56, 8:52, 8:30] = 1
    mask[12:52:5, 12:48, 30:34] = 1  # ridges on the upper side
    mask[14:52:5, 12:48, 8:12] = 0  # grooves in the lower side
    mask[8:10, 12:48:6, 12:26:5] = 0  # pits in one flank
    mask[56:59, 12:48:6, 12:26:5] = 1  # thorns on the other
    return mask


def test_narrow_ridges_and_grooves_are_kept() -> None:
    mask, affine = _rough_block(), np.eye(4)
    build = checked(mask, affine)
    assert build.metrics.extra["algorithm"]["smoothing"] == "standard" and not build.notes
    assert build.deviation.max_mm <= build.deviation.tolerance_mm
    again = mask_from_mesh(build.geometry, mask.shape, affine)
    assert dice(again, mask) > 0.98
    assert again[12, 20:40, 32].all()  # a ridge
    assert not again[14, 20:40, 9].any()  # a groove


def test_a_surface_never_passes_through_itself() -> None:
    dims, affine = (48, 48, 48), np.eye(4)
    distance = np.linalg.norm(world(dims, affine) - 24, axis=-1)
    membrane = ((distance > 17.5) & (distance <= 18.7)).astype(np.uint8)
    for mask in (membrane, _rough_block()):
        geometry = mesh_from_mask(mask, affine, progress=QUIET).geometry
        fine = tuple(3 * n for n in mask.shape)
        winding = winding_at_voxels(3.0 * geometry.vertices.astype(np.float64) + 0.137, geometry.faces, fine)
        assert set(np.unique(winding)) == {0, 1}


def test_details_get_their_own_vertices() -> None:
    cube = manifold3d.Manifold.cube((6.0, 6.0, 6.0))
    vertices, faces = topology.from_manifold(cube)
    top = np.flatnonzero((vertices[faces][:, :, 2] == 6.0).all(axis=1))
    # The middle of one triangle of the upper side goes up by 3: a pyramid on half of the side
    weights = np.full((1, 3), 1 / 3)
    new_vertices, new_faces, moved = _insert(vertices, faces, top[:1], weights, np.array([[0.0, 0.0, 3.0]]))
    assert (len(new_vertices), len(new_faces), int(moved.sum())) == (9, 14, 1)
    raised = topology.to_manifold(new_vertices, new_faces)
    assert raised is not None and raised.volume() == pytest.approx(216 + 18 * 3 / 3)
    # The middle of the diagonal is on two triangles: a pyramid on the whole side
    corners = vertices[faces[top[0]]]
    lengths = [np.linalg.norm(corners[(k + 1) % 3] - corners[(k + 2) % 3]) for k in range(3)]
    weights = np.full((1, 3), 0.5)
    weights[0, int(np.argmax(lengths))] = 0.0
    new_vertices, new_faces, moved = _insert(vertices, faces, top[:1], weights, np.array([[0.0, 0.0, 3.0]]))
    assert (len(new_vertices), len(new_faces), int(moved.sum())) == (9, 14, 1)
    raised = topology.to_manifold(new_vertices, new_faces)
    assert raised is not None and raised.volume() == pytest.approx(216 + 36 * 3 / 3)


def test_thick_slices_are_interpolated() -> None:
    affine = np.diag([1.0, 1, 4, 1])
    mask = ball((50, 50, 14), affine, (25, 25, 26), 17)
    build = checked(mask, affine)
    assert any("interpolated" in note for note in build.notes)
    distance = np.linalg.norm(build.geometry.vertices - np.array([25, 25, 26]), axis=1)
    assert np.abs(distance - 17).mean() < 0.9


@pytest.mark.parametrize("smoothing", ["none", pytest.param("light", marks=pytest.mark.slow), "standard"])
def test_awkward_masks(smoothing: str) -> None:
    rng = np.random.default_rng(4)
    noise = (rng.random((16, 16, 16)) < 0.35).astype(np.uint8)
    corners = np.zeros((6, 6, 6), dtype=np.uint8)  # voxels that touch at an edge and at a corner
    corners[1, 1, 1] = corners[2, 2, 1] = corners[3, 3, 2] = 1
    single = np.zeros((5, 5, 5), dtype=np.uint8)
    single[2, 2, 2] = 1
    full = np.ones((8, 9, 10), dtype=np.uint8)  # reaches every border
    for mask in (noise, corners, single, full):
        build = mesh_from_mask(mask, np.eye(4), smoothing=smoothing, progress=QUIET)
        assert build.metrics.watertight and build.metrics.manifold
        solid(build.geometry)
        assert build.deviation.max_mm <= build.deviation.tolerance_mm or build.notes


def test_a_tighter_tolerance_is_respected_or_reported() -> None:
    mask = ball((28, 28, 28), np.eye(4), (14, 14, 14), 8)
    mask[14:16, 14:16, 14:27] = 1
    build = mesh_from_mask(mask, np.eye(4), max_deviation_mm=0.2, progress=QUIET)
    assert build.deviation.tolerance_mm == 0.2
    assert build.deviation.max_mm <= 0.2 or any("tolerance" in note for note in build.notes)
    assert DEFAULT_TOLERANCE_VOXELS <= 0.6


def test_bad_masks_are_refused() -> None:
    with pytest.raises(ImagingError, match="empty"):
        mesh_from_mask(np.zeros((5, 5, 5), np.uint8), np.eye(4), progress=QUIET)
    with pytest.raises(ImagingError):
        mesh_from_mask(np.ones((5, 5, 5), np.uint8), np.eye(4), smoothing="extreme", progress=QUIET)


@pytest.mark.slow
def test_a_brain_sized_mask_is_fast_and_light() -> None:
    dims, affine = (256, 256, 256), np.eye(4)
    p = (world(dims, affine) - 128) / [65, 85, 60]
    folds = 0.05 * np.sin(p[..., 0] * 17) * np.sin(p[..., 1] * 21) * np.sin(p[..., 2] * 19)
    mask = ((p**2).sum(axis=-1) + folds < 1).astype(np.uint8)
    start = time.perf_counter()
    build = checked(mask, affine)
    assert time.perf_counter() - start < 15  # about 4 s on an idle machine
    assert build.metrics.triangle_count <= 160_000


# ------------------------------------------------------------------------------- back to voxels


def test_voxelization_marks_centers_inside() -> None:
    rng = np.random.default_rng(0)
    for number in range(4):
        shape = manifold3d.Manifold.sphere(9 + number, 40) + manifold3d.Manifold.cube(
            [15, 6, 9], True
        ).rotate(rng.uniform(-90, 90, 3).tolist()).translate((8, 3, 0))
        shape -= manifold3d.Manifold.sphere(4, 24).translate((3, 2, 1))
        mesh = shape.to_mesh()
        vertices = np.asarray(mesh.vert_properties)[:, :3] + 20.03
        geometry = MeshGeometry(vertices.astype(np.float32), np.asarray(mesh.tri_verts).astype(np.uint32))
        mask = mask_from_mesh(geometry, (45, 42, 40), np.eye(4))
        assert mask.sum() == pytest.approx(shape.volume(), rel=0.02)
        # A point is inside if a ray from it crosses the surface an odd number of times
        index = rng.integers(0, [45, 42, 40], (400, 3))
        assert (mask[tuple(index.T)] == _inside(geometry, index.astype(float))).all()


def _inside(geometry: MeshGeometry, points: np.ndarray) -> np.ndarray:
    ray = np.array([0.3713, 0.5571, 0.7429])
    a, b, c = (geometry.vertices[geometry.faces[:, n]].astype(float) for n in range(3))
    normal = np.cross(b - a, c - a)
    result = []
    for point in points:
        with np.errstate(divide="ignore", invalid="ignore"):
            t = np.einsum("ij,ij->i", a - point, normal) / (normal @ ray)
        hit = point + t[:, None] * ray
        same = [
            np.einsum("ij,ij->i", np.cross(end - start, hit - start), normal) >= 0
            for start, end in ((a, b), (b, c), (c, a))
        ]
        result.append(np.count_nonzero((t > 0) & same[0] & same[1] & same[2]) % 2)
    return np.array(result)


def test_an_open_surface_has_no_inside() -> None:
    geometry = mesh_from_mask(
        ball((20, 20, 20), np.eye(4), (10, 10, 10), 6), np.eye(4), progress=QUIET
    ).geometry
    with pytest.raises(ImagingError) as problem:
        mask_from_mesh(MeshGeometry(geometry.vertices, geometry.faces[5:]), (20, 20, 20), np.eye(4))
    assert problem.value.code == "mesh_not_closed"


# ---------------------------------------------------------------------- measuring and comparing


def test_metrics_of_known_and_broken_shapes() -> None:
    cube = manifold3d.Manifold.cube([2, 3, 4]).to_mesh()
    vertices = np.asarray(cube.vert_properties, np.float32)[:, :3]
    faces = np.asarray(cube.tri_verts, np.uint32)
    metrics = mesh_metrics(MeshGeometry(vertices, faces))
    assert metrics.volume_mm3 == pytest.approx(24) and metrics.area_mm2 == pytest.approx(52)
    assert metrics.bounds == ((0, 0, 0), (2, 3, 4)) and metrics.components == 1
    opened = mesh_metrics(MeshGeometry(vertices, faces[1:]))
    assert not opened.watertight and opened.volume_mm3 is None and opened.boundary_edges == 3
    doubled = mesh_metrics(MeshGeometry(vertices, np.concatenate([faces, faces[:1]])))
    assert not doubled.manifold and doubled.non_manifold_edges > 0


def test_deviation_between_concentric_balls() -> None:
    a = mesh_from_mask(ball((50, 50, 50), np.eye(4), (25, 25, 25), 15), np.eye(4), progress=QUIET).geometry
    grown = MeshGeometry(((a.vertices - 25) * (17 / 15) + 25).astype(np.float32), a.faces)
    result = mesh_deviation(a, grown, 1.0)
    assert result.mean_mm == pytest.approx(2.0, abs=0.05)
    assert result.max_mm == pytest.approx(2.0, abs=0.15)
    assert mesh_deviation(a, a, 1.0).max_mm == pytest.approx(0, abs=1e-5)
    moved = MeshGeometry(a.vertices + np.float32([3, 0, 0]), a.faces)
    assert mesh_deviation(a, moved, 1.0).max_mm == pytest.approx(3.0, abs=0.1)


def test_previews_are_small() -> None:
    build = checked(ball((110, 110, 110), np.eye(4), (55, 55, 55), 50), np.eye(4), smoothing="none")
    preview = preview_mesh(build.geometry)
    assert 1000 < len(preview.faces) <= PREVIEW_TRIANGLES
    assert mesh_deviation(build.geometry, preview, 1.0).max_mm < 2.0


# --------------------------------------------------------------------------------------- codec


def test_mesh_codec_is_lossless_and_strict() -> None:
    rng = np.random.default_rng(0)
    geometry = MeshGeometry(
        rng.normal(0, 90, (1000, 3)).astype(np.float32), rng.integers(0, 1000, (2500, 3)).astype(np.uint32)
    )
    raw = encode_npmg(geometry)
    assert raw[:4] == b"NPMG"
    back = decode_npmg(raw)
    assert np.array_equal(back.vertices, geometry.vertices) and np.array_equal(back.faces, geometry.faces)
    for damaged in (raw[:-7], raw[:10], b"XXXX" + raw[4:], b""):
        with pytest.raises(ImagingError):
            decode_npmg(damaged)


def test_streamline_codec() -> None:
    points = np.random.default_rng(1).normal(0, 50, (30, 3)).astype(np.float32)
    offsets = np.array([0, 10, 12, 30], dtype=np.uint32)
    raw = encode_npst(offsets, points)
    assert raw[:4] == b"NPST"
    found, places = decode_npst(raw)
    assert found.tolist() == offsets.tolist() and np.array_equal(places, points)


def test_topology_helpers_agree() -> None:
    geometry = mesh_from_mask(
        ball((30, 30, 30), np.eye(4), (15, 15, 15), 9), np.eye(4), progress=QUIET
    ).geometry
    assert topology.is_solid(geometry)
    assert topology.signed_volume(geometry.vertices, geometry.faces) == pytest.approx(
        solid(geometry).volume(), rel=1e-4
    )
    normals = topology.vertex_normals(geometry.vertices, geometry.faces)
    outward = geometry.vertices - 15
    assert (np.einsum("ij,ij->i", normals, outward) > 0).all()
