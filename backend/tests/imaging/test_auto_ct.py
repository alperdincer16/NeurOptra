"""Automatic segmentation of CT, on a head made of nested ellipsoids whose volumes are known."""

from __future__ import annotations

import itertools
from collections.abc import Sequence

import numpy as np
import pytest
from imaging_helpers import dice, world
from scipy.spatial.transform import Rotation

from neuroptra.imaging.types import Cancelled, NullProgress, SegmentationOutcome, Volume
from neuroptra.segmentation import auto

AIR, FAT, MUSCLE, BONE, BRAIN, FLUID = range(6)
DENSITY = np.array([-1000, -95, 50, 1050, 36, 5])
LAYERS = ["skull", "scalp", "brain", "ventricles", "dura"]


def head(points: np.ndarray, *, opened: bool = False, closed: bool = False) -> np.ndarray:
    """Tissue at RAS positions: skin with fat, muscle, a skull with a foramen, brain and ventricles."""
    x, y, z = np.moveaxis(points, -1, 0)

    def inside(center: Sequence[float], radii: Sequence[float]) -> np.ndarray:
        return sum(((p - c) / r) ** 2 for p, c, r in zip((x, y, z), center, radii, strict=True)) < 1

    tissue = np.full(points.shape[:-1], AIR)
    tissue[inside((0, 0, 0), (80, 100, 88))] = FAT
    tissue[inside((0, 0, 0), (76, 96, 84))] = MUSCLE
    skull = inside((0, 0, 0), (74, 94, 82))
    brain = inside((0, 0, 0), (68, 88, 76))
    if not closed:
        skull &= ~((np.hypot(x, y + 20) < 16) & (z < -40))
    tissue[skull] = BONE
    tissue[brain] = BRAIN
    if opened:  # a bone flap of 6 cm on the right is missing
        tissue[(tissue == BONE) & (x > 0) & (np.hypot(y - 10, z - 20) < 30)] = MUSCLE
    # The left ventricle is the larger one, so that mixed-up sides are noticed
    tissue[inside((-15, 5, 10), (9, 32, 13)) | inside((15, 5, 10), (6, 32, 13))] = FLUID
    return tissue


def scan(tissue: np.ndarray, affine: np.ndarray, noise: float = 5.0, **options: object) -> Volume:
    values = DENSITY[tissue] + np.random.default_rng(7).normal(0, noise, tissue.shape)
    options.setdefault("description", "Head CT")
    return Volume(values.astype(np.int16), affine, "CT", "CT", "user", unit="HU", **options)


def grid(step: Sequence[float], turn: np.ndarray, extent: Sequence[float]) -> tuple[list[int], np.ndarray]:
    """A grid with its middle at the origin. The columns of ``turn`` are the directions of its axes."""
    dims = [round(length / size) for length, size in zip(extent, step, strict=True)]
    affine = np.eye(4)
    affine[:3, :3] = turn * step
    affine[:3, 3] = -affine[:3, :3] @ ((np.array(dims) - 1) / 2)
    return dims, affine


def run(volume: Volume, structures: list[str]) -> SegmentationOutcome:
    return auto.segment(volume, structures, NullProgress())


def reasons(outcome: SegmentationOutcome) -> dict[str, str]:
    return dict(outcome.skipped)


@pytest.fixture(scope="module")
def slanted() -> tuple[Volume, np.ndarray, SegmentationOutcome]:
    """Slices of 2 mm that are stored from right to left, their rows from front to back, and tilted."""
    axes = np.array([[0, -1, 0], [0, 0, 1], [-1, 0, 0]]).T.astype(float)  # posterior, superior, left
    turn = Rotation.from_euler("xyz", [15, -4, 6], degrees=True).as_matrix() @ axes
    dims, affine = grid((1.6, 1.6, 2.0), turn, (224, 200, 186))
    tissue = head(world(dims, affine))
    volume = scan(tissue, affine)
    return volume, tissue, run(volume, LAYERS)


def test_layers_of_a_head(slanted):
    volume, tissue, outcome = slanted
    masks = {mask.structure: mask for mask in outcome.masks}
    assert sorted(masks) == sorted(LAYERS), outcome.skipped
    expected = {
        "skull": tissue == BONE,
        "scalp": (tissue == FAT) | (tissue == MUSCLE),
        "ventricles": tissue == FLUID,
    }
    for key, truth in expected.items():
        assert masks[key].data.shape == volume.dims and masks[key].data.dtype == np.uint8
        assert dice(masks[key].data, truth) > 0.9, key
    # The dura is a layer of one millimeter between brain and bone, taken from the brain
    contents = masks["brain"].data | masks["dura"].data
    assert dice(contents, tissue == BRAIN) > 0.95


def test_layers_do_not_overlap(slanted):
    masks = slanted[2].masks
    for a, b in itertools.combinations(masks, 2):
        assert not (a.data & b.data).any(), (a.structure, b.structure)


def test_left_stays_left(slanted):
    volume, _, outcome = slanted
    [found] = [mask.data > 0 for mask in outcome.masks if mask.structure == "ventricles"]
    x = world(volume.dims, volume.affine)[..., 0]
    assert (found & (x < 0)).sum() == pytest.approx(1.5 * (found & (x > 0)).sum(), rel=0.15)


def test_masks_say_how_they_were_made(slanted):
    for mask in slanted[2].masks:
        assert mask.method == ("estimated" if mask.structure == "dura" else "automated")
        assert set(mask.algorithm) == {"name", "version", "kind", "params"}
        share, basis = mask.confidence
        assert 0 <= share <= 1 and basis
        assert mask.limitations


