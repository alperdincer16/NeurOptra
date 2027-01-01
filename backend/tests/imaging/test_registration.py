"""Registration must recover known movements, and admit when it cannot align two scans."""

from __future__ import annotations

import dataclasses
from collections.abc import Iterator

import numpy as np
import pytest
import SimpleITK as sitk
from imaging_helpers import world
from scipy import ndimage
from scipy.spatial.transform import Rotation

from neuroptra.imaging import registration
from neuroptra.imaging.geometry import apply_affine
from neuroptra.imaging.registration import register
from neuroptra.imaging.types import Cancelled, ImagingError, NullProgress, RegistrationResult, Volume

GRID = np.diag([2.5, 2.5, 3.0, 1.0])
GRID[:3, 3] = [-95, -115, -80]
DIMS = (76, 92, 54)


def anatomy(points: np.ndarray, seed: int = 0) -> np.ndarray:
    """Tissue classes of an invented, asymmetric head: 0 air, 1 scalp, 2 bone, 3-5 brain, 6 fluid.

    Another seed is another person: head shape, ventricles and gyri differ.
    """
    rng = np.random.default_rng(seed)
    other = seed != 0
    x, y, z = points[..., 0], points[..., 1], points[..., 2]
    size = (70, 88, 86) if other else (78, 98, 82)
    radius = np.sqrt((x / size[0]) ** 2 + (y / size[1]) ** 2 + (z / size[2]) ** 2)
    nose = np.linalg.norm(points - ([0, 92, -20] if other else [0, 100, -35]), axis=-1) < 16
    tissue = np.where((radius < 1) | nose, 1, 0)
    tissue = np.where(radius < 0.93, 2, tissue)
    tissue = np.where(radius < 0.86, 3, tissue)
    waves = np.zeros(points.shape[:-1])
    for _ in range(14):
        direction = rng.normal(size=3)
        waves += np.sin(
            points @ (direction / np.linalg.norm(direction)) / rng.uniform(5, 16) + rng.uniform(0, 6)
        )
    tissue = np.where((radius < 0.8) & (waves > 0.8), 4, tissue)
    tissue = np.where((radius < 0.8) & (waves < -2.2), 5, tissue)
    for sign in (-1, 1):
        width, length = (4, 22) if other else (7, 34)
        horn = ((x - 14 * sign) / width) ** 2 + ((y - 4) / length) ** 2 + ((z - 12) / 9) ** 2
        tissue = np.where(horn < 1, 6, tissue)
    cyst = [-30, -40, 25] if other else [34, 26, 30]
    return np.where(np.linalg.norm(points - cyst, axis=-1) < 14, 6, tissue)


LOOKS = {
    "T1": [0, 700, 60, 420, 620, 520, 150],
    "T2": [0, 500, 40, 520, 330, 430, 950],
    "CT": [-1000, 40, 1100, 38, 30, 34, 6],
}


def scan(
    look: str,
    movement: np.ndarray | None = None,
    *,
    affine: np.ndarray = GRID,
    dims: tuple[int, int, int] = DIMS,
    noise: float = 15,
    seed: int = 0,
) -> Volume:
    """The head after ``movement`` (scan RAS to head RAS) as seen by one modality."""
    points = world(dims, affine)
    head = points if movement is None else apply_affine(movement, points)
    data = np.array(LOOKS[look], dtype=np.float32)[anatomy(head, seed)]
    data = ndimage.gaussian_filter(data, 0.6) + np.random.default_rng(1).normal(0, noise, dims)
    if look != "CT":
        data = np.abs(data)
    is_ct = look == "CT"
    return Volume(
        np.rint(data).astype(np.int16),
        affine,
        "CT" if is_ct else "MR",
        look,  # type: ignore[arg-type]
        "header",
        unit="HU" if is_ct else "a.u.",
    )


def movement(angles: tuple[float, float, float], shift: tuple[float, float, float]) -> np.ndarray:
    matrix = np.eye(4)
    matrix[:3, :3] = Rotation.from_euler("xyz", angles, degrees=True).as_matrix()
    matrix[:3, 3] = shift
    return matrix


