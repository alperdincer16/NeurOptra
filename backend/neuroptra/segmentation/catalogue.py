"""The structures NeurOptra knows, with their default appearance.

Colors follow anatomical convention where there is one (arteries red, veins blue, nerves
yellow) and stay distinguishable from each other on a dark background; the test suite checks
both. Enclosing layers are translucent by default so that a target inside them stays visible.

``critical`` marks structures whose distance to a planned trajectory matters.
"""

from __future__ import annotations

import re
from collections.abc import Iterable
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
        # What an activation map shows, such as the area of the hand or of speech
        StructureInfo("functional_area", "Functional area", _BRAIN, "cranial", "#ff4fc3", 0.7, critical=True),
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


# ------------------------------------------------------------- what a name says that a mask shows
#
# One rule holds for all names: the most specific word decides. A finding outweighs the tissue it lies in, as
# in "cerebellar infarct", and a tissue outweighs the place next to it, as in "veins left hemisphere",
# "temporal bone left" or "L4 pedicles". A lobe, a hemisphere, the brain or a vertebra is what a mask shows
# only if the name says nothing more specific. The structure is "custom" when the catalogue has none for it.
# Only the identifier of a case, with which NeurOptra begins the names of its own files, does not count.

_LONGEST = 1000  # a name in a file can have any length, and the time may grow with the square of it
# Something that is not the structure although it is named after it, such as "excision of brain". "No" and
# "wo" leave something out only between two words, and not in "tumor no 2"
_ABSENT = re.compile(
    r"\b(excisions?|resect\w*|cavit(y|ies)|cysts?|defects?|removed|minus|not|margins?|distance|"
    r"burr|craniotomy|implants?|electrodes?|catheters?|shunts?|screws?|h(a?)ematoma\w*|non(?! enhanc)|"
    r"excl|exclud\w*|"
    r"(without|(?<=\w )(no(?! \d)|w ?o)(?= \w))"
    # But "T1 without contrast, tumor" and "tumor, no enhancement" show one
    r"(?! (i ?v )?(contrast|kontrast\w*|km|gad\w*|gd|fs|fat|enhanc\w*)\b))\b"
)
# In "Patient no. K17", "Metastasis no III" and "Lesion no B" it stands for a number and leaves nothing out.
# So it does in "Case no Smith", unless something that a mask can show follows
_NUMBER = re.compile(
    r"(?<![a-z0-9])(?:no\.(?=[\s_]+[a-z0-9]|[a-z]*\d)"
    # But "vertebrae no L5" are all but that one
    r"|(?<!vertebrae[\s_-])(?<!spine[\s_-])no(?=[\s_-]+(?:[a-z]*\d|(?:[ivx]+|[a-km-qs-z])(?![a-z0-9])))"
    r"|(?P<whose>patient|pat|case|study|mrn|id)[\s_-]+no(?=[\s_-]+(?P<then>[a-z]+)))",
    re.IGNORECASE,
)
# Of the patterns in each of these lists the first match wins, so specific entries come first
_FINDINGS: tuple[tuple[str, str], ...] = (
    (r"spin\w* tumou?r|intradural|cauda.*(tumou?r|mass)", "spinal_tumor"),
    (r"o?edema|flair hyper\w*", "edema"),
    (
        r"tumou?r|glioma|glioblastoma|\bgbm\b|meningioma|metasta\w*|lesion|\bmass\b|\bgtv\w*|enhancing",
        "tumor",
    ),
)
# Findings without a structure of their own, and what surgeons leave or plan. Most names of diseases are
# formed alike
_OTHER_FINDINGS = re.compile(
    r"\w{3,}(omas?|itis|os[ei]s|plasia|malacia|rrhages?|pathy|trophy|cele)|aneurysms?|\w*avms?|\w*avf"
    r"|malformations?|abscess(es)?|infarct\w*|strokes?|isch(a?)em\w*|bleed\w*|contusions?|calcif\w*|necro\w*"
    r"|plaques?|tubers?|scars?|clots?|thromb\w*|empyemas?|\w+dural|fractures?|syrinx|fcd|dnet|ich|sah|sdh|edh"
    r"|residu\w*|remnants?|hyp(er|o)\w+|enhancement|deficits?|effusions?|collections?|pneumoceph\w*"
    r"|epilept\w*|spikes?|foc(us|i)|onset|zones?|points?"
    r"|\w+(ectomy|otomy|ostomy|plasty)|flaps?|grafts?|clips?|coils?|stents?|evd|drains?|leads?|grids?|strips?"
    r"|seeg|contacts?|seeds?|needles?|tubes?|ports?|retractors?|biops(y|ies)"
    r"|approach|corridors?|trajector(y|ies)|entry|targets?|incisions?"
)
_TISSUES: tuple[tuple[str, str], ...] = (
    # Parts of the spine
    (r"nerve roots?|cauda equina|\b[clst]\d+ roots?\b|\broots? [clst]\d+\b|^roots?$", "nerve_roots"),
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
    (r"vertebra[el]? bod(y|ies)", "vertebral_bodies"),
    # The head
    (r"functional areas?", "functional_area"),
    (r"(venous|dural|sagittal|transverse|sigmoid|straight) sinus\w*", "venous_sinuses"),
    (r"arter(y|ies|ial)|circle of willis|carotid|basilar", "arteries"),
    (r"\bveins?\b|venous", "veins"),
    (
        r"cortico\s?spinal|\bcst\b|(?<!optic )tracts?\b|fascicul\w*|arcuate|corona radiata|optic radiation",
        "white_matter_tracts",
    ),
    (r"optic(?! canal)|chiasm|cranial nerves?|trigemin\w*|facial nerve", "cranial_nerves"),
    (r"temporalis", "temporalis_muscle"),
    (r"subcutan\w*|\bfat\b", "subcutaneous_tissue"),
    (r"scalp|\bskin\b", "scalp"),  # not "head": a whole head, a femoral head, the head of a nucleus
    (r"skull base", "skull_base"),
    (r"skull|crani(um|al bone)|calvari\w*", "skull"),
    (r"\bdura\w*|mening(es|eal)", "dura"),
    (r"ventric\w*", "ventricles"),
)
# Tissues, parts and areas without a structure of their own. Their names often add the lobe, the hemisphere
# or the vertebra they belong to: "temporal bone left", "superior temporal gyrus left", "L4 facet"
_OTHER_TISSUES = re.compile(
    r"bon(e|es|y)|sinus(es)?|nerves?|vessels?|vascul\w*|perforators?|muscles?|ligament\w*|fascia|falx"
    r"|tentori\w*|cort(ex|ices|ical)|ctx|matter|fib(er|re)s?"
)
_OTHER_PARTS = re.compile(
    rf"{_OTHER_TISSUES.pattern}|condyles?|foram\w*|fossae?|process(es)?|facets?|joints?|dens|odontoid|ribs?"
    r"|glands?|orbit\w*|eyes?|pituitary|cistern\w*|csf|fluid|air|gyr(us|i|al)|sulc(us|i|al)|fissures?|poles?"
    r"|tips?|horns?|canals?|opercul\w*|wm|gm|nucle(us|i|ar)|ganglia|hippocamp\w*|amygdala\w*|\w*thalam\w*"
    r"|caudate|putamen|pallid\w*|uncus|callos\w*|capsule|peduncles?|parts?|partial|half|core|rim"
    r"|(antero|postero|supero|infero|medio|fronto|parieto|temporo|occipito)\w*"
    r"|(anter|poster|super|infer)ior|medial|lateral|mesial|middle|upper|lower"
    r"|motor|premotor|\w*sensory|language|speech|visual|auditory|broca|wernicke|eloquent|activation"
)
_LOBE_NAMES = {name: name for name in ("frontal", "parietal", "temporal", "occipital")} | {
    "insula": "insular",
    "insular": "insular",
}
# Words that may stand next to a lobe that is not called one. "Occipital L" is a lobe, but "left frontal ROI"
# is any region there
_LOBE_WORDS = frozenset({"hemisphere", "mask", "seg", "segmentation", "label"})
_INSULA_WORDS = frozenset({"cortex", "ctx"})  # the insula is cortex; the other lobes are more than theirs
_BRAIN_WORDS = frozenset({"brain", "cerebral", "cerebrum"})
_SPINE = frozenset({"cervical", "thoracic", "lumbar", "spine"})
# What only tells where something lies. Without a side, "frontal lobe" and "cerebral hemisphere" do no more
_PLACES = frozenset({"frontal", "parietal", "temporal", "occipital", "hemisphere"})
_WITHOUT_SIDE = _PLACES | _LOBE_NAMES.keys() | {"lobe", "cerebral"}
_PLACE_WORDS = _WITHOUT_SIDE | _LOBE_WORDS | _INSULA_WORDS | _BRAIN_WORDS | {"lobes"}
_SIDES = {"left": "left", "right": "right"}
_SHORT_SIDES = {"lh": "left", "rh": "right", "l": "left", "r": "right"}
_LEVEL = r"(c[1-7]|t(?:1[0-2]|[1-9])|l[1-5]|s1)"
# Words about the image or the file, and what NeurOptra itself adds to the name of a structure: how a mask or
# a model was made and in what state it is, and what a mask contains or lacks (segmentation/ct.py)
_BESIDE_THE_POINT = re.compile(
    r"\b(?:(?:partly )?(?:estimated|edited|simulated|not aligned|outdated)|automated|imported|source unknown"
    r"|moved|v\d+|copy|without its base|with cerebellum and brainstem|skull strip\w*"
    r"|(?:arterial|venous) phase|by \w+)\b"
)
# The pieces that are cut from a model in a plan show the same tissue: "Brain, part 2, simulated v1", "Scalp
# and skin flap (from surface)". Without a word on how it was made, a part or a flap is something of its own
_OWN_PIECE = re.compile(
    r"\b(?:part|fragments|flap|superficial layer|removed part)(?: \d+)?"
    r"(?= (?:.* )?(?:simulated v\d|from surface\b))"
)
_FILLER_LINES = (
    "mask masks seg segmentation label labels roi region volume whole model mesh surface smooth smoothed",
    "binary final manual auto automatic corrected draft new old original patient case subject side of the",
    "mr mri ct cta flair dti dwi swi preop postop sub ses run acq space native mni registered resampled",
    "from drawn segmented filled cleaned fixed repaired decimated reduced remeshed simplified stl obj ply",
)
_FILLERS = frozenset(word for line in _FILLER_LINES for word in line.split())
# What only NeurOptra adds to the end of a title: "Skull_base_edited_v2"
_OWN_STATE = re.compile(
    r"_(estimated|source_unknown|(edited|simulated)_v\d+|moved|not_aligned|outdated)(_\d+)*$"
)


