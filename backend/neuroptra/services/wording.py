"""What people read in files and documents. The words are those of the user interface."""

from __future__ import annotations

import math
import re
from datetime import datetime

from neuroptra import engine

NOTICE = (
    "Research and education only. NeurOptra is not a medical device, has no regulatory clearance and is "
    "not clinically validated."
)

REGION = {
    "cranial": "Cranial",
    "skull_base": "Skull base",
    "posterior_fossa": "Posterior fossa",
    "functional": "Functional",
    "vascular": "Vascular",
    "spine_cervical": "Cervical spine",
    "spine_thoracic": "Thoracic spine",
    "spine_lumbar": "Lumbar spine",
    "other": "Other",
}
SEQUENCE = {
    "T1": "T1",
    "T1C": "T1 with contrast",
    "T2": "T2",
    "FLAIR": "FLAIR",
    "DWI": "DWI",
    "ADC": "ADC map",
    "SWI": "SWI",
    "CT": "CT",
    "CTA": "CT angiography",
    "MRA": "MR angiography",
    "MRV": "MR venography",
    "DTI": "Diffusion tensor",
    "FMRI": "Functional MRI",
    "PD": "Proton density",
    "OTHER": "Other or unknown",
}
STAGE = {
    "initial": "Initial anatomy",
    "scalp_incision": "Skin incision",
    "scalp_reflection": "Flap reflection",
    "muscle_dissection": "Muscle dissection",
    "craniotomy": "Craniotomy",
    "skull_base_drilling": "Skull base drilling",
    "dural_opening": "Dural opening",
    "corridor": "Surgical corridor",
    "tumor_exposure": "Tumor exposure",
    "resection": "Tumor resection",
    "spinal_exposure": "Spinal exposure",
    "bone_removal": "Bone removal",
    "instrumentation": "Instrumentation",
    "trajectory": "Trajectory planning",
    "final": "Final exposure",
    "custom": "Custom step",
}
METHOD = {
    "automated": "Automated",
    "estimated": "Estimated",
    "manual": "Manual",
    "edited": "Edited",
    "imported": "Imported",
}
NOT_KNOWN = "Not known"
FROM_ESTIMATE = "made from an estimate"  # said of what a plan has cut from a structure that no image shows
REVIEW = {"unreviewed": "Unreviewed", "approved": "Approved", "rejected": "Rejected"}
VERSION_KIND = {"original": "Original", "edited": "Edited", "simulated": "Simulated"}
ANATOMY = {False: "Original", True: "Simulated"}


def humanize(key: str) -> str:
    """``left_putamen`` becomes "Left putamen"."""
    text = " ".join(re.sub(r"[_.]+", " ", key).split())
    return text[:1].upper() + text[1:]


def measurement(kind: str) -> str:
    """As the workstation calls it: not every area in a plane was drawn on an image."""
    return "Area" if kind == "image_area" else humanize(kind)


def structure(key: str) -> str:
    info = engine.structure(key)
    return info.label if info else humanize(key)


def plural(count: int, one: str, many: str | None = None) -> str:
    return f"{count:,} {one if count == 1 else many or f'{one}s'}"


def day(moment: datetime) -> str:
    return f"{moment.day} {moment:%b %Y}"


def amount(value: float | None, unit: str) -> str:
    """Decimals that reflect what imaging can support, not what a float can hold."""
    if value is None or not math.isfinite(value):
        return "–"
    if unit == "mL" and 0 < value < 0.005:
        return "less than 0.01 mL"  # not 0.00, as if nothing were there
    decimals = 1
    if unit in ("cm²", "mL") and abs(value) < 10:
        decimals = 2
    elif unit == "HU":
        decimals = 0
    number = f"{value:.{decimals}f}"
    if float(number) == 0:
        number = number.lstrip("-")
    return f"{number}{unit}" if unit == "°" else f"{number} {unit}".rstrip()


def position(point: tuple[float, float, float]) -> str:
    """A point in patient coordinates, readable without knowing which axis points where."""
    letters = (("R", "L"), ("A", "P"), ("S", "I"))
    return "  ".join(
        f"{positive if value >= 0 else negative} {abs(value):.1f}"
        for value, (positive, negative) in zip(point, letters, strict=True)
    )
