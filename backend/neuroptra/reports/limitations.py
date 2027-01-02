"""What a report cannot tell. The words follow the page "Known limitations" of the application."""

from __future__ import annotations

from collections.abc import Sequence

from neuroptra.services.plan_content import Value

USE = (
    "NeurOptra is not a medical device. It has no regulatory clearance and no clinical validation. "
    "This document must not be used to diagnose a patient, or to decide on, plan or guide a treatment."
)
IMAGES = (
    "Nothing smaller than a voxel can be resolved. Thin structures such as the dura, small vessels and "
    "the orbital roof appear thickened, broken or not at all."
)
SEGMENTATION = (
    "Automatic results are proposals and can be wrong without any warning, most of all near lesions, "
    "after earlier operations, and in children. Estimated structures come from an average anatomy. "
    "Cranial nerves, small perforating arteries and nerve roots are usually not visible; that they are "
    "missing here does not mean that they are absent. The visible border of a tumor is not the border "
    "of its infiltration."
)
REGISTRATION = (
    "A good value for the image similarity does not guarantee alignment at a particular point. Between "
    "scans the brain shifts, tumors grow and the spine bends."
)
SIMULATION = (
    "The simulation changes geometry. Flaps are folded, pieces of bone are lifted off, hinged arches are "
    "opened, and retracted brain and the edges of an open wound are pushed aside, by geometric rules. "
    "Vessels, nerves, fluid spaces and functional areas in the retracted brain move with it if they are "
    "shown and not locked. A tumor, the dura, fiber tracts, and whatever is hidden or locked stay where they "
    "are. Elasticity, tension and pressure are not calculated. Brain shift, swelling, bleeding, perfusion "
    "and function are not simulated. A path that is free in the model is not known to be safe in the "
    "patient: structures that were not segmented are not taken into account."
)
IMPLANTS = "Implants are simplified shapes. Bone quality and screw hold are not assessed."
MEASUREMENTS = (
    "Values are computed exactly from the geometry, but the geometry is uncertain by at least the size "
    "of a voxel. Values on simulated anatomy describe the model, not an expected outcome. Volumes are in mL; "
    "1 mL = 1 cm³."
)
PRIVACY = (
    "This file is no longer protected by NeurOptra. A face can be reconstructed from a head scan, and "
    "pictures may show text that is part of the images."
)


# Stands at the table of trajectories, which people could take for the result of a check
OF_TRAJECTORIES = (
    "Below a path are only the margins that were kept in a step. It can come closer to other structures."
)


def of_path(margins: Sequence[Value]) -> str:
    """Stands at a path without a margin to a critical structure, which would look better than one with it."""
    critical = [margin.fits for margin in margins if margin.critical]
    if any(fits is not False for fits in critical):
        return ""
    up_to_date = "up-to-date " if critical else ""
    return f"No {up_to_date}margin to a critical structure was kept"


def listed(*, coarsest_mm: float | None, registered: bool, implants: bool) -> list[tuple[str, str]]:
    """The paragraphs that apply to a report, each with its heading."""
    images = IMAGES
    if coarsest_mm is not None:
        images += f" The largest voxel spacing in this case is {coarsest_mm:.2g} mm."
    found = [("Use", USE), ("Images", images), ("Segmentation", SEGMENTATION)]
    if registered:
        found.append(("Registration", REGISTRATION))
    found.append(("Simulation", SIMULATION))
    if implants:
        found.append(("Implants", IMPLANTS))
    return [*found, ("Measurements", MEASUREMENTS), ("Privacy", PRIVACY)]