def _words(name: str) -> list[str]:
    """The words of a name in lower case. A capital letter within a word begins another one."""
    spaced = re.sub(r"([a-z])([A-Z])", r"\1 \2", name).lower()
    plain = re.sub(r"[^a-z0-9]+", " ", spaced)
    return _BESIDE_THE_POINT.sub(" ", _OWN_PIECE.sub(" ", plain)).split()


def _first_match(rules: tuple[tuple[str, str], ...], text: str) -> str | None:
    return next((key for pattern, key in rules if re.search(pattern, text)), None)


def _any_of(pattern: re.Pattern[str], words: Iterable[str]) -> bool:
    return any(pattern.fullmatch(word) for word in words)


def _telling(words: Iterable[str]) -> set[str]:
    """The words of a name without numbers, single letters and words about the file."""
    return {
        word
        for word in words
        if len(word) > 1 and word not in _FILLERS and not any(sign.isdigit() for sign in word)
    }


def _take_side(words: Iterable[str]) -> tuple[str | None, set[str]]:
    """The one side that a name tells, and its other words. A whole word counts more than a letter."""
    rest = set(words)
    whole, short = ({known[word] for word in rest if word in known} for known in (_SIDES, _SHORT_SIDES))
    sides = whole or short
    return (sides.pop() if len(sides) == 1 else None), rest - {*_SIDES, *_SHORT_SIDES}