def error(result: RegistrationResult, truth: np.ndarray) -> np.ndarray:
    """Distance between found and true position over the whole head, in mm."""
    points = world(DIMS, GRID)[::4, ::4, ::4].reshape(-1, 3)
    points = points[np.linalg.norm(points / [78, 98, 82], axis=1) < 1]
    there = apply_affine(np.linalg.inv(truth), points)  # the same places in the moving scan
    return np.linalg.norm(apply_affine(result.matrix, there) - points, axis=1)


def failures(result: RegistrationResult) -> set[str]:
    return {name for name, passed, _ in result.checks if not passed}


@pytest.mark.parametrize(
    ("fixed", "moving", "angles", "shift"),
    [
        ("T1", "CT", (12, -8, 20), (15, -10, 25)),
        pytest.param("T1", "T2", (0, 0, 0), (0, 0, 0), marks=pytest.mark.slow),
        pytest.param("CT", "T1", (-20, 6, -14), (-30, 25, -35), marks=pytest.mark.slow),
    ],
)
def test_known_movements_are_recovered(fixed: str, moving: str, angles: tuple, shift: tuple) -> None:  # type: ignore[type-arg]
    truth = movement(angles, shift)
    result = register(scan(fixed), scan(moving, truth), "rigid", NullProgress())  # type: ignore[arg-type]
    assert error(result, truth).mean() < 0.7
    assert error(result, truth).max() < 1.5
    assert result.quality == "good", result.checks
    assert result.inverse_consistency_mm is not None and result.inverse_consistency_mm < 1
    assert result.metric_after >= result.metric_before
    assert result.overlap_fraction > 0.8
    np.testing.assert_allclose(result.matrix[:3, :3] @ result.matrix[:3, :3].T, np.eye(3), atol=1e-9)


@pytest.fixture
def several_threads() -> Iterator[None]:
    """The usual setting on a computer with many cores."""
    usual = sitk.ProcessObject.GetGlobalDefaultNumberOfThreads()
    sitk.ProcessObject.SetGlobalDefaultNumberOfThreads(4)
    yield
    sitk.ProcessObject.SetGlobalDefaultNumberOfThreads(usual)


def test_the_optimizer_repeats_every_step(several_threads: None) -> None:
    fixed = registration._prepare(scan("T1"), 3.0)
    moving = registration._prepare(scan("CT", movement((5, 5, 5), (4, -6, 3))), 3.0)
    start = np.eye(4)
    one, two, three = (registration._refine(fixed, moving, start, False, lambda _: None) for _ in range(3))
    assert np.array_equal(one, two) and np.array_equal(one, three)


@pytest.mark.slow
@pytest.mark.parametrize("mode", ["rigid", "deformable"])
def test_the_same_images_give_the_same_result(several_threads: None, mode: str) -> None:
    truth = movement((5, 5, 5), (4, -6, 3))
    one, two = (register(scan("T1"), scan("CT", truth), mode, NullProgress()) for _ in range(2))  # type: ignore[arg-type]
    assert np.array_equal(one.matrix, two.matrix)
    assert (one.quality, one.checks) == (two.quality, two.checks)
    assert one.inverse_consistency_mm == two.inverse_consistency_mm
    if one.resampled is not None and two.resampled is not None:
        assert np.array_equal(one.resampled.data, two.resampled.data)


@pytest.mark.slow
def test_thick_partial_slabs_are_aligned() -> None:
    affine = np.diag([1.5, 1.5, 6.0, 1.0])
    affine[:3, 3] = [-94, -112, 0]
    truth = movement((6, -4, 9), (6, -8, 5))
    result = register(
        scan("T1"), scan("T2", truth, affine=affine, dims=(126, 150, 11)), "rigid", NullProgress()
    )
    assert error(result, truth).mean() < 1.5
    assert result.quality in ("good", "review")


