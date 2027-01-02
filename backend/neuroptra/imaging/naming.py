"""What free text (series descriptions, file names) says about an image, and what of it is safe to keep."""

from __future__ import annotations

import re
from collections.abc import Callable, Container, Iterable
from itertools import pairwise

from neuroptra.imaging.types import Sequence_

# Characters of a text that are read. Real names are far shorter, but a file can hold any length, and
# the time that a pattern needs may grow with the square of it
_LONGEST = 1000


def _any(*patterns: str) -> re.Pattern[str]:
    return re.compile("|".join(patterns))


# What else a series can be taken before or after than the injection of contrast agent
_EVENT = (
    r"(?:op|sur|proc|stent|coil|embol|clip|bypass|treat|therap|interv|resect|craniot|craniec|biops|shunt"
    r"|evd|trauma|angio|radi(?:at|o)|rt\b|xrt|chemo|gamma)"
)
_BRANDS = "multihance|dotarem|clariscan|prohance|magnevist|omniscan|vueway|elucirem"
_UNLISTED = rf"(?:km|ce|{_BRANDS})"  # names of contrast agent that are not kept
_AGENT = rf"(?:contrast|gad[a-z0-9]*|gd|{_UNLISTED})"
_INTO_A_VEIN = r"(?:(?:i[.\s_]?v\.?|intraven[a-z]*)[\s_-]+)?"  # "no IV contrast", "ohne i.v. KM"
_CONTRAST = _any(
    rf"\bpost(?!\s*(?:er|ict|{_EVENT}))\w*",
    r"\+\s?c\b|\bc\s?\+",
    r"\bgad\w*|\bgd\b|\bce\b|\bkm\b|\benhanced\b|\bcontrast\b",
    r"\bt1\s?(?:c(?!\s?sp)|ce|gd|km)\b",
    rf"\b(?:{_BRANDS}|gadavist)\b",
)
_NO_CONTRAST = _any(
    rf"\bpre(?!\s*{_EVENT})\b(?:\s*(?:contrast|gad\w*|gd|km))?",
    rf"\b(?:w\s?o|without|non|not|no|sans|ohne|kein\w?)\s*"
    rf"(?:{_INTO_A_VEIN}{_AGENT}(?: enhanced)?|enhanced)\b",
    r"\b(?:before|vor)\s(?:contrast|gad\w*|gd|km)\b",
    r"\b(?:w\s?o|without)\b|\bunenhanced\b|\bnativ?e?\b|\bnoncontrast\b",
)
# "w/wo", "with and without", "w+wo": images of both phases, or an examination that has them
_BOTH_PHASES = _any(
    r"\b(?:w|with|mit)\b[ +]*(?:(?:and|or|und|oder) )?(?:w\s?o|without|ohne)\b",
    r"\b(?:w\s?o|without|ohne)\b[ +]*(?:(?:and|or|und|oder) )?(?:w|with|mit)\b",
)
# What a computer takes out of the images of the vessels. "Head without bone" on the other hand is the usual
# name of a plain scan that was not calculated for the bone
_VESSELS = re.compile(r"\b(?:cta|mra|mrv)\b|(?<!chol)angio(?!ma)")
_TAKEN_OUT = re.compile(r"\b(?:w\s?o|without)\s(?:bones?|skull|mask|table)\b")
# "T1 C-", "T1 -C", "T1 Gd (-)", "T1 KM -" and "T1 Contrast: none". A "C-SPINE", a "CE-MRA" and "Gd- DTPA"
# are none of them, and in "T1-C" and "T1 GD - AX" the sign may stand for a minus or a blank. In "T1 GD minus
# T1", images were subtracted
_NAMED = rf"(?:c|kontrast[a-z]*|{_AGENT}(?:[\s_-](?:agent|medi(?:um|a)|material))?)"
_BEGIN, _END = r"(?:(?<![a-z0-9+])|(?<=t1))", r"(?=\s*(?:$|[)\],;]))"
_PLANE = r"(?:ax(?:ial|i)?|tra(?:ns[a-z]*)?|sag(?:ittal)?|cor(?:onal)?|[23]d)(?![a-z0-9])"
# Words before the agent that say already whether it was given. A hyphen behind it only separates then, as in
# "WITH CONTRAST- AXIAL"
_TOLD_BEFORE = "".join(
    rf"(?<!{word})"
    for word in (
        *(rf"{word}[\s_]" for word in ("with", r"with[\s_]iv", r"with[\s_]i\.v\.", "w", "w/", "mit", "post")),
        *(rf"{word}[\s_]" for word in ("nach", "after", "without", "w/o", "wo", "no", "non", "ohne", "vor")),
        *(rf"{word}[\s_]" for word in ("pre", "sans", "before")),
        "w/",
        r"\+",
    )
)
_NOT_TWO_PHASES = r"(?<![a-z])(?<!pre[\s_])(?<!nativ[\s_])(?<!native[\s_])"  # before "minus Gd"
_MINUS = re.compile(
    "|".join(
        (
            rf"{_BEGIN}{_TOLD_BEFORE}{_NAMED}(?:-(?![a-z0-9-])(?!\s*(?:sp|dtpa|dota|bopta|eob|do3a))|\s?[(\[]\s?-\s?[)\]])",
            rf"{_BEGIN}(?<!post\s){_NAMED}\s-{_END}",
            rf"{_BEGIN}{_NAMED}[\s_:=(\[-]{{0,8}}"
            rf"(?:none|nein|kein[a-z]?|neg(?:ative?)?|no{_END}|minus(?:{_END}|(?=[\s_]{_PLANE}[\s_]*$)))(?![a-z0-9])",
            rf"{_BEGIN}{_NAMED}[\s_]not[\s_](?:given|used|injected|administered)(?![a-z])",
            rf"(?:^|(?<=[\s(_]))(?<!post\s)-{_NAMED}(?![a-z0-9+])",
            rf"(?:[(\[]\s?-\s?[)\]]\s?|{_NOT_TWO_PHASES}minus[\s_]){_NAMED}(?![a-z0-9+])",
        )
    ),
    re.IGNORECASE,
)
_EITHER_SIGN = re.compile(r"\+\s?/\s?-|-\s?/\s?\+|±")  # both phases, or one of them
_UNCLEAR_SIGN = re.compile(r"(?<=t1)\s?-\s?c(?![a-z0-9+])", re.IGNORECASE)
# What an image was taken without, apart from contrast agent
_TECHNIQUE = re.compile(
    r"\b(?:w\s?o|without|non|not|no|ohne)\s(?:fs|fat(?:\s?sat\w*)?|sat\w*|spai?r|stir|dixon|mt|flow\s?comp\w*)\b"
)
_PHASE = re.compile(r"\b(?:pre|post)\b(?!\s(?:contrast|gad\w*|gd|km)\b)|\bnativ?e?\b")
# "Enhanced" is also a kind of DICOM object. Its name, and the note that programs add to a series when
# they convert it into one, say nothing about a contrast agent
_FORMAT = re.compile(
    r"(?<![a-z0-9])(?:legacy[\s_-]+converted[\s_-]+enhanced|enhanced[\s_-]+conversion"
    r"|(?<!non[\s_-])(?<!contrast[\s_-])enhanced(?=[\s_-]+(?:mr|ct)[\s_-]+image))(?![a-z0-9])",
    re.IGNORECASE,
)
_T1 = _any(r"\bt1\w*", r"mprage|\bmp\s?rage\b|\bmp2rage\b", r"bravo|spgr\b|\bvibe\b|\btfl(?:3?d)?\b")
_T2 = re.compile(r"\bt2\w*")
_FLAIR = re.compile(r"flair|\bt2f\b|\bdark\s?fluid\b")
# The vein of Galen is the name of a malformation, and a name can say that the veins were suppressed. With
# "sat" it does so only between words that are not saturated themselves: not in "FAT SAT VEINS"
_NOT_SATURATED = (
    r"(?:tof|mra|angio\w*|pca?|ax\w*|tra\w*|cor\w*|sag\w*|with|w|mit|and|und|plus|\d\w*"
    r"|neck|cow|carot\w*|mip|iso|p\d|band|pulse)"
)
_VENOUS = (
    rf"(?:(?<!\bno\s)(?<!\bsat\s)(?<!\bohne\s)(?<!\bwithout\s)|\b(?!{_NOT_SATURATED}\b)\w+\ssat\s)"
    r"(?:ven(?:o|ous|en)|veins|vein(?!\sof\b))"
    rf"(?!\s(?:suppr|sat(?:ur\w*)?(?=$|\s{_NOT_SATURATED}\b)))"
)
_FLOW = r"(?:tof|pca?|mra|phase\scontrast|(?<!chol)angio(?!ma)\w*)"
_RULES: tuple[tuple[re.Pattern[str], Sequence_], ...] = (
    # Calculated from the diffusion coefficient, but not one: bright where that is low
    (_any(r"\be{1,2}\s?adc\b", r"\bexp(?:onential)?\s?(?:adc|apparent)"), "OTHER"),
    (_any(r"\badc\w*", r"\bapparent diffusion"), "ADC"),
    (_any(r"\bcta\b", r"\bct\s?angio(?!ma)", r"\bangio\s?(?:ct|tc)\b"), "CTA"),
    (
        _any(
            r"\bdti\b", r"\btensor\b|\bhardi\b", r"\b\d+\s?dir(?:s|ections?)?\b(?! (?:ap|pa|lr|rl|is|si)\b)"
        ),
        "DTI",
    ),
    (
        _any(
            r"\bdwi\w*|\bdiff(?:usion)?\b|\btracew?\b|\bresolve\b",
            r"\bb\s?(?:[5-9]00|1000|[1-3][05]00)\b",
        ),
        "DWI",
    ),
    (_any(r"\bswi\w*|\bswan\b|\bsuscept\w*|\bven(?:o|ous)?\s?bold\b|\bqsm\b"), "SWI"),
    # "Venous" alone may be said of an angioma
    (_any(r"\bmrv\b|\bvenogra\w*", rf"\b{_FLOW}\b.*\b{_VENOUS}\b|\b{_VENOUS}\b.*\b{_FLOW}\b"), "MRV"),
    (_any(r"\bmra\b|\btof\b|\bangio(?!ma)\w*"), "MRA"),
    (
        _any(
            r"\bbold\b|\bresting\s?state\b|\btask \w+",
            r"\b[zt]\s?(?:stat|map|score)s?\d*\b|\bspmt\w*|\bactivation\w*",
        ),
        "FMRI",
    ),
)
# Names of methods. Whole examinations are called so, with their images of the anatomy
_METHODS: tuple[tuple[re.Pattern[str], Sequence_], ...] = (
    (re.compile(r"\b(?:rs|[rt])?fmri\b"), "FMRI"),
    (re.compile(r"\bdmri\b"), "DWI"),
)
_BESIDES = _any(r"\banat\w*", r"\b(?:field|b0)\s?map\w*", r"\bcalib\w*|\bshim\w*|\blocali[sz]er\b|\bscout\b")
# Abbreviations that are written together with a word: "CTAHead", "MRAneck"
_JOINED = re.compile(
    r"(?<![a-z])(cta|mra|mrv|ct)(?=head|neck|brain|skull|cow|carot|kopf|hals|angio|scan)", re.IGNORECASE
)
# A CT that is called an angiography: also "CarotidAngio", "HeadAngio", "AngioCT" and "3DCTA"
_CT_ANGIOGRAPHY = _any(
    r"(?<!chol)angio(?:\b|\d|gra|c?t|scan|head|neck|kopf|hals)",
    r"(?:\b|\dd|head|neck|kopf|hals)cta(?:\b|\d)",
)
# In "control after angiography" it is what was done before, mostly through a catheter
_OTHER_ANGIOGRAPHY = re.compile(
    r"\b(?:post|after|following|before|prior to|status|nach|vor)\s(?:cerebral\s|catheter\s|der\s)?angio\w*"
)


