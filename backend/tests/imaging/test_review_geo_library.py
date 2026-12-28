"""Names in exported masks and the memory of voxelization, as the review of the geometry found them."""

from __future__ import annotations

import tracemalloc
from collections.abc import Callable, Iterator
from pathlib import Path

import manifold3d
import nrrd
import numpy as np
import pydicom
import pytest
from dicom_factory import Series
from imaging_helpers import ball, ingest, only

from neuroptra.imaging.types import GridReference, MeshGeometry
from neuroptra.meshing import raster
from neuroptra.meshing.build import mask_from_mesh
from neuroptra.segmentation.exporters import export_masks

# French, a typographic dash, Japanese twice: what people call structures outside of English
NAMES = ["Méningiome gauche", "Tumor – rest", "腫瘍", "脳室"]
CENTERS = [(-30.0, 0.0, 0.0), (30.0, 0.0, 0.0), (0.0, -30.0, 0.0), (0.0, 30.0, 0.0)]


def named_masks(dims: tuple[int, int, int], affine: np.ndarray) -> list[tuple[str, str, str, np.ndarray]]:
    return [
        (name, "tumor", "#33cc77", ball(dims, affine, center, 10))
        for name, center in zip(NAMES, CENTERS, strict=True)
    ]


# ---------------------------------------------------------------------------------- 3D Slicer


@pytest.mark.parametrize("combined", [True, False])
def test_slicer_segmentations_carry_names_in_any_script(tmp_path: Path, combined: bool) -> None:
    dims = (40, 40, 12)
    affine = np.array([[2.0, 0, 0, -39], [0, 2.0, 0, -39], [0, 0, 3.0, -16.5], [0, 0, 0, 1]])
    masks = named_masks(dims, affine)
    assert all(mask.any() for _, _, _, mask in masks)
    files = export_masks(masks, affine, None, [], "nrrd", combined)
    groups = [masks] if combined else [[item] for item in masks]
    assert len(files) == len(groups)
    for (file_name, content), group in zip(files, groups, strict=True):
        assert file_name.isascii() and file_name.endswith(".seg.nrrd")
        lines = content[: content.index(b"\n\n")].split(b"\n")
        for number, (name, _, _, _) in enumerate(group):
            assert f"Segment{number}_Name:={name}".encode() in lines  # UTF-8, as 3D Slicer writes it
        assert not any(line.endswith(b":=?") for line in lines)
        # An independent reader still finds every voxel
        (tmp_path / file_name).write_bytes(content)
        data, header = nrrd.read(str(tmp_path / file_name))
        assert header["space"] == "left-posterior-superior"
        for number, (_, _, _, mask) in enumerate(group):
            assert int(header[f"Segment{number}_Layer"]) == 0
            assert np.array_equal(data == int(header[f"Segment{number}_LabelValue"]), mask > 0)


def test_plain_names_are_written_as_before(tmp_path: Path) -> None:
    dims, affine = (12, 10, 8), np.diag([1.5, 1.5, 2.0, 1.0])
    mask = np.zeros(dims, dtype=np.uint8)
    mask[3:7, 2:6, 1:5] = 1
    [(file_name, content)] = export_masks(
        [("Tumor right", "tumor", "#33cc77", mask)], affine, None, [], "nrrd", True
    )
    (tmp_path / file_name).write_bytes(content)
    data, header = nrrd.read(str(tmp_path / file_name))
    assert header["Segment0_Name"] == "Tumor right" and header["Segment0_ID"] == "Segment_1"
    assert np.array_equal(data, mask)


# -------------------------------------------------------------------------------------- DICOM


@pytest.mark.parametrize("declared", [None, "ISO_IR 100"])
def test_dicom_segment_labels_keep_every_character(tmp_path: Path, declared: str | None) -> None:
    """Whatever character set the source images declare, or none at all."""
    header = {} if declared is None else {"SpecificCharacterSet": declared}
    files = Series(tmp_path / "ct", modality="CT", intercept=-1024, dtype="uint16", header=header).write()
    volume = only(ingest(files, tmp_path / "work"))
    assert pydicom.dcmread(volume.source_files[0]).get("SpecificCharacterSet") == declared
    masks = named_masks(volume.dims, volume.affine)
    assert all(mask.any() for _, _, _, mask in masks)
    [(_, content)] = export_masks(masks, volume.affine, volume, volume.source_files, "dicom-seg", True)
    (tmp_path / "segments.dcm").write_bytes(content)
    written = pydicom.dcmread(tmp_path / "segments.dcm")
    assert written.SpecificCharacterSet == "ISO_IR 192"
    assert [segment.SegmentLabel for segment in written.SegmentSequence] == NAMES

    again = ingest(
        [tmp_path / "segments.dcm"],
        tmp_path / "again",
        [GridReference(volume.dims, volume.affine)],
        kind="mask",
        deidentify=False,
    )
    assert not again.rejected and [item.mask.name for item in again.masks] == NAMES
    for item, (_, _, _, mask) in zip(again.masks, masks, strict=True):
        assert np.array_equal(item.mask.data, mask)


