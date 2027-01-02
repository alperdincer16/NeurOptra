"""What calculated images show, and which series they were calculated from.

Scanners store reformats, projections and parameter maps next to the originals, as series of
their own. They repeat measurements that are there already, and their headers often leave out
what is known about the original, above all whether contrast agent was given.
"""

from __future__ import annotations

import re
from collections.abc import Iterable
from dataclasses import dataclass, field, replace
from typing import Any, Literal

from neuroptra.imaging.types import DataWarning, Severity, Volume

Role = Literal["reformat", "projection", "map", "average", "phase", "part"]


@dataclass(frozen=True, slots=True)
class Content:
    """Something an image can show other than the plain signal of the tissue."""

    name: str
    role: Role
    label: str  # added to the description
    types: re.Pattern[str]  # matches one value of ImageType
    said: re.Pattern[str]  # matches a description that says it already
    units: tuple[str, ...] = ()  # RescaleType that proves it
    telling: bool = False  # whether a description alone is proof enough
    signed: bool = False  # whether values below zero have a meaning


def _content(name: str, role: Role, label: str, types: str, said: str, **more: Any) -> Content:
    # DICOM allows 16 characters. The time that a pattern needs can grow with the square of the length
    return Content(name, role, label, re.compile(f"(?=.{{0,64}}$)(?:{types})$"), re.compile(said), **more)


# The first match counts. Vendors write "SW_P_FFE" as well as "P" or "PHASE MAP" for the same thing.
CONTENTS = (
    _content(
        "exponential_adc",
        "map",
        "exponential ADC",
        r"E_?ADC(?:_\w+)?|EXPONENTIAL[ _]ADC",
        r"\be{1,2} ?adc\b|\bexp(?:onential)? ?(?:adc|apparent)",
        telling=True,
    ),
    _content(
        "adc",
        "map",
        "apparent diffusion coefficient",
        r"(?:\w+_)?D?ADC(?:_\w+)?",
        r"\badc\b|\bapparent diffusion",
        units=("10^-6MM^2/S", "10^-3MM^2/S", "MM^2/S", "MM2/S"),
    ),
    _content(
        "fractional_anisotropy",
        "map",
        "fractional anisotropy",
        r"FA(?:_MAP)?|FRACTIONAL[ _]ANISO(?:TROPY)?",
        r"\bfractional aniso",
    ),
    _content(
        "minimum_projection",
        "projection",
        "minimum intensity projection",
        r"MIN[ _]?IP|MNIP|MINIMUM[ _]INTENSITY.*",
        r"\bmin ?ip\b|\bmnip\b|\bminimum",
        telling=True,
    ),
    _content(
        "maximum_projection",
        "projection",
        "maximum intensity projection",
        r"MAX[ _]?IP|(?:CT_SOM\d+ )?MIP(?:[ _]\w+)?|PROJECTION IMAGE|MAXIMUM[ _]INTENSITY.*",
        r"\bm ?ip\b|\bmax ?ip\b|\bmaximum",
        telling=True,
    ),
    _content(
        "reformat",
        "reformat",
        "reformat",
        r"(?:CT_SOM\d+ )?MPR(?:[ _]\w+)?|REFORMATT?ED|CPR",
        r"\bmpr\b|\breformat\w*",
        telling=True,
    ),
    _content(
        "subtraction",
        "map",
        "subtraction",
        r"SUB(?:TRACT(?:ION|ED)?)?",
        r"\bsub(?:tract\w*)?\b",
        signed=True,
    ),
    _content(
        "relaxation_map",
        "map",
        "map of relaxation times",
        r"(?:T1|T2|R1|R2)(?:\*|[ _]?STAR)?[ _]MAP",
        r"\bmap\b",
    ),
    _content("blood_volume", "map", "cerebral blood volume", r"R?CBV(?:_\w+)?", r"\br?cbv\b|\bblood volume"),
    _content("blood_flow", "map", "cerebral blood flow", r"R?CBF(?:_\w+)?", r"\br?cbf\b|\bblood flow"),
    _content(
        "transit_time",
        "map",
        "transit time",
        r"R?MTT(?:_\w+)?|TTP(?:_\w+)?|TMAX(?:_\w+)?",
        r"\bmtt\b|\bttp\b|\btmax\b|\btransit",
    ),
    _content(
        "phase",
        "phase",
        "phase",
        r"(?:SW_)?P(?:_[A-Z0-9]+)?|PHASE(?:[ _]MAP)?",
        r"\bphase\b|\bpha\b",
        units=("MRAD", "RAD", "RADIANS"),
        signed=True,
    ),
    _content(
        "imaginary",
        "phase",
        "imaginary part",
        r"(?:SW_)?I(?:_[A-Z0-9]+)?|IMAGINARY",
        r"\bimaginary\b",
        signed=True,
    ),
    _content("real", "part", "real part", r"(?:SW_)?R(?:_[A-Z0-9]+)?|REAL", r"\breal\b", signed=True),
    _content("magnitude", "part", "magnitude", r"(?:SW_)?M(?:_[A-Z0-9]+)?|MAGNITUDE", r"\bmag(?:nitude)?\b"),
)