@pytest.mark.slow
def test_affine_mode_finds_a_change_of_size_and_reports_it() -> None:
    truth = movement((4, 3, -5), (5, 5, -5)) @ np.diag([1.04, 0.97, 1.03, 1])
    result = register(scan("T1"), scan("T2", truth), "affine", NullProgress())
    assert error(result, truth).mean() < 1.0
    assert result.quality == "good"
    grown = np.diag([1.25, 1.25, 1.25, 1])
    result = register(scan("T1"), scan("T2", grown), "affine", NullProgress())
    assert result.quality == "failed" and "Size" in failures(result)


@pytest.mark.parametrize("step", [12.0, 24.0], ids=["it fits worse than before", "sizes run away"])
def test_an_affine_stage_that_runs_away_is_repeated_with_smaller_steps(
    monkeypatch: pytest.MonkeyPatch, step: float
) -> None:
    """Seen with two MR images at the usual step: from 2.8 to 73 mm in one of the two directions, so a result
    that was right within 0.1 mm was refused. With this pair it takes a longer step."""
    turn = movement((4, 3, -5), (5, 5, -5))
    truth = np.linalg.inv(turn @ np.diag([1.04, 0.97, 1.03, 1]))
    fixed = registration._prepare(scan("T1"), 3.0)
    moving = registration._prepare(scan("T2", np.linalg.inv(truth)), 3.0)
    climb, tried = registration._climb, []

    def watched(*given: object) -> np.ndarray:
        found = climb(*given)  # type: ignore[arg-type]
        apart = apply_affine(found, fixed.points) - apply_affine(truth, fixed.points)
        tried.append(float(np.linalg.norm(apart, axis=1).mean()))
        return found

    monkeypatch.setattr(registration, "_climb", watched)
    registration._refine(fixed, moving, np.linalg.inv(turn), False, lambda done: None)
    assert len(tried) == 1 and tried[0] < 0.5  # which takes no longer than before
    monkeypatch.setattr(registration, "_STEP_MM", step)
    registration._refine(fixed, moving, np.linalg.inv(turn), False, lambda done: None)
    assert len(tried) == 3 and tried[1] > 10 and tried[2] < 0.5


def test_an_affine_stage_that_runs_away_twice_changes_nothing() -> None:
    """Both climbs left the right position. The second one ended 11.6 mm away, at a size that is less absurd
    than after the first, so a registration that was refused before could be accepted."""
    truth = movement((-5, 6, -4), (-3, 5, -5))
    fixed, moving = registration._prepare(scan("T2", truth), 2.0), registration._prepare(scan("CT"), 2.0)
    assert registration._refine(fixed, moving, truth, False, lambda done: None) is truth


@pytest.mark.parametrize("lost", [False, True])
def test_searches_that_disagree_are_repeated_thoroughly(monkeypatch: pytest.MonkeyPatch, lost: bool) -> None:
    """The mirror image gets the same search. Otherwise it would look worse than it is."""
    truth = movement((6, -4, 5), (4, -6, 8))
    fixed, moving = scan("T1"), scan("T2", truth)
    first = registration._prepare(fixed, 4.0)
    asked = []

    def search(small: registration._Scan, large: object, second: bool, thorough: bool = False) -> np.ndarray:
        asked.append((second, thorough))
        pose = np.linalg.inv(truth) if np.array_equal(small.values, first.values) else truth.copy()
        pose[0, 3] += 60.0 * (lost and second and not thorough)
        return pose

    monkeypatch.setattr(registration, "_WORK_MM", 4.0)
    monkeypatch.setattr(registration, "_search", search)
    monkeypatch.setattr(registration, "_refine", lambda fixed, moving, start, rigid, report: start)
    result = register(fixed, moving, "rigid", NullProgress())
    again = [(False, True), (True, True), (False, True)]
    assert asked == [(False, False), (True, False), *(again if lost else [(False, False)])]
    assert result.inverse_consistency_mm == pytest.approx(0.0, abs=1e-9)
    assert error(result, truth).max() < 1e-9


