"""The structures NeurOptra knows, with their default appearance.

Colors follow anatomical convention where there is one (arteries red, veins blue, nerves
yellow) and stay distinguishable from each other on a dark background; the test suite checks
both. Enclosing layers are translucent by default so that a target inside them stays visible.

``critical`` marks structures whose distance to a planned trajectory matters.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Literal

Region = Literal["cranial", "spinal", "any"]


@dataclass(frozen=True, slots=True)
class StructureInfo:
    key: str
    label: str
    group: str
    region: Region
    color: str  # #rrggbb
    opacity: float
    critical: bool = False


_SOFT = "Soft tissue"
_BONE = "Bone"
_MENINGES = "Meninges"
_BRAIN = "Brain"
_LOBES = "Lobes"
_PATHOLOGY = "Pathology"
_VESSELS = "Vessels"
_NERVES = "Nerves and tracts"
_VERTEBRAE = "Vertebrae"
_LEVELS = "Vertebral levels"
_CANAL = "Discs, canal and nerves"
_OTHER = "Other"

# Neighboring levels alternate between three tones of bone
_LEVEL_TONES = ("#e9dcbd", "#a9bccb", "#d3a878")
CERVICAL = tuple(f"C{n}" for n in range(1, 8))
THORACIC = tuple(f"T{n}" for n in range(1, 13))
LUMBAR = tuple(f"L{n}" for n in range(1, 6))
LEVELS = (*CERVICAL, *THORACIC, *LUMBAR)  # from top to bottom, without the sacrum


def level_key(level: str) -> str:
    """Catalogue key of a vertebral level such as ``"L4"`` or ``"S1"``."""
    return "sacrum" if level.upper().startswith("S") else f"vertebra_{level.lower()}"


def _cranial() -> list[StructureInfo]:
    lobes = (
        ("frontal", "#6cb0fe", "#0085d0"),
        ("parietal", "#87d499", "#4da369"),
        ("temporal", "#c1af43", "#e39d37"),
        ("occipital", "#e0abff", "#9668c7"),
        ("insular", "#f49780", "#bb6948"),
    )
    items = [
        StructureInfo("scalp", "Scalp and skin", _SOFT, "cranial", "#e2b69c", 0.15),
        StructureInfo("subcutaneous_tissue", "Subcutaneous tissue", _SOFT, "cranial", "#ffce83", 0.2),
        StructureInfo("temporalis_muscle", "Temporalis muscle", _SOFT, "cranial", "#b04a52", 0.5),
        StructureInfo("skull", "Skull", _BONE, "cranial", "#ece4d0", 0.3),
        StructureInfo("skull_base", "Skull base", _BONE, "cranial", "#b2a98a", 1.0),
        StructureInfo("dura", "Dura mater", _MENINGES, "cranial", "#a6c5ce", 0.12),
        StructureInfo("brain", "Brain", _BRAIN, "cranial", "#e29aa6", 0.4),
        StructureInfo("hemisphere_left", "Left cerebral hemisphere", _BRAIN, "cranial", "#fec0d7", 0.4),
        StructureInfo("hemisphere_right", "Right cerebral hemisphere", _BRAIN, "cranial", "#bd7497", 0.4),
        StructureInfo("cerebellum", "Cerebellum", _BRAIN, "cranial", "#a08cba", 0.7),
        StructureInfo("brainstem", "Brainstem", _BRAIN, "cranial", "#b8830f", 1.0, critical=True),
        StructureInfo("ventricles", "Ventricles", _BRAIN, "cranial", "#45c4ea", 0.8, critical=True),
    ]
    for name, left, right in lobes:
        items.append(StructureInfo(f"{name}_lobe_left", f"Left {name} lobe", _LOBES, "cranial", left, 0.6))
        items.append(StructureInfo(f"{name}_lobe_right", f"Right {name} lobe", _LOBES, "cranial", right, 0.6))
    items += [
        StructureInfo("tumor", "Tumor", _PATHOLOGY, "cranial", "#a8e24c", 1.0),
        StructureInfo("edema", "Peritumoral edema", _PATHOLOGY, "cranial", "#2ddfc3", 0.25),
        StructureInfo("arteries", "Arteries", _VESSELS, "cranial", "#ea3f40", 1.0, critical=True),
        StructureInfo("veins", "Veins", _VESSELS, "cranial", "#4774ea", 1.0, critical=True),
        StructureInfo(
            "venous_sinuses", "Dural venous sinuses", _VESSELS, "cranial", "#8994ff", 0.95, critical=True
        ),
        StructureInfo("cranial_nerves", "Cranial nerves", _NERVES, "cranial", "#ffe45c", 1.0, critical=True),
        StructureInfo(
            "white_matter_tracts", "White matter tracts", _NERVES, "cranial", "#c379ff", 0.9, critical=True
        ),
    ]
    return items


def _spinal() -> list[StructureInfo]:
    items = [
        StructureInfo("vertebrae", "Vertebrae", _VERTEBRAE, "spinal", "#e9dcbd", 1.0),
        StructureInfo("vertebral_bodies", "Vertebral bodies", _VERTEBRAE, "spinal", "#c9a56a", 1.0),
        StructureInfo("pedicles", "Pedicles", _VERTEBRAE, "spinal", "#f29f5c", 1.0),
        StructureInfo("laminae", "Laminae", _VERTEBRAE, "spinal", "#8fd3b9", 1.0),
        StructureInfo("spinous_processes", "Spinous processes", _VERTEBRAE, "spinal", "#b9a3ef", 1.0),
        StructureInfo("transverse_processes", "Transverse processes", _VERTEBRAE, "spinal", "#86b4f2", 1.0),
    ]
    for index, level in enumerate(LEVELS):
        items.append(
            StructureInfo(
                level_key(level), f"{level} vertebra", _LEVELS, "spinal", _LEVEL_TONES[index % 3], 1.0
            )
        )
    items += [
        StructureInfo("sacrum", "Sacrum", _LEVELS, "spinal", _LEVEL_TONES[len(LEVELS) % 3], 1.0),
        StructureInfo("discs", "Intervertebral discs", _CANAL, "spinal", "#5fc4d8", 0.9),
        StructureInfo("spinal_canal", "Spinal canal", _CANAL, "spinal", "#4a93e0", 0.35, critical=True),
        StructureInfo("spinal_cord", "Spinal cord", _CANAL, "spinal", "#f5b13d", 1.0, critical=True),
        StructureInfo("nerve_roots", "Nerve roots", _CANAL, "spinal", "#ffe45c", 1.0, critical=True),
        StructureInfo("spinal_tumor", "Spinal tumor", _PATHOLOGY, "spinal", "#a8e24c", 1.0),
        StructureInfo("spinal_vessels", "Spinal vessels", _VESSELS, "spinal", "#ea3f40", 1.0, critical=True),
    ]
    return items


STRUCTURES: list[StructureInfo] = [
    *_cranial(),
    *_spinal(),
    StructureInfo("custom", "Custom structure", _OTHER, "any", "#cfd6e2", 1.0),
]
BY_KEY: dict[str, StructureInfo] = {item.key: item for item in STRUCTURES}


# Words found in file and segment names. The first match wins, so specific entries come first.
_FINDINGS: tuple[tuple[str, str], ...] = (
    (r"spin\w* tumou?r|intradural|cauda.*(tumou?r|mass)", "spinal_tumor"),
    (r"o?edema|flair hyper\w*", "edema"),
    (
        r"tumou?r|glioma|glioblastoma|\bgbm\b|meningioma|metasta\w*|lesion|\bmass\b|\bgtv\w*|enhancing",
        "tumor",
    ),
)
# Parts of the spine that are often named together with a level, such as "L4 pedicles"
_SPINAL_PARTS: tuple[tuple[str, str], ...] = (
    (r"nerve roots?|cauda equina|\b[clst]\d+ roots?\b|^roots?$", "nerve_roots"),
    (r"(?<!optic )\bdis[ck]s?\b|intervertebral", "discs"),
    (
        r"(spinal|vertebral|cervical|thoracic|lumbar|sacral) canal|\bthecal|\bdural sac\b|^canal$",
        "spinal_canal",
    ),
    (r"spinal cord|(?<!vocal )\bcord\b|\bconus\b|\bmyelon\b", "spinal_cord"),
    (
        r"\baorta\b|vena cava|\bivc\b|\biliac (arter|vein|vessel)|spinal (arter|vein|vessel)",
        "spinal_vessels",
    ),
    (r"pedicles?\b", "pedicles"),
    (r"\blamina(e|s)?\b(?! terminalis)", "laminae"),
    (r"spinous", "spinous_processes"),
    (r"transverse process\w*", "transverse_processes"),
    (r"vertebral bod(y|ies)", "vertebral_bodies"),
)
_NAME_RULES: tuple[tuple[str, str], ...] = (
    (r"(venous|dural|sagittal|transverse|sigmoid|straight) sinus\w*", "venous_sinuses"),
    (r"arter(y|ies|ial)|\bcta?a\b|circle of willis|carotid|basilar", "arteries"),
    (r"\bveins?\b|venous", "veins"),
    (r"optic|chiasm|cranial nerves?|trigemin\w*|facial nerve", "cranial_nerves"),
    (r"cortico\s?spinal|\bcst\b|tracts?\b|fascicul\w*|arcuate|corona radiata", "white_matter_tracts"),
    (r"temporalis", "temporalis_muscle"),
    (r"subcutan\w*|\bfat\b", "subcutaneous_tissue"),
    (r"scalp|\bskin\b", "scalp"),  # not "head": a whole head, a femoral head, the head of a nucleus
    (r"skull base", "skull_base"),
    (r"skull|crani(um|al bone)|calvari\w*", "skull"),
    (r"\bdura\w*|mening(es|eal)", "dura"),
    (r"ventric\w*", "ventricles"),
    (r"cerebell\w*", "cerebellum"),
    (r"brain ?stem|midbrain|\bpons\b|\bmedulla\b", "brainstem"),
    (r"sacr(um|al)", "sacrum"),
    (r"vertebra\w*|\bspine\b", "vertebrae"),
    (r"\bbrain\b|cerebr(um|al)|parenchyma", "brain"),
)
# Something that is not the structure although it is named after it, such as "excision of brain"
_ABSENT = re.compile(
    r"\b(excisions?|resect\w*|cavit(y|ies)|cysts?|defects?|removed|minus|without|not|margins?|distance|"
    r"burr|craniotomy|implants?|electrodes?|screws?|h(a?)ematoma\w*|non(?! enhanc))\b"
)
_LOBE = re.compile(r"frontal|parietal|temporal|occipital|insula")
_LOBE_NAMES = {name: name for name in ("frontal", "parietal", "temporal", "occipital")} | {
    "insula": "insular",
    "insular": "insular",
}
# Words that may stand next to a lobe and its side. Every other word names something that lies at the
# lobe or in it: "temporal bone left", "frontal sinus right", "superior temporal gyrus left"
_LOBE_WORDS = frozenset({"lobe", "hemisphere", "mask", "seg", "segmentation", "label"})
_INSULA_WORDS = frozenset({"cortex", "ctx"})  # the insula is cortex; the other lobes are more than theirs
_LEVEL = re.compile(r"(?:^|\b)(c[1-7]|t(?:1[0-2]|[1-9])|l[1-5]|s1)(?:\b|$)")
_SIDE = re.compile(r"\b(left|right|lh|rh|l|r)\b")


def _side(text: str) -> str | None:
    found = _SIDE.search(text)
    return None if found is None else ("left" if found.group(1).startswith("l") else "right")


def _lobe(text: str) -> str | None:
    """The lobe of one side, when a name consists of nothing but that."""
    lobes, sides, others = set(), set(), set()
    for word in text.split():
        if word in _LOBE_NAMES:
            lobes.add(_LOBE_NAMES[word])
        elif side := _side(word):
            sides.add(side)
        else:
            others.add(word)
    if len(lobes) != 1 or len(sides) != 1:
        return None
    [lobe], [side] = lobes, sides
    allowed = _LOBE_WORDS | _INSULA_WORDS if lobe == "insular" else _LOBE_WORDS
    return f"{lobe}_lobe_{side}" if others <= allowed else None


def _first_match(rules: tuple[tuple[str, str], ...], text: str) -> str | None:
    return next((key for pattern, key in rules if re.search(pattern, text)), None)


def structure_from_name(name: str) -> str:
    """Best guess of the structure behind a file or segment name; ``custom`` when unsure."""
    text = re.sub(r"[^a-z0-9]+", " ", name.lower()).strip()
    if _ABSENT.search(text):
        return "custom"
    if found := _first_match(_FINDINGS, text):
        return found
    if _LOBE.search(text):
        # The lobe itself, or something named after it that the other rules may know: never a hemisphere
        if found := _lobe(text):
            return found
    elif "hemisphere" in text and "cerebell" not in text and (side := _side(text)):
        return f"hemisphere_{side}"
    if found := _first_match(_SPINAL_PARTS, text):
        return found
    level = _LEVEL.search(text)
    # "T1" and "T2" are usually the image contrast, not a vertebra
    if level and (level.group(1) not in {"t1", "t2"} or "vertebra" in text):
        return level_key(level.group(1))
    return _first_match(_NAME_RULES, text) or "custom"