# Not the series that one is calculated from, such as "TOF 3D for MIP" or "MIP source"
_PROJECTION = re.compile(
    r"(?<!\bfor )\b(?:m|max|min|mn) ?ips?\b(?! (?:source|src|raw)\b)|\bpjn\b|"
    r"\b(?:intensity|max(?:imum)?|min(?:imum)?) projections?\b"
)
# Of vessels. Otherwise it can be a fiber tract, a CT, or what was measured in several slices at once
_OF_VESSELS = re.compile(r"(?<!\bback )\bprojections?\b(?! fib)|\bcollapsed?\b")
_AVERAGE = _content(
    "average", "average", "mean of all directions", r"ISOTROPIC", r"\btrace\w*|\bisotropic\b|\bmean\b"
)
_ISOTROPIC = re.compile(r"\btrace\w*|\biso(?:tropic)?\b")


def average_of_directions(b_value: float | None) -> Content:
    """A diffusion-weighted image without the influence of the direction."""
    return replace(_AVERAGE, label=f"{_AVERAGE.label}, b {b_value:g}") if b_value else _AVERAGE


def is_projection(text: str, image_type: tuple[str, ...] = (), *, vessels: bool = True) -> bool:
    """Whether every slice shows a thick slab at once, by the name of an image or by its type.

    ``vessels`` says whether it is an angiogram or a susceptibility-weighted image.
    """
    content = content_of(image_type) if image_type else None
    named = _PROJECTION.search(_plain(text)) or (vessels and _OF_VESSELS.search(_plain(text)))
    return bool(named) or (content is not None and content.role == "projection")


def says_isotropic(text: str) -> bool:
    return bool(_ISOTROPIC.search(_plain(text)))


def cannot_be_negative(image_type: tuple[str, ...], unit: str) -> bool:
    """Whether values below zero have no meaning: in most maps and in processed magnitudes."""
    found = [
        item
        for item in CONTENTS
        if any(item.types.match(part) for part in image_type[2:]) or unit_key(unit) in item.units
    ]
    if any(item.signed for item in found):
        return False
    return any(item.role == "map" or item.name == "magnitude" for item in found) and is_calculated(image_type)


def _plain(text: str) -> str:
    spaced = re.sub(r"([a-z])([A-Z])", r"\1 \2", text)
    return re.sub(r"[^a-z0-9]+", " ", spaced.lower()).strip()


def unit_key(text: str) -> str:
    """A unit from the header without spaces, in capitals."""
    return "".join(text.upper().split())


def is_calculated(image_type: tuple[str, ...]) -> bool:
    return image_type[:1] == ("DERIVED",)


def content_of(image_type: tuple[str, ...], unit: str = "", text: str = "") -> Content | None:
    """What an image shows by its type, its unit, or as a last resort its description."""
    special = image_type[2:]  # behind ORIGINAL or DERIVED and PRIMARY or SECONDARY
    calculated = not image_type or is_calculated(image_type)
    typed = next(
        (
            item
            for item in CONTENTS
            if any(item.types.match(part) for part in special)
            and (calculated or item.role != "reformat")  # some collections call every acquired image "MPR"
        ),
        None,
    )
    if typed is not None and typed.role != "part":
        return typed
    # "M" is written so readily that a unit outweighs it
    known = next((item for item in CONTENTS if unit_key(unit) in item.units), typed)
    # "mpr" in the name of an acquired image is short for a sequence, not for a reformat
    if (known is not None and known.role != "part") or not calculated:
        return known
    plain = _plain(text)
    return next((item for item in CONTENTS if item.telling and item.said.search(plain)), known)


def described(title: str, label: str, said: re.Pattern[str] | None = None) -> str:
    """The description of a series with ``label`` in it, unless it says so already."""
    if not label or (said is not None and said.search(_plain(title))):
        return title
    return f"{title} ({label})" if title else label[:1].upper() + label[1:]


# ---------------------------------------------------------------------- finding the original


@dataclass(slots=True, eq=False)
class Origin:
    """What the headers say about where the images of a volume come from."""

    volume: Volume
    index: int  # in the list of volumes of the import
    series: str
    study: str
    frame_of_reference: str
    image_type: tuple[str, ...]
    content: Content | None
    timing: tuple[float | None, ...]  # repetition time, echo time, flip angle
    kernel: str
    acquisitions: frozenset[tuple[str, str, float]]  # number, date and time of day, if all are known
    instances: frozenset[str]
    sources: frozenset[str]  # images named as the source
    states: list[bool] = field(default_factory=list)  # contrast agent according to this series

    @property
    def step(self) -> int:
        """0 for acquired images, 1 for processed ones, 2 for views and maps calculated from them."""
        if self.content is not None and self.content.role in ("reformat", "projection", "map"):
            return 2
        return int(is_calculated(self.image_type))

    @property
    def is_view(self) -> bool:
        """Whether the image shows the same signal as its original, only cut or summed differently."""
        return self.content is not None and self.content.role in ("reformat", "projection")


