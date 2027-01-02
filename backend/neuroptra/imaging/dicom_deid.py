"""De-identification of DICOM files after the Basic Application Level Confidentiality Profile
(DICOM PS3.15, annex E) with the option "Clean Descriptors".

The profile lists what must go. This implementation turns it around and lists what may stay:
an attribute survives only if it is a public, technical one. Whatever is new, private, unknown
or free text disappears. As a second line of defense, a technical attribute goes as well if it
contains part of a name or number of this patient. Compressed or not, the pixel data is copied
byte for byte.
"""

from __future__ import annotations

import hashlib
import hmac
import re
from collections.abc import Callable
from pathlib import Path

import pydicom
from pydicom.datadict import dictionary_VR, keyword_for_tag
from pydicom.dataelem import DataElement
from pydicom.dataset import Dataset, FileMetaDataset
from pydicom.sequence import Sequence
from pydicom.tag import BaseTag
from pydicom.uid import UID, ExplicitVRBigEndian, ExplicitVRLittleEndian, ImplicitVRLittleEndian

from neuroptra.imaging.classify import agent_given, as_strings
from neuroptra.imaging.dicom_tags import b_value_of, text_of
from neuroptra.imaging.naming import clean_name, is_vocabulary

IMPLEMENTATION_UID = "2.25.141766393398032847128785142528793479773"
METHOD = "NeurOptra 1.0"
PROFILE = "PS3.15 Basic Profile, descriptors cleaned"


def _words(text: str) -> frozenset[str]:
    return frozenset(text.split())


_TEXT_VRS = _words("LO SH LT ST UT UC UR AE AS PN")
_DATE_VRS = _words("DA TM DT")
_NUMBER_VRS = _words("US SS UL SL UV SV FL FD DS IS AT OF OD OL")
_WELL_KNOWN = "1.2.840.10008."

# Text that describes the machine or the measurement, never the person
_TEXT_KEPT = _words(
    """
    Manufacturer ManufacturerModelName SoftwareVersions SequenceName PulseSequenceName ConvolutionKernel
    FilterType RescaleType ReconstructionAlgorithm CodeValue LongCodeValue CodingSchemeDesignator
    CodingSchemeVersion CodeMeaning LUTLabel LUTExplanation SegmentAlgorithmName
    """
)
# Free text that is reduced to a technical vocabulary
_TEXT_CLEANED = _words(
    """
    StudyDescription SeriesDescription ProtocolName SegmentLabel SegmentDescription ContentLabel
    WindowCenterWidthExplanation
    """
)
# Attributes a file must have, but may have empty
_BLANKED = (
    "StudyDate",
    "StudyTime",
    "AccessionNumber",
    "ReferringPhysicianName",
    "PatientBirthDate",
    "PatientSex",
    "StudyID",
)
_GROUPS_KEPT = frozenset((0x0018, 0x0020, 0x0028, 0x0062, 0x2050, 0x5200, 0x7FE0))
_KEPT_ELSEWHERE = _words(
    """
    SpecificCharacterSet ImageType SOPClassUID SOPInstanceUID Modality ModalitiesInStudy ConversionType
    PresentationIntentType Manufacturer StudyDescription SeriesDescription ManufacturerModelName
    ReferencedImageSequence ReferencedSeriesSequence ReferencedInstanceSequence ReferencedSOPClassUID
    ReferencedSOPInstanceUID ReferencedFrameNumber SourceImageSequence ReferencedImageEvidenceSequence
    DerivationCodeSequence DerivationImageSequence PurposeOfReferenceCodeSequence FrameType PixelPresentation
    VolumetricProperties VolumeBasedCalculationTechnique ComplexImageComponent AcquisitionContrast
    AnatomicRegionSequence AnatomicRegionModifierSequence PrimaryAnatomicStructureSequence CodeValue
    LongCodeValue CodingSchemeDesignator CodingSchemeVersion CodeMeaning ReferencedSOPSequence
    RealWorldValueMappingSequence RealWorldValueFirstValueMapped RealWorldValueLastValueMapped
    RealWorldValueIntercept RealWorldValueSlope LUTLabel MeasurementUnitsCodeSequence Units DecayCorrection
    CountsSource SeriesType
    """
)
# Inside the groups kept, but free text, a serial number, or possibly holding drawn text
_DROPPED = _words(
    """
    DeviceSerialNumber PlateID GantryID CassetteID DetectorID ProtocolContextSequence ImageComments
    FrameComments FiducialUID ContributingEquipmentSequence RequestedSubsequentWorkitemCodeSequence
    AcquisitionComments UDISequence DeviceUID IrradiationEventUID ContrastBolusAgentSequence
    AcquisitionProtocolElementSequence PerformedProtocolCodeSequence PatientOrientationInFrameSequence
    """
)
_BINARY_KEPT = _words(
    "PixelData FloatPixelData DoubleFloatPixelData ExtendedOffsetTable ExtendedOffsetTableLengths LUTData"
)
# Without these the image cannot be read; their values are checked by every reader
_ESSENTIAL = _words("Modality PhotometricInterpretation")
_CODE = re.compile(r"[A-Z0-9_ .+*/^-]{0,16}", re.IGNORECASE)
_IDENTIFYING = _words(
    """
    PatientName PatientID OtherPatientNames OtherPatientIDs PatientBirthName PatientMotherBirthName
    AccessionNumber ReferringPhysicianName PerformingPhysicianName OperatorsName RequestingPhysician
    PhysiciansOfRecord NameOfPhysiciansReadingStudy InstitutionName MedicalRecordLocator PatientBirthDate
    """
)
# Every word of a name is looked for in every text that is kept. A real header has a few dozen words and
# up to ten values that describe the kind of the image
_MOST_NAMES, _MOST_VALUES = 1_000, 64


