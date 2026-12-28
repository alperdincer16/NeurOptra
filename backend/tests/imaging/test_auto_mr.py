"""Automatic segmentation of MR, on the average head after it was moved, turned and stretched.

The image and the labels go through the same transform, so it is known where every part has to be.
"""

from __future__ import annotations

from collections.abc import Sequence

import numpy as np
import pytest
from imaging_helpers import dice, world
from scipy import ndimage
from scipy.spatial.transform import Rotation

from neuroptra.imaging.geometry import apply_affine
from neuroptra.imaging.types import NullProgress, SegmentationOutcome, Volume
from neuroptra.segmentation import auto
from neuroptra.segmentation.atlas import atlas

LOBES = {
    f"{lobe}_lobe_{side}": 2 * number + (side == "right") + 1
    for number, lobe in enumerate(("frontal", "parietal", "temporal", "occipital", "insular"))
    for side in ("left", "right")
}
PARTS = [*LOBES, "hemisphere_left", "hemisphere_right", "cerebellum", "brainstem"]


def head(
    step: Sequence[float], axes: np.ndarray, sequence: str = "T1", noise: float = 0.03
) -> tuple[Volume, np.ndarray]:
    """A patient made from the average head, with the labels on the same grid."""
    turn = Rotation.from_euler("xyz", [14, -5, 7], degrees=True).as_matrix()
    to_template = np.eye(4)
    to_template[:3, :3] = np.diag([1.12, 1.06, 1.1]) @ turn
    to_template[:3, 3] = [4, -12, 9]
    dims = [round(length / size) for length, size in zip(np.abs(axes.T) @ [176, 220, 190], step, strict=True)]
    affine = np.eye(4)
    affine[:3, :3] = axes * step
    middle = apply_affine(np.linalg.inv(to_template), np.array([[0.0, -18.0, 2.0]]))[0]
    affine[:3, 3] = middle - affine[:3, :3] @ ((np.array(dims) - 1) / 2)
    source = atlas()
    index = np.moveaxis(apply_affine(np.linalg.inv(source.affine) @ to_template, world(dims, affine)), -1, 0)
    image = source.t2 if sequence == "T2" else source.t1
    values = ndimage.map_coordinates(image.astype(np.float32), index, order=1)
    labels = ndimage.map_coordinates(source.labels, index, order=0)
    y = world(dims, affine)[..., 1]
    values = values * np.exp(-0.004 * (y - middle[1]))  # the coils show the back of the head brighter
    values += np.random.default_rng(3).normal(0, noise * 160, values.shape)
    data = np.clip(4 * values, 0, None).astype(np.int16)
    return Volume(data, affine, "MR", sequence, "user", description="Head"), labels


def run(volume: Volume, structures: list[str]) -> SegmentationOutcome:
    return auto.segment(volume, structures, NullProgress())


@pytest.fixture(scope="module")
def sagittal() -> tuple[Volume, np.ndarray, SegmentationOutcome]:
    """Sagittal slices, stored from left to right with the rows from top to bottom."""
    axes = np.array([[1, 0, 0], [0, 0, -1], [0, 1, 0]]).T.astype(float)
    volume, labels = head((3.0, 1.6, 1.6), axes)
    return volume, labels, run(volume, ["brain", "ventricles", *PARTS])


def test_parts_of_the_brain_come_back_where_they_were(sagittal):
    _, labels, outcome = sagittal
    masks = {mask.structure: mask for mask in outcome.masks}
    assert set(masks) == {"brain", "ventricles", *PARTS} and not outcome.skipped
    known = labels > 0
    for key, number in LOBES.items():
        assert dice(masks[key].data & known, labels == number) > 0.85, key
    assert dice(masks["cerebellum"].data & known, np.isin(labels, (13, 14))) > 0.85
    assert dice(masks["brainstem"].data & known, labels == 15) > 0.8
    assert dice(masks["brain"].data, (labels > 0) & (labels != 16)) > 0.9
    assert dice(masks["ventricles"].data, labels == 16) > 0.7


def test_provenance(sagittal):
    _, _, outcome = sagittal
    for mask in outcome.masks:
        automated = mask.structure in ("brain", "ventricles")
        assert mask.method == ("automated" if automated else "estimated"), mask.structure
        assert mask.algorithm["kind"] == ("classical" if automated else "atlas")
        assert 0.5 < mask.confidence[0] <= 1 and mask.confidence[1] and mask.limitations


def test_parts_do_not_overlap(sagittal):
    _, _, outcome = sagittal
    masks = {mask.structure: mask.data.astype(int) for mask in outcome.masks}
    assert (masks["brain"] + masks["ventricles"]).max() == 1
    assert sum(masks[key] for key in LOBES).max() == 1
    sides = masks["hemisphere_left"] + masks["hemisphere_right"] + masks["cerebellum"] + masks["brainstem"]
    np.testing.assert_array_equal(sides, masks["brain"])


def test_same_result_every_time(sagittal):
    """The registration must not depend on how the work is spread over the threads."""
    volume, _, outcome = sagittal
    again = run(volume, ["brain", "ventricles", *PARTS])
    assert again.skipped == outcome.skipped
    for before, after in zip(outcome.masks, again.masks, strict=True):
        assert (before.structure, before.confidence) == (after.structure, after.confidence)
        np.testing.assert_array_equal(before.data, after.data)
