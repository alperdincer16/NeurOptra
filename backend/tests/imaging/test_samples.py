"""The demonstration cases: honest labels, nested layers, images and masks that agree."""

from __future__ import annotations

import itertools
from dataclasses import replace
from pathlib import Path

import manifold3d
import numpy as np
import pytest
from imaging_helpers import codes, ingest
from scipy import ndimage
from scipy.spatial.transform import Rotation
from skimage.measure import euler_number

from neuroptra.imaging.geometry import apply_affine, same_grid
from neuroptra.imaging.registration import register
from neuroptra.imaging.types import (
    ImagingError,
    ImportedTractogram,
    Mask,
    MaskArray,
    NullProgress,
    SampleCase,
    Volume,
)
from neuroptra.meshing.build import mesh_from_mask
from neuroptra.meshing.topology import to_manifold
from neuroptra.samples import build_sample
from neuroptra.samples.cranial import second_visit
from neuroptra.samples.export import write_dicom_zip, write_nifti_files
from neuroptra.samples.images import uid
from neuroptra.samples.shapes import Space
from neuroptra.samples.spine import column
from neuroptra.samples.vertebrae import LEVELS, vertebra
from neuroptra.segmentation import mr
from neuroptra.segmentation.catalogue import BY_KEY
from neuroptra.segmentation.fields import Scan

LAYERS = ("scalp", "temporalis_muscle", "skull", "dura", "brain")  # what a craniotomy cuts through


@pytest.fixture(scope="module")
def cranial() -> SampleCase:
    return build_sample("cranial", NullProgress())


@pytest.fixture(scope="module")
def spine() -> SampleCase:
    return build_sample("spine", NullProgress())


def mask(case: SampleCase, structure: str) -> MaskArray:
    [found] = [item.data for _, item in case.masks if item.structure == structure]
    return found


def image(case: SampleCase, sequence: str) -> Volume:
    [found] = [volume for volume in case.volumes if volume.sequence == sequence]
    return found


def inside(volume: Volume, region: np.ndarray, home: Volume) -> np.ndarray:
    """Values of an image where a mask on another grid lies, away from its borders."""
    core = ndimage.binary_erosion(region, iterations=2)
    index = np.linalg.inv(volume.affine) @ home.affine
    points = apply_affine(index, np.argwhere(core)[::7])
    return ndimage.map_coordinates(volume.data.astype(np.float32), points.T, order=1, mode="nearest")


def test_an_unknown_sample_is_refused() -> None:
    with pytest.raises(ImagingError):
        build_sample("knee", NullProgress())


def test_the_cranial_case_is_complete(cranial: SampleCase) -> None:
    assert [volume.sequence for volume in cranial.volumes] == ["T1", "T1C", "FLAIR", "T2", "CT"]
    assert cranial.region == "cranial"
    wanted = "scalp temporalis_muscle skull dura brain cerebellum brainstem ventricles tumor edema arteries"
    assert [item.structure for _, item in cranial.masks] == [
        *wanted.split(),
        "venous_sinuses",
        "cranial_nerves",
    ]
    for index, item in cranial.masks:
        assert item.structure in BY_KEY
        assert item.data.dtype == np.uint8 and item.data.shape == cranial.volumes[index].dims
        assert set(np.unique(item.data)) == {0, 1}
    for volume in cranial.volumes:
        assert volume.data.dtype == np.int16
        assert volume.unit == ("HU" if volume.modality == "CT" else "a.u.")
    frames = [volume.frame_of_reference_uid for volume in cranial.volumes]
    assert frames[0] == frames[1] == frames[2] == frames[4] != frames[3]


def test_the_case_says_what_is_synthetic(cranial: SampleCase) -> None:
    assert cranial.notes.startswith("Demonstration data, not a real patient.")
    assert "synthetic" in cranial.pathology
    assert all("synthetic" in volume.description for volume in cranial.volumes)
    assert all("synthetic_image" in codes(volume.warnings) for volume in cranial.volumes)
    assert "synthetic_tracts" in codes(cranial.tractograms[0].warnings)
    invented = {"tumor", "edema", "arteries", "venous_sinuses", "cranial_nerves"}
    for _, item in cranial.masks:
        assert item.method == ("imported" if item.structure in invented else "estimated")
        assert item.limitations
        assert any("Invented" in text for text in item.limitations) == (item.structure in invented)


