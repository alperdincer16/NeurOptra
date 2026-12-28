"""Masks, segmentation objects, surfaces and tracts: in, out, and back in without moving."""

from __future__ import annotations

from pathlib import Path

import highdicom as hd
import nibabel as nib
import numpy as np
import pydicom
import pytest
import trimesh
from dicom_factory import Series, enhanced, markers
from imaging_helpers import ball, centroid, codes, dice, ingest, only, world
from pydicom.sr.codedict import codes as dicom_codes
from scipy.spatial.transform import Rotation

from neuroptra.imaging.types import GridReference, ImagingError, MeshGeometry, NullProgress, Volume
from neuroptra.meshing.build import mesh_from_mask
from neuroptra.meshing.exporters import export_mesh
from neuroptra.meshing.topology import measure
from neuroptra.segmentation.catalogue import structure_from_name
from neuroptra.segmentation.exporters import export_masks

RIGHT, FRONT = (40.0, 0.0, 0.0), (0.0, 40.0, 0.0)


def _sources(folder: Path) -> dict[str, tuple[Volume, list[Path]]]:
    turn = Rotation.from_euler("xyz", [20, -15, 10], degrees=True).as_matrix()
    tilt = np.array([1.0, 0, 0, 0, np.cos(0.2), np.sin(0.2)])
    ct = {"modality": "CT", "intercept": -1024, "dtype": "uint16"}
    series = {
        "axial": Series(folder / "axial", **ct),  # type: ignore[arg-type]
        "oblique": Series(
            folder / "oblique", orientation=np.concatenate([turn @ [0, 1, 0], turn @ [0, 0, -1]])
        ),
        "tilted": Series(folder / "tilted", orientation=tilt, direction=np.array([0, 0, 1.0]), **ct),  # type: ignore[arg-type]
        # The number of pixels is not a multiple of 8: packed binary frames begin within a byte
        "odd": Series(folder / "odd", rows=61, columns=47),
    }
    found = {name: item.write() for name, item in series.items()}
    found["enhanced"] = [enhanced(Series(folder / "enhanced"), folder / "enhanced.dcm")]
    return {name: (only(ingest(files, folder / f"work_{name}")), files) for name, files in found.items()}


@pytest.fixture(scope="module")
def sources(tmp_path_factory: pytest.TempPathFactory) -> dict[str, tuple[Volume, list[Path]]]:
    return _sources(tmp_path_factory.mktemp("sources"))


def _masks(volume: Volume) -> list[tuple[str, str, str, np.ndarray]]:
    return [
        ("Tumor right", "tumor", "#33cc77", ball(volume.dims, volume.affine, RIGHT, 12)),
        ("Skull", "skull", "#e9dcbd", ball(volume.dims, volume.affine, FRONT, 20)),
        ("Overlap", "custom", "#ffffff", ball(volume.dims, volume.affine, (30, 5, 0), 15)),
    ]


@pytest.mark.parametrize("source", ["axial", "oblique", "tilted", "enhanced", "odd"])
@pytest.mark.parametrize(
    ("fmt", "combined"), [("nifti", False), ("nrrd", True), ("nrrd", False), ("dicom-seg", True)]
)
def test_masks_come_back_from_every_format(
    tmp_path: Path, sources: dict[str, tuple[Volume, list[Path]]], source: str, fmt: str, combined: bool
) -> None:
    volume = sources[source][0]
    masks = _masks(volume)
    files = []
    for name, content in export_masks(masks, volume.affine, volume, volume.source_files, fmt, combined):
        (tmp_path / name).write_bytes(content)
        files.append(tmp_path / name)
    result = ingest(files, tmp_path / "work", [GridReference(volume.dims, volume.affine)], kind="mask")
    assert not result.rejected
    assert len(result.masks) == 3
    for item in result.masks:
        assert item.reference_index == 0
        best = max(masks, key=lambda mask: dice(mask[3], item.mask.data))
        assert np.array_equal(best[3], item.mask.data)
        assert item.mask.structure == best[1]
        assert item.mask.method == "imported"