def _same_timing(a: Origin, b: Origin) -> bool:
    return all(
        one is None or two is None or abs(one - two) <= 0.02 * max(abs(one), abs(two))
        for one, two in zip(a.timing, b.timing, strict=True)
    )


def _same_acquisition(a: Origin, b: Origin) -> bool:
    """Whether two series hold the same measurement: one examination, place, number and time."""
    return bool(
        a.study == b.study
        and a.frame_of_reference
        and a.frame_of_reference == b.frame_of_reference
        and a.acquisitions
        and b.acquisitions
        and (a.acquisitions <= b.acquisitions or b.acquisitions <= a.acquisitions)
    )


def _state(origins: Iterable[Origin]) -> bool | None:
    """Whether contrast agent was given, if at least one series says so and none denies it."""
    states = {state for origin in origins for state in origin.states}
    return states.pop() if len(states) == 1 else None


def _original(image: Origin, others: list[Origin]) -> Origin | None:
    """The series an image was calculated from, or None if that is not certain."""
    earlier = [other for other in others if other.step < image.step and other.series != image.series]
    named = [other for other in earlier if other.instances & image.sources]
    if named:
        return max(named, key=lambda other: len(other.instances & image.sources))
    # A view may show a processed image, but maps are calculated from what was acquired
    for step in range(image.step if image.is_view else 1):
        found = [other for other in earlier if other.step == step and _same_acquisition(image, other)]
        if image.volume.modality == "CT":  # one scan is often reconstructed several times
            found = [other for other in found if other.kernel == image.kernel]
        if found:
            break
    # Magnitude and phase of one series are fine. Several series at the same time are not one
    # measurement: the times are not real, as in some anonymized collections.
    if len({other.series for other in found}) != 1:
        return None
    if image.is_view:
        found = [other for other in found if _same_timing(image, other)]
    signal = [other for other in found if other.content is None or other.content.role != "phase"]
    return next(iter(signal or found), None)


def connect(origins: list[Origin]) -> None:
    """Links calculated series to their originals and lets both share what one of them knows."""
    originals = {id(image): _original(image, origins) for image in origins if image.step}
    families: dict[int, list[Origin]] = {}
    for image in origins:
        families.setdefault(id(originals.get(id(image)) or image), []).append(image)
    for members in families.values():
        _share_contrast(members)
    for image in origins:
        volume, original = image.volume, originals.get(id(image))
        role = image.content.role if image.content is not None else "part"
        if role != "part":
            volume.metadata["role"] = role
        if original is not None:
            volume.derived_from = original.index
            volume.metadata["derived_from"] = original.volume.description or "another series"
            if image.is_view:
                _take_over(image, original)
        elif image.is_view and volume.sequence == "T1" and "contrast_agent" not in volume.metadata:
            if volume.sequence_source != "user":
                volume.sequence_source = "inferred"
            text = (
                "The header does not say for certain from which series these images were calculated, nor "
                "whether contrast agent was given. Check it before you compare them."
            )
            volume.warnings.append(DataWarning("contrast_unknown", "warning", text))
        _explain(image)


def projection_warning(slab: float | None) -> DataWarning:
    """``slab`` is its thickness in mm, if the header gives it."""
    depth = f"a slab {slab:g} mm thick" if slab else "a thick slab"
    text = (
        f"Every slice shows {depth} at once. What it shows can lie anywhere within the slab: do not "
        "measure, segment or plan on this series."
    )
    return DataWarning("projection", "warning", text)


def _explain(image: Origin) -> None:
    """Warns about what could be mistaken for something else."""
    volume, content = image.volume, image.content
    if content is None:
        return
    if content.role == "projection":
        volume.warnings.append(projection_warning(volume.metadata.get("slice_thickness_mm")))
    elif content.name == "exponential_adc":
        text = "The values are bright where diffusion is restricted. They are not diffusion coefficients."
        volume.warnings.append(DataWarning("exponential_adc", "info", text))


def _share_contrast(members: list[Origin]) -> None:
    """One acquisition has one contrast state, whichever of its series mentions it."""
    state = _state(members)
    if state is None:
        return
    for image in members:
        volume = image.volume
        if image.states or volume.modality not in ("MR", "CT"):
            continue
        volume.metadata["contrast_agent"] = state
        if state and volume.sequence == "T1" and volume.sequence_source != "user":
            volume.sequence, volume.sequence_source = "T1C", "inferred"
            text = "Another series of the same acquisition says that contrast agent was given."
            volume.warnings.append(DataWarning("contrast_taken_over", "info", text))


def _take_over(image: Origin, original: Origin) -> None:
    """Gives a reformat or projection the weighting of its original, and says where it comes from."""
    volume, source = image.volume, original.volume
    name = f"'{source.description}'" if source.description else "another series"
    text = f"Calculated from {name}, which is the better choice for segmentation and measurements."
    severity: Severity = "info"
    if image.states and original.states and image.states != original.states:
        severity = "warning"
        text += " The two series disagree about contrast agent; check it before you compare them."
    elif source.sequence != volume.sequence and volume.sequence_source != "user":
        volume.sequence, volume.sequence_source = source.sequence, source.sequence_source
    volume.warnings.append(DataWarning("calculated_series", severity, text))
