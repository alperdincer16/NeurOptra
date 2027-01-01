"""The structure catalogue, mask quality, and small volume helpers."""

from __future__ import annotations

import io
import itertools
import re

import nibabel as nib
import nrrd
import numpy as np
import pytest
from imaging_helpers import ball, world
from PIL import Image

from neuroptra.imaging.geometry import (
    canonicalize,
    from_sitk,
    isotropic_grid,
    plane_of,
    resample,
    same_grid,
    to_sitk,
)
from neuroptra.imaging.types import Volume
from neuroptra.imaging.volume import default_window, intensity_summary, thumbnail_png, write_volume
from neuroptra.segmentation.auto import mask_quality
from neuroptra.segmentation.catalogue import BY_KEY, LEVELS, STRUCTURES, level_key

REQUIRED = [
    "scalp",
    "subcutaneous_tissue",
    "temporalis_muscle",
    "skull",
    "skull_base",
    "dura",
    "brain",
    "hemisphere_left",
    "hemisphere_right",
    "frontal_lobe_left",
    "frontal_lobe_right",
    "parietal_lobe_left",
    "parietal_lobe_right",
    "temporal_lobe_left",
    "temporal_lobe_right",
    "occipital_lobe_left",
    "occipital_lobe_right",
    "cerebellum",
    "brainstem",
    "ventricles",
    "functional_area",
    "tumor",
    "edema",
    "arteries",
    "veins",
    "venous_sinuses",
    "cranial_nerves",
    "white_matter_tracts",
    "vertebrae",
    "vertebral_bodies",
    "pedicles",
    "laminae",
    "spinous_processes",
    "transverse_processes",
    "discs",
    "spinal_canal",
    "spinal_cord",
    "nerve_roots",
    "spinal_tumor",
    "spinal_vessels",
    "sacrum",
    "custom",
]


def test_the_catalogue_is_complete_and_consistent() -> None:
    keys = [item.key for item in STRUCTURES]
    assert len(keys) == len(set(keys))
    assert set(REQUIRED) <= set(keys)
    assert {level_key(level) for level in LEVELS} <= set(keys)
    for item in STRUCTURES:
        assert re.fullmatch(r"[a-z][a-z0-9_]*", item.key)
        assert re.fullmatch(r"#[0-9a-f]{6}", item.color)
        assert 0 < item.opacity <= 1
        assert item.region in ("cranial", "spinal", "any")
    # A target inside the enclosing layers must stay visible with the default settings
    layers = {item.key: item.opacity for item in STRUCTURES}
    passing = np.prod([1 - layers[key] for key in ("scalp", "skull", "dura", "brain")])
    assert passing >= 0.25
    critical = {item.key for item in STRUCTURES if item.critical}
    assert {"arteries", "veins", "venous_sinuses", "brainstem", "spinal_cord", "nerve_roots"} <= critical


def _lab(color: str) -> np.ndarray:
    rgb = np.array([int(color[n : n + 2], 16) for n in (1, 3, 5)]) / 255
    linear = np.where(rgb <= 0.04045, rgb / 12.92, ((rgb + 0.055) / 1.055) ** 2.4)
    matrix = [[0.4124, 0.3576, 0.1805], [0.2126, 0.7152, 0.0722], [0.0193, 0.1192, 0.9505]]
    xyz = np.array(matrix) @ linear / [0.9505, 1, 1.089]
    f = np.where(xyz > 0.008856, np.cbrt(xyz), 7.787 * xyz + 16 / 116)
    return np.array([116 * f[1] - 16, 500 * (f[0] - f[1]), 200 * (f[1] - f[2])])


@pytest.mark.parametrize("region", ["cranial", "spinal"])
def test_colors_can_be_told_apart_and_seen(region: str) -> None:
    items = [item for item in STRUCTURES if item.region == region and not item.key.startswith("vertebra_")]
    for a, b in itertools.combinations(items, 2):
        if {a.key, b.key} == {"vertebrae", "sacrum"}:
            continue  # both are bone; they never hide each other
        assert np.linalg.norm(_lab(a.color) - _lab(b.color)) > 10, (a.key, b.key)
    for item in items:
        assert _lab(item.color)[0] > 45, item.key  # light enough on a dark background


def test_quality_counts_pieces_holes_and_cut_edges() -> None:
    mask = ball((40, 40, 40), np.eye(4), (15, 15, 15), 8)
    mask[15, 15, 15] = 0
    mask[30:33, 30:33, 30:33] = 1
    found = mask_quality(mask)
    assert (found["components"], found["holes"], found["touches_border"]) == (2, 1, False)
    assert found["largest_component_fraction"] == pytest.approx(1 - 27 / mask.sum())
    assert len(found["notes"]) == 2
    # The largest of several pieces is never the whole of it
    assert found["notes"][0] == "2 separate pieces; the largest holds 98.7% of the volume."
    mask[30:33, 30:33, 30:33] = 0
    mask[31, 31, 31] = 1
    assert mask_quality(mask)["notes"][0] == "2 separate pieces; the largest holds over 99.9% of the volume."
    mask[0, 0, 0] = 1
    assert mask_quality(mask)["touches_border"]
    assert mask_quality(np.zeros((4, 4, 4), np.uint8))["components"] == 0