def test_layers_lie_inside_each_other(cranial: SampleCase) -> None:
    layers = {name: mask(cranial, name) > 0 for name in LAYERS}
    for one, two in itertools.combinations(layers.values(), 2):
        assert not (one & two).any()
        assert np.count_nonzero(ndimage.binary_dilation(one) & two) < 1000  # they hardly touch
    # Nothing gets from outside to the brain except along the vessels and nerves
    openings = (mask(cranial, "arteries") | mask(cranial, "cranial_nerves")) > 0
    wall = layers["dura"] | ndimage.binary_dilation(openings, np.ones((3, 3, 3)))
    regions, _ = ndimage.label(~wall)
    assert not (layers["brain"] & (regions == regions[0, 0, 0])).any()
    # Seen from the brain, the layers follow each other from inside to outside
    distance = ndimage.distance_transform_edt(~layers["brain"])
    upper = np.zeros(distance.shape, dtype=bool)
    upper[:, :, 110:] = True
    order = [np.median(distance[layers[name] & upper]) for name in ("dura", "skull", "scalp")]
    assert order == sorted(order)


def test_the_tumor_lies_in_the_right_frontal_lobe(cranial: SampleCase) -> None:
    home = cranial.volumes[0]
    where = apply_affine(home.affine, np.argwhere(mask(cranial, "tumor")))
    center, size = where.mean(axis=0), np.ptp(where, axis=0) + 1
    assert center[0] > 20 and center[1] > 20 and center[2] > 10
    assert (size > 28).all() and (size < 45).all()
    brain, edema = mask(cranial, "brain"), mask(cranial, "edema")
    assert not (brain & mask(cranial, "tumor")).any()
    assert (brain[edema > 0] == 1).all()


def test_images_show_what_the_masks_say(cranial: SampleCase) -> None:
    home = cranial.volumes[0]
    ct, t1c, flair, t2 = (image(cranial, name) for name in ("CT", "T1C", "FLAIR", "T2"))
    assert not same_grid(ct.dims, ct.affine, home.dims, home.affine)

    def mean(volume: Volume, name: str) -> float:
        return float(inside(volume, mask(cranial, name) > 0, home).mean())

    assert mean(ct, "skull") > 500
    assert 25 < mean(ct, "brain") < 42
    assert mean(ct, "ventricles") < 15
    air = ndimage.uniform_filter(home.data, 7) < 30
    assert inside(ct, air, home).mean() < -900
    rim = (t1c.data > 1.5 * np.median(t1c.data[mask(cranial, "brain") > 0])) & (mask(cranial, "tumor") > 0)
    assert 0.3 < rim.sum() / mask(cranial, "tumor").sum() < 0.8
    assert mean(flair, "edema") > 1.4 * mean(flair, "brain")
    assert mean(flair, "ventricles") < 0.3 * mean(flair, "brain")
    # The second examination only fits when its movement is taken into account
    moved = Volume(t2.data, second_visit() @ t2.affine, "MR", "T2", "header")
    there, away = (inside(volume, mask(cranial, "ventricles") > 0, home).mean() for volume in (moved, t2))
    assert there > 1.35 * mean(moved, "brain") and there > 1.15 * away


def test_tracts_run_from_the_motor_strip_to_the_medulla(cranial: SampleCase) -> None:
    [tracts] = cranial.tractograms
    home = cranial.volumes[0]
    starts, ends = tracts.points[tracts.offsets[:-1]], tracts.points[tracts.offsets[1:] - 1]
    assert starts[:, 2].min() > 25 and ends[:, 2].max() < -45
    assert (np.sign(starts[:, 0]) == np.sign(ends[:, 0])).all()
    assert np.count_nonzero(starts[:, 0] > 0) == np.count_nonzero(starts[:, 0] < 0)
    tissue = (mask(cranial, "brain") | mask(cranial, "brainstem")) > 0
    index = np.rint(apply_affine(np.linalg.inv(home.affine), tracts.points)).astype(int)
    assert tissue[tuple(index.T)].mean() > 0.97
    assert mask(cranial, "tumor")[tuple(index.T)].sum() == 0


