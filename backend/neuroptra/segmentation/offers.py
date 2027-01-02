"""What can be segmented on a series, told from its headers, and what is missing if not.

A CT whose headers do not say which part of the body it shows gets a quick look, provided that its
voxels were handed over. Without them the question stays open until the segmentation itself.
"""

from __future__ import annotations

import re
from collections.abc import Sequence
from dataclasses import dataclass
from typing import Literal

import numpy as np

from neuroptra.imaging.derived import is_projection
from neuroptra.imaging.geometry import spacing_of
from neuroptra.imaging.types import Capability, Volume
from neuroptra.segmentation import ct
from neuroptra.segmentation.catalogue import STRUCTURES
from neuroptra.segmentation.fields import Scan, Work
from neuroptra.segmentation.mr import LAYERED, THICK
from neuroptra.segmentation.vessels import THICKEST

Kind = Literal["classical", "atlas"]
Worth = Literal["automated", "estimated"]

MAX_SPACING_MM = 7.0
MIN_SLICES = 10
MIN_EXTENT_MM = 60.0
MIN_SLAB_MM = 30.0  # an angiogram often shows only a few centimeters around the circle of Willis
HEAD_MM = (110.0, 130.0)  # width and depth of an image that can hold the brain of a child
WHOLE_BODY_MM = 700.0
SEQUENCES = ("T1", "T1C", "T2", "FLAIR")  # MR images that show the anatomy of the brain

BY_HAND = "Draw it by hand."
THEM_BY_HAND = "Draw them by hand."
NO_MODEL = "There is no automatic method for it without an installed AI model."


@dataclass(frozen=True, slots=True)
class Offer:
    kind: Kind
    yields: Worth
    reason: str


@dataclass(frozen=True, slots=True)
class Refusal:
    reason: str
    requires: tuple[str, ...] = ()


# --------------------------------------------------------------------------- what the image shows

_HEAD = re.compile(
    r"head|brain|skull|crani|cereb|neuro|orbit|sella|pituit|sinus|temporal|face|kopf|sch[aä]del"
)
_SPINE = re.compile(r"spine|spinal|vertebra|cervical|thoracic|lumb|sacr|\b[ctl]-?sp|hws|bws|lws|wirbel")
_TRUNK = re.compile(r"chest|thorax|abdom|pelvi|lung|heart|cardiac|liver|kidney|body|trunk|colon")
_LIMB = re.compile(
    r"knee|ankle|foot|feet|hip\b|femur|tibia|leg\b|shoulder|elbow|wrist|hand\b|finger|humerus|arm\b|breast|"
    r"mamma|prostate"
)


def region(volume: Volume) -> set[str]:
    """Parts of the body that the headers name. Empty when they say nothing."""
    text = " ".join([str(volume.metadata.get("body_part", "")), volume.description]).lower().replace("_", " ")
    named = {"head": _HEAD, "spine": _SPINE, "trunk": _TRUNK, "limb": _LIMB}
    return {name for name, pattern in named.items() if pattern.search(text)}


def without_head(volume: Volume) -> str | None:
    """Why a series cannot show a head, or None when it does or may."""
    named = region(volume)
    if volume.sequence == "MRA":
        # Coils for head and neck, and with them whole angiograms of the head, can be filed under the cervical
        # spine. Whether there is a head is looked up in the image
        named -= {"spine"}
    if "head" in named:
        return None
    width, depth, height = np.abs(volume.affine[:3, :3]) @ np.asarray(volume.dims)  # along the body's axes
    if volume.sequence != "MRA" and (width < HEAD_MM[0] or depth < HEAD_MM[1]):
        return f"The image covers {width:.0f} × {depth:.0f} mm of the body. A head does not fit into that."
    if named and not ("trunk" in named and height > WHOLE_BODY_MM):
        return "This image does not show the head."
    if volume.modality == "CT" and any(volume.data.strides):  # the voxels are there
        scan = Scan(volume)
        work = Work.around(scan, scan.box(), 3.0)
        values = work.sample(scan.data, scan.affine, fill=-1024.0)
        if ct.find_skull(values, work.step) is None:
            return ct.NO_SKULL
    return None


def unusable(volume: Volume) -> str | None:
    """Why nothing can be segmented on a series at all."""
    spacing = spacing_of(volume.affine)
    dims = np.asarray(volume.dims)
    if volume.frames > 1:
        return "This series holds several images, taken over time or in directions. Only single ones work."
    if volume.modality not in ("CT", "MR"):
        return "Only CT and MR images can be segmented automatically."
    if volume.modality == "CT" and volume.unit != "HU":
        return "The gray values of this CT are not Hounsfield units, so tissue cannot be told by its density."
    if dims.min() < MIN_SLICES:
        return f"This series has only {dims.min()} slices. At least {MIN_SLICES} are needed."
    if spacing.max() > MAX_SPACING_MM:
        return f"The slices are {spacing.max():.0f} mm apart. At most {MAX_SPACING_MM:.0f} mm are possible."
    least = round(float((dims * spacing).min()))  # as it is shown: 30 slices of 1 mm can add up to 29.9999
    if least < (MIN_SLAB_MM if volume.sequence == "MRA" else MIN_EXTENT_MM):
        return f"The image covers only {least} mm in one direction, too little of the body."
    return None


