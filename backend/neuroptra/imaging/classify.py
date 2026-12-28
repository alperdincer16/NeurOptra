"""Decides what kind of image a series is, from acquisition parameters first and text second.

The physics of the acquisition is trusted over what somebody typed, but only where the
parameters are unambiguous. Everything uncertain is reported as ``inferred`` or ``OTHER``.
"""

from __future__ import annotations

import re
from collections.abc import Iterable
from dataclasses import dataclass, field
from typing import Literal

from neuroptra.imaging.derived import content_of
from neuroptra.imaging.naming import mentions_contrast, sequence_from_text
from neuroptra.imaging.types import Modality, Sequence_

Source = Literal["header", "inferred"]

_MR: frozenset[Sequence_] = frozenset(
    ("T1", "T1C", "T2", "FLAIR", "DWI", "ADC", "SWI", "MRA", "MRV", "DTI", "FMRI", "PD")
)
# Calculated images whose brightness follows no weighting that has a name of its own
_NO_SEQUENCE = frozenset(
    [
        "exponential_adc",
        "phase",
        "imaginary",
        "subtraction",
        "relaxation_map",
        "blood_volume",
        "blood_flow",
        "transit_time",
    ]
)
_NO_AGENT = re.compile(
    r"^\s*(?:no|none|non|without|w/?o|n/?a|0|-|null|unenhanced|nein|kein.*|no .*)?\s*$", re.IGNORECASE
)


@dataclass(slots=True)
class Acquisition:
    """The header fields that matter, in DICOM units (ms, degrees)."""

    modality: str = ""
    text: str = ""  # series description, protocol name
    image_type: tuple[str, ...] = ()
    scanning_sequence: tuple[str, ...] = ()  # SE IR GR EP RM
    sequence_variant: tuple[str, ...] = ()
    scan_options: tuple[str, ...] = ()
    sequence_name: str = ""
    tr: float | None = None
    te: float | None = None
    ti: float | None = None
    flip: float | None = None
    three_d: bool = False
    agent: str | None = None  # contrast agent field, None when absent
    angio: bool = False
    b_values: tuple[float, ...] = ()
    directions: int = 0  # distinct diffusion directions
    frames: int = 1
    unit: str = ""  # of the values, as the header calls it


@dataclass(slots=True)
class Classification:
    sequence: Sequence_
    source: Source
    contrast: bool | None = None
    notes: list[str] = field(default_factory=list)


def modality_of(sequence: Sequence_) -> Modality:
    if sequence in ("CT", "CTA"):
        return "CT"
    return "MR" if sequence in _MR else "OTHER"


def agent_given(agent: str | None) -> bool | None:
    """Whether the contrast agent field names an agent. None when the field is missing."""
    if agent is None:
        return None
    return not _NO_AGENT.match(agent)


def _within(value: float | None, low: float, high: float) -> bool:
    return value is not None and low <= value <= high


def _weighting(a: Acquisition) -> Sequence_ | None:
    """T1, T2, PD, FLAIR or OTHER from the timing alone, None when it does not decide."""
    kinds = set(a.scanning_sequence)
    gradient_echo = "GR" in kinds and "SE" not in kinds
    if "EP" in kinds and "SE" not in kinds:
        return None
    if a.te is None or a.tr is None or a.tr <= 0:
        return None
    if a.ti:
        if _within(a.ti, 1400, 3500) and a.te >= 60 and a.tr >= 3500:
            return "FLAIR"
        if _within(a.ti, 80, 350) and a.tr >= 1500 and not gradient_echo:
            return "T2" if a.te >= 25 else None  # fat suppression by inversion (STIR)
        if a.te < 45 and _within(a.ti, 350, 1400):
            return "T1"  # MPRAGE, inversion-prepared FSPGR, T1 FLAIR
    if gradient_echo:
        steady = bool({"SS", "TRSS"} & set(a.sequence_variant)) and "SP" not in a.sequence_variant
        refocused = re.search(r"ciss|ci3d|tfi|fisp3d_ci|fiesta|bffe|b-?tfe|trufi", a.sequence_name.lower())
        if refocused or (steady and _within(a.flip, 35, 90) and a.tr < 15):
            return "T2"  # balanced steady state: fluid bright, used like a T2 image
        if a.te >= 12:
            return "OTHER"  # T2*-weighted
        if a.te < 8 and a.tr < 60 and _within(a.flip, 7, 60):
            return "T1"
        return None
    if a.te >= 60 and a.tr >= 1400:
        return "T2"
    if a.te < 40 and a.tr <= 1200:
        return "T1"
    if a.te < 40 and a.tr >= 1800 and not a.ti:
        return "PD"
    return None