@pytest.mark.parametrize(
    ("contrast", "mirrored", "consistency", "quality"),
    [
        (0.25, 0.80, 0.4, "good"),
        (0.25, 0.80, 2.5, "review"),
        (0.25, 0.99, 2.5, "review"),
        (0.12, 0.80, 0.4, "review"),
        (0.12, 0.80, 2.5, "failed"),  # an indistinct optimum needs the support of both other checks
        (0.12, 0.99, 0.4, "failed"),
        (0.12, 0.99, 2.5, "failed"),
        (0.05, 0.80, 0.4, "failed"),
        (0.25, 1.05, 0.4, "failed"),
        (0.25, 0.80, 5.0, "failed"),
    ],
)
def test_the_verdict_weighs_the_evidence(
    contrast: float, mirrored: float, consistency: float, quality: str
) -> None:
    evidence = registration._Evidence(0.1, 0.8, 0.9, 0.95, contrast, mirrored, consistency)
    volume = scan("T1")
    verdict = registration._judge_result(evidence, np.eye(4), volume, volume, np.zeros(3), "rigid")
    assert verdict.quality == quality
    remarks = [detail for name, passed, detail in verdict.checks if name == "Chance fit" and not passed]
    assert bool(remarks) is (contrast < 0.15 and (mirrored > 0.97 or consistency > 1.5))
    assert all(("mirror image" in text) is (mirrored > 0.97) for text in remarks)


@pytest.mark.parametrize(("apart", "quality"), [(6.5, "good"), (12.0, "review")])
def test_slices_far_apart_are_never_good(apart: float, quality: str) -> None:
    evidence = registration._Evidence(0.1, 0.8, 0.9, 0.95, 0.4, 0.7, 0.3)
    dense = scan("T1")
    sparse = scan("T2", affine=np.diag([2.5, 2.5, apart, 1.0]), dims=(76, 92, 12))
    for fixed, moving in ((dense, sparse), (sparse, dense)):
        verdict = registration._judge_result(evidence, np.eye(4), fixed, moving, np.zeros(3), "rigid")
        assert verdict.quality == quality
        assert ("Slice distance" in {name for name, passed, _ in verdict.checks if not passed}) is (apart > 8)


FINE = pytest.param(2.0, marks=pytest.mark.slow)  # the voxel size in mm that users get


@pytest.mark.parametrize("step", [3.0, FINE])
@pytest.mark.parametrize(
    ("fixed", "moving"), [("T1", "CT"), pytest.param("T1", "T2", marks=pytest.mark.slow)]
)
def test_swapped_sides_are_noticed(
    monkeypatch: pytest.MonkeyPatch, fixed: str, moving: str, step: float
) -> None:
    """The head is almost symmetric: without a look at the mirror image everything seems to fit."""
    monkeypatch.setattr(registration, "_WORK_MM", step)
    wrong = scan(moving, movement((6, -4, 5), (4, -6, 8)))
    wrong = dataclasses.replace(wrong, data=wrong.data[::-1].copy())
    result = register(scan(fixed), wrong, "rigid", NullProgress())
    assert result.quality == "failed" and "Left and right" in failures(result)
    [detail] = [detail for name, _, detail in result.checks if name == "Left and right"]
    assert "swapped" in detail and "better" in detail


@pytest.mark.parametrize("step", [3.0, FINE])
@pytest.mark.parametrize(
    "case",
    [
        "no common tissue",
        pytest.param("other person", marks=pytest.mark.slow),
        pytest.param("tiny overlap", marks=pytest.mark.slow),
    ],
)
def test_hopeless_pairs_are_never_called_good(
    monkeypatch: pytest.MonkeyPatch, case: str, step: float
) -> None:
    monkeypatch.setattr(registration, "_WORK_MM", step)
    if step > 2:  # the thorough search takes too long for the quick tests
        search = registration._search
        monkeypatch.setattr(registration, "_search", lambda a, b, second, thorough: search(a, b, second))
    fixed = scan("T1")
    if case == "other person":
        moving = scan("T2", movement((10, 0, 5), (10, 5, 0)), seed=7)
    else:
        cut = 30 if case == "no common tissue" else 24
        fixed = dataclasses.replace(fixed, data=fixed.data[:, :, :26])
        above = GRID.copy()
        above[2, 3] += cut * 3.0
        moving = scan("T2", affine=above, dims=(76, 92, 54 - cut))
    result = register(fixed, moving, "rigid", NullProgress())
    assert result.quality != "good", result.checks
    assert failures(result)
    assert all(isinstance(detail, str) and len(detail) > 20 for _, _, detail in result.checks)


