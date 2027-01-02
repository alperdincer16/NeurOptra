"""Automatic segmentation of MR, on the average head after it was moved, turned and stretched.

The image and the labels go through the same transform, so it is known where every part has to be. The
bone and the scalp of an average head are blurred. In the vault they are replaced by layers whose
thickness is known.
"""

from __future__ import annotations

import dataclasses
import itertools
from collections.abc import Sequence

import numpy as np
import pytest
from imaging_helpers import dice, world
from scipy import ndimage
from scipy.spatial.transform import Rotation

from neuroptra.imaging.geometry import apply_affine
from neuroptra.imaging.types import Companion, NullProgress, SegmentationOutcome, Volume
from neuroptra.segmentation import atlas as template
from neuroptra.segmentation import auto, mr
from neuroptra.segmentation.atlas import atlas, cavity_shape
from neuroptra.segmentation.fields import Scan, Work
from neuroptra.segmentation.vault import above_vault_rim

LOBES = {
    f"{lobe}_lobe_{side}": 2 * number + (side == "right") + 1
    for number, lobe in enumerate(("frontal", "parietal", "temporal", "occipital", "insular"))
    for side in ("left", "right")
}
PARTS = [*LOBES, "hemisphere_left", "hemisphere_right", "cerebellum", "brainstem"]
LAYERS = ["scalp", "skull", "brain", "ventricles"]
BONE, SCALP = 7.0, 8.0  # thickness on the template in mm, about a tenth less in the patient
DARK_FAT = ((3.0, 0.9), (3.0, 0.15), (2.0, 0.9))  # suppressed fat between galea and skin
BRIGHT = 159.0  # the brain in the image of the average head


@dataclasses.dataclass
class Truth:
    labels: np.ndarray  # parts of the brain
    height: np.ndarray  # above the lower rim of the vault, in mm
    skull: np.ndarray
    scalp: np.ndarray


def head(
    step: Sequence[float],
    axes: np.ndarray,
    scalp_layers: Sequence[tuple[float, float]] = ((SCALP, 2.4),),
    moved: Sequence[float] = (0, 0, 0),
) -> tuple[Volume, Truth]:
    """A T1 image of a patient made from the average head, and what is where on the same grid.

    The layers of the scalp are given as thickness and brightness from the bone to the skin.
    """
    turn = Rotation.from_euler("xyz", [14, -5, 7], degrees=True).as_matrix()
    to_template = np.eye(4)
    to_template[:3, :3] = np.diag([1.12, 1.06, 1.1]) @ turn
    to_template[:3, 3] = [4, -12, 9]
    dims = [round(length / size) for length, size in zip(np.abs(axes.T) @ [186, 222, 200], step, strict=True)]
    affine = np.eye(4)
    affine[:3, :3] = axes * step
    middle = apply_affine(np.linalg.inv(to_template), np.array([[0.0, -18.0, 4.0]]))[0]
    affine[:3, 3] = middle - affine[:3, :3] @ ((np.array(dims) - 1) / 2)

    places = apply_affine(to_template, world(dims, affine) - np.array(moved))

    def carry(values: np.ndarray, source: np.ndarray, order: int = 1, fill: float = 0) -> np.ndarray:
        index = np.moveaxis(apply_affine(np.linalg.inv(source), places), -1, 0)
        return ndimage.map_coordinates(values, index, order=order, cval=fill)

    values = carry(atlas().t1.astype(np.float32), atlas().affine)
    labels = carry(atlas().labels, atlas().affine, order=0)
    depth = carry(cavity_shape().values, cavity_shape().affine, fill=99)  # outside of the average brain
    height = above_vault_rim(*np.moveaxis(places, -1, 0))
    vault = height > -6
    skull, scalp = vault & (depth > 0) & (depth < BONE), vault & (depth >= BONE) & (depth < BONE + SCALP)
    values[vault & (depth > 0)] = 0
    values[skull & (depth > 2.4) & (depth < 4.6)] = 0.75 * BRIGHT  # marrow between the two tables
    start = BONE
    for thickness, brightness in scalp_layers:
        values[scalp & (depth >= start)] = brightness * BRIGHT
        start += thickness
    y = world(dims, affine)[..., 1]
    values = values * np.exp(-0.004 * (y - middle[1]))  # the coils show the back of the head brighter
    values += np.random.default_rng(3).normal(0, 0.03 * BRIGHT, values.shape)
    data = np.clip(4 * values, 0, None).astype(np.int16)
    return Volume(data, affine, "MR", "T1", "user", description="Head"), Truth(labels, height, skull, scalp)