def test_skull_without_an_opening_does_not_contain_the_brain():
    dims, affine = grid((2, 2, 2), np.eye(3), (176, 216, 192))
    tissue = head(world(dims, affine), closed=True)
    [skull] = run(scan(tissue, affine), ["skull"]).masks
    assert dice(skull.data, tissue == BONE) > 0.93


def test_open_skull():
    """Without a bone flap the skull shows the gap, and nobody knows where the brain ends."""
    dims, affine = grid((2.5, 2.5, 2.5), np.eye(3), (180, 220, 200))
    tissue = head(world(dims, affine), opened=True)
    volume = scan(tissue, affine)
    outcome = run(volume, ["skull", "brain", "dura"])
    assert set(reasons(outcome)) == {"brain", "dura"}
    assert "missing" in reasons(outcome)["brain"]
    [skull] = outcome.masks
    gap = (tissue == MUSCLE) & (head(world(dims, affine)) == BONE)
    assert gap.sum() > 500 and (skull.data & gap).sum() < 0.1 * gap.sum()
    assert any("missing" in text for text in skull.limitations)


def test_same_result_twice(slanted):
    """Also when other structures are made in the same run."""
    volume, _, first = slanted
    again = run(volume, ["ventricles", "skull"])
    masks = {mask.structure: mask for mask in first.masks}
    assert [mask.structure for mask in again.masks] == ["skull", "ventricles"]
    for mask in again.masks:
        assert np.array_equal(mask.data, masks[mask.structure].data)
        assert mask.confidence == masks[mask.structure].confidence


def test_upper_half_of_a_head():
    dims, affine = grid((2.5, 2.5, 2.5), np.eye(3), (180, 220, 200))
    affine[:3, 3] += [0, 0, 80]
    tissue = head(world(dims, affine))[:, :, :48]
    [skull] = run(scan(tissue, affine), ["skull"]).masks
    assert dice(skull.data, tissue == BONE) > 0.9
    assert any("not cover the whole head" in text for text in skull.limitations)


def chest(points: np.ndarray) -> np.ndarray:
    """A trunk with lungs, a spine and ribs."""
    x, y, z = np.moveaxis(points, -1, 0)
    tissue = np.where((x / 170) ** 2 + (y / 110) ** 2 < 1, MUSCLE, AIR)
    ribs = ((x / 160) ** 2 + (y / 100) ** 2 < 1) & ((x / 152) ** 2 + (y / 92) ** 2 > 1) & (z % 24 < 9)
    tissue[ribs] = BONE
    tissue[((np.abs(x) - 75) / 60) ** 2 + (y / 75) ** 2 < 1] = AIR
    tissue[np.hypot(x, y + 70) < 18] = BONE
    return tissue


def test_images_without_a_head():
    dims, affine = grid((4, 4, 4), np.eye(3), (360, 240, 240))
    volume = scan(chest(world(dims, affine)), affine, description="")
    outcome = run(volume, LAYERS)
    assert not outcome.masks and set(reasons(outcome)) == set(LAYERS)
    assert all("skull" in reason for reason in reasons(outcome).values())
    named = scan(chest(world(dims, affine)), affine, description="Chest CT")
    known = {item.structure: item for item in auto.capabilities(named, [])}
    assert not any(known[key].supported for key in LAYERS)


@pytest.mark.parametrize(
    ("change", "word"),
    [
        (lambda tissue: tissue[:, :, 40:45], "slices"),
        (lambda tissue: tissue[40:75, 40:75, 40:75], "skull"),
        (lambda tissue: np.zeros_like(tissue), "empty"),
        (lambda tissue: np.where(tissue == BRAIN, BRAIN, AIR), "skull"),
    ],
    ids=["few slices", "small part", "zeros", "only the brain"],
)
def test_images_that_cannot_be_segmented(change, word):
    dims, affine = grid((2, 2, 2), np.eye(3), (180, 220, 200))  # thicker slices are refused for the dura
    tissue = change(head(world(dims, affine)))
    volume = scan(tissue, affine, noise=0.0 if not tissue.any() else 5.0)
    outcome = run(volume, LAYERS)
    assert not outcome.masks and set(reasons(outcome)) == set(LAYERS)
    assert all(word in reason for reason in reasons(outcome).values()), reasons(outcome)


def test_gray_values_without_unit_are_refused():
    dims, affine = grid((3, 3, 3), np.eye(3), (180, 219, 195))
    volume = scan(head(world(dims, affine)), affine)
    volume.unit = "a.u."
    outcome = run(volume, ["skull"])
    assert not outcome.masks and "Hounsfield" in reasons(outcome)["skull"]


def test_can_be_cancelled():
    class Stop(NullProgress):
        def report(self, fraction: float, message: str = "") -> None:
            if fraction > 0.2:
                raise Cancelled

    dims, affine = grid((3, 3, 3), np.eye(3), (180, 219, 195))
    volume = scan(head(world(dims, affine)), affine)
    with pytest.raises(Cancelled):
        auto.segment(volume, ["skull", "brain"], Stop())


def test_every_structure_gets_one_answer():
    dims, affine = grid((3, 3, 3), np.eye(3), (180, 219, 195))
    volume = scan(head(world(dims, affine)), affine)
    outcome = run(volume, ["skull", "tumor", "skull", "white_matter_tracts", "unheard of"])
    assert [mask.structure for mask in outcome.masks] == ["skull"]
    assert sorted(reasons(outcome)) == ["tumor", "unheard of", "white_matter_tracts"]
    assert len(outcome.skipped) == 3