# ------------------------------------------------------------------------------- voxelization

GRID = (23, 19, 17)
SERIES = (256, 256, 160)
# Bytes for each voxel of a series that the ways to voxelize may take at most. Each took 28 before.
MEMORY = {
    "inside_at_voxels": 1.5,  # its result: one byte
    "winding_at_voxels": 1.5,  # its result: one byte, unless a ray crosses the surface more than 127 times
    # Asks for the winding numbers and makes its mask of them in two steps: three bytes. One byte as
    # soon as it asks for what is inside.
    "mask_from_mesh": 3.5,
}


def triangles(shape: manifold3d.Manifold) -> tuple[np.ndarray, np.ndarray]:
    mesh = shape.to_mesh()
    points = np.asarray(mesh.vert_properties)[:, :3].astype(np.float64)
    return points, np.asarray(mesh.tri_verts).astype(np.int64)


def winding_as_before(points: np.ndarray, faces: np.ndarray, dims: tuple[int, int, int]) -> np.ndarray:
    """The winding numbers as the rasterizer found them before: with sums as large as the grid."""
    nx, ny, nz = dims
    change = np.zeros((nx + 1) * ny * nz)
    for x, j, k, sign in raster._crossings(points, faces, ny, nz):
        first = np.clip(np.ceil(x), 0, nx).astype(np.int64)
        change += np.bincount((first * ny + j) * nz + k, weights=sign, minlength=change.size)
    return -np.cumsum(np.rint(change).astype(np.int32).reshape(nx + 1, ny, nz), axis=0)[:nx]


def surfaces() -> Iterator[tuple[np.ndarray, np.ndarray]]:
    """Closed surfaces in the middle of a grid, across each of its six sides and a corner, and outside."""
    rng = np.random.default_rng(11)
    sphere, cube = manifold3d.Manifold.sphere, manifold3d.Manifold.cube
    shapes = [
        sphere(7.0, 24),
        cube([9.0, 13.0, 6.0], True),
        sphere(7.0, 24) - sphere(4.0, 16),  # hollow
        sphere(3.0, 12).translate([-6.0, 0, 0]) + cube([3.0, 20.0, 3.0], True).translate([5.0, 0, 0]),
    ]
    middle = (np.array(GRID) - 1) / 2
    places = [middle, np.array(GRID) - 1.0, np.array([-40.0, 5.0, 5.0])]
    for axis in range(3):
        places += [np.where(np.arange(3) == axis, side, middle) for side in (0.0, GRID[axis] - 1.0)]
    for shape in shapes:
        for place in places:
            points, faces = triangles(shape.rotate(rng.uniform(0, 360, 3).tolist()))
            yield points + place + rng.uniform(-0.4, 0.4, 3), faces


def test_voxels_inside_a_surface_are_found_as_before() -> None:
    numbers: set[int] = set()
    at_the_ends = [False, False]
    for points, faces in surfaces():
        variants = [
            (points, faces),
            (points, faces[:, ::-1]),  # inside out
            (points, np.concatenate([faces, faces])),  # twice
            (np.round(points), faces),  # rays go through corners and along edges
        ]
        for corners, chosen in variants:
            want = winding_as_before(corners, chosen, GRID)
            winding = raster.winding_at_voxels(corners, chosen, GRID)
            assert winding.dtype == np.int8 and np.array_equal(winding, want)
            inside = raster.inside_at_voxels(corners, chosen, GRID)
            assert inside.dtype == np.uint8 and np.array_equal(inside, want != 0)
            numbers.update(np.unique(want).tolist())
            at_the_ends = [at_the_ends[0] or bool(want[0].any()), at_the_ends[1] or bool(want[-1].any())]
    assert numbers == {-1, 0, 1, 2} and at_the_ends == [True, True]


