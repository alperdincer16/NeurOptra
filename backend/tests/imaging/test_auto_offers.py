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


BY_HAND = "by hand with Region growing and Threshold."  # the tools that the workstation has for it


@pytest.mark.parametrize("sequence", ["CT", "CTA"])
@pytest.mark.parametrize("key", ["arteries", "veins", "venous_sinuses"])
def test_vessels_on_ct_are_marked_by_hand(sequence, key):
    """The sentence names no angiogram as missing: this one may be one, and no other CT would help."""
    found = answers("CT", sequence)[key]
    assert not found.supported and (found.kind, found.yields) == ("manual", None) and not found.requires
    assert "calcium, bone and contrast agent cannot be told apart reliably" in found.reason
    assert found.reason.endswith(BY_HAND)


@pytest.mark.parametrize("sequence", ["T1C", "MRV"])
@pytest.mark.parametrize("key", ["veins", "venous_sinuses"])
def test_veins_on_images_that_show_them_are_marked_by_hand(sequence, key):
    found = answers("MR", sequence)[key]
    assert not found.supported and (found.kind, found.yields) == ("manual", None) and not found.requires
    tried = "miss parts of the sinuses and take bright tissue beside them for a sinus"
    assert ("No automatic method for veins has been tested" if sequence == "MRV" else tried) in found.reason
    assert found.reason.endswith(BY_HAND)


@pytest.mark.parametrize("sequence", ["T2", "T1C"])
def test_arteries_on_an_image_that_does_not_show_them(sequence):
    arteries = answers("MR", sequence)["arteries"]
    assert not arteries.supported and arteries.requires == ["an MR angiogram"]
    assert arteries.reason == "This image does not show the arteries clearly. Draw them by hand."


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