def _goes_on(words: list[str]) -> bool:
    """Whether another word follows the name of a lobe or hemisphere: "left frontal lobe biopsy".

    One that nobody here knows may be anything there. Before the name it is a person or a case.
    """
    begin = next(number for number, word in enumerate(words) if word in _SIDES or word in _WITHOUT_SIDE)
    return not _telling(_take_side(words[begin:])[1]) <= _PLACE_WORDS


def _lobe(words: list[str]) -> str | None:
    side, others = _take_side(words)
    lobes = {_LOBE_NAMES[word] for word in others if word in _LOBE_NAMES}
    if side is None or len(lobes) != 1:
        return None
    [lobe] = lobes
    others -= {*_LOBE_NAMES, *(_INSULA_WORDS if lobe == "insular" else ())}
    if lobe == "insular" or others & {"lobe", "lobes"}:
        fits = not (_any_of(_OTHER_PARTS, others) or _goes_on(words))
    else:
        fits = others <= _LOBE_WORDS
    return f"{lobe}_lobe_{side}" if fits else None


def _hemisphere(words: list[str]) -> str | None:
    """Most names with this word only say where something lies, so unknown words must not stand next to it.

    They may before the full name, "left cerebral hemisphere", as with "left frontal lobe".
    """
    side, others = _take_side(words)
    if "cerebral hemisphere" in " ".join(words):
        fits = not (_any_of(_OTHER_PARTS, others) or _goes_on(words))
    else:
        fits = "hemisphere" in others and _telling(others) <= _BRAIN_WORDS | {"hemisphere"}
    return f"hemisphere_{side}" if side and fits else None