@pytest.mark.parametrize("layers", [60, 100, 127, 128, 200, 255, 256, 300])
def test_many_layers_of_a_surface_still_have_an_inside(layers: int) -> None:
    """Winding numbers beyond one byte, as no sound model has them."""
    dims = (17, 16, 15)
    points, faces = triangles(manifold3d.Manifold.sphere(5.0, 16).translate([8.3, 8.2, 8.1]))
    a, b, c = (points[faces[:, corner]] for corner in range(3))
    entered = faces[np.cross(b - a, c - a)[:, 0] < 0]  # the half that the rays enter through
    # A ray crosses each layer of the ball twice, and each layer of the half once
    for chosen, crossings in (
        (np.concatenate([faces] * layers), 2 * layers),
        (np.concatenate([entered] * layers), layers),
    ):
        want = winding_as_before(points, chosen, dims)
        assert want.max() == layers
        winding = raster.winding_at_voxels(points, chosen, dims)
        assert winding.dtype == (np.int8 if crossings <= 127 else np.int32)  # what one byte can count
        assert np.array_equal(winding, want)
        assert np.array_equal(raster.inside_at_voxels(points, chosen, dims), want != 0)


@pytest.mark.parametrize("portion", [1, 13, 500])
def test_portions_of_any_size_find_the_same_crossings(portion: int, monkeypatch: pytest.MonkeyPatch) -> None:
    """The rays of a triangle are tested in several portions when one cannot take them all."""
    chosen = list(surfaces())[::5]
    whole = [raster.winding_at_voxels(points, faces, GRID) for points, faces in chosen]  # one portion each
    assert sum(bool(winding.any()) for winding in whole) >= 4
    monkeypatch.setattr(raster, "_CHUNK", portion)
    for (points, faces), want in zip(chosen, whole, strict=True):
        assert np.array_equal(raster.winding_at_voxels(points, faces, GRID), want)
        assert np.array_equal(raster.inside_at_voxels(points, faces, GRID), want != 0)


def most_memory(call: Callable[[], np.ndarray]) -> tuple[int, np.ndarray]:
    """The most memory that is in use at once while a call runs, in bytes, and what the call returns."""
    tracing = tracemalloc.is_tracing()
    if not tracing:
        tracemalloc.start()
    try:
        tracemalloc.reset_peak()
        before, _ = tracemalloc.get_traced_memory()
        result = call()
        return tracemalloc.get_traced_memory()[1] - before, result
    finally:
        if not tracing:
            tracemalloc.stop()


@pytest.mark.parametrize("radius", [8.0, 75.0])
@pytest.mark.parametrize("way", list(MEMORY))
def test_voxelization_takes_memory_for_its_result_only(
    way: str, radius: float, monkeypatch: pytest.MonkeyPatch
) -> None:
    """For a small surface and for one that fills the series: all of it was summed up in wide numbers."""
    # What the rays in work take goes with the surface. Small portions leave what goes with the grid
    monkeypatch.setattr(raster, "_CHUNK", 5_000)
    points, faces = triangles(manifold3d.Manifold.sphere(radius, 48).translate([128.3, 128.2, 80.1]))
    geometry = MeshGeometry(points.astype(np.float32), faces.astype(np.uint32))
    calls: dict[str, Callable[[], np.ndarray]] = {
        "inside_at_voxels": lambda: raster.inside_at_voxels(points, faces, SERIES),
        "winding_at_voxels": lambda: raster.winding_at_voxels(points, faces, SERIES),
        "mask_from_mesh": lambda: mask_from_mesh(geometry, SERIES, np.eye(4)),
    }
    peak, found = most_memory(calls[way])
    assert found.shape == SERIES
    assert np.count_nonzero(found) == pytest.approx(4 / 3 * np.pi * radius**3, rel=0.03)
    assert peak / found.size < MEMORY[way]


def test_the_rays_of_a_large_triangle_are_tested_in_portions() -> None:
    """A slab whose two large sides are two triangles each, across a section of a million rays."""
    side = 1000
    dims = (6, side, side)
    slab = manifold3d.Manifold.cube([3.0, side + 40.0, side + 40.0], True)
    points, faces = triangles(slab.translate([2.6, side / 2, side / 2]))
    assert len(faces) == 12
    peak, found = most_memory(lambda: raster.inside_at_voxels(points, faces, dims))
    assert np.count_nonzero(found) == 3 * side * side
    # The result, two numbers for each ray, and the rays of one portion. All rays of a triangle at
    # once took 230 MB here.
    assert peak < found.size + 2 * 8 * side * side + 400 * raster._CHUNK