def test_combined_nifti_label_map_names_its_labels(
    tmp_path: Path, sources: dict[str, tuple[Volume, list[Path]]]
) -> None:
    volume = sources["axial"][0]
    masks = _masks(volume)[:2]
    files = export_masks(masks, volume.affine, volume, volume.source_files, "nifti", True)
    names = [name for name, _ in files]
    assert any(name.endswith(".nii.gz") for name in names) and any(name.endswith(".json") for name in names)
    path = tmp_path / next(name for name in names if name.endswith(".nii.gz"))
    path.write_bytes(dict(files)[path.name])
    labels = np.asarray(nib.load(path).dataobj)
    for value, (_, _, _, data) in enumerate(masks, start=1):
        assert np.array_equal(labels == value, data > 0)


def test_dicom_segmentation_needs_a_dicom_source() -> None:
    mask = np.zeros((8, 8, 8), dtype=np.uint8)
    mask[2:5, 2:5, 2:5] = 1
    with pytest.raises(ImagingError) as problem:
        export_masks([("A", "tumor", "#ffffff", mask)], np.eye(4), None, [], "dicom-seg", True)
    assert problem.value.code == "no_dicom_source"


def test_dicom_segmentation_refers_to_its_source(sources: dict[str, tuple[Volume, list[Path]]]) -> None:
    volume = sources["axial"][0]
    masks = _masks(volume)
    [(name, content)] = export_masks(masks, volume.affine, volume, volume.source_files, "dicom-seg", True)
    ds = pydicom.dcmread(pydicom.filebase.DicomBytesIO(content))
    assert name.endswith(".dcm")
    assert ds.Modality == "SEG"
    assert [segment.SegmentLabel for segment in ds.SegmentSequence] == ["Tumor right", "Skull", "Overlap"]
    source = pydicom.dcmread(volume.source_files[0])
    assert ds.StudyInstanceUID == source.StudyInstanceUID
    assert ds.ReferencedSeriesSequence[0].SeriesInstanceUID == source.SeriesInstanceUID


@pytest.mark.parametrize("kind", ["FRACTIONAL", "LABELMAP"])
def test_other_kinds_of_dicom_segmentations(
    tmp_path: Path, sources: dict[str, tuple[Volume, list[Path]]], kind: str
) -> None:
    volume, files = sources["axial"]
    images = sorted((pydicom.dcmread(path) for path in files), key=lambda ds: ds.ImagePositionPatient[2])
    ras = ball(volume.dims, volume.affine, RIGHT, 14)
    # Back to the order of the DICOM pixels: rows run to the back, columns to the left
    pixels = np.transpose(ras[::-1, ::-1], (2, 1, 0))
    description = hd.seg.SegmentDescription(
        1,
        "Glioma",
        dicom_codes.SCT.MorphologicallyAbnormalStructure,
        dicom_codes.SCT.Neoplasm,
        hd.seg.SegmentAlgorithmTypeValues.MANUAL,
    )
    pixels = pixels.astype(np.float32) * 0.8 + 0.1 if kind == "FRACTIONAL" else pixels.astype(np.uint8)
    seg = hd.seg.Segmentation(
        images, pixels, kind, [description], hd.UID(), 1, hd.UID(), 1, "Maker", "Model", "1", "0"
    )
    seg.save_as(tmp_path / "seg.dcm")
    result = ingest([tmp_path / "seg.dcm"], tmp_path / "work", [GridReference(volume.dims, volume.affine)])
    [item] = result.masks
    assert item.mask.structure == "tumor"
    assert np.array_equal(item.mask.data, ras)
    assert ("probability_map" in codes(result.warnings)) == (kind == "FRACTIONAL")


def _packed(frames: np.ndarray, faulty: bool) -> bytes:
    """Binary frames as pixel data: by the standard, or as a widespread faulty writer puts them."""
    size, bits = frames[0].size, np.zeros(frames.size + 64, dtype=np.uint8)
    byte = 0
    for number, frame in enumerate(frames):
        start = 8 * byte + number * size % 8 if faulty else number * size
        bits[start : start + size] |= frame.reshape(-1)
        byte += (size + 7) // 8 - (1 if (number + 1) * size % 8 else 0)
    data = np.packbits(bits[: frames.size], bitorder="little").tobytes()
    return data + b"\0" * (len(data) % 2)