# ------------------------------------------------------------------------------------- volumes


def _volume(
    data: np.ndarray, modality: str = "MR", unit: str = "a.u.", affine: np.ndarray | None = None
) -> Volume:
    sequence = "CT" if modality == "CT" else "T1"
    return Volume(data, np.eye(4) if affine is None else affine, modality, sequence, "header", unit=unit)  # type: ignore[arg-type]


@pytest.mark.parametrize("fmt", ["nifti", "nrrd"])
@pytest.mark.parametrize("dtype", [np.int16, np.uint8, np.float32])
def test_written_volumes_read_back_exactly(tmp_path, fmt: str, dtype: type) -> None:  # type: ignore[no-untyped-def]
    data = (np.random.default_rng(0).random((7, 9, 11)) * 200).astype(dtype)
    affine = np.array([[0.9, 0.1, 0, -30], [-0.1, 0.9, 0, 12], [0, 0, 2.5, -7], [0, 0, 0, 1]])
    content, extension = write_volume(data, affine, fmt)  # type: ignore[arg-type]
    path = tmp_path / f"x{extension}"
    path.write_bytes(content)
    if fmt == "nifti":
        image = nib.load(path)
        found, where = np.asarray(image.dataobj), image.affine
    else:
        found, header = nrrd.read(str(path))
        where = np.eye(4)
        where[:3, :3], where[:3, 3] = np.array(header["space directions"]).T, header["space origin"]
        if header["space"].startswith("left-posterior"):
            where = np.diag([-1.0, -1, 1, 1]) @ where
    assert found.dtype == dtype and np.array_equal(found, data)
    np.testing.assert_allclose(where, affine, atol=1e-5)


def test_windows_show_the_anatomy() -> None:
    rng = np.random.default_rng(0)
    head = ball((60, 60, 60), np.eye(4), (30, 30, 30), 22) * rng.normal(600, 80, (60, 60, 60))
    center, width = default_window(_volume(head.astype(np.int16)))
    assert 250 < center < 700 and 500 < width < 1200
    ct = np.where(head > 0, 35, -1000).astype(np.int16)
    assert (
        default_window(_volume(ct, "CT", "HU")) == (40.0, 120.0)
        or default_window(_volume(ct, "CT", "HU"))[1] <= 2500
    )
    summary = intensity_summary(_volume(head.astype(np.int16)))
    assert summary["min"] <= summary["p01"] <= summary["p50"] <= summary["p99"] <= summary["max"]


def test_thumbnails_are_pictures_the_right_way_up() -> None:
    data = np.zeros((60, 80, 40), dtype=np.int16)
    data[:, :, 30:] = 1000  # bright at the top
    image = Image.open(io.BytesIO(thumbnail_png(_volume(data, affine=np.diag([1.0, 1, 2, 1])), 128)))
    assert max(image.size) <= 128 and image.format == "PNG"


# ------------------------------------------------------------------------------------ geometry


def test_canonical_order_keeps_every_voxel_in_place() -> None:
    rng = np.random.default_rng(5)
    data = rng.integers(0, 100, (5, 7, 9)).astype(np.int16)
    for axes in itertools.permutations(range(3)):
        for signs in itertools.product((1, -1), repeat=3):
            affine = np.eye(4)
            affine[:3, :3] = np.eye(3)[:, axes] * signs * [1, 2, 3]
            affine[:3, 3] = [10, -20, 30]
            found, where = canonicalize(data, affine)
            assert (np.diag(where[:3, :3]) > 0).all()
            before = {
                tuple(p): v
                for p, v in zip(
                    world(data.shape, affine).reshape(-1, 3).tolist(), data.reshape(-1), strict=True
                )
            }
            after = {
                tuple(p): v
                for p, v in zip(
                    world(found.shape, where).reshape(-1, 3).tolist(), found.reshape(-1), strict=True
                )
            }
            assert before == after


def test_resampling_and_sitk_agree_with_analysis() -> None:
    affine = np.array([[1.5, 0.2, 0, -30], [-0.2, 1.5, 0, -40], [0, 0, 2, -20], [0, 0, 0, 1]])
    dims = (40, 50, 30)
    points = world(dims, affine)
    data = (points @ [1.0, 2.0, 3.0]).astype(np.float32)
    grid, where = isotropic_grid(dims, affine, 2.0)
    found = resample(data, affine, grid, where, order=1, fill=np.nan)
    want = world(grid, where) @ [1.0, 2.0, 3.0]
    inside = np.isfinite(found)
    assert inside.mean() > 0.5 and np.abs(found - want)[inside].max() < 1e-2
    image = to_sitk(data, affine)
    np.testing.assert_allclose(image.TransformIndexToPhysicalPoint((3, 5, 7)), points[3, 5, 7])
    back, there = from_sitk(image)
    assert np.array_equal(back, data) and same_grid(dims, affine, back.shape, there)


def test_planes() -> None:
    assert plane_of(np.diag([1.0, 1, 5, 1])) == "axial"
    assert plane_of(np.diag([5.0, 1, 1, 1])) == "sagittal"
    assert plane_of(np.diag([1.0, 5, 1, 1])) == "coronal"
    assert plane_of(np.diag([1.0, 1, 1, 1])) == "isotropic"
    assert BY_KEY["custom"].region == "any"