def run(volume: Volume, structures: list[str]) -> SegmentationOutcome:
    return auto.segment(volume, structures, NullProgress())


# Sagittal slices, stored from left to right with the rows from top to bottom
STEP, AXES = (2.5, 1.6, 1.6), np.array([[1, 0, 0], [0, 0, -1], [0, 1, 0]]).T.astype(float)


@dataclasses.dataclass
class Case:
    volume: Volume
    truth: Truth
    outcome: SegmentationOutcome
    placed: mr.Head  # the average head laid over the scan, which takes most of the time


@pytest.fixture(scope="module")
def sagittal() -> Case:
    volume, truth = head(STEP, AXES)
    placed: list[mr.Head] = []

    def remember(*arguments: object) -> mr.Head:
        placed.append(analyze(*arguments))
        return placed[0]

    analyze = mr.analyze
    with pytest.MonkeyPatch.context() as patch:
        patch.setattr(mr, "analyze", remember)
        outcome = run(volume, [*LAYERS, *PARTS])
    return Case(volume, truth, outcome, placed[0])


def with_other_voxels(
    case: Case, volume: Volume, monkeypatch: pytest.MonkeyPatch, companions: Sequence[Companion] = ()
) -> SegmentationOutcome:
    """Segments another image of the same head without laying the average head over it again."""
    before, scan = case.placed, Scan(volume)
    values = before.work.sample(scan.data, scan.affine, fill=0.0) / before.shading
    seen = before.work.within(scan.affine, scan.dims)
    changed = dataclasses.replace(before, scan=scan, values=values, seen=seen)
    monkeypatch.setattr(mr, "analyze", lambda *_: changed)
    return auto.segment(volume, ["scalp", "skull", "brain"], NullProgress(), companions)


def reasons(outcome: SegmentationOutcome) -> list[str]:
    """Why there is neither scalp nor skull. The brain must be there."""
    assert [mask.structure for mask in outcome.masks] == ["brain"]
    assert [key for key, _ in outcome.skipped] == ["scalp", "skull"]
    return [reason for _, reason in outcome.skipped]


def companion(volume: Volume) -> Companion:
    return Companion(
        dataclasses.replace(volume, data=np.broadcast_to(np.int16(0), volume.dims)), lambda: volume
    )


def test_parts_of_the_brain_come_back_where_they_were(sagittal):
    masks, labels = {mask.structure: mask for mask in sagittal.outcome.masks}, sagittal.truth.labels
    assert set(masks) == {*LAYERS, *PARTS} and not sagittal.outcome.skipped
    known = labels > 0
    for key, number in LOBES.items():
        assert dice(masks[key].data & known, labels == number) > 0.85, key
    assert dice(masks["cerebellum"].data & known, np.isin(labels, (13, 14))) > 0.85
    assert dice(masks["brainstem"].data & known, labels == 15) > 0.8
    assert dice(masks["brain"].data, (labels > 0) & (labels != 16)) > 0.9
    assert dice(masks["ventricles"].data, labels == 16) > 0.7


def test_scalp_and_vault_have_their_true_thickness(sagittal):
    masks, truth = {mask.structure: mask.data for mask in sagittal.outcome.masks}, sagittal.truth
    vault = truth.height > 6
    assert dice(masks["skull"] & vault, truth.skull & vault) > 0.85
    assert dice(masks["scalp"] & vault, truth.scalp & vault) > 0.85
    for key, layer in (("skull", truth.skull), ("scalp", truth.scalp)):
        assert (masks[key] & vault).sum() == pytest.approx((layer & vault).sum(), rel=0.12), key
    assert not masks["skull"][truth.height < -4].any()  # nothing is made up below the vault


