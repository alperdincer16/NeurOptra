"""The volume of surfaces whose parts share space (meshing/overlap.py)."""

from __future__ import annotations

import manifold3d
import numpy as np
import pytest

from neuroptra.imaging.types import MeshGeometry
from neuroptra.meshing import overlap, topology
from neuroptra.meshing.build import mesh_metrics

Solid = manifold3d.Manifold


def ball(radius: float, *center: float) -> manifold3d.Manifold:
    return Solid.sphere(radius, 64).translate(center or (0, 0, 0))


def shell(outside: float, inside: float, *center: float) -> manifold3d.Manifold:
    """A hollow ball: a solid and the cavity in it are two parts of its surface."""
    return (Solid.sphere(outside, 64) - Solid.sphere(inside, 64)).translate(center or (0, 0, 0))


def surface(*solids: manifold3d.Manifold) -> MeshGeometry:
    """One surface with the surfaces of all of these, which do not know of each other."""
    points: list[np.ndarray] = []
    triangles: list[np.ndarray] = []
    before = 0
    for solid in solids:
        mesh = solid.to_mesh64()
        points.append(np.asarray(mesh.vert_properties)[:, :3])
        triangles.append(np.asarray(mesh.tri_verts) + before)
        before += len(points[-1])
    return topology.as_geometry(np.concatenate(points), np.concatenate(triangles))


def union(*solids: manifold3d.Manifold) -> float:
    """The space inside at least one of them, exactly."""
    return Solid.batch_boolean(list(solids), manifold3d.OpType.Add).volume()


SHARING = {
    "two balls": (ball(10), ball(10, 12, 1, 2)),
    "they hardly meet": (ball(10), ball(10, 19, 0, 0)),
    "one inside the other": (ball(10), ball(4, 2, 1, 2)),
    "three balls": (ball(10), ball(10, 9, 0, 0), ball(10, 4, 8, 0)),
    "cubes in line": (Solid.cube((10, 10, 10)), Solid.cube((10, 10, 10)).translate((5, 0, 0))),
    # What one cavity takes away is there again in the other shell
    "two shells": (shell(30, 20), shell(30, 20, 6, 3, 4)),
    "a ball in the wall of a shell": (shell(30, 20), ball(8, 0, 0, 25), ball(5, 0, 3, 2)),
    # Nobody knows where to look for it, and then it is 1/60 as wide as the area that was searched
    "small in a large one": (shell(100, 95), ball(2, 10, 20, 30), ball(2, 11, 21, 31)),
}


@pytest.mark.parametrize("solids", SHARING.values(), ids=SHARING)
def test_what_parts_of_a_surface_share_counts_once(solids):
    total, inside = sum(solid.volume() for solid in solids), union(*solids)
    geometry = surface(*solids)
    assert topology.measure(geometry).volume_mm3 == pytest.approx(total, rel=1e-6)  # as they are, one by one
    # Whatever way the triangles face, as long as all of them do it
    for faces in (geometry.faces, geometry.faces[:, ::-1]):
        metrics = mesh_metrics(MeshGeometry(geometry.vertices, faces))
        assert metrics.extra["overlap_mm3"] == pytest.approx(total - inside, rel=1e-3)
        assert metrics.volume_mm3 == pytest.approx(inside, rel=1e-4)


def cube(side: float, x: float = 0.0, inward: bool = False) -> MeshGeometry:
    geometry = surface(Solid.cube((side, side, side), True).translate((x, 0, 0)))
    return MeshGeometry(geometry.vertices, geometry.faces[:, ::-1]) if inward else geometry


def together(*parts: MeshGeometry) -> MeshGeometry:
    before = np.cumsum([0, *(len(part.vertices) for part in parts)])
    faces = [part.faces.astype(np.int64) + offset for part, offset in zip(parts, before, strict=False)]
    return topology.as_geometry(np.concatenate([part.vertices for part in parts]), np.concatenate(faces))


# frontend/src/lib/geometry/overlap.test.ts has the same shapes and figures: both count in one way
SPACE = {
    "solids that overlap by half": (12_000, [cube(20), cube(20, 10)]),
    "a solid in a solid": (8000, [cube(20), cube(10)]),
    "cavities that overlap": (6500, [cube(20), cube(10, -2, True), cube(10, 3, True)]),
    "a cavity that reaches out": (7200, [cube(20), cube(10, 7, True)]),
    "solids that overlap beside cavities that do": (
        18_500,
        [cube(20), cube(20, 10), cube(20, 60), cube(10, 58, True), cube(10, 63, True)],
    ),
}


@pytest.mark.parametrize(("space", "parts"), SPACE.values(), ids=SPACE)
def test_the_volume_is_the_space_inside_the_surface(space, parts):
    geometry = together(*parts)
    for faces in (geometry.faces, geometry.faces[:, ::-1]):
        metrics = mesh_metrics(MeshGeometry(geometry.vertices, faces))
        assert metrics.volume_mm3 == pytest.approx(space, rel=1e-3)
        total = topology.measure(geometry).volume_mm3
        assert metrics.extra["overlap_mm3"] == pytest.approx(total - space, rel=5e-3)