# ----------------------------------------------------------------------------------- the rules

_LOBES = tuple(
    f"{lobe}_lobe_{side}"
    for lobe in ("frontal", "parietal", "temporal", "occipital", "insular")
    for side in ("left", "right")
)
_PARTS = ("hemisphere_left", "hemisphere_right", "cerebellum", "brainstem", *_LOBES)

# Automatic methods for these were tried on public scans and left out
_VESSELS_IN_CT = Refusal(
    "On CT, calcium, bone and contrast agent cannot be told apart reliably. Where contrast agent fills the "
    "vessels, mark them by hand with Region growing and Threshold."
)
_VEINS_IN_T1 = Refusal(
    "In images like this one, automatic methods miss parts of the sinuses and take bright tissue beside them "
    "for a sinus. Mark the vessels by hand with Region growing and Threshold."
)
_VEINS_IN_VENOGRAM = Refusal(
    "No automatic method for veins has been tested on images like this one. Mark the vessels by hand with "
    "Region growing and Threshold."
)

_ALWAYS_BY_HAND: dict[str, Refusal] = {
    "veins": Refusal(f"No method here tells veins from arteries reliably. {BY_HAND}"),
    "venous_sinuses": Refusal(f"No method here finds their borders reliably. {BY_HAND}"),
    "cranial_nerves": Refusal(f"They are too thin for a reliable automatic method. {BY_HAND}"),
    "white_matter_tracts": Refusal(
        "This image does not show the direction of fibers. Import a tractography.", ("tractography",)
    ),
    "functional_area": Refusal(
        "No image of the anatomy shows it. Use the threshold of an activation map, or draw it by hand."
    ),
    "spinal_cord": Refusal(f"There is no automatic method for the cord yet. {BY_HAND}"),
    "nerve_roots": Refusal(f"They are too thin for a reliable automatic method. {BY_HAND}"),
    "spinal_tumor": Refusal(f"There is no automatic method for tumors of the spine. {BY_HAND}"),
    "spinal_vessels": Refusal(f"There is no automatic method for them. {BY_HAND}"),
    "custom": Refusal("A structure of your own can only be drawn or imported."),
}


# A series of several images can have been taken in many directions, which is where somebody looks for fibers
_TRACTS_BY_IMPORT = Refusal(
    "NeurOptra does not compute fibers from diffusion images. Import a tractography.", ("tractography",)
)


def _head_ct(volume: Volume) -> dict[str, Offer | Refusal]:
    vessels = (
        " Vessels with contrast agent next to the bone count as bone." if ct.with_contrast(volume) else ""
    )
    found: dict[str, Offer | Refusal] = {
        "skull": Offer("classical", "automated", f"Found by its density.{vessels}"),
        "scalp": Offer("classical", "automated", "Found by its density."),
        "subcutaneous_tissue": Offer("classical", "automated", "Found by its density."),
        "temporalis_muscle": Offer("classical", "automated", "Found by its density."),
        "brain": Offer("classical", "automated", "Found by its density."),
        "ventricles": Offer("classical", "automated", "Found by its density."),
        "skull_base": Offer(
            "atlas",
            "estimated",
            f"Bone is found by its density.{vessels} An average head says where the base ends.",
        ),
        "dura": Offer(
            "classical", "estimated", "CT does not show the dura. Drawn as a layer of 1 mm inside the skull."
        )
        if (coarse := ct.too_thick_for_dura(float(spacing_of(volume.affine).max()))) is None
        else Refusal(coarse, (f"CT with slices of {ct.DURA_SLICES_MM:.0f} mm or less",)),
        "tumor": Refusal("CT does not show the border of a tumor well enough.", ("T1 with contrast agent",)),
        "edema": Refusal("CT does not show the border of an edema well enough.", ("FLAIR",)),
        "arteries": _VESSELS_IN_CT,
    }
    for key in _PARTS:
        found[key] = Refusal("CT does not show the borders between the parts of the brain.", ("T1 or T2",))
    return found