def test_the_vault_is_one_shell_without_holes(sagittal):
    truth = sagittal.truth
    [skull] = [mask.data > 0 for mask in sagittal.outcome.masks if mask.structure == "skull"]
    assert ndimage.label(skull)[1] == 1
    around, _ = ndimage.label(~skull & (truth.height > 6))
    inside, outside = around[truth.labels == 1], around[truth.scalp & (truth.height > 6)]
    assert not set(np.unique(inside[inside > 0])) & set(np.unique(outside[outside > 0]))


def test_no_loose_voxels_lie_around_the_brain(sagittal, monkeypatch):
    """Where a brain is not as smooth as this one, noise leaves voxels at its border that hang on nothing."""
    cut, added = mr.Layers.cut, []

    def noisy(layers, *arguments):
        box, found = cut(layers, *arguments)
        found = found.copy()
        for corner in itertools.product((0, -1), repeat=3):
            added.append(not found[corner])
            found[corner] = True
        return box, found

    monkeypatch.setattr(mr.Layers, "cut", noisy)
    masks = with_other_voxels(sagittal, sagittal.volume, monkeypatch).masks
    [found] = [mask.data for mask in masks if mask.structure == "brain"]
    [brain] = [mask.data for mask in sagittal.outcome.masks if mask.structure == "brain"]
    assert all(added)
    np.testing.assert_array_equal(found, brain)


def test_provenance(sagittal):
    for mask in sagittal.outcome.masks:
        automated = mask.structure in ("scalp", "brain", "ventricles")
        assert mask.method == ("automated" if automated else "estimated"), mask.structure
        assert mask.algorithm["kind"] == ("classical" if mask.structure in LAYERS else "atlas")
        assert 0.5 < mask.confidence[0] <= 1 and mask.confidence[1] and mask.limitations
        if mask.structure == "skull":
            assert "MR does not show bone" in mask.limitations[0]


def test_parts_do_not_overlap(sagittal):
    masks = {mask.structure: mask.data.astype(int) for mask in sagittal.outcome.masks}
    for a, b in itertools.combinations(LAYERS, 2):
        assert (masks[a] + masks[b]).max() == 1, (a, b)
    assert sum(masks[key] for key in LOBES).max() == 1
    sides = masks["hemisphere_left"] + masks["hemisphere_right"] + masks["cerebellum"] + masks["brainstem"]
    np.testing.assert_array_equal(sides, masks["brain"])


def test_no_parts_and_a_warning_when_the_average_head_fits_weakly(sagittal, monkeypatch):
    """Nobody sees in the parts that they were placed by a head that lies the wrong way round."""
    before = {mask.structure: mask for mask in sagittal.outcome.masks}
    weak = dataclasses.replace(sagittal.placed, agreement=mr.AGREES_WELL - 0.01)
    monkeypatch.setattr(mr, "analyze", lambda *_: weak)
    outcome = run(sagittal.volume, [*LAYERS, *PARTS])
    assert sorted(outcome.skipped) == sorted((key, mr.NO_PARTS) for key in PARTS)
    assert sorted(mask.structure for mask in outcome.masks) == sorted(LAYERS)
    for mask in outcome.masks:
        assert mask.limitations == [mr.WEAK_MATCH, *before[mask.structure].limitations]
        np.testing.assert_array_equal(mask.data, before[mask.structure].data)
    assert not any(mr.WEAK_MATCH in mask.limitations for mask in before.values())


def test_nothing_is_made_when_the_average_head_does_not_fit(sagittal, monkeypatch):
    wrong = dataclasses.replace(sagittal.placed, agreement=mr.AGREES - 0.01)
    monkeypatch.setattr(mr, "analyze", lambda *_: wrong)
    outcome = run(sagittal.volume, [*LAYERS, *PARTS])
    assert not outcome.masks
    assert sorted(outcome.skipped) == sorted((key, mr.NO_HEAD) for key in [*LAYERS, *PARTS])


def test_no_scalp_or_skull_when_dark_fat_looks_like_bone(sagittal, monkeypatch):
    dark, _ = head(STEP, AXES, DARK_FAT)
    outcome = with_other_voxels(sagittal, dark, monkeypatch)
    assert all("without fat suppression" in reason for reason in reasons(outcome))


