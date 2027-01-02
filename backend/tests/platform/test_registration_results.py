"""What a registration says about its result, and the volumes of masks in series that were moved or scaled."""

from __future__ import annotations

import hashlib
import io
import json
import os
import tracemalloc
import zipfile
from collections.abc import Callable
from typing import Any

import fake_imaging
import numpy as np
import pytest
from fake_imaging import AFFINE, box
from scipy.spatial.transform import Rotation

from neuroptra import engine
from neuroptra.db import new_id
from neuroptra.models import Series
from neuroptra.services import masks
from neuroptra.storage.vault import CaseVault

OTHER_GRID = AFFINE + np.array([[0, 0, 0, 30.0], [0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0]])


@pytest.fixture
def pair(alice):
    """A reference series and one of another examination."""
    case = alice.case()
    fixed = alice.series(case, "T1C", frame="1.1")["id"]
    moving = alice.series(case, "CT", seed=1, frame="2.2", affine=OTHER_GRID)["id"]
    return case, fixed, moving


def register(browser, moving: str, fixed: str, mode: str) -> dict:
    job = browser.post(f"/series/{moving}/register", {"fixed_series_id": fixed, "mode": mode}, 202).json()
    created = browser.job(job)["result"]["registration_id"]
    found = browser.get(f"/cases/{job['case_id']}/registrations").json()
    return next(item for item in found if item["id"] == created)


def review(browser, registration: dict, status: str, code: int = 200) -> dict:
    return browser.patch(f"/registrations/{registration['id']}", {"status": status}, code).json()


def judged(quality: str):
    """The registration of the stand-in library, with another verdict of its checks."""

    def run(fixed, moving, mode, progress):
        found = fake_imaging.register(fixed, moving, mode, progress)
        found.quality = quality
        found.checks = [("No folding", quality == "good", "Local volumes change by factors of 0.05 to 1.90.")]
        return found

    return run


# ------------------------------------------------------------------------------ registration


def test_a_deformation_that_failed_its_checks_leaves_no_series(alice, pair):
    """The copy would lie on the grid of the fixed series and count as aligned with it."""
    case, fixed, moving = pair
    engine.overrides["imaging.registration:register"] = judged("failed")
    registration = register(alice, moving, fixed, "deformable")
    assert registration["quality"] == "failed" and registration["status"] == "unreviewed"
    assert registration["resampled_series_id"] is None
    listed = alice.get(f"/cases/{case}/series").json()
    assert sorted(item["id"] for item in listed) == sorted([fixed, moving])
    assert all(item["derived_from"] is None for item in listed)
    # The answer names the reason, not a copy that somebody is said to have deleted
    assert review(alice, registration, "accepted", 409)["code"] == "registration_failed"
    assert review(alice, registration, "rejected")["status"] == "rejected"
    assert review(alice, registration, "accepted", 409)["code"] == "registration_failed"


def test_a_deformation_that_needs_a_close_look_keeps_its_copy(alice, pair):
    """Only a person can decide about it, and for that the copy has to be there."""
    case, fixed, moving = pair
    engine.overrides["imaging.registration:register"] = judged("review")
    registration = register(alice, moving, fixed, "deformable")
    assert registration["quality"] == "review"
    derived = alice.get(f"/series/{registration['resampled_series_id']}").json()
    assert derived["derived_from"] == moving and derived["registration_id"] == registration["id"]
    assert len(alice.get(f"/cases/{case}/series").json()) == 3
    assert review(alice, registration, "accepted")["status"] == "accepted"


# ------------------------------------------------------------------------------------ volumes


GRID = np.diag([1.0, 1.0, 1.5, 1.0])
LARGER = (30, 28, 24)  # enough voxels for a surface whose volume is that of its mask
SCALE = 1.04  # along every axis; the checks of an affine registration pass up to 1.07


def ball() -> np.ndarray:
    index = np.stack(np.meshgrid(*[np.arange(n) for n in LARGER], indexing="ij"), axis=-1)
    return (np.linalg.norm(index * [1.0, 1.0, 1.5] - [15, 14, 18], axis=-1) <= 9).astype(np.uint8)