@pytest.mark.parametrize("faulty", [False, True])
@pytest.mark.parametrize("columns", [57, 58, 59, 60, 61, 62, 63])
def test_binary_frames_that_begin_within_a_byte(tmp_path: Path, columns: int, faulty: bool) -> None:
    series = Series(tmp_path / "images", rows=49, columns=columns, spacing=(2.0, 2.0))
    volume = only(ingest(series.write(), tmp_path / "first"))
    masks = [
        ("Ventricles", "ventricles", "#5fb8e8", ball(volume.dims, volume.affine, (4, 3, 2), 21)),
        ("Tumor", "tumor", "#33cc77", ball(volume.dims, volume.affine, (-20, 10, -8), 13)),
    ]
    [(_, content)] = export_masks(masks, volume.affine, volume, volume.source_files, "dicom-seg", True)
    ds = pydicom.dcmread(pydicom.filebase.DicomBytesIO(content))
    frames = ds.pixel_array.astype(np.uint8)
    used = (frames.size + 7) // 8
    assert _packed(frames, False)[:used] == ds.PixelData[:used]  # the test packs like the library
    ds.PixelData = _packed(frames, faulty)
    ds.save_as(tmp_path / "seg.dcm")
    result = ingest([tmp_path / "seg.dcm"], tmp_path / "work", [GridReference(volume.dims, volume.affine)])
    assert [item.mask.name for item in result.masks] == ["Ventricles", "Tumor"]
    for item, (_, _, _, expected) in zip(result.masks, masks, strict=True):
        assert dice(item.mask.data, expected) > (0.995 if faulty else 0.9999)
    # Only these remainders make the faulty writer go wrong
    corrected = faulty and 49 * columns % 8 in (3, 5, 6, 7)
    assert ("shifted_frames" in codes(result.warnings)) == corrected
    assert all(bool(item.mask.limitations) == corrected for item in result.masks)


def test_a_mask_from_the_same_upload_is_attached_to_its_series(tmp_path: Path) -> None:
    affine = np.diag([2.0, 2, 2, 1])
    affine[:3, 3] = [-40, -50, -30]
    dims = (41, 51, 31)
    points = world(dims, affine)
    noise = np.random.default_rng(0).integers(0, 50, dims)
    nib.save(nib.Nifti1Image((markers(points) + noise).astype(np.int16), affine), tmp_path / "t1.nii.gz")
    nib.save(nib.Nifti1Image(ball(dims, affine, (10, 0, 0), 9), affine), tmp_path / "tumor_mask.nii.gz")
    result = ingest([tmp_path / "tumor_mask.nii.gz", tmp_path / "t1.nii.gz"], tmp_path / "work")
    [mask] = result.masks
    assert mask.upload_volume_index == 0
    assert mask.volume is result.volumes[0]
    assert mask.mask.structure == "tumor"


def test_cropped_masks_are_shifted_and_foreign_grids_are_resampled(tmp_path: Path) -> None:
    affine = np.diag([1.0, 1, 2, 1])
    dims = (60, 60, 30)
    full = ball(dims, affine, (30, 20, 30), 12)
    reference = GridReference(dims, affine)
    crop = affine.copy()
    crop[:3, 3] = [15, 5, 14]  # whole voxels
    nib.save(nib.Nifti1Image(full[15:50, 5:40, 7:25], crop), tmp_path / "cropped_mask.nii.gz")
    [mask] = ingest([tmp_path / "cropped_mask.nii.gz"], tmp_path / "a", [reference]).masks
    assert np.array_equal(mask.mask.data, full) and not mask.mask.limitations

    fine = np.diag([0.5, 0.5, 0.5, 1])
    nib.save(
        nib.Nifti1Image(ball((120, 120, 120), fine, (30, 20, 30), 12), fine), tmp_path / "fine_mask.nii.gz"
    )
    result = ingest([tmp_path / "fine_mask.nii.gz"], tmp_path / "b", [reference])
    assert dice(result.masks[0].mask.data, full) > 0.93
    assert "mask_resampled" in codes(result.warnings) and result.masks[0].mask.limitations


def test_a_mask_without_a_series_keeps_its_own_grid(tmp_path: Path) -> None:
    affine = np.diag([1.0, 1, 1, 1])
    nib.save(nib.Nifti1Image(ball((30, 30, 30), affine, (15, 15, 15), 8), affine), tmp_path / "roi.nii.gz")
    far = np.diag([1.0, 1, 1, 1])
    far[:3, 3] = 500
    [mask] = ingest([tmp_path / "roi.nii.gz"], tmp_path / "work", [GridReference((30, 30, 30), far)]).masks
    assert mask.reference_index is None and mask.volume is not None
    assert "mask_without_series" in codes(mask.volume.warnings)