def solid(case: SampleCase, structure: str) -> manifold3d.Manifold:
    [(index, item)] = [(index, item) for index, item in case.masks if item.structure == structure]
    volume = case.volumes[index]
    build = mesh_from_mask(item.data, volume.affine, progress=NullProgress())
    body = to_manifold(build.geometry.vertices, build.geometry.faces)
    assert body is not None
    assert body.volume() == pytest.approx(item.data.sum() * volume.voxel_volume_mm3, rel=0.002)
    assert build.deviation.max_mm <= build.deviation.tolerance_mm
    return body


@pytest.mark.parametrize("structure", ["tumor", "cranial_nerves", "brainstem"])
def test_small_models_are_solid(cranial: SampleCase, structure: str) -> None:
    solid(cranial, structure)


@pytest.mark.slow
def test_the_layers_can_be_cut_one_after_another(cranial: SampleCase) -> None:
    bodies = [solid(cranial, name) for name in LAYERS]
    for one, two in itertools.combinations(bodies, 2):
        assert (one ^ two).volume() == pytest.approx(0, abs=1)  # mm³


@pytest.mark.slow
@pytest.mark.parametrize("structure", ["cerebellum", "ventricles", "edema", "arteries", "venous_sinuses"])
def test_other_models_are_solid(cranial: SampleCase, structure: str) -> None:
    solid(cranial, structure)


@pytest.mark.slow
def test_registration_finds_the_movement_between_the_examinations(cranial: SampleCase) -> None:
    home = cranial.volumes[0]
    result = register(home, image(cranial, "T2"), "rigid", NullProgress())
    assert result.quality != "failed"
    points = apply_affine(home.affine, np.argwhere(mask(cranial, "brain"))[::500])
    there = apply_affine(np.linalg.inv(second_visit()), points)
    error = np.linalg.norm(apply_affine(result.matrix, there) - points, axis=1)
    assert error.mean() < 0.7


@pytest.mark.slow
@pytest.mark.parametrize("sequence", ["T1", "T1C", "FLAIR"])
def test_the_average_head_lies_upright_on_it(cranial: SampleCase, sequence: str) -> None:
    """With contrast agent the halves of the brain came apart. One of them alone turned the average head."""
    head = mr.analyze(Scan(image(cranial, sequence)), bright_fluid=False)
    assert head is not None and head.agreement > 0.7
    left, _, right = np.linalg.svd(head.matrix[:3, :3])
    assert np.degrees(np.arccos((np.trace(left @ right) - 1) / 2)) < 3


@pytest.mark.slow
def test_building_twice_gives_the_same_case(cranial: SampleCase) -> None:
    again = build_sample("cranial", NullProgress())
    for one, two in zip(cranial.volumes, again.volumes, strict=True):
        assert np.array_equal(one.data, two.data) and one.series_uid == two.series_uid
    assert np.array_equal(cranial.tractograms[0].points, again.tractograms[0].points)


@pytest.mark.parametrize("index", [1, 3, 5])
def test_a_vertebra_is_one_bone_with_one_ring(index: int) -> None:
    """The whole spinal case takes longer to build; its tests are marked slow."""
    frames, joints = column()
    step, half = 1.25, (50, 70, 40)
    x, y, z = (np.arange(-size, size + step, step, dtype=np.float32) for size in half)
    center = frames[index].world((0.0, -24.0, -4.0)).astype(np.float32)
    places = (x[:, None, None] + center[0], y[None, :, None] + center[1], z[None, None, :] + center[2])
    bone = vertebra(Space(*places), LEVELS[index], frames[index], joints[index - 1], joints[index]) < 0
    assert ndimage.label(bone, np.ones((3, 3, 3)))[1] == 1
    assert euler_number(bone, connectivity=3) == 0  # one hole through it: the spinal canal
    assert 40 < np.count_nonzero(bone) * step**3 / 1000 < 70  # ml
    assert np.array_equal(bone, bone[::-1])  # left and right alike
    body, canal = (frames[index].world((0.0, back, 0.0)) for back in (0.0, -LEVELS[index].depth / 2 - 9))
    for place, expected in ((body, True), (canal, False)):
        assert bone[tuple(np.rint((place - center + half) / step).astype(int))] == expected