def scaling(fixed, moving, mode, progress):
    """An affine registration that finds the moving scan 4% too small."""
    found = fake_imaging.register(fixed, moving, mode, progress)
    found.matrix = np.diag([SCALE, SCALE, SCALE, 1.0])
    return found


def test_a_segmentation_and_its_model_measure_the_same_volume(alice):
    """Both in the coordinates of the case, also after an affine registration changed the size."""
    case = alice.case()
    fixed = alice.series(case, "T1C", frame="1.1", dims=LARGER, affine=GRID)["id"]
    moving = alice.series(case, "FLAIR", seed=1, frame="2.2", dims=LARGER, affine=GRID)["id"]
    engine.overrides["imaging.registration:register"] = scaling
    del engine.overrides["meshing.build:mesh_from_mask"]  # the real surfaces: as large as their voxels
    mask = ball()
    in_scan = int(mask.sum()) * 1.5 / 1000
    segmentation = alice.draw(alice.segmentation(case, moving), mask).json()
    address = f"/segmentations/{segmentation['id']}"
    assert segmentation["volume_ml"] == pytest.approx(in_scan) and segmentation["limitations"] == []

    def model() -> dict:
        job = alice.job(alice.post(f"{address}/mesh", {}, 202).json())
        return alice.get(f"/meshes/{job['result']['mesh_id']}").json()["current_version"]

    assert model()["volume_ml"] == pytest.approx(in_scan, rel=0.01)

    registration = register(alice, moving, fixed, "affine")
    assert alice.get(address).json()["volume_ml"] == pytest.approx(in_scan)  # nothing is accepted yet
    review(alice, registration, "accepted")
    placed = alice.get(address).json()
    assert placed["volume_ml"] == pytest.approx(in_scan * SCALE**3)
    assert model()["volume_ml"] == pytest.approx(placed["volume_ml"], rel=0.01)
    assert placed["voxel_count"] == int(mask.sum())
    # The reader learns that the scan itself says something else, and what
    [note] = placed["limitations"]
    assert "affine registration" in note and "12.5% larger" in note and "2.98 mL" in note
    [listed] = alice.get(f"/cases/{case}/segmentations").json()
    assert listed["volume_ml"] == placed["volume_ml"] and listed["limitations"] == [note]

    review(alice, registration, "rejected")
    back = alice.get(address).json()
    assert back["volume_ml"] == pytest.approx(in_scan) and back["limitations"] == []


def placed(to_world: np.ndarray) -> Series:
    return Series(affine=GRID.tolist(), to_world=np.asarray(to_world).tolist())


def test_the_volume_of_voxels_in_the_case_world():
    turned = np.eye(4)
    turned[:3, :3] = Rotation.from_euler("xyz", [10, -25, 40], degrees=True).as_matrix()
    turned[:3, 3] = (4.0, -7.0, 12.0)
    rigid = placed(turned)
    assert masks.world_volume_ml(2000, rigid) == 2000 * 1.5 / 1000  # to the last digit: nothing was resized
    assert masks.size_note(2000, rigid) is None

    larger = placed(turned @ np.diag([SCALE, SCALE, SCALE, 1.0]))
    assert masks.world_volume_ml(2000, larger) == pytest.approx(3.0 * SCALE**3)
    assert masks.size_note(2000, larger) == (
        "An affine registration changed the size of this series. Volumes are measured in the coordinates of "
        "the case, where they are 12.5% larger than in the scan itself. In the scan this segmentation "
        "measures 3.00 mL."
    )
    assert masks.size_note(0, larger).endswith("12.5% larger than in the scan itself.")  # nothing to measure
    assert masks.size_note(1, larger).endswith("measures less than 0.01 mL.")  # and not 0.00 mL

    smaller = placed(np.diag([0.95, 0.96, 1.0, 1.0]) @ turned)
    assert masks.world_volume_ml(2000, smaller) == pytest.approx(3.0 * 0.912)
    assert "8.8% smaller than in the scan itself" in masks.size_note(2000, smaller)

    # Three parts in a thousand are far below what the border of a mask leaves open: no note for that
    slight = placed(np.diag([1.001, 1.001, 1.001, 1.0]))
    assert masks.size_note(2000, slight) is None
    assert masks.world_volume_ml(2000, slight) == pytest.approx(3.0 * 1.001**3)