@pytest.mark.parametrize(
    ("name", "structure"),
    [
        ("Excision of brain", "custom"),
        ("tumor resection cavity", "custom"),
        ("not_brain", "custom"),
        ("arachnoid cyst", "custom"),
        ("Glioma", "tumor"),
        ("non-enhancing tumor", "tumor"),
        ("Brain ventricle", "ventricles"),
        ("L4 vertebra", "vertebra_l4"),
        ("GTV_T1", "tumor"),
        ("T2 vertebra", "vertebra_t2"),
        ("left frontal lobe", "frontal_lobe_left"),
        ("superior sagittal sinus", "venous_sinuses"),
        ("something else", "custom"),
        ("Conus medullaris", "spinal_cord"),
        ("Medulla oblongata", "brainstem"),
        ("Dural sac", "spinal_canal"),
        ("Dura mater", "dura"),
        ("Discs L1/2 to L5/S1", "discs"),
        ("disc L4-5", "discs"),
        ("optic disc", "cranial_nerves"),
        ("L4 pedicles", "pedicles"),
        ("L5 nerve root left", "nerve_roots"),
        ("L3", "vertebra_l3"),
        ("Aorta and iliac vessels", "spinal_vessels"),
        ("carotid canal", "arteries"),
        ("lamina terminalis", "custom"),
    ],
)
def test_structures_are_not_guessed_wrongly(name: str, structure: str) -> None:
    assert structure_from_name(name) == structure


# --------------------------------------------------------------------------------- surfaces


@pytest.fixture(scope="module")
def surface() -> MeshGeometry:
    affine = np.diag([1.2, 1, 1.5, 1])
    affine[:3, 3] = [20, -14, -20]
    return mesh_from_mask(
        ball((40, 40, 40), affine, (44, 6, 8), 13), affine, progress=NullProgress()
    ).geometry


@pytest.mark.parametrize("space", ["RAS", "LPS"])
@pytest.mark.parametrize("fmt", ["stl", "obj", "ply", "glb"])
def test_surfaces_do_not_move_between_formats(
    tmp_path: Path, surface: MeshGeometry, fmt: str, space: str
) -> None:
    mirror = MeshGeometry(surface.vertices * np.float32([1, 1, -1]), surface.faces[:, ::-1])
    items = [("Skull, left side", surface, "#ff0000"), ("Tumor", mirror, "#00ff00")]
    paths = []
    for name, content in export_mesh(items, fmt, space):  # type: ignore[arg-type]
        (tmp_path / name).write_bytes(content)
        paths.append(tmp_path / name)
    result = ingest(paths, tmp_path / "work")
    assert not result.rejected
    assert [mesh.name for mesh in result.meshes] == ["Skull, left", "Tumor"]
    for mesh, (_, original, _) in zip(result.meshes, items, strict=True):
        assert np.array_equal(mesh.geometry.vertices[mesh.geometry.faces], original.vertices[original.faces])
        assert not [warning for warning in mesh.warnings if warning.severity != "info"]
    np.testing.assert_allclose(centroid(result.meshes[0].geometry), [44, 6, 8], atol=0.05)
    # The cleaned copies read the same
    again = ingest(list(dict.fromkeys(mesh.source_file for mesh in result.meshes)), tmp_path / "again")
    assert len(again.meshes) == 2
    for mesh, before in zip(again.meshes, result.meshes, strict=True):
        assert np.array_equal(mesh.geometry.vertices, before.geometry.vertices)


def _write(path: Path, vertices: np.ndarray, faces: np.ndarray) -> Path:
    """The plain file another program might write, with the vertices as they are given."""
    if path.suffix == ".obj":
        lines = ["# SPACE=RAS", *(f"v {x} {y} {z}" for x, y, z in vertices)]
        lines += [f"f {a}//1 {b}//1 {c}//1" for a, b, c in faces + 1]
        path.write_text("\n".join([*lines[: -len(faces)], "vn 0 0 1", *lines[-len(faces) :]]) + "\n")
    elif path.suffix == ".ply":
        head = f"ply\nformat ascii 1.0\ncomment SPACE=RAS\nelement vertex {len(vertices)}\n"
        head += "property float x\nproperty float y\nproperty float z\n"
        head += f"element face {len(faces)}\nproperty list uchar int vertex_indices\nend_header\n"
        rows = [" ".join(map(str, row)) for row in vertices] + [f"3 {a} {b} {c}" for a, b, c in faces]
        path.write_text(head + "\n".join(rows) + "\n")
    else:
        if path.suffix == ".glb":  # in meters, y up, z to the front
            vertices = np.stack([-vertices[:, 0], vertices[:, 2], vertices[:, 1]], axis=1) / 1000
        path.write_bytes(trimesh.Trimesh(vertices, faces, process=False).export(file_type=path.suffix[1:]))
    return path