LUMBAR = ("vertebra_l1", "vertebra_l2", "vertebra_l3", "vertebra_l4", "vertebra_l5", "sacrum")


@pytest.mark.slow
def test_the_spinal_case_is_complete(spine: SampleCase) -> None:
    assert [volume.sequence for volume in spine.volumes] == ["CT", "T2"]
    assert spine.region == "spine_lumbar"
    others = ["discs", "spinal_canal", "spinal_cord", "nerve_roots", "spinal_tumor", "spinal_vessels"]
    assert [item.structure for _, item in spine.masks] == [*LUMBAR, *others]
    assert spine.notes.startswith("Demonstration data, not a real patient.")
    assert "synthetic" in spine.pathology
    for volume in spine.volumes:
        assert volume.data.dtype == np.int16 and "synthetic" in volume.description
        assert "synthetic_image" in codes(volume.warnings)
    for index, item in spine.masks:
        assert item.structure in BY_KEY
        assert item.method == "imported" and "Built from formulas" in item.limitations[0]
        assert item.data.shape == spine.volumes[index].dims and item.data.dtype == np.uint8


@pytest.mark.slow
def test_vertebrae_and_discs_are_separate(spine: SampleCase) -> None:
    parts = [mask(spine, name) > 0 for name in (*LUMBAR, "discs")]
    for one, two in itertools.combinations(parts[:-1], 2):
        assert not (ndimage.binary_dilation(one) & two).any()  # a gap in every joint
    for part in parts[:-1]:
        assert not (part & parts[-1]).any()
        assert np.count_nonzero(ndimage.binary_dilation(part) & parts[-1]) < 20
    for part in parts[:-1]:
        assert ndimage.label(part, np.ones((3, 3, 3)))[1] == 1
    assert ndimage.label(parts[-1], np.ones((3, 3, 3)))[1] == 5
    # From top to bottom, and each as large as a real one
    volume = spine.volumes[0]
    heights = [np.argwhere(part)[:, 2].mean() for part in parts[:-1]]
    assert heights == sorted(heights, reverse=True)
    assert all(40 < part.sum() * volume.voxel_volume_mm3 / 1000 < 70 for part in parts[:5])  # ml


@pytest.mark.slow
def test_the_tumor_lies_in_the_dural_sac_behind_l2(spine: SampleCase) -> None:
    tumor, sac = mask(spine, "spinal_tumor") > 0, mask(spine, "spinal_canal") > 0
    assert (sac[tumor]).all()
    assert not (tumor & (mask(spine, "nerve_roots") > 0)).any()
    body = mask(spine, "vertebra_l2") > 0
    height, level = np.argwhere(tumor)[:, 2], np.argwhere(body)[:, 2]
    assert level.min() < height.min() and height.max() < level.max()
    bone = np.any([mask(spine, name) > 0 for name in LUMBAR], axis=0)
    assert not (bone & (sac | (mask(spine, "nerve_roots") > 0))).any()


@pytest.mark.slow
def test_images_of_the_spine_show_what_the_masks_say(spine: SampleCase) -> None:
    ct, t2 = spine.volumes
    inner = ("spinal_cord", "nerve_roots", "spinal_tumor")
    fluid = (mask(spine, "spinal_canal") > 0) & ~np.any([mask(spine, name) > 0 for name in inner], axis=0)
    bone, vessels = mask(spine, "vertebra_l3") > 0, mask(spine, "spinal_vessels") > 0
    assert inside(ct, bone, ct).mean() > 180
    assert 35 < inside(ct, vessels, ct).mean() < 55
    middle = np.abs(np.arange(ct.dims[0]) * ct.spacing[0] + ct.affine[0, 3]) < 30  # what the T2 covers
    bright, dark = (inside(t2, part & middle[:, None, None], ct).mean() for part in (fluid, vessels))
    assert bright > 5 * dark