def _special(a: Acquisition, text: Sequence_ | None) -> tuple[Sequence_, Source] | None:
    """Series that are recognized by something other than their contrast weighting."""
    types = {part.upper() for part in a.image_type}
    content = content_of(a.image_type, a.unit, a.text)
    shows = content.name if content is not None else ""
    if shows == "adc":
        return "ADC", "header"
    if shows in _NO_SEQUENCE or "PERFUSION" in types:
        return "OTHER", "header"
    if shows == "fractional_anisotropy" or types & {"TENSOR", "TENSOR_B0"}:
        return "DTI", "header"
    if types & {"SWI", "MNIP"} or any(part.startswith("SW_") for part in types):
        return "SWI", "header"
    if text == "ADC":
        return "ADC", "inferred"
    if any(b > 50 for b in a.b_values) or types & {"DIFFUSION", "TRACE", "TRACEW"}:
        return ("DTI" if a.directions >= 6 else "DWI"), "header"
    if types & {"FMRI", "T_TEST", "GLM"}:
        return "FMRI", "header"
    if text in ("DTI", "DWI", "SWI", "FMRI", "MRV"):
        return text, "inferred"
    name = a.sequence_name.lower()
    if a.angio or "tof" in name or "TOF" in {part.upper() for part in a.scan_options}:
        return "MRA", "header"
    if text == "MRA":
        return "MRA", "inferred"
    if "GR" in a.scanning_sequence and "swi" in name:
        return "SWI", "header"
    return None


def classify(a: Acquisition) -> Classification:
    """Names the series. ``source`` is ``header`` only when acquisition parameters decided."""
    text = sequence_from_text(a.text)
    said = mentions_contrast(a.text)
    given = agent_given(a.agent)
    contrast = said if said is not None else given
    modality = a.modality.upper()

    if modality == "CT":
        if text == "CTA":
            return Classification("CTA", "header" if given else "inferred", contrast)
        return Classification("CT", "header", contrast)
    if modality not in ("MR", ""):
        return Classification("OTHER", "header")

    special = _special(a, text)
    if special is not None:
        return Classification(*special, contrast)

    timing = _weighting(a)
    # "PD T2" describes a dual echo sequence, not this image
    dual = re.search(r"\bpd\w*\W+(?:and\W+)?t2|\bt2\w*\W+(?:and\W+)?pd", a.text, re.IGNORECASE)
    plain = None if dual else "T1" if text == "T1C" else text
    notes: list[str] = []
    if timing is None and plain is None:
        return Classification("OTHER", "inferred", contrast)
    sequence: Sequence_ = timing or plain or "OTHER"
    source: Source = "header" if timing else "inferred"
    if timing and plain and timing != plain and "OTHER" not in (timing, plain):
        source = "inferred"
        notes.append(
            f"The description suggests {plain}, but the acquisition parameters are those of a {timing} image."
        )
    if sequence != "T1":
        return Classification(sequence, source, contrast, notes)

    # Contrast agent: a clear statement in the description outweighs the header field, which
    # is often filled for the whole examination or not at all.
    if said is not None and given is not None and given != said:
        source = "inferred"
        notes.append(
            "The header and the description disagree about contrast agent; the description was followed."
        )
    return Classification("T1C" if contrast else "T1", source, contrast, notes)


def as_strings(value: object) -> tuple[str, ...]:
    """A possibly multi-valued DICOM attribute as upper-case strings."""
    if value is None:
        return ()
    if isinstance(value, str):
        parts: Iterable[object] = value.split("\\")
    elif isinstance(value, Iterable):
        parts = value
    else:
        parts = (value,)
    return tuple(str(part).strip().upper() for part in parts if str(part).strip())