def _levels(text: str) -> set[str]:
    return set(re.findall(rf"\b{_LEVEL}\b", text)) - {"t1", "t2"}  # these are usually kinds of images


def _vertebra(text: str) -> str:
    """One vertebra if the name tells which one. "L3 vertebrae" can also be all of them in the case L3."""
    named = {a or b for a, b in re.findall(rf"\b{_LEVEL} vertebra\b|\bvertebrae? {_LEVEL}\b", text)}
    if not named and "vertebrae" not in text:
        named = _levels(text)
    return level_key(named.pop()) if len(named) == 1 else "vertebrae"


def _finding(words: list[str]) -> str | None:
    """What a name says of a finding, or of something that is absent, planned or implanted."""
    text = " ".join(words)
    if _ABSENT.search(text):
        return "custom"
    return _first_match(_FINDINGS, text) or ("custom" if _any_of(_OTHER_FINDINGS, words) else None)


def _structure(words: list[str]) -> str:
    text = " ".join(words)
    if found := _finding(words) or _first_match(_TISSUES, text):
        return found
    if not _any_of(_OTHER_PARTS, words):
        if "cerebell" in text:
            return "cerebellum"
        if re.search(r"brain ?stem|midbrain|\bpons\b|\bmedulla\b", text):
            return "brainstem"
    if found := _lobe(words) or _hemisphere(words):
        return found
    if _any_of(_OTHER_PARTS, words) or not {*_LOBE_NAMES, "hemisphere"}.isdisjoint(words):
        return "custom"
    if re.search(r"sacr(um|al)", text):
        return "sacrum"
    if "vertebra" in text or ("spine" in words and _telling(_take_side(words)[1]) <= _SPINE):
        return _vertebra(text)
    if re.search(r"\bbrain\b|cerebr(um|al)|parenchyma", text):
        return "brain"
    if len(levels := _levels(text)) == 1:
        return level_key(levels.pop())
    return "arteries" if "cta" in words else "custom"


