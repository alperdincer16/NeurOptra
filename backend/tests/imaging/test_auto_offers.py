"""Why a structure is offered or refused. The reason must fit the image that is already open."""

from __future__ import annotations

import numpy as np
import pytest

from neuroptra.imaging.types import Capability, Volume
from neuroptra.segmentation.offers import capabilities


def answers(modality: str, sequence: str, slices: float = 1.0) -> dict[str, Capability]:
    dims = (256, 256, round(200 / slices))
    data = np.broadcast_to(np.int16(0), dims)
    header = Volume(data, np.diag([1, 1, slices, 1.0]), modality, sequence, "user", "Head")
    if modality == "CT":
        header.unit = "HU"
    return {item.structure: item for item in capabilities(header)}


@pytest.mark.parametrize(("modality", "sequence"), [("CT", "CTA"), ("MR", "MRA")])
def test_an_angiogram_is_not_told_to_be_missing(modality, sequence):
    arteries = answers(modality, sequence)["arteries"]
    assert not arteries.supported and not arteries.requires
    assert "without an installed AI model" in arteries.reason
    assert "threshold and region growing" in arteries.reason


def test_arteries_on_an_image_that_does_not_show_them():
    arteries = answers("MR", "T2")["arteries"]
    assert not arteries.supported and "On an angiogram" in arteries.reason


def test_every_structure_has_its_own_reason_on_other_mr_images():
    found = answers("MR", "MRA")
    assert not any(item.supported for item in found.values())
    about_the_brain = {key for key, item in found.items() if "T1, T2 and FLAIR" in item.reason}
    assert {"brain", "ventricles", "cerebellum", "frontal_lobe_left"} <= about_the_brain
    assert not {"arteries", "tumor", "skull", "scalp", "dura"} & about_the_brain


@pytest.mark.parametrize(("slices", "warned"), [(1.0, False), (3.0, False), (5.0, True)])
def test_the_brain_on_thick_slices_comes_with_a_warning(slices, warned):
    brain = answers("MR", "T1", slices)["brain"]
    assert brain.supported and ("several millimeters off" in brain.reason) == warned