def pipe(*path: tuple[float, float]) -> MeshGeometry:
    """One closed part: a square of 4 mm that runs along a path in a plane, with a point at every corner."""
    along = np.diff(np.array(path, dtype=float), axis=0)
    along /= np.linalg.norm(along, axis=1)[:, None]
    aside = np.stack([-along[:, 1], along[:, 0]], axis=1)
    first, second = np.vstack([aside[:1], aside]), np.vstack([aside, aside[-1:]])
    corner = (first + second) / (1 + np.sum(first * second, axis=1))[:, None]  # the two sides meet there
    rings = [
        (*(point + 2 * a * out), 2 * b)
        for point, out in zip(np.array(path, dtype=float), corner, strict=True)
        for a, b in ((-1, -1), (1, -1), (1, 1), (-1, 1))
    ]
    last = 4 * (len(path) - 1)
    faces = [(0, 1, 2), (0, 2, 3), (last, last + 2, last + 1), (last, last + 3, last + 2)]
    for start in range(0, last, 4):
        for k in range(4):
            a, b = start + k, start + (k + 1) % 4
            faces += [(a, a + 4, b), (b, a + 4, b + 4)]
    return topology.as_geometry(np.array(rings), np.array(faces))


def pushed_in(depth: float) -> MeshGeometry:
    """One closed part: a cube of 20 mm with a square shaft of 10 mm from its top, also one deeper than it."""
    outer = [(x, y, z) for z in (0, 20) for x, y in ((0, 0), (20, 0), (20, 20), (0, 20))]
    inner = [(x, y, z) for z in (20, 20 - depth) for x, y in ((5, 5), (15, 5), (15, 15), (5, 15))]
    faces = [(0, 2, 1), (0, 3, 2), (12, 13, 14), (12, 14, 15)]
    for k in range(4):
        n = (k + 1) % 4
        faces += [(k, n, n + 4), (k, n + 4, k + 4)]  # the sides of the cube
        faces += [(k + 4, n + 4, n + 8), (k + 4, n + 8, k + 8)]  # its top around the shaft
        faces += [(k + 8, n + 8, n + 12), (k + 8, n + 12, k + 12)]  # the sides of the shaft
    return topology.as_geometry(np.array(outer + inner, dtype=float), np.array(faces))


# overlap.test.ts of the workstation has the last two as well
INTO_ITSELF = {
    "a pipe that crosses itself": (1856, 1920, pipe((0, 0), (40, 0), (40, 20), (20, 20), (20, -20))),
    "a shaft that leaves the cube": (6000, 5000, pushed_in(30)),
    # The most of it encloses what the shaft has below the cube. That is then the inside
    "a shaft much deeper than the cube": (10_000, 4000, pushed_in(120)),
}


@pytest.mark.parametrize(("space", "total", "geometry"), INTO_ITSELF.values(), ids=INTO_ITSELF)
def test_a_single_part_that_runs_into_itself_has_the_space_inside_it(space, total, geometry):
    """The browser gave that, and after the surface was stored the other figure stood there."""
    assert topology.measure(geometry).volume_mm3 == pytest.approx(total, rel=1e-6)
    for faces in (geometry.faces, geometry.faces[:, ::-1]):
        metrics = mesh_metrics(MeshGeometry(geometry.vertices, faces))
        assert metrics.components == 1
        assert metrics.volume_mm3 == pytest.approx(space, rel=2e-3)
        assert metrics.extra["overlap_mm3"] == pytest.approx(total - space, rel=1e-2)
    assert "overlap_mm3" not in mesh_metrics(pushed_in(15)).extra


def test_what_a_part_that_is_inside_out_takes_off_is_not_added_again():
    """The browser says so next to the volume, and Repair turns the part. No cavity is made up from it."""
    turned = together(cube(20), cube(20, 60), cube(20, 30, True))
    metrics = mesh_metrics(turned)
    assert metrics.volume_mm3 == pytest.approx(8000) and not metrics.extra.get("overlap_mm3")
    # What the others share is found all the same
    metrics = mesh_metrics(together(cube(20), cube(20, 10), cube(10, 40, True)))
    assert metrics.extra["overlap_mm3"] == pytest.approx(4000, rel=1e-3)
    assert metrics.volume_mm3 == pytest.approx(11_000, rel=1e-3)


def one_point_each(geometry: MeshGeometry) -> MeshGeometry:
    """Points at the same place become one, as after the import of an STL file."""
    points, number = np.unique(geometry.vertices, axis=0, return_inverse=True)
    return topology.as_geometry(points, number.reshape(-1)[geometry.faces])


CORNER = (Solid.cube((20, 20, 20)), Solid.cube((10, 10, 30)))
ONE_POINT = {
    "from one corner": (9000, CORNER),
    "with another one far away": (9064, (*CORNER, Solid.cube((4, 4, 4)).translate((60, 0, 0)))),
    "a core that reaches a corner": (8000, (Solid.cube((20, 20, 20)), Solid.cube((12, 12, 12)))),
}


