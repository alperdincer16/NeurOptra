"""Why a structure is offered or refused. The reason must fit the image that is already open."""

from __future__ import annotations

import numpy as np
import pytest

from neuroptra.imaging.types import Capability, Volume
from neuroptra.segmentation.catalogue import BY_KEY, structure_from_name
from neuroptra.segmentation.offers import capabilities


def answers(modality: str, sequence: str, slices: float = 1.0, frames: int = 1) -> dict[str, Capability]:
    dims = (256, 256, round(200 / slices))
    data = np.broadcast_to(np.int16(0), (*dims, frames) if frames > 1 else dims)
    header = Volume(data, np.diag([1, 1, slices, 1.0]), modality, sequence, "user", "Head")
    if modality == "CT":
        header.unit = "HU"
    return {item.structure: item for item in capabilities(header)}


def test_an_angiogram_is_not_told_to_be_missing():
    """The label tells an angiogram only if a header or the description names it."""
    arteries = answers("CT", "CT")["arteries"]
    assert not arteries.supported and not arteries.requires
    assert "filled with contrast agent" in arteries.reason
    assert "set its sequence to CT angiography" in arteries.reason


def test_arteries_on_an_image_that_does_not_show_them():
    arteries = answers("MR", "T2")["arteries"]
    assert not arteries.supported and arteries.reason == "This image does not show the arteries clearly."
    assert arteries.requires == ["an MR or CT angiogram"]


def test_every_structure_has_its_own_reason_on_other_mr_images():
    found = answers("MR", "MRA")
    assert [key for key, item in found.items() if item.supported] == ["arteries"]
    about_the_brain = {key for key, item in found.items() if "T1, T2 and FLAIR" in item.reason}
    assert {"brain", "ventricles", "cerebellum", "frontal_lobe_left"} <= about_the_brain
    assert not {"arteries", "tumor", "skull", "scalp", "dura"} & about_the_brain


@pytest.mark.parametrize(("slices", "warned"), [(1.0, False), (3.0, False), (5.0, True)])
def test_the_brain_on_thick_slices_comes_with_a_warning(slices, warned):
    brain = answers("MR", "T1", slices)["brain"]
    assert brain.supported and ("several millimeters off" in brain.reason) == warned


@pytest.mark.parametrize(("slices", "offered"), [(1.0, True), (2.0, True), (3.0, False)])
def test_the_dura_is_offered_only_on_slices_that_allow_it(slices, offered):
    """It was offered on every head CT, and left out at the end of the computation."""
    dura = answers("CT", "CT", slices)["dura"]
    assert dura.supported == offered
    if not offered:
        assert dura.reason == "Slices of 3.0 mm are too thick for a layer of one millimeter."
        assert dura.requires == ["CT with slices of 2 mm or less"]


def test_tracts_say_what_to_do_on_a_series_in_many_directions():
    """This is where somebody looks for them. The answer was that the series holds several images."""
    found = answers("MR", "DTI", frames=7)
    tracts = found.pop("white_matter_tracts")
    assert not tracts.supported and tracts.requires == ["tractography"]
    assert tracts.reason == "NeurOptra does not compute fibers from diffusion images. Import a tractography."
    assert len({item.reason for item in found.values()}) == 1
    assert "holds several images" in found["brain"].reason
    assert "does not show the direction" in answers("MR", "T1")["white_matter_tracts"].reason


def test_a_functional_area_is_marked_by_hand_and_says_where_it_is_seen():
    area = answers("MR", "T1")["functional_area"]
    assert not area.supported and "threshold of an activation map" in area.reason
    assert BY_KEY["functional_area"].critical
    assert structure_from_name("Functional area, left hand") == "functional_area"