@pytest.mark.parametrize("extension", [".obj", ".ply", ".glb", ".stl"])
@pytest.mark.parametrize("repeated", ["for every triangle", "for every side", "never"])
@pytest.mark.parametrize("closed", [True, False])
def test_repeated_points_are_no_gaps(tmp_path: Path, extension: str, repeated: str, closed: bool) -> None:
    """Many programs repeat a point for each triangle or normal. The warning must be about real gaps."""
    cube = trimesh.creation.box(extents=(20, 30, 10))
    corners, faces = cube.vertices + np.array([12.5, -40.25, 7]), np.asarray(cube.faces)
    if not closed:
        faces = faces[~(cube.face_normals[:, 2] > 0.5)]
    if repeated == "for every triangle":
        vertices, triangles = corners[faces].reshape(-1, 3), np.arange(faces.size).reshape(-1, 3)
    elif repeated == "for every side":
        side = (cube.face_normals @ [1, 2, 4]).round().astype(int)[: len(cube.faces)]
        side = side if closed else side[~(cube.face_normals[:, 2] > 0.5)]
        pairs, index = np.unique(
            np.stack([faces.reshape(-1), np.repeat(side, 3)], axis=1), axis=0, return_inverse=True
        )
        vertices, triangles = corners[pairs[:, 0]], index.reshape(-1, 3)
    else:
        vertices, triangles = corners, faces
    [mesh] = ingest([_write(tmp_path / f"cube{extension}", vertices, triangles)], tmp_path / "work").meshes
    found = measure(mesh.geometry)
    assert ("open_surface" in codes(mesh.warnings)) is not closed
    assert (found.vertex_count, found.boundary_edges) == (8, 0 if closed else 4)
    assert found.volume_mm3 == (pytest.approx(6000) if closed else None)
    if extension != ".stl":  # a plain STL does not name its coordinate system
        np.testing.assert_allclose(found.bounds, [[2.5, -55.25, 2], [22.5, -25.25, 12]], atol=1e-5)


def test_closed_parts_that_touch_stay_apart(tmp_path: Path) -> None:
    """Joined at their common edge, two closed bodies would no longer be a solid."""
    cube = trimesh.creation.box(extents=(20, 20, 20))
    vertices = np.concatenate([cube.vertices, cube.vertices + np.array([20, 20, 0])])
    faces = np.concatenate([cube.faces, cube.faces + 8])
    [mesh] = ingest([_write(tmp_path / "two.obj", vertices, faces)], tmp_path / "work").meshes
    assert not mesh.warnings and len(mesh.geometry.vertices) == 16
    assert measure(mesh.geometry).volume_mm3 == pytest.approx(16000)
    # An STL file cannot tell the points of the two apart. That is a flaw, but not a gap
    [mesh] = ingest([_write(tmp_path / "two.stl", vertices, faces)], tmp_path / "again").meshes
    assert "not_manifold" in codes(mesh.warnings) and "open_surface" not in codes(mesh.warnings)
    assert measure(mesh.geometry).volume_mm3 is None


def test_an_independent_reader_sees_the_right_place(tmp_path: Path, surface: MeshGeometry) -> None:
    [(_, stl)] = export_mesh([("A", surface, "#ff0000")], "stl", "LPS")
    loaded = trimesh.load(trimesh.util.wrap_as_stream(stl), file_type="stl")
    np.testing.assert_allclose(loaded.center_mass, [-44, -6, 8], atol=0.05)
    assert loaded.volume > 0
    [(_, glb)] = export_mesh([("A", surface, "#ff0000")], "glb", "RAS")
    scene = trimesh.load(trimesh.util.wrap_as_stream(glb), file_type="glb", force="scene")
    # Meters, x to the left of the patient, y up, z to the front. The middle of the bounds would not do:
    # the ball lies between two slices, so its poles are a single voxel and a disc of 31 voxels.
    np.testing.assert_allclose(scene.to_geometry().center_mass, [-0.044, 0.008, 0.006], atol=5e-5)
    np.testing.assert_allclose(scene.bounds.mean(axis=0), [-0.044, 0.008, 0.006], atol=1.5e-3 / 2)