def _said_by(case: str) -> list[str]:
    """What the identifier of a case says in words. The code "GBM-03" says nothing, "Tumor2" and "GTV1" do."""
    parts = re.sub(r"(?<=[A-Za-z]{4})\d+\b", "", case).split()
    return _words(
        " ".join(part for part in parts if part.lower().startswith("gtv") or not re.search(r"\d", part))
    )


def _outweighs(words: list[str], title: str, structure: str) -> bool:
    """Whether the words before a title say what a mask shows, rather than to which case it belongs.

    A tumor always does, and so does what is absent or implanted: "Metastasis 1 Cerebellum", "Meningioma
    Skull_base", "Screw L4 Vertebrae". Other findings and tissues do before a mere place, as in "Vein 2
    Left_frontal_lobe", and before a single word, as in "Abscess 1 Brain". Before other words that are joined
    they are a case, "AVM 3 Dura_mater", and whole regions always are, "Brain 07" or "Skull 2".
    """
    text = " ".join(words)
    if _ABSENT.search(text) or _first_match(_FINDINGS, text):
        return True
    if "_" in title and not structure.endswith(("_left", "_right")):
        return False
    tissue = _first_match(_TISSUES, text) not in (None, "skull", "skull_base")
    return tissue or _any_of(_OTHER_FINDINGS, words) or _any_of(_OTHER_TISSUES, words)


def _title(name: str) -> str | None:
    """The part of a name that tells the structure, if it looks like one that NeurOptra gave to a file.

    That is the identifier of the case and the name of the structure: "C-17 Left_frontal_lobe". The
    identifier can look like a structure itself, as in "L3 Skull" or "Brain 07 Left_frontal_lobe".
    """
    case, _, title = re.sub(r" *\(\d+\)$", "", name.strip()).rpartition(" ")
    words = _words(title)
    side, others = _take_side(words)
    telling = _telling(others)
    # A person wrote "Tumor 2 left_frontal", "Tumor 2 T1_mask", "Left Frontal_lobe" and "L5 S1"
    if not case or telling <= (_PLACES if side else _WITHOUT_SIDE):
        return None
    if _OWN_STATE.search(title):
        return title
    if {word for word in words if not word.isdigit()} - _FILLERS == {"vertebra"}:  # "L3 Vertebra"
        return None
    if _outweighs(_said_by(case), title, _structure(words)):
        return None
    numbered = re.search(r"\d\S*$|\b[A-Z]+(-[A-Z]+)+$", case.rstrip()) is not None
    known = _structure([word for word in words if word.isalpha()]) != "custom"
    if "_" in title:  # but also "Optic Nerve_mask", where a part of the name stands before the space
        return title if numbered or (title[0].isupper() and (known or len(telling) > 1)) else None
    # "Cerebellum" is a name, but "Cerebellar" and "Residual" tell more about what stands before them
    named = title[0].isupper() and known and not re.search(r"(al|ar|ic|ous)$", title)
    return title if numbered and named else None


def without_number_sign(name: str) -> str:
    """A name without "no" where that stands for "number", so that nobody reads it as "without"."""

    def shorter(found: re.Match[str]) -> str:
        whose, then = found["whose"], (found["then"] or "").lower()
        known = _structure([then]) != "custom" or _any_of(_OTHER_PARTS, [then])
        return found[0] if whose and (known or _any_of(_OTHER_FINDINGS, [then])) else whose or " "

    return _NUMBER.sub(shorter, name[:_LONGEST])


def structure_from_name(name: str) -> str:
    """Best guess of the structure behind a file or segment name; ``custom`` when unsure."""
    name = name[:_LONGEST]
    name = without_number_sign(name)
    if re.match(
        r"[\W_]*(?:(?:no(?![\W_]*\d)|not|without|w/o)(?![a-z])|non[\W_]*tumou?r)", name, re.IGNORECASE
    ):
        return "custom"  # "No tumor", but not "No. 3 tumor"
    return _structure(_words(_title(name) or name))