def test_a_scalp_without_fat_is_no_obstacle(sagittal, monkeypatch):
    lean, truth = head(STEP, AXES, ((SCALP, 0.9),))
    outcome = with_other_voxels(sagittal, lean, monkeypatch)
    masks, vault = {mask.structure: mask for mask in outcome.masks}, truth.height > 6
    assert set(masks) == {"scalp", "skull", "brain"}, outcome.skipped
    for key, layer in (("scalp", truth.scalp), ("skull", truth.skull)):
        assert dice(masks[key].data & vault, layer & vault) > 0.85, key
        assert any("scalp is dark in this image" in text for text in masks[key].limitations)


def test_another_image_shows_where_a_dark_scalp_ends(sagittal, monkeypatch):
    """A T1 with contrast often has dark fat. The plain T1 of the same examination have thick slices."""
    dark, truth = head(STEP, AXES, DARK_FAT)
    axial, _ = head((1.0, 1.0, 5.0), np.eye(3), moved=(1, -1, 0))
    coronal, _ = head((1.0, 5.0, 1.0), np.eye(3), moved=(0, 1, 1))
    axial.description, coronal.description = "Ax T1", "Cor T1"
    outcome = with_other_voxels(sagittal, dark, monkeypatch, [companion(axial), companion(coronal)])
    masks, vault = {mask.structure: mask for mask in outcome.masks}, truth.height > 6
    assert set(masks) == {"scalp", "skull", "brain"}, outcome.skipped
    for mask in outcome.masks:
        assert mask.algorithm["params"]["scalp_and_bone_told_apart_with"] == ["Ax T1", "Cor T1"]
    for key, layer in (("scalp", truth.scalp), ("skull", truth.skull)):
        assert dice(masks[key].data & vault, layer & vault) > 0.8, key
        assert any("other images decided: Ax T1, Cor T1" in text for text in masks[key].limitations)
    assert sum(mask.data.astype(int) for mask in outcome.masks).max() == 1


@pytest.mark.parametrize(
    ("other", "said"),
    [
        ({}, "in another direction"),  # thick slices that lie flat on the top of the head
        ({"moved": (4, 4, 0)}, "aligned with this one"),  # the head has moved between the images
        ({"scalp_layers": DARK_FAT}, "aligned with this one"),  # fat is dark there too
    ],
)
def test_other_images_that_do_not_help(sagittal, monkeypatch, other, said):
    dark, _ = head(STEP, AXES, DARK_FAT)
    plain, _ = head((1.0, 1.0, 5.0), np.eye(3), **other)
    outcome = with_other_voxels(sagittal, dark, monkeypatch, [companion(plain)])
    assert all(said in reason for reason in reasons(outcome))


def test_no_scalp_or_skull_when_the_top_of_the_head_is_cut_off(sagittal, monkeypatch):
    volume, rows = sagittal.volume, 25
    affine = volume.affine.copy()
    affine[:3, 3] += affine[:3, 1] * rows
    cropped = Volume(volume.data[:, rows:], affine, "MR", "T1", "user", description="Head")
    outcome = with_other_voxels(sagittal, cropped, monkeypatch)
    assert all("ends before the skin" in reason for reason in reasons(outcome))


@pytest.mark.parametrize(
    ("sequence", "slices", "scalp", "skull"),
    [
        ("T1", 1.0, "automated", "estimated"),
        ("T1C", 3.0, "automated", "estimated"),
        ("T1C", 5.0, None, None),  # scalp, bone and brain run into each other in thick slices
        ("T2", 1.0, None, None),
        ("FLAIR", 1.0, None, None),
    ],
)
def test_images_that_scalp_and_skull_are_offered_for(sequence, slices, scalp, skull):
    dims = (256, 256, round(200 / slices))
    header = Volume(np.broadcast_to(np.int16(0), dims), np.diag([1, 1, slices, 1.0]), "MR", sequence, "user")
    found = {item.structure: item for item in auto.capabilities(header, [])}
    assert (found["scalp"].yields, found["skull"].yields) == (scalp, skull)
    assert found["skull"].supported == (skull is not None)
    assert "MR" in found["skull"].reason
    assert not found["skull_base"].supported