@pytest.mark.slow
@pytest.mark.parametrize("swapped", [False, True])
def test_the_spine_is_registered_only_with_the_right_sides(spine: SampleCase, swapped: bool) -> None:
    ct, moving = image(spine, "CT"), image(spine, "T2")
    step = np.eye(4)
    step[:3, :3] = Rotation.from_euler("xyz", [4, -3, 6], degrees=True).as_matrix()
    step[:3, 3] = [6, -9, 12]
    data = moving.data[::-1].copy() if swapped else moving.data
    moving = replace(moving, data=data, affine=step @ moving.affine, frame_of_reference_uid="1.2.3")
    result = register(ct, moving, "rigid", NullProgress())
    failed = {name for name, passed, _ in result.checks if not passed}
    if swapped:
        assert result.quality == "failed" and "Left and right" in failed
        return
    assert result.quality == "good" and not failed
    points = apply_affine(ct.affine, np.argwhere(mask(spine, "vertebra_l3"))[::200])
    error = np.linalg.norm(apply_affine(result.matrix, apply_affine(step, points)) - points, axis=1)
    assert error.max() < 1


@pytest.mark.slow
@pytest.mark.parametrize("structure", ["vertebra_l2", "vertebra_l5", "sacrum", "discs", "nerve_roots"])
def test_spinal_models_are_solid(spine: SampleCase, structure: str) -> None:
    solid(spine, structure)


def small_case() -> SampleCase:
    """Quick to write; unequal sizes everywhere so that a swapped axis is noticed."""
    rng = np.random.default_rng(1)

    def volume(sequence: str, dims: tuple[int, int, int], spacing: tuple[float, float, float]) -> Volume:
        affine = np.diag([*spacing, 1.0])
        affine[:3, 3] = [-11.5, 7.25, -30]
        data = rng.integers(-1024 if sequence == "CT" else 0, 2000, dims).astype(np.int16)
        modality = "CT" if sequence == "CT" else "MR"
        name = f"{sequence} (synthetic)"
        uids = {f"{key}_uid": uid(f"small/{key}/{name}") for key in ("frame_of_reference", "study", "series")}
        return Volume(data, affine, modality, sequence, "header", name, **uids)

    volumes = [volume("T1", (22, 27, 19), (1, 1.5, 2)), volume("CT", (31, 24, 17), (0.7, 0.9, 1.25))]
    region = np.zeros((22, 27, 19), dtype=np.uint8)
    region[3:12, 5:9, 4:16] = 1
    points = np.array(
        [[0, 10, -20], [1, 12, -19], [3, 14, -18], [-4, 20, -5], [-3, 21, -4]], dtype=np.float32
    )
    tracts = ImportedTractogram("Tracts", "trk", np.array([0, 3, 5], np.uint32), points, Path("x.trk"))
    masks = [(0, Mask(region, "Tumor", "tumor", "imported"))]
    return SampleCase("SMALL", "Small", "", "other", "", "", volumes, masks, [tracts])


def check_export(case: SampleCase, folder: Path) -> None:
    [ct] = [volume for volume in case.volumes if volume.modality == "CT"]
    result = ingest(write_nifti_files(case, folder), folder / "work")
    assert not result.rejected
    assert len(result.volumes) == len(case.volumes) and len(result.masks) == len(case.masks)
    for volume in result.volumes:
        original = image(case, volume.sequence)
        assert np.array_equal(volume.data, original.data)
        assert volume.affine == pytest.approx(original.affine, abs=1e-4)
    for item in result.masks:
        assert np.array_equal(item.mask.data, mask(case, item.mask.structure))
    for one, two in zip(result.tractograms, case.tractograms, strict=True):
        assert np.array_equal(one.offsets, two.offsets)
        assert np.abs(one.points - two.points).max() < 1e-4

    archive = write_dicom_zip(ct, case, folder / "ct.zip")
    [volume] = ingest([archive], folder / "dicom").volumes
    assert volume.source_format == "dicom" and volume.sequence == "CT"
    assert np.array_equal(volume.data, ct.data)
    assert volume.affine == pytest.approx(ct.affine, abs=1e-4)


def test_exported_files_come_back_unchanged(tmp_path: Path) -> None:
    check_export(small_case(), tmp_path)


@pytest.mark.slow
@pytest.mark.parametrize("name", ["cranial", "spine"])
def test_exported_samples_come_back_unchanged(
    name: str, tmp_path: Path, request: pytest.FixtureRequest
) -> None:
    check_export(request.getfixturevalue(name), tmp_path)
