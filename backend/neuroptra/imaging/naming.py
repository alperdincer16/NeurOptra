"""What free text (series descriptions, file names) says about an image, and what of it is safe to keep."""

from __future__ import annotations

import re

from neuroptra.imaging.types import Sequence_


def _any(*patterns: str) -> re.Pattern[str]:
    return re.compile("|".join(patterns))


_CONTRAST = _any(
    r"\bpost(?!\s*(?:op|sur|er|ict|proc))\w*",
    r"\+\s?c\b|\bc\s?\+",
    r"\bgad\w*|\bgd\b|\bce\b|\bkm\b|\benhanced\b|\bcontrast\b",
    r"\bt1\s?(?:c|ce|gd|km)\b",
    r"\b(?:multihance|dotarem|gadavist|clariscan|prohance)\b",
)
_NO_CONTRAST = _any(
    r"\bpre(?!\s*(?:op|sur))\b(?:\s*(?:contrast|gad\w*|gd|km))?",
    r"\b(?:w\s?o|without|non|no|sans|ohne)\s*(?:contrast|gad\w*|gd|km)\b",
    r"\bw\s?o\b|\bwithout\b|\bunenhanced\b|\bnativ?e?\b|\bnoncontrast\b",
)
_T1 = _any(
    r"\bt1\w*", r"\w*mprage\w*|\bmp\s?rage\b|\bmp2rage\b", r"\w*bravo\w*|\w*spgr\b|\bvibe\b|\btfl(?:3?d)?\b"
)
_T2 = re.compile(r"\bt2\w*")
_RULES: tuple[tuple[re.Pattern[str], Sequence_], ...] = (
    # Calculated from the diffusion coefficient, but not one: bright where that is low
    (_any(r"\be{1,2}\s?adc\b", r"\bexp(?:onential)?\s?(?:adc|apparent)"), "OTHER"),
    (_any(r"\badc\w*", r"\bapparent diffusion"), "ADC"),
    (_any(r"\bcta\b", r"\bct\s?angio"), "CTA"),
    (_any(r"\bdti\b", r"\btensor\b", r"\b\d+\s?dir(?:s|ections?)?\b(?! (?:ap|pa|lr|rl|is|si)\b)"), "DTI"),
    (
        _any(
            r"\bdwi\w*|\bdiff(?:usion)?\b|\btracew?\b|\bresolve\b",
            r"\bb\s?(?:[5-9]00|1000|[1-3][05]00)\b",
        ),
        "DWI",
    ),
    (_any(r"\bswi\w*|\bswan\b|\bsuscept\w*|\bvenobold\b|\bqsm\b"), "SWI"),
    (_any(r"\bmrv\b|\bvenogra\w*"), "MRV"),
    (_any(r"\bmra\b|\btof\b|\bangio\w*"), "MRA"),
    (
        _any(
            r"\bfmri\b|\bbold\b|\bresting\s?state\b|\btask \w+",
            r"\b[zt]\s?(?:stat|map|score)s?\d*\b|\bspmt\w*|\bactivation\w*",
        ),
        "FMRI",
    ),
)


def _normalize(text: str) -> str:
    spaced = re.sub(r"([a-z])([A-Z])", r"\1 \2", text)
    return re.sub(r"[^a-z0-9+*]+", " ", spaced.lower()).strip()


def mentions_contrast(text: str) -> bool | None:
    """True or False if the text says so, None when it is silent or contradictory."""
    lowered = _normalize(text)
    if re.search(r"\bw (?:and )?w\s?o\b|\bw\s?o (?:and )?w\b", lowered):  # "w/wo": both phases
        return None
    rest = _NO_CONTRAST.sub(" ", lowered)
    without, with_ = rest != lowered, bool(_CONTRAST.search(rest))
    if without == with_:
        return None
    return with_


def sequence_from_text(text: str) -> Sequence_ | None:
    """The kind of image a description or file name claims to be, None when it does not tell."""
    lowered = _normalize(text)
    for pattern, sequence in _RULES:
        if pattern.search(lowered):
            return sequence
    has_t1, has_t2 = bool(_T1.search(lowered)), bool(_T2.search(lowered))
    if re.search(r"\bt2\s?(?:\*|star)|\bt2s\b|\bhemo\b|\bgre\b(?!.*t[12])", lowered):
        return "OTHER"
    if re.search(r"flair|\bt2f\b|\bdark\s?fluid\b", lowered) and (has_t2 or not has_t1):
        return "FLAIR"
    if has_t1 and not has_t2:
        return "T1C" if mentions_contrast(text) else "T1"
    if re.search(r"\bpd\w?\b|\bproton\b", lowered) and not has_t2:
        return "PD"
    if has_t2 or re.search(r"\bciss\b|\bfiesta\b|\bhaste\b|\bstir\b|\btirm\b", lowered):
        return "T2"
    if re.search(r"\bct\b|\bncct\b|\bhct\b", lowered):
        return "CT"
    return None