# ------------------------------------------------------------------------------------ exports


def test_masks_named_in_any_script_are_exported_as_nrrd(alice):
    """Names are free text; the file carries them as UTF-8, like 3D Slicer."""
    case = alice.case()
    series = alice.series(case)["id"]
    names = ["Tumör links", "腫瘍"]
    ids = []
    for name in names:
        segmentation = alice.segmentation(case, series, name=name)
        alice.draw(segmentation, box())
        ids.append(segmentation["id"])
    body = {"segmentation_ids": ids, "format": "nrrd", "combined": True}
    together = alice.post(f"/cases/{case}/exports/segmentations", body, 200).content
    lines = together[: together.index(b"\n\n")].split(b"\n")
    for number, name in enumerate(names):
        assert f"Segment{number}_Name:={name}".encode() in lines

    apart = alice.post(f"/cases/{case}/exports/segmentations", body | {"combined": False}, 200).content
    with zipfile.ZipFile(io.BytesIO(apart)) as archive:
        files = {name: archive.read(name) for name in archive.namelist()}
    listed = json.loads(files.pop("manifest.json"))["series"][0]
    assert [item["name"] for item in listed["segmentations"]] == names
    assert sorted(files) == sorted(listed["files"]) and len(files) == 2
    for name, file_name in zip(names, listed["files"], strict=True):
        assert f"Segment0_Name:={name}".encode() in files[file_name].split(b"\n\n")[0].split(b"\n")


# ------------------------------------------------------------------------------ storing masks


def most_memory(call: Callable[[], Any]) -> tuple[int, Any]:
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


def grid_of(dims: tuple[int, int, int]) -> Series:
    return Series(nx=dims[0], ny=dims[1], nz=dims[2], affine=GRID.tolist(), to_world=np.eye(4).tolist())


def test_an_array_is_stored_as_the_mask_it_is(rt):
    """Zeros and ones with the first index running fastest, whatever the array holds and how it lies."""
    dims = (9, 8, 7)
    series, vault = grid_of(dims), CaseVault(rt.store, new_id(), os.urandom(32))
    labels = np.random.default_rng(5).integers(0, 4, dims).astype(np.uint8)
    spread = np.zeros((18, 16, 14), dtype=np.uint8)
    spread[::2, ::2, ::2] = labels
    arrays = [
        labels,
        np.asfortranarray(labels),
        labels.astype(bool),
        labels.astype(np.int16) * 300,  # numbers that one byte cannot hold
        spread[::2, ::2, ::2],  # every second voxel of a larger array
        np.ascontiguousarray(labels.transpose(2, 0, 1)).transpose(1, 2, 0),  # neither order of the two
    ]
    want = (labels != 0).astype(np.uint8).tobytes(order="F")
    for array in arrays:
        assert array.shape == dims
        stored = masks.store_array(vault, array, series)
        assert bytes(vault.read(stored.blob)) == want
        assert stored.sha256 == hashlib.sha256(want).hexdigest()
        assert stored.voxel_count == np.count_nonzero(labels)
        assert stored.volume_ml == pytest.approx(np.count_nonzero(labels) * 1.5 / 1000)
    with pytest.raises(ValueError, match="dimensions"):
        masks.store_array(vault, labels[:-1], series)


def test_storing_an_array_takes_one_copy_of_it(rt):
    """The copy in the order of the file. Truth values, numbers and that order were three copies."""
    dims = (160, 144, 120)
    series, vault = grid_of(dims), CaseVault(rt.store, new_id(), os.urandom(32))
    index = np.stack(np.meshgrid(*[np.arange(n) for n in dims], indexing="ij"), axis=-1)
    mask = (np.linalg.norm(index - [80, 72, 60], axis=-1) <= 50).astype(np.uint8)
    del index
    peak, stored = most_memory(lambda: masks.store_array(vault, mask, series))
    assert stored.voxel_count == np.count_nonzero(mask) > 500_000
    assert peak / mask.size < 1.5