def _normalize(text: str) -> str:
    """The words of a text in lower case. A capital letter within a word begins another one."""
    text = _EITHER_SIGN.sub(" with without ", text[:_LONGEST])
    signed = _UNCLEAR_SIGN.sub(" ", _MINUS.sub(" noncontrast ", text))
    known = re.sub("([fd])MRI", r" \1mri ", signed)  # but these are one word
    spaced = re.sub(r"([a-z])([A-Z])", r"\1 \2", _JOINED.sub(r"\1 ", known))
    return re.sub(r"[^a-z0-9+*]+", " ", spaced.lower()).strip()


def mentions_contrast(text: str, *, vessels: bool = False) -> bool | None:
    """True or False if the text says so, None when it is silent or contradictory.

    ``vessels`` says that the images are those of an angiography, also where the text does not name one.
    """
    lowered = _TECHNIQUE.sub(" ", _normalize(text))
    if _BOTH_PHASES.search(lowered):
        return None
    if vessels or _VESSELS.search(lowered):
        lowered = _TAKEN_OUT.sub(" ", lowered)
    rest = _NO_CONTRAST.sub(" ", lowered)
    without, with_ = rest != lowered, bool(_CONTRAST.search(_FORMAT.sub(" ", rest)))
    if without == with_:
        return None
    return with_