def test_unmarked_surfaces_are_taken_as_lps_and_say_so(tmp_path: Path, surface: MeshGeometry) -> None:
    [(_, raw)] = export_mesh([("A", surface, "#ff0000")], "stl", "LPS")
    (tmp_path / "a.stl").write_bytes(bytes(80) + raw[80:])
    [mesh] = ingest([tmp_path / "a.stl"], tmp_path / "a").meshes
    assert "mesh_space_assumed" in codes(mesh.warnings)
    np.testing.assert_allclose(centroid(mesh.geometry), [44, 6, 8], atol=0.05)
    [mesh] = ingest([tmp_path / "a.stl"], tmp_path / "b", mesh_space="RAS", mesh_unit="cm").meshes
    np.testing.assert_allclose(centroid(mesh.geometry), [-440, -60, 80], atol=0.5)


def test_open_and_inverted_surfaces_are_noticed(tmp_path: Path, surface: MeshGeometry) -> None:
    turned = MeshGeometry(surface.vertices, surface.faces[:, ::-1])
    opened = MeshGeometry(surface.vertices, surface.faces[50:])
    for name, geometry in (("turned", turned), ("opened", opened)):
        [(_, raw)] = export_mesh([(name, geometry, "#ff0000")], "ply", "RAS")
        (tmp_path / f"{name}.ply").write_bytes(raw)
    [one] = ingest([tmp_path / "turned.ply"], tmp_path / "a").meshes
    assert "inside_out" in codes(one.warnings)
    np.testing.assert_allclose(centroid(one.geometry), [44, 6, 8], atol=0.05)
    [two] = ingest([tmp_path / "opened.ply"], tmp_path / "b").meshes
    assert "open_surface" in codes(two.warnings)


def test_surfaces_outside_the_images_are_noticed(tmp_path: Path, surface: MeshGeometry) -> None:
    [(_, raw)] = export_mesh([("A", surface, "#ff0000")], "stl", "RAS")
    (tmp_path / "a.stl").write_bytes(raw)
    reference = GridReference((50, 50, 50), np.diag([-1.0, 1, 1, 1]) @ np.diag([1.0, 1, 1, 1]))
    [mesh] = ingest([tmp_path / "a.stl"], tmp_path / "work", [reference]).meshes
    assert "mesh_outside_images" in codes(mesh.warnings)


# --------------------------------------------------------------------------------- tractograms


@pytest.mark.parametrize("fmt", ["trk", "tck"])
def test_streamlines_keep_their_place(tmp_path: Path, fmt: str) -> None:
    rng = np.random.default_rng(2)
    lines = [
        rng.normal([30, -10, 20], 15, (int(rng.integers(5, 60)), 3)).astype(np.float32) for _ in range(12)
    ]
    affine = np.diag([-2.0, 2, 2, 1])
    affine[:3, 3] = [90, -126, -72]
    tractogram = nib.streamlines.Tractogram(lines, affine_to_rasmm=np.eye(4))
    header = {
        nib.streamlines.Field.VOXEL_TO_RASMM: affine,
        nib.streamlines.Field.VOXEL_SIZES: (2, 2, 2),
        nib.streamlines.Field.DIMENSIONS: (91, 109, 91),
        nib.streamlines.Field.VOXEL_ORDER: "LAS",
    }
    kind = nib.streamlines.TrkFile if fmt == "trk" else nib.streamlines.TckFile
    kind(tractogram, header if fmt == "trk" else None).save(str(tmp_path / f"cst.{fmt}"))
    result = ingest([tmp_path / f"cst.{fmt}"], tmp_path / "work")
    [found] = result.tractograms
    assert found.offsets.tolist() == [0, *np.cumsum([len(line) for line in lines]).tolist()]
    assert np.abs(found.points - np.concatenate(lines)).max() < 2e-5
    assert found.source_format == fmt