def test_a_brain_that_was_found_in_part_does_not_turn_the_average_head(sagittal, monkeypatch):
    """On a T1 with contrast agent 1.0 of 1.7 liters were found. The average head was turned by up to 20
    degrees then: the border between the hemispheres ran across the brain, and the agreement did not tell."""
    rough_brain = mr.rough_brain

    def in_part(work: Work, *rest: object) -> tuple[np.ndarray, np.ndarray]:
        brain, middle = rough_brain(work, *rest)
        index = np.argwhere(brain)
        missing = (work.points(index) - middle) @ [0.7, 0.5, 0.5] > 5
        brain[tuple(index[missing].T)] = False
        assert 0.5 < 1 - missing.mean() < 0.65
        return brain, middle

    monkeypatch.setattr(mr, "rough_brain", in_part)
    found, usual = mr.analyze(Scan(sagittal.volume), False), sagittal.placed
    there = np.array(list(itertools.product((-60, 0, 60), (-90, -20, 60), (-30, 10, 65))), dtype=float)
    places = [apply_affine(np.linalg.inv(placed.matrix), there) for placed in (found, usual)]
    assert np.linalg.norm(places[0] - places[1], axis=1).max() < 2
    assert found.agreement > usual.agreement - 0.02


def test_registration_repeats_exactly(sagittal):
    """Several threads would add up the metric in changing order. So the masks would change, too."""
    work = Work.around(sagittal.placed.scan, sagittal.placed.scan.box(), 6.0)
    values = work.sample(sagittal.volume.data, sagittal.volume.affine, fill=0.0) / 1000
    zone, start = values > 0.2, sagittal.placed.matrix
    first, second = (template.align(work, values, zone, atlas().t1, start) for _ in range(2))
    np.testing.assert_array_equal(first[0], second[0])
    first, second = (template.bend(work, values, zone, atlas().t1, start) for _ in range(2))
    np.testing.assert_array_equal(first[0], second[0])


@pytest.mark.slow
@pytest.mark.parametrize(
    ("signs", "degrees"),
    [((-1, -1, 1), 170), ((-1, 1, -1), 175)],
    ids=["back to front, as LPS for RAS", "upside down"],
)
def test_a_head_is_found_the_way_it_lies_and_not_the_way_its_headers_say(sagittal, signs, degrees):
    """The average head fits to some degree in every direction. Brain and fluid would be looked for in the
    wrong places. Its parts are not placed: with its slices in reverse order the image would be mirrored."""
    affine = np.diag([*signs, 1.0]) @ sagittal.volume.affine
    outcome = run(dataclasses.replace(sagittal.volume, affine=affine), ["ventricles", "brain", *PARTS])
    turned = (
        f"In this image the head lies turned by about {degrees} degrees against the directions that the "
        "image names."
    )
    assert sorted(outcome.skipped) == sorted((key, f"{turned} {mr.NO_SIDES}") for key in PARTS)
    usual = {mask.structure: mask for mask in sagittal.outcome.masks}
    assert sorted(mask.structure for mask in outcome.masks) == ["brain", "ventricles"]
    for mask in outcome.masks:
        assert dice(mask.data, usual[mask.structure].data) > 0.97, mask.structure
        assert mask.algorithm["params"]["head_turned_deg"] == pytest.approx(degrees, abs=3)
        assert mask.limitations[0] == f"{turned} Check left and right, front and back."
        assert not any("lies turned" in said for said in usual[mask.structure].limitations)


@pytest.mark.slow
def test_same_masks_every_time(sagittal):
    """Neither another run nor what else was asked for may change a mask."""
    before = {mask.structure: mask for mask in sagittal.outcome.masks}
    again = run(sagittal.volume, ["skull", "brain"])
    assert [mask.structure for mask in again.masks] == ["skull", "brain"] and not again.skipped
    for mask in again.masks:
        assert mask.confidence == before[mask.structure].confidence
        np.testing.assert_array_equal(mask.data, before[mask.structure].data)