# Words that describe an acquisition and cannot identify anybody. Negations must be in the list:
# dropping one would turn the meaning around.
_VOCABULARY = (
    "t1 t1w t1n t2 t2w t2f t1c t1c+ t1ce t1gd t2* t2star t2fs pd pdw flair dwi adc swi swan dti mra mrv ct",
    "cta ncct",
    "tof bold fmri trace tracew diffusion diff perfusion dsc dce asl rcbv rcbf fa ax axial axi tra trans",
    "transverse sag sagittal cor coronal obl oblique 2d 3d 4d iso isotropic se tse fse gre gr ge epi ep2d ir",
    "spgr fspgr bravo mprage mp2rage vibe space cube vista ciss fiesta haste stir tirm blade propeller",
    "resolve fs fatsat fat sat spir dixon water pre post postcontrast precontrast preop postop gad gado",
    "gadolinium gd contrast noncontrast non no with without wo enhanced unenhanced native +c c+ arterial",
    "venous delayed phase mag magnitude head brain skull neck spine cervical thoracic lumbar sacral sacrum",
    "orbit orbits iac pituitary sella bone soft tissue standard std sharp smooth thin thick helical volume",
    "vol recon reformat mpr mip subtraction derived map high low res resolution hr dose and mask seg",
    "segmentation label labels left right hippocampus thalamus caudate putamen pallidum amygdala cortex",
    "nucleus stn gpi gpe vim cst ica mca aca pca basilar vertebral artery arteries vein veins nerve tract",
    "tracts sinus clivus core necrosis necrotic enhancing nonenhancing cavity resection hematoma aneurysm",
    "meningioma glioma excision of previous removed defect cyst burr hole",
    "metastasis schwannoma plate screw implant electrode catheter shunt craniotomy ventricle ventricles",
    "cerebellum brainstem vertebra disc cord canal tumor tumour edema oedema angio carotid",
    "chest thorax lung abdomen liver pelvis body whole kernel atten attenuation corrected correction",
)
_SAFE_WORDS = frozenset(word for line in _VOCABULARY for word in line.split())
_SAFE_PATTERN = re.compile(r"\d+\.\d+|\d+(?:\.\d+)?mm|b\d{1,4}|\d{1,3}dir|[zt]stat\d{0,3}|[zt]map")
_SEPARATORS = re.compile(
    r"[\s_/,;:()\[\]\\=]+|(?<![0-9])\.|\.(?![0-9])|(?<=[A-Za-z0-9])-(?=[A-Za-z0-9])|(?<=[a-z])(?=\+c\b)",
    re.IGNORECASE,
)
_SPELLINGS = (
    (re.compile(r"\bw\s*/\s*o\b", re.IGNORECASE), "without"),
    (re.compile(r"\bw\s*/(?=\s*\w)", re.IGNORECASE), "with "),
    (re.compile(r"\b(pre|post)[\s_-]*op(?:erative)?(?=\b|_)", re.IGNORECASE), r"\1op"),
)


# Codes for the part of the body (DICOM PS3.16, annex L), and what German scanners write instead
_BODY_PART = re.compile(
    r"""
    HEAD | SKULL | BRAIN | CEREBELLUM | CIRCLEOFWILLIS | FACE | ORBIT | EYE | EAR | IAC | SINUS | NOSE
    | JAW | MAXILLA | MOUTH | TONGUE | TMJ | ZYGOMA | PAROTID | HEADNECK | NECK | THYROID | LARYNX
    | PHARYNX | CAROTID | (C|CT|T|TL|L|LS|S|WHOLE)?SPINE | SACRUM | COCCYX | CHEST | THORAX | LUNG | HEART
    | AORTA | MEDIASTINUM | BREAST | AXILLA | STERNUM | RIB | CLAVICLE | SCAPULA | ESOPHAGUS | TRACHEA
    | BRONCHUS | NECKCHEST(ABDOMEN|ABDPELV)? | CHESTABDOMEN | CHESTABDPELVIS | ABDOMEN(PELVIS)? | LIVER
    | SPLEEN | PANCREAS | GALLBLADDER | KIDNEY | ADRENAL | STOMACH | DUODENUM | COLON | RECTUM | PELVIS
    | BLADDER | PROSTATE | UTERUS | OVARY | CERVIX | TESTIS | SCROTUM | HIP | FEMUR | THIGH | KNEE
    | PATELLA | CALF | LEG | TIBIA | ANKLE | FOOT | TOE | CALCANEUS | SHOULDER | HUMERUS | ARM | ELBOW
    | FOREARM | WRIST | HAND | FINGER | THUMB | EXTREMITY | WHOLEBODY
    | KOPF | SCH(Ä|AE)DEL | HALS | [HBL]WS | WIRBELS(Ä|AE)ULE | BECKEN
    """,
    re.VERBOSE,
)


def body_part(text: str) -> str:
    """The part of the body that a header names, if it is one of the usual codes or words."""
    words = re.split(r"[\s_-]+", text.strip().upper())
    return " ".join(words) if _BODY_PART.fullmatch("".join(words)) else clean_description(text)


def is_vocabulary(word: str) -> bool:
    """Whether a word is one of the technical terms that are kept."""
    return word.lower() in _SAFE_WORDS


def clean_description(text: str) -> str:
    """Keeps only technical vocabulary, so that no name, number or remark slips through."""
    for pattern, spelling in _SPELLINGS:
        text = pattern.sub(spelling, text)
    kept = []
    for word in _SEPARATORS.split(text):
        plain = word.strip("-.").lower()
        if plain in _SAFE_WORDS or _SAFE_PATTERN.fullmatch(plain):
            kept.append(word.strip("-."))
    return " ".join(kept) if any(word.lower() in _SAFE_WORDS for word in kept) else ""