def _head_mr(volume: Volume) -> dict[str, Offer | Refusal]:
    bone = Refusal("Bone, air and fluid are all dark in MR, so the skull has no clear border.", ("CT",))
    thick = float(spacing_of(volume.affine).max())
    brain = "Found by its brightness, starting from an average head."
    if thick > THICK:
        brain += f" With slices of {thick:.1f} mm, its top may lie several millimeters off."
    found: dict[str, Offer | Refusal] = {
        "brain": Offer("classical", "automated", brain),
        "ventricles": Offer(
            "classical", "automated", "Fluid found by its brightness, starting from an average head."
        ),
        "skull": bone,
        "skull_base": bone,
        "dura": Refusal("The dura is too thin to be told apart from bone and fluid.", ("CT",)),
        "temporalis_muscle": Refusal("The borders of the muscle are only reliable in CT.", ("CT",)),
        "subcutaneous_tissue": Refusal("The layer of fat is only reliable in CT.", ("CT",)),
        "scalp": Refusal("The border between scalp and bone is only clear in a T1 image.", ("T1",)),
        "tumor": Refusal(f"{NO_MODEL} {BY_HAND}"),
        "edema": Refusal(f"{NO_MODEL} {BY_HAND}"),
    }
    if volume.sequence in LAYERED and thick <= THICK:
        found["scalp"] = Offer("classical", "automated", "Found by the brightness of skin and fat.")
        found["skull"] = Offer(
            "classical",
            "estimated",
            "MR does not show bone. Estimated from the dark layer between scalp and brain, without base.",
        )
    elif volume.sequence in LAYERED:
        thin = f"T1 with slices of {THICK:.0f} mm or less"
        reason = f"Slices of {thick:.1f} mm are too thick to tell scalp, bone and brain apart in MR."
        found["scalp"], found["skull"] = Refusal(reason, (thin,)), Refusal(reason, ("CT", thin))
    for key in _PARTS:
        found[key] = Offer(
            "atlas",
            "estimated",
            "The surface of the brain is found in this image. An average head says how it is divided.",
        )
    if volume.sequence not in SEQUENCES:
        other = Refusal("The brain and its parts can only be found on T1, T2 and FLAIR images.")
        found |= {key: other for key, rule in found.items() if isinstance(rule, Offer)}
    found["arteries"] = _arteries_in_mr(volume)
    return found


def _arteries_in_mr(volume: Volume) -> Offer | Refusal:
    if volume.sequence not in ("MRA", "MRV"):
        return Refusal(f"This image does not show the arteries clearly. {THEM_BY_HAND}", ("an MR angiogram",))
    if volume.metadata.get("role") == "projection" or is_projection(volume.description):
        return Refusal(
            "Every slice of this series shows a thick slab at once, so nothing can be measured in it. Choose "
            "the series that it was calculated from."
        )
    # Compared as it is shown: tilted slices of 2 mm come as 2.0000001
    thick = round(float(spacing_of(volume.affine).max()), 1)
    if thick > THICKEST:
        return Refusal(
            f"Slices of {thick:.1f} mm are too thick for arteries. {THEM_BY_HAND}",
            (f"an angiogram with slices of {THICKEST:.1f} mm or less",),
        )
    if volume.sequence == "MRV":
        return Refusal(
            "This series is marked as a venogram, which shows veins. If it shows arteries, set its sequence "
            "to MR angiography.",
            ("an MR angiogram",),
        )
    return Offer(
        "classical",
        "automated",
        "Found where flowing blood is much brighter than the tissue around it. Small arteries and slow flow "
        "are missing. It does not work where the tissue around the vessels was suppressed.",
    )


def _rules(volume: Volume, others: Sequence[Volume]) -> dict[str, Offer | Refusal]:
    problem = unusable(volume)
    if problem is not None:
        several = {"white_matter_tracts": _TRACTS_BY_IMPORT} if volume.frames > 1 else {}
        return {item.key: Refusal(problem) for item in STRUCTURES} | several
    rules: dict[str, Offer | Refusal] = {}
    cranial = [item.key for item in STRUCTURES if item.region == "cranial"]
    spinal = [item.key for item in STRUCTURES if item.region == "spinal"]
    if volume.modality == "CT":
        rules.update(_head_ct(volume))
        rules.update({key: Refusal(f"There is no automatic method for it yet. {BY_HAND}") for key in spinal})
    else:
        rules.update(_head_mr(volume))
        rules.update({key: Refusal("MR does not show bone well enough.", ("CT",)) for key in spinal})
    headless = without_head(volume)
    if headless is not None:
        rules.update({key: Refusal(headless) for key in cranial})
    rules.update(_ALWAYS_BY_HAND)
    if volume.modality == "CT" or volume.sequence in ("T1C", "MRV"):
        in_mr = _VEINS_IN_VENOGRAM if volume.sequence == "MRV" else _VEINS_IN_T1
        reason = _VESSELS_IN_CT if volume.modality == "CT" else in_mr
        rules.update(dict.fromkeys(("veins", "venous_sinuses"), reason))
    return rules


def capabilities(volume: Volume, others: Sequence[Volume] = ()) -> list[Capability]:
    """An answer for every structure of the catalogue."""
    rules = _rules(volume, others)
    found = []
    for item in STRUCTURES:
        rule = rules.get(item.key, Refusal(BY_HAND))
        if isinstance(rule, Offer):
            found.append(
                Capability(item.key, item.label, item.group, True, rule.kind, rule.yields, rule.reason)
            )
        else:
            found.append(
                Capability(
                    item.key, item.label, item.group, False, "manual", None, rule.reason, list(rule.requires)
                )
            )
    return found