@pytest.mark.parametrize(("space", "solids"), ONE_POINT.values(), ids=ONE_POINT)
def test_solids_with_one_point_in_common_are_parts_of_their_own(space, solids):
    geometry = one_point_each(surface(*solids))
    assert len(geometry.vertices) == 8 * len(solids) - 1
    metrics = mesh_metrics(geometry)
    assert metrics.volume_mm3 == pytest.approx(space, rel=1e-3)
    total = sum(solid.volume() for solid in solids)
    assert metrics.extra["overlap_mm3"] == pytest.approx(total - space, rel=5e-3)


APART = {
    "one part": (ball(10),),
    "apart": (ball(10), ball(5, 40, 0, 0), ball(5, 40, 30, 0)),
    "in the corners of its box": (ball(10), ball(2, 9.5, 9.5, 9.5), ball(2, -9.5, 9.5, 9.5)),
    "a cavity": (shell(20, 15),),
    "a ball in a cavity": (shell(20, 15), ball(9, 1, 2, 3)),
    # The corners of the second one are rounded to other numbers than those of the first
    "sharing a wall": (
        Solid.cube((10, 10, 10)).rotate((17, 29, 41)).translate((90, 80, 70)),
        Solid.cube((10, 10, 10)).translate((10, 0, 0)).rotate((17, 29, 41)).translate((90, 80, 70)),
    ),
}


@pytest.mark.parametrize("solids", APART.values(), ids=APART)
def test_parts_that_share_nothing_are_not_said_to_overlap(solids):
    geometry = surface(*solids)
    metrics = mesh_metrics(geometry)
    assert "overlap_mm3" not in metrics.extra
    assert metrics.volume_mm3 == topology.measure(geometry).volume_mm3


def test_nothing_more_is_searched_where_no_parts_can_meet(monkeypatch):
    """Most surfaces have one part, or parts beside each other: the rays go through them once."""
    times = []
    ways = overlap.raster.ways_through
    monkeypatch.setattr(overlap.raster, "ways_through", lambda *about: times.append(1) or ways(*about))
    for solids in (APART["one part"], APART["apart"]):
        assert mesh_metrics(surface(*solids)).volume_mm3 > 0
    assert len(times) == 2
    # An open surface has no volume
    opened = surface(*SHARING["two balls"])
    assert mesh_metrics(MeshGeometry(opened.vertices, opened.faces[1:])).volume_mm3 is None
    assert len(times) == 2
    # Where the whole has too many triangles for that, parts that cannot meet are taken as they are
    monkeypatch.setattr(overlap, "_PAIRS", 0)
    assert "overlap_mm3" not in mesh_metrics(surface(*APART["apart"])).extra


def test_very_many_parts_are_searched_as_a_whole(monkeypatch):
    grid = [ball(1, 3 * x, 3 * y, 3 * z) for x in range(3) for y in range(3) for z in range(3)]
    solids = (*grid, Solid.cube((3, 1, 1)))
    want = mesh_metrics(surface(*solids)).extra["overlap_mm3"]
    assert want == pytest.approx(sum(solid.volume() for solid in solids) - union(*solids), rel=2e-3)
    monkeypatch.setattr(overlap, "_PARTS", 20)
    assert mesh_metrics(surface(*solids)).extra["overlap_mm3"] == pytest.approx(want, rel=2e-2)
    assert "overlap_mm3" not in mesh_metrics(surface(*grid)).extra


def comb(prongs: int) -> manifold3d.Manifold:
    pitch = 100 / prongs
    outline = [(101.0, 5.0), (101.0, 0.0), (-1.0, 0.0), (-1.0, 5.0)]
    for left in np.arange(prongs) * pitch:
        right = left + pitch / 2
        outline += [(left, 5.0), (left, 100.0), (right, 100.0), (right, 5.0)]
    return Solid.extrude(manifold3d.CrossSection([np.array(outline[::-1])]), 1.0)


def test_a_search_that_would_take_too_long_ends_with_no_figure(monkeypatch):
    """The exact union of these two needs gigabytes, and ends the whole process when it does not get them."""
    crossed = surface(comb(400), comb(400).rotate((0, 0, 90)).translate((100, 0, 0.5)))
    total = topology.measure(crossed).volume_mm3
    metrics = mesh_metrics(crossed)
    assert metrics.components == 2 and metrics.extra["overlap_mm3"] is None and metrics.volume_mm3 == total

    # Fewer rays do where the first number is too many
    balls = surface(*SHARING["two balls"])
    want = mesh_metrics(balls).extra["overlap_mm3"]
    monkeypatch.setattr(overlap, "_PAIRS", 100_000)
    fewer = mesh_metrics(balls).extra["overlap_mm3"]
    assert fewer != want and fewer == pytest.approx(want, rel=2e-3)
    monkeypatch.setattr(overlap, "_PAIRS", 1000)
    assert mesh_metrics(balls).extra["overlap_mm3"] is None