def replace_uid(uid: str, salt: bytes) -> str:
    """A new UID that depends only on the old one and the salt of the case."""
    if not uid or uid.startswith(_WELL_KNOWN):
        return uid
    digest = hmac.new(salt, uid.encode("ascii", "replace"), hashlib.sha256).digest()
    return f"2.25.{int.from_bytes(digest[:16], 'big')}"


def _is_kept(tag: BaseTag, keyword: str) -> bool:
    if tag.is_private or not keyword or keyword in _DROPPED:
        return False
    if tag.group == 0x0018 and tag.element < 0x9000 and dictionary_VR(tag) == "SQ":
        return False  # drugs, interventions and other events of the examination
    return tag.group in _GROUPS_KEPT or keyword in _KEPT_ELSEWHERE


def _personal_words(dataset: Dataset) -> frozenset[str]:
    """Parts of the names and numbers in a header that must not turn up in any text that is kept."""
    words: set[str] = set()
    for keyword in _IDENTIFYING:
        for value in re.split(r"[\^=,;\\\s]+", text_of(dataset, keyword).upper()):
            if len(value) >= 3 and not is_vocabulary(value):
                words.add(value)
    if len(words) > _MOST_NAMES:
        raise ValueError("more names than can be looked for")
    return frozenset(words)


def _clean_text(element: DataElement, keyword: str) -> bool:
    """Reduces a text attribute to what is safe. False if it has to go."""
    text = str(element.value or "")
    if keyword in _TEXT_CLEANED:
        element.value = clean_name(text, 64)
    elif keyword == "ContrastBolusAgent":
        # Often typed in by hand, together with a dose, a remark or a name
        given = agent_given(text)
        element.value = "" if not text.strip() else "CONTRAST AGENT" if given else "NONE"
    elif keyword == "StackID":
        return re.fullmatch(r"\d{1,4}", text) is not None
    else:
        return keyword in _TEXT_KEPT
    return True