def without_phase(text: str) -> str:
    """The words of a text but for "pre", "post" and "native", unless they name contrast agent.

    To a scanner these are the images before and after the injection. Whoever names a file can as well
    mean the time before and after a treatment.
    """
    return " ".join(_PHASE.sub(" ", _normalize(text)).split())


def names_ct_angiography(text: str) -> bool:
    """Whether a CT with this name is an angiography, and not one of an "angioma" or after an angiography."""
    lowered = _OTHER_ANGIOGRAPHY.sub(" ", _normalize(text))
    return _CT_ANGIOGRAPHY.search(lowered) is not None


def method_from_text(text: str) -> Sequence_ | None:
    """The kind of image that belongs to a method, "fMRI" or "dMRI", if the text names one.

    This is a guess for images of which nothing else tells the kind: neither the acquisition nor
    another word (see ``sequence_from_text``).
    """
    lowered = _normalize(text)
    if _BESIDES.search(lowered):
        return None
    return next((sequence for pattern, sequence in _METHODS if pattern.search(lowered)), None)


def sequence_from_text(text: str) -> Sequence_ | None:
    """The kind of image a description or file name claims to be, None when it does not tell."""
    lowered = _normalize(text)
    for pattern, sequence in _RULES:
        if pattern.search(lowered):
            return sequence
    has_t1, has_t2, has_flair = (bool(kind.search(lowered)) for kind in (_T1, _T2, _FLAIR))
    if re.search(r"\bt2\s?(?:\*|star)|\bt2s\b|\bhemo\b|\bgre\b(?!.*t[12])", lowered):
        return "OTHER"
    if has_flair and (has_t2 or not has_t1):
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
    "tof bold fmri rsfmri rfmri tfmri dmri trace tracew diffusion diff perfusion dsc dce asl rcbv rcbf fa",
    "ax axial axi tra trans",
    "transverse sag sagittal cor coronal obl oblique 2d 3d 4d iso isotropic se tse fse gre gr ge epi ep2d ir",
    "spgr fspgr bravo mprage mp2rage vibe space cube vista ciss fiesta haste stir tirm blade propeller",
    "resolve fs fatsat fat sat spir dixon water pre post postcontrast precontrast preop postop gad gado",
    "gadolinium gd gd+ contrast noncontrast non no not with without wo enhanced unenhanced native +c c+",
    "arterial before after surgery radiation radiotherapy chemotherapy",
    "venous delayed phase mag magnitude head brain skull neck spine cervical thoracic lumbar sacral sacrum",
    "orbit orbits iac pituitary sella bone soft tissue standard std sharp smooth thin thick helical volume",
    "vol recon reformat mpr mip subtraction derived map high low res resolution hr dose and mask seg",
    "segmentation label labels left right links rechts angio",
    "excision of previous removed excluded excluding excludes exclude excl minus defect burr hole",
    "plate screw implant electrode catheter shunt craniotomy",
    "chest thorax lung abdomen liver pelvis body whole kernel atten attenuation corrected correction",
    "stent stents stenting coil coils coiling embolization embolisation clip clips clipping bypass biopsy",
    "treatment therapy intervention evd trauma",
    # What a functional series, a calibration or a stored screen shows
    "resting rest state task motor sensory language visual auditory verb generation finger tapping",
    "fingertapping naming memory calibration calib asset hardi screen save report field",
    "region regions interest roi rois gtv ctv ptv hemisphere hemispheres",
)
# What masks, models and fiber tracts are called: parts of the head, and findings in it
_PARTS = (
    "hippocampus thalamus caudate putamen pallidum amygdala cortex nucleus stn gpi gpe vim cst ica mca aca",
    "pca basilar vertebral artery arteries carotid vein veins nerve tract tracts sinus sinuses clivus core",
    "necrosis necrotic enhancing nonenhancing cavity resection hematoma aneurysm meningioma glioma cyst",
    "metastasis schwannoma ventricle ventricles cerebellum brainstem vertebra vertebrae disc cord canal",
    "tumor tumour edema oedema ii iii vii viii",
    "frontal parietal temporal occipital insula insular lobe lobes gyrus gyri sulcus condyle condyles",
    "petrous mastoid sphenoid ethmoid maxillary mandible maxilla zygomatic flap sigmoid cavernous",
    "superior inferior straight",
    "anterior posterior medial lateral middle falx tentorium dura scalp skin muscle optic chiasm facial",
    "trigeminal pons midbrain medulla fossa foramen csf lesion lesions",
    # Fiber tracts, and areas that functional series show
    "corticospinal corticobulbar corticopontine pyramidal thalamocortical thalamic arcuate fasciculus",
    "fasciculi longitudinal uncinate cingulum cingulate corpus callosum fornix commissure aslant lemniscus",
    "dentatorubrothalamic cerebellar cerebral peduncle peduncles internal external capsule slf ilf ifof iffo",
    "cbt mlf drt drtt fiber fibers fibre fibres bundle bundles tractography premotor somatosensory speech",
    "sma precentral postcentral central prefrontal activation area areas",
    # Vessels and small parts
    "pica aica sca acom acomm pcom pcomm ophthalmic choroidal communicating perforator perforators",
    "lenticulostriate pericallosal callosomarginal sylvian jugular torcula vessel vessels hippocampal",
    "subthalamic accumbens vermis tonsil tonsils tectum pineal gland stalk infundibulum oculomotor trochlear",
    "abducens vestibulocochlear cochlea cochlear labyrinth glossopharyngeal vagus hypoglossal clinoid eye",
    "eyes choroid plexus aqueduct third fourth cistern cisterns meninges meningeal",
    # Findings
    "avm avms avf davf nidus fistula malformation malformations cavernoma cavernomas abscess abscesses",
    "hemorrhage hemorrhages haemorrhage haematoma infarct infarction stroke ischemia ischemic gliosis gbm",
    "glioblastoma astrocytoma oligodendroglioma ependymoma medulloblastoma craniopharyngioma adenoma",
    "macroadenoma microadenoma neurinoma epidermoid dermoid lipoma hemangioblastoma hemangioma lymphoma",
    "metastases meningiomas gliomas tumors tumours cysts cystic arachnoid colloid dural subdural epidural",
    "extradural subarachnoid intraventricular residual recurrent recurrence remnant calcification",
    "calcifications peritumoral perilesional trajectory margin eloquent",
)
_PART_WORDS = frozenset(word for line in _PARTS for word in line.split())
_SAFE_WORDS = _PART_WORDS.union(word for line in _VOCABULARY for word in line.split())
# A part is not meant if one of these stands right before it, or right behind it: "necrosis: no"
_NOT_BEFORE = frozenset(
    {"no", "not", "non", "without", "wo", "minus", "0"}
    | {"exclude", "excludes", "excluded", "excluding", "excl", "excision", "removed"}
)
_NOT_BEHIND = frozenset({"no", "not", "0", "excluded", "removed"})
# Each of these can be a minus, but not in "CN-VII"
_HYPHEN = re.compile(r"[-\u2010-\u2015\u2212]+(?![ivx]+(?![a-z]))", re.IGNORECASE)
# They join two words and say nothing when one of these was left out
_JOINING = frozenset({"of", "and"})
_BEFORE_A_WORD = frozenset({"no", "not", "non", "with", "without", "wo", "before", "after"})
# A "not" before one of these is said of the word behind it: "not in frontal lobe"
_BETWEEN = _JOINING | {"in", "at", "on", "the", "a", "near", "within", "into", "involving", "reaching"}
# Tracts, vessels and areas. Not the optic radiation and the basilar and vertebral artery: with an initial
# beside them, OR, BA and VA can be the names of people
_BESIDE_A_SIDE = r"(?:af|uf|cc|cn|m1|s1)"
_A_SIDE = r"(?:left|right|links|rechts|lh|rh|lt|rt|l|r)"
# These words can be names of people as well. Beside the other one they are not
_SAFE_PAIRS = re.compile(
    r"(?:frontal|temporal|occipital|anterior|posterior|inferior) horns?|(?:gray|grey|white) matter"
    r"|(?:left|right|motor|finger) (?:hand|foot|arm|leg)|(?:hand|foot|arm|leg) (?:motor|tapping|area|knob)"
    r"|[ms]1 (?:hand|foot|arm|leg|face)|(?:broca|wernicke)(?:'?s)? area"
    r"|(?:slf|cn|nerve) (?:i{1,3}|i?v|vi{1,3}|ix|xi{0,2})"
    rf"|{_BESIDE_A_SIDE} {_A_SIDE}|{_A_SIDE} {_BESIDE_A_SIDE}"
)
_DIRECTION = re.compile(r"sagittal|transverse", re.IGNORECASE)
_SAFE_PATTERN = re.compile(r"\d+\.\d+|\d+(?:\.\d+)?mm|b\d{1,4}|\d{1,3}dir|[zt]stat\d{0,3}|[zt]map")
_SEPARATORS = re.compile(
    r"[\s_/,;:()\[\]\\=]+|(?<![0-9])\.|\.(?![0-9])|(?<=[A-Za-z0-9])-(?=[A-Za-z0-9])|(?<=[a-z])(?=\+c\b)",
    re.IGNORECASE,
)
_SPELLINGS = (
    (_EITHER_SIGN, " with without "),
    (_MINUS, " noncontrast "),
    (
        re.compile(
            rf"(?<![a-z0-9])(no|without|w\s?/?\s?o)[\s_-]+{_INTO_A_VEIN}{_UNLISTED}(?![a-z0-9+-])", re.I
        ),
        r"\1 contrast",
    ),
    (  # unless it says "mit und ohne KM" or the like, because nothing would be left of the first half
        re.compile(
            r"^(?!.*(?<![a-z])(?:mit|avec)(?![a-z]))(.*?)(?<![a-z])(?:ohne|sans|kein[a-z]?)[\s_-]+"
            rf"{_INTO_A_VEIN}{_AGENT}(?![a-z0-9+-])",
            re.IGNORECASE | re.DOTALL,
        ),
        r"\1 noncontrast ",
    ),
    # "W_WO", both phases: without the single letter, which is dropped, it would say the opposite
    (
        re.compile(r"(?<![a-z0-9])w[\s/_+&-]{0,4}(?:and[\s_-])?(?=w[\s/_]?o(?![a-z0-9]))", re.IGNORECASE),
        "with ",
    ),
    (
        re.compile(r"(?<![a-z0-9])w[\s/_]?o[\s/_+&-]{1,4}(?:and[\s_-])?w/?(?![a-z0-9])", re.IGNORECASE),
        "without with ",
    ),
    (re.compile(r"(?<![a-z0-9])w(?:\s*/\s*|[\s_]|\.\s?)o(?![a-z0-9])", re.IGNORECASE), "without"),
    (re.compile(r"\bw\s*/(?=\s*\w)", re.IGNORECASE), "with "),
    (re.compile(r"\b(pre|post)[\s_-]*(op)(?:erative)?(?=\b|_)", re.IGNORECASE), r"\1\2"),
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


# What is said about a file and not about its structure: "ICA_L_seg", "Tumor_v2_L", "1_Tumor_L"
_OF_THE_FILE = re.compile(
    r"masks?|seg|segmentation|labels?|rois?|final|copy|new|old|manual|auto|edited|corrected|smooth(?:ed)?|v?\d+"
    r"|mri|mrt|nii|nifti|dicom",
    re.IGNORECASE,
)
_LEVEL = re.compile(r"(?<![a-z0-9-])l-[1-6](?!\d)", re.IGNORECASE)
# What the spine has. A metastasis and the dura are in the head as well, so beside them "L 4" tells nothing
_OF_THE_SPINE = re.compile(
    r"vertebra|spin(?:e|al)|lumbar|lumbal|sacr|dis[ck]|nerve|roots?$|cauda|cord|conus|myel|canal|intradural"
    r"|extradural|epidural|dura|metasta|pedic|screw|facet|lamina|ligament|herniat|fractur|filum|meningiom"
    r"|schwannom|neurinom|neurofibrom|ependymom|implant|cage|rods?$",
    re.IGNORECASE,
)


_LETTERS = {"l": "left", "lt": "left", "lh": "left", "r": "right", "rt": "right", "rh": "right"}
# The way in which something was moved, and not the side where it lies
_SHIFT = re.compile(
    r"(?:left|right)[\s_-]+(?:midline[\s_-]+)?shift|shift[\s_-]+(?:to[\s_-]+)?(?:the[\s_-]+)?(?:left|right)",
    re.IGNORECASE,
)
_WHOLE = {"left": "left", "links": "left", "right": "right", "rechts": "right"}
_BOTH = re.compile(r"(?<![a-z])([lr]|[lr][ht])[\s_]+and[\s_]+([lr]|[lr][ht])(?![a-z])", re.IGNORECASE)
# What can stand beside the side in the name of an activation map, as in "Finger tapping R vs rest". The parts
# of the body only where something else tells that it is one: "HAND R" can be a person
_OF_A_TASK = re.compile(r"vs|versus|minus|gt|rest|task|[zt]stat\d{0,3}|[zt]map", re.IGNORECASE)
_THAT_MOVES = re.compile(
    r"hands?|foot|feet|arms?|legs?|fingers?|thumbs?|toes?|wrists?|elbows?|ankles?|knees?|tongue|lips?|mouth|jaw|face",
    re.IGNORECASE,
)
_SHOWS_A_TASK = re.compile(
    r"(?<![a-z])(?:(?:rs|rt|[rt])?f-?mri|bold|ep2d|epi(?![a-z])|motor|sensor[iy]|somato|activation|task|tapping"
    r"|clench|vs(?![a-z])|versus|rest(?![a-z])|[zt][\s_-]?(?:stat|map)|spm)",
    re.IGNORECASE,
)
# "R=2", "GRAPPA R 2", "R/O", which means "rule out", and "rt-fMRI", in real time
_NO_SIDE = re.compile(
    r"(?<![a-z0-9])(?:[lr]\s*=\s*\d+|r\s?/\s?o(?![a-z0-9])|rt(?=-f-?mri)"
    r"|(?:grappa|sense|ipat|asset|arc|caipi[a-z]*)[\s_]+r[\s_]?\d)",
    re.IGNORECASE,
)
# Contrast agent, with or without: "+C", "FS+C", "Gd+", "C-"
_AGENT = re.compile(r"(?:\+ ?(?:c|gd)|(?<![a-z0-9])(?:(?:c|gd)\+|c-))(?![a-z0-9+])", re.IGNORECASE)
_SIGNS = re.compile(r"[+&<>|~*]")  # "R + L"
# Behind them "RT" is a treatment and not the right side
_BEFORE_RADIOTHERAPY = frozenset({"pre", "post", "before", "after", "prior", "during", "vor", "nach"})


def sides_in(name: str, beside: Callable[[str], bool], *, strict: bool = False) -> list[str]:
    """The side that the name of a structure tells, as it is written there: "left", "rechts", "L", "rt".

    Beside a word that is not known a letter can be the initial of a person. ``beside`` tells which ones are,
    apart from the technical terms. In "spinal tumor L 5" it is a level, and the "L spine" is the lumbar one.
    There are two sides if the name tells both: "Tumor R and L", "Hand R > hand L".

    With ``strict``, as for a series, it is never one of two: where a letter that can be an initial would be
    the other side, the letters tell nothing. A mask is of one side, and "Smith_L_tumor_R" tells it.
    """
    name = _AGENT.sub(" contrast ", name[:_LONGEST])
    for pattern in (_SHIFT, _NO_SIDE, _SIGNS):
        name = pattern.sub(" ", name)
    name = re.sub(r"([a-z]{2})([A-Z])", r"\1 \2", name)  # "TumorLeft", but not "rTumor"
    words = [word for part in _SEPARATORS.split(name) if (word := part.strip("-."))]
    numbered = [i for i, pair in enumerate(pairwise(words)) if re.fullmatch("[Ll] [1-6]", " ".join(pair))]
    behind = [word for i in numbered for word in words[i + 2 :]]
    more = any(word.isdigit() or not _OF_THE_FILE.fullmatch(word) for word in behind)  # "L 4-5", "L 2 tumor"
    level = _LEVEL.search(name) or more or (numbered and any(map(_OF_THE_SPINE.match, words)))
    inner = [word for word in words if not _OF_THE_FILE.fullmatch(word)]
    found = re.findall(r"(?<![a-z])(?:left|right|links|rechts)(?![a-z])", name.lower())
    written_out = bool(found)
    found += re.findall(r"(?<![a-z])hemi-([lr])(?![a-z])", name, re.IGNORECASE)  # the BIDS way
    unsure: set[str] = set()

    def is_known(part: list[str], index: int) -> bool:
        pairs = [" ".join(part[i : i + 2]).lower() for i in (index - 1, index) if i >= 0]
        # "mask_L_v2" and "ROI_1_R", but "L_2_mask" can be a vertebra
        file = not level and not numbered and _OF_THE_FILE.fullmatch(part[index])
        known = file or is_vocabulary(part[index]) or any(map(_SAFE_PAIRS.fullmatch, pairs))
        return bool(known) or beside(part[index])

    for part in () if found and not strict else (words, [] if level else inner):  # "Tumor_left_RT"
        for i, word in enumerate(part):
            near = [j for j in (i - 1, i + 1) if 0 <= j < len(part)]
            spine = i + 1 < len(part) and part[i + 1].lower() == "spine"
            treated = word.lower() == "rt" and i and part[i - 1].lower() in _BEFORE_RADIOTHERAPY
            treated |= written_out and word.lower() == "rt"
            # FreeSurfer writes "lh.precuneus". Few people write initials in small letters
            of_freesurfer = word in ("lh", "rh") and not strict
            if word.lower() not in _LETTERS or not (near or of_freesurfer) or spine or treated:
                continue
            if of_freesurfer or all(is_known(part, j) for j in near):
                found.append(word)
            else:
                unsure.add(_LETTERS[word.lower()])
    if found and (both := _BOTH.search(name)):  # "Tumor L and R Miller" is not only the left one
        found += both.groups()
    sides: dict[str, str] = {}
    for word in found:
        sides.setdefault((_WHOLE | _LETTERS)[word.lower()], word)
    return [] if strict and unsure - set(sides) else list(sides.values())


def _spelled(text: str) -> str:
    """A text with one spelling for what can be written in many ways."""
    text = _JOINED.sub(r"\1 ", _FORMAT.sub(" ", text[:_LONGEST]))
    for pattern, spelling in _SPELLINGS:
        text = pattern.sub(spelling, text)
    return text


def _read(text: str) -> tuple[list[str], list[bool]]:
    """The words of a text, and for each one whether it is known."""
    words = [word.strip("-.") for word in _SEPARATORS.split(text)]
    words = [part for word in words for part in _parts(word)]
    plain = [word.lower() for word in words]
    told = [word in _SAFE_WORDS for word in plain]
    for index, pair in enumerate(pairwise(plain)):
        if _SAFE_PAIRS.fullmatch(" ".join(pair)):
            told[index] = told[index + 1] = True
    return words, told


def clean_description(text: str) -> str:
    """Keeps only technical vocabulary, so that no name, number or remark slips through."""
    words, told = _read(_spelled(text))
    plain = [word.lower() for word in words]
    for index, word in enumerate(plain):
        if word in ("no", "not", "before", "after"):
            then = [
                known
                for known, other in zip(told[index + 1 :], plain[index + 1 :], strict=True)
                if other not in _BETWEEN
            ]
            # They belong to a word that may not be shown. But "no IV contrast" must not become "contrast",
            # and a "no" at the end belongs to what is before it
            told[index] = (any(then) if then else True) if word == "no" else any(then[:1])
    if not any(known and word not in _JOINING for word, known in zip(plain, told, strict=True)):
        return ""
    kept = [
        word
        for word, known in zip(words, told, strict=True)
        if known or _SAFE_PATTERN.fullmatch(word.lower())
    ]
    while kept[-1].lower() in _JOINING:
        kept.pop()
    while kept[0].lower() in _JOINING:
        kept.pop(0)
    return " ".join(kept)


def clean_name(text: str, most: int = _LONGEST, *, activation: bool = False) -> str:
    """Like ``clean_description``, but a side that is only a letter stays: "Motor_hand_L", "Motor hand, L".

    Of a name with more than ``most`` characters the last words go that are no side. In the name of an
    ``activation`` map "Foot_L" is a part of the body, and not a person.
    """
    moves = activation or _SHOWS_A_TASK.search(text)
    words = _OF_A_TASK.pattern + (f"|{_THAT_MOVES.pattern}" if moves else "")
    sides = sides_in(text, lambda word: re.fullmatch(words, word, re.IGNORECASE) is not None, strict=True)
    shown = with_sides_only(clean_description(text), sides)
    sides = [side for side in sides if side.lower() not in shown.lower().split()]
    end = f", {' and '.join(sides)}" if shown and sides else ""
    return _shortened(shown, most - len(end)) + end


def with_sides_only(shown: str, sides: Iterable[str]) -> str:
    """A description whose letters, as in "AF L", tell just these sides. Otherwise one of them may be an
    initial, as in "Kern L AF R", and it comes back without any."""
    words = shown.lower().split()
    there = {_LETTERS[word] for word in words if word in _LETTERS}
    told = {(_WHOLE | _LETTERS)[side.lower()] for side in sides}
    if there == told - {_WHOLE[word] for word in words if word in _WHOLE}:
        return shown
    return " ".join(word for word in shown.split() if word.lower() not in _LETTERS)


def _shortened(shown: str, most: int) -> str:
    """Leaves out the last words, but no side, and nothing that belongs together like "without contrast"."""
    words = shown.split()
    while len(" ".join(words)) > most:
        bound = {at for i, word in enumerate(words) if word.lower() in _BEFORE_A_WORD for at in (i, i + 1)}
        loose = [i for i, word in enumerate(words) if i not in bound and word.lower() not in _WHOLE]
        del words[loose[-1] if loose else -1]
    while words and words[-1].lower() in _JOINING:
        words.pop()
    return " ".join(words)


def numbered(name: str, taken: Container[str]) -> str:
    """The name, with the next free number behind it if it is taken: "Tumor 2", "Label 1 (2)"."""
    form = "{} ({})" if re.search(r"(?:\d|\b[Ll])$", name) else "{} {}"  # "Tumor, L 2" would name a vertebra
    number, free = 1, name
    while free in taken:
        number += 1
        free = form.format(name, number)
    return free


def parts_in(text: str, label: str, beside: Callable[[str], bool]) -> list[str]:
    """The words of a name that say more than its label which part of the head or which finding it is.

    There are none if one of them may not be meant: "no enhancing core", "GTV-necrosis", "tumor except
    necrosis". So no word that is not known must stand beside them. ``beside`` tells which ones are, apart
    from the technical terms.
    """
    text = re.sub(r"contrast[\s_-]+(?=enhanc)", "", _spelled(text), flags=re.IGNORECASE)
    read = [pair for pair in zip(*_read(_HYPHEN.sub(" minus ", text)), strict=True) if pair[0].strip("+&")]
    plain = [word.lower() for word, _ in read]

    def is_known(index: int, others: str) -> bool:
        word = plain[index]
        file = _OF_THE_FILE.fullmatch(word) or _SAFE_PATTERN.fullmatch(word)
        return bool(read[index][1] or file or word in _LETTERS or re.fullmatch(others, word) or beside(word))

    found = []
    for index, (word, _) in enumerate(read):
        before = [i for i in range(index) if plain[i] not in _JOINING][-1:]
        rest = range(index + 1, len(read))
        behind = [i for i in rest if plain[i] not in _JOINING and plain[i] != "minus"][:1]
        sinus = _DIRECTION.fullmatch(word) and any(plain[i].startswith("sinus") for i in behind)
        said = any(term.startswith(plain[index][:4]) for term in label.lower().split())
        if said or not (plain[index] in _PART_WORDS or sinus):  # without "sinus" a slice lies that way
            continue
        if any(plain[i] in _NOT_BEFORE or not is_known(i, "") for i in before):
            return []
        if any(plain[i] in _NOT_BEHIND or not is_known(i, "[a-h]") for i in behind):  # "lesion B"
            return []
        if not behind and "minus" in plain[index + 1 :]:  # "necrosis (-)"
            return []
        found.append(word)
    return found


def _parts(word: str) -> list[str]:
    """A word, or those that were written together with capital letters: "CarotidAngio".

    Not the marks of a scanner that say the same twice, "faFA" and "isoISO".
    """
    parts = re.sub(r"([a-z])([A-Z])", r"\1 \2", word).split()
    different = {part.lower() for part in parts}
    return parts if len(different) == len(parts) and different <= _SAFE_WORDS else [word]