@pytest.mark.slow
def test_series_of_one_examination_should_not_move_far() -> None:
    truth = movement((0, 0, 0), (0, 25, 0))
    fixed, moving = scan("T1"), scan("T2", truth)
    fixed.frame_of_reference_uid = moving.frame_of_reference_uid = "1.2.3"
    result = register(fixed, moving, "rigid", NullProgress())
    assert result.quality == "review" and failures(result) == {"Same examination"}


@pytest.mark.slow
def test_deformation_follows_a_known_bulge() -> None:
    fixed = scan("T1")
    points = world(DIMS, GRID)
    center, push = np.array([30.0, 10, 25]), np.array([-6.0, 3, 3])
    bulge = np.exp(-((points - center) ** 2).sum(axis=-1) / (2 * 25**2))[..., None] * push
    data = np.array(LOOKS["T2"], dtype=np.float32)[anatomy(points + bulge)]
    moving = dataclasses.replace(scan("T2"), data=ndimage.gaussian_filter(data, 0.6).astype(np.int16))
    result = register(fixed, moving, "deformable", NullProgress())
    assert result.resampled is not None and result.quality in ("good", "review")
    assert result.resampled.data.shape == fixed.data.shape and result.resampled.data.dtype == np.int16
    assert np.array_equal(result.resampled.affine, fixed.affine)
    want = scan("T2", noise=0).data
    near = np.linalg.norm(points - center, axis=-1) < 25
    before = np.corrcoef(moving.data[near], want[near])[0, 1]
    after = np.corrcoef(result.resampled.data[near], want[near])[0, 1]
    assert after > 0.9 and after > before + 0.1
    assert any(warning.code == "deformed" for warning in result.resampled.warnings)
    assert {"No folding", "Both directions"} <= {name for name, _, _ in result.checks}


def test_spline_evaluation_equals_simpleitk() -> None:
    rng = np.random.default_rng(0)
    image = sitk.Image([60, 70, 50], sitk.sitkFloat32)
    image.SetSpacing([2, 2, 2])
    image.SetOrigin([-50, -60, -40])
    turn = Rotation.from_euler("xyz", [10, 5, -8], degrees=True).as_matrix()
    image.SetDirection(turn.reshape(-1).tolist())
    spline = sitk.BSplineTransformInitializer(image, [3, 4, 3], 3)
    spline.SetParameters(rng.normal(0, 5, len(spline.GetParameters())).tolist())
    points = np.array(image.GetOrigin()) + rng.uniform([1, 1, 1], [118, 138, 98], (200, 3)) @ turn.T
    want = np.array([spline.TransformPoint(point.tolist()) for point in points]) - points
    np.testing.assert_allclose(registration._spline_displacement(spline, points), want, atol=1e-5)


def test_bad_input_and_cancelling() -> None:
    flat = dataclasses.replace(scan("T1"), data=np.full(DIMS, 5, np.int16))
    with pytest.raises(ImagingError):
        register(scan("T1"), flat, "rigid", NullProgress())
    thin = dataclasses.replace(scan("T1"), data=scan("T1").data[:, :, :2])
    with pytest.raises(ImagingError, match="slices"):
        register(scan("T1"), thin, "rigid", NullProgress())
    with pytest.raises(ImagingError):
        register(scan("T1"), scan("T2"), "magic", NullProgress())  # type: ignore[arg-type]

    class Stop(NullProgress):
        def report(self, fraction: float, stage: str) -> None:
            if fraction > 0.05:
                raise Cancelled

    with pytest.raises(Cancelled):
        register(scan("T1"), scan("T2"), "rigid", Stop())