def _clean(dataset: Dataset, uid: Callable[[str], str], personal: frozenset[str]) -> None:
    """Removes or replaces everything identifying in a data set and its nested sequences."""
    for tag in list(dataset.keys()):
        keyword = keyword_for_tag(tag)
        if not _is_kept(tag, keyword):
            del dataset[tag]
            continue
        try:
            element = dataset[tag]
            vr = element.VR
            if keyword in _TEXT_CLEANED and vr not in _TEXT_VRS:
                keep = False  # a file can give it any type, and as a code or a number it would not be cleaned
            elif vr == "SQ":
                items = element.value or []
                for item in items:
                    _clean(item, uid, personal)
                keep = not items or any(len(item) for item in items)
            elif vr == "UI":
                values = element.value
                if values is not None:
                    single = isinstance(values, str)
                    element.value = uid(str(values)) if single else [uid(str(value)) for value in values]
                keep = True
            elif vr in _TEXT_VRS:
                keep = _clean_text(element, keyword)
            elif vr == "CS":
                values = element.value if element.VM > 1 else [element.value]
                keep = all(_CODE.fullmatch(str(value or "")) for value in values)
            else:
                keep = vr in _NUMBER_VRS or keyword in _BINARY_KEPT
            if keep and vr in ("CS", *_TEXT_VRS):
                if keyword in ("ImageType", "FrameType"):
                    element.value = [
                        part
                        for part in as_strings(element.value)[:_MOST_VALUES]
                        if not any(word in part for word in personal)
                    ]
                elif keyword not in _ESSENTIAL:
                    text = str(element.value or "").upper()
                    keep = not any(word in text for word in personal)
        except Exception:  # an attribute that cannot be understood cannot be judged safe
            keep = False
        if not keep:
            del dataset[tag]


def _code(value: str, meaning: str) -> Dataset:
    item = Dataset()
    item.CodeValue = value
    item.CodingSchemeDesignator = "DCM"
    item.CodeMeaning = meaning
    return item


def _transfer_syntax(dataset: Dataset) -> UID:
    """The transfer syntax of a data set.

    A file without the header of the file format, as older scanners and some archives write them, does
    not name it. It is then the encoding in which the parser could read the file.
    """
    stated = getattr(dataset, "file_meta", None)
    if stated is not None and stated.get("TransferSyntaxUID"):
        return UID(str(stated.TransferSyntaxUID))
    implicit, little = dataset.original_encoding
    if implicit:
        return ImplicitVRLittleEndian
    return ExplicitVRBigEndian if little is False else ExplicitVRLittleEndian


def deidentify(dataset: Dataset, salt: bytes) -> Dataset:
    """Cleans a complete DICOM file in place, keeping transfer syntax and pixel bytes."""

    def uid(value: str) -> str:
        return replace_uid(value, salt)

    # The b-value of older scanners is only in a private element; move it to the standard one
    diffusion = b_value_of(dataset) if text_of(dataset, "Modality") == "MR" else None
    person = text_of(dataset, "PatientID") or text_of(dataset, "PatientName")
    _clean(dataset, uid, _personal_words(dataset))
    for keyword in _BLANKED:
        setattr(dataset, keyword, "")
    pseudonym = hmac.new(salt, person.encode("utf-8", "replace"), hashlib.sha256).hexdigest()[:10]
    dataset.PatientID = f"NP-{pseudonym}" if person else ""
    dataset.PatientName = ""
    if "FrameOfReferenceUID" in dataset:
        dataset.PositionReferenceIndicator = ""
    if diffusion is not None and "DiffusionBValue" not in dataset:
        dataset.DiffusionBValue = diffusion
    dataset.PatientIdentityRemoved = "YES"
    dataset.DeidentificationMethod = [METHOD, PROFILE]
    dataset.DeidentificationMethodCodeSequence = Sequence(
        [
            _code("113100", "Basic Application Confidentiality Profile"),
            _code("113105", "Clean Descriptors Option"),
        ]
    )
    dataset.LongitudinalTemporalInformationModified = "REMOVED"

    meta = FileMetaDataset()
    meta.FileMetaInformationVersion = b"\x00\x01"
    meta.MediaStorageSOPClassUID = UID(str(dataset.get("SOPClassUID", "")))
    meta.MediaStorageSOPInstanceUID = UID(str(dataset.get("SOPInstanceUID", "")))
    meta.TransferSyntaxUID = _transfer_syntax(dataset)
    meta.ImplementationClassUID = UID(IMPLEMENTATION_UID)
    meta.ImplementationVersionName = "NEUROPTRA_1"
    dataset.file_meta = meta
    dataset.preamble = b"\0" * 128
    return dataset


def write_deidentified(dataset: Dataset, path: Path, salt: bytes) -> None:
    """Cleans a data set and writes it as a DICOM file."""
    clean = deidentify(dataset, salt)
    pydicom.dcmwrite(path, clean, enforce_file_format=True)
