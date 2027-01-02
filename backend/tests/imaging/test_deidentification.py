"""No identifier may survive anywhere in the bytes of a cleaned file, and no pixel may change."""

from __future__ import annotations

import gzip
import json
import time
import warnings
from pathlib import Path

import nibabel as nib
import numpy as np
import pydicom
import pytest
from dicom_factory import Series, enhanced, markers
from imaging_helpers import errors, ingest, only
from pydicom.datadict import DicomDictionary
from pydicom.dataelem import DataElement
from pydicom.dataset import Dataset
from pydicom.sequence import Sequence

from neuroptra.imaging.dicom_deid import _TEXT_KEPT, replace_uid
from neuroptra.imaging.dicom_headers import without_conversion_note
from neuroptra.imaging.naming import clean_description

WORD = "ZQXJOHN"
UID = "1.9.57.4.3.1957.403.7777"
TEXT = {"LO", "SH", "LT", "ST", "UT", "UC", "PN", "AE", "UR"}
# Without these the test images could not be read
SKIPPED = {
    "Modality",
    "PhotometricInterpretation",
    "ImageType",
    "NumberOfFrames",
    "PerFrameFunctionalGroupsSequence",
    "SharedFunctionalGroupsSequence",
    "PixelPresentation",
    "AnatomicalOrientationType",
    "SpecificCharacterSet",
}


def plant(ds: Dataset, word: str, codes: bool, depth: int = 0) -> int:
    """Fills every attribute of the DICOM dictionary that the data set does not have yet."""
    count = 0
    for tag, (vr, _, _, _, keyword) in DicomDictionary.items():
        group = tag >> 16
        if not keyword or tag in ds or keyword in SKIPPED or group in (0, 2, 4, 0x7FE0, 0xFFFE):
            continue
        value: object
        if vr in TEXT:
            if not codes and keyword in _TEXT_KEPT:
                continue
            value = word
        elif vr == "CS" and codes:
            value = word
        elif vr == "AS":
            value = "066Y"
        elif vr in ("DA", "TM", "DT"):
            value = {"DA": "19570403", "TM": "131415", "DT": "19570403131415"}[vr]
        elif vr == "UI":
            value = UID
        elif vr in ("OB", "UN", "OW"):
            value = (word + "\0").encode()
        elif vr == "SQ" and depth < 2:
            item = Dataset()
            item.PatientName, item.PatientID, item.CodeMeaning = word, word, "Head"
            if depth == 0 and keyword in ("ReferencedImageSequence", "AnatomicRegionSequence"):
                plant(item, word, codes, depth + 1)
            value = Sequence([item])
        else:
            continue
        try:
            ds.add_new(tag, vr, value)
            count += 1
        except (ValueError, TypeError):
            continue
    ds.private_block(0x0019, "SIEMENS MR HEADER", create=True).add_new(0x08, "LO", word)
    ds.private_block(0x0029, "ACME " + word, create=True).add_new(0x10, "OB", (word * 3).encode() + b"\0")
    return count


def planted(folder: Path, codes: bool) -> list[Path]:
    counts = []

    def change(_: int, ds: Dataset) -> Dataset:
        del ds.PatientName, ds.PatientID
        counts.append(plant(ds, WORD, codes))
        ds.PatientName = f"Doe^{WORD}"
        ds.SeriesDescription = f"AX T1 POST {WORD}"
        ds.BurnedInAnnotation = "NO"
        ds.preamble = (WORD + " " * 128).encode()[:128]
        ds.file_meta.SourceApplicationEntityTitle = WORD
        ds.add_new(0xFFFCFFFC, "OB", (WORD + "\0").encode())
        return ds

    files = Series(folder, offsets=np.arange(-6, 6, 3.0), prefix=WORD).write(change)
    assert min(counts) > 1500
    assert all(WORD.encode() in path.read_bytes() for path in files)
    return files


@pytest.mark.parametrize("codes", [True, False])
def test_nothing_planted_survives_in_the_file_bytes(tmp_path: Path, codes: bool) -> None:
    """Once with the name in every text and code attribute, once only where free text is expected."""
    files = planted(tmp_path / "in", codes)
    before = [pydicom.dcmread(path) for path in files]
    originals = {str(ds.ImagePositionPatient): ds.PixelData for ds in before}
    uids = {str(getattr(before[0], name)) for name in ("SeriesInstanceUID", "StudyInstanceUID")}
    volume = only(ingest(files, tmp_path / "work"))
    needles = [WORD.encode(), b"19570403", b"131415", b"Doe", b"066Y", b"ACME", UID[:10].encode()]
    needles += [uid.encode() for uid in uids]
    assert len(volume.source_files) == len(files)
    for path in volume.source_files:
        raw = path.read_bytes()
        assert [needle for needle in needles if needle in raw] == []
        assert WORD not in path.name
        clean = pydicom.dcmread(path)
        assert clean.PixelData == originals[str(clean.ImagePositionPatient)]
        assert clean.PatientIdentityRemoved == "YES"
        assert clean.DeidentificationMethodCodeSequence[0].CodeValue == "113100"
        assert not any(element.tag.is_private for element in clean.iterall())
        assert clean.PatientName == "" and clean.PatientBirthDate == "" and clean.StudyDate == ""
    shown = json.dumps(volume.metadata) + volume.description + str(volume.warnings)
    assert WORD not in shown and "Doe" not in shown
    assert volume.description == "AX T1 POST"
    # The copy can be imported again and gives the same volume
    again = only(ingest(volume.source_files, tmp_path / "again"))
    assert np.array_equal(again.data, volume.data)
    np.testing.assert_allclose(again.affine, volume.affine)


def test_words_of_a_name_are_found_in_technical_text_too(tmp_path: Path) -> None:
    header = {
        "PatientName": "Mustermann^Erika",
        "Manufacturer": "ACME",
        "ManufacturerModelName": "Scanner of Mustermann",
        "SoftwareVersions": "syngo MR B17",
        "OperatorsName": "Tech^Tina",
        "ConvolutionKernel": "TINA",
    }
    volume = only(ingest(Series(tmp_path / "in", header=header).write(), tmp_path / "work"))
    raw = volume.source_files[0].read_bytes()
    assert not any(word in raw.upper() for word in (b"MUSTERMANN", b"ERIKA", b"TINA"))
    assert b"syngo MR B17" in raw
    assert volume.metadata["manufacturer"] == "ACME"
    assert "model" not in volume.metadata


@pytest.mark.parametrize(
    ("kind", "text"), [("LO", "T1 MILLER L"), ("CS", "T1 MILLER L"), ("IS", "12345678"), ("DS", "1965.0312")]
)
def test_a_description_is_cleaned_whatever_kind_of_value_it_claims_to_be(
    tmp_path: Path, kind: str, text: str
) -> None:
    def change(_: int, ds: Dataset) -> Dataset:
        ds[0x0008103E] = DataElement(0x0008103E, kind, text)
        return ds

    volume = only(ingest(Series(tmp_path / "in").write(change), tmp_path / "work"))
    stored = pydicom.dcmread(volume.source_files[0]).get("SeriesDescription", "")
    assert (volume.description, stored) == (("T1", "T1") if kind == "LO" else ("", ""))


def test_a_header_with_countless_names_is_refused_at_once(tmp_path: Path) -> None:
    """Every word of a name is looked for in every text. Such a header is damaged or made to cost time."""
    words = " ".join(f"NAME{number}" for number in range(6_000))
    kinds = ["DERIVED", "SECONDARY", *(f"KIND{number}" for number in range(6_000))]
    files = Series(tmp_path / "in", header={"PatientName": words, "ImageType": kinds}).write()
    start = time.process_time()
    with warnings.catch_warnings():
        warnings.simplefilter("ignore")
        result = ingest(files, tmp_path / "work")
    assert time.process_time() - start < 5.0
    assert not result.volumes
    assert {reason for _, reason in result.rejected} == {
        "The DICOM header is damaged or incomplete, so personal data could not be removed from it."
    }


def test_the_note_of_a_converter_after_many_blanks_costs_no_time() -> None:
    dataset = Dataset()
    with warnings.catch_warnings():
        warnings.simplefilter("ignore")
        dataset.SeriesDescription = "T1 MPRAGE" + " " * 200_000 + "(enhanced conversion)"
        start = time.process_time()
        without_conversion_note(dataset)
        assert time.process_time() - start < 2.0
    assert clean_description(dataset.SeriesDescription) == "T1 MPRAGE"


def test_multiframe_objects_are_cleaned_too(tmp_path: Path) -> None:
    series = Series(tmp_path / "in", header={"PatientName": WORD, "InstitutionName": WORD})
    volume = only(ingest([enhanced(series, tmp_path / f"{WORD}.dcm")], tmp_path / "work"))
    assert WORD.encode() not in volume.source_files[0].read_bytes()
    assert errors(only(ingest(volume.source_files, tmp_path / "again")), markers).max() <= 1


def test_uids_are_consistent_within_a_case_and_different_between_cases(tmp_path: Path) -> None:
    files = Series(tmp_path / "in").write()
    first = only(ingest(files, tmp_path / "a", uid_salt=b"one"))
    second = only(ingest(files, tmp_path / "b", uid_salt=b"one"))
    other = only(ingest(files, tmp_path / "c", uid_salt=b"two"))
    assert first.series_uid == second.series_uid != other.series_uid
    assert first.frame_of_reference_uid == second.frame_of_reference_uid != other.frame_of_reference_uid
    assert first.series_uid is not None and len(first.series_uid) <= 64
    names = [pydicom.dcmread(path).SOPInstanceUID for path in first.source_files]
    assert len(set(names)) == len(files)
    assert replace_uid("1.2.840.10008.1.2.1", b"x") == "1.2.840.10008.1.2.1"  # standard UIDs stay


@pytest.mark.parametrize(
    ("part", "kept", "face"),
    [
        ("", "", True),
        ("HEAD", "HEAD", True),
        ("HEADNECK", "HEADNECK", True),
        ("CSPINE", "CSPINE", True),
        ("LSPINE", "LSPINE", False),
        ("T_SPINE", "T SPINE", False),
        ("LWS", "LWS", False),
        ("CHESTABDPELVIS", "CHESTABDPELVIS", False),
        ("BREAST", "BREAST", False),
        (WORD, "", True),
        (f"HEAD {WORD}", "HEAD", True),
    ],
)
def test_faces_are_mentioned_where_a_thin_scan_may_show_one(
    tmp_path: Path, part: str, kept: str, face: bool
) -> None:
    result = ingest(Series(tmp_path / "in", header={"BodyPartExamined": part}).write(), tmp_path / "work")
    assert ("facial_features" in {warning.code for warning in result.warnings}) == face
    assert only(result).metadata.get("body_part", "") == kept


def test_nifti_free_text_is_removed_and_the_voxels_stay(tmp_path: Path) -> None:
    data = np.random.default_rng(0).integers(0, 500, (20, 22, 24), dtype=np.int16)
    image = nib.Nifti1Image(data, np.diag([-2.0, 2, 2, 1]))
    image.header["descrip"] = WORD
    image.header["aux_file"] = WORD
    image.header["intent_name"] = WORD
    image.header["db_name"] = WORD
    image.header.extensions.append(nib.nifti1.Nifti1Extension("comment", WORD.encode() * 5))
    path = tmp_path / f"{WORD}_t1.nii.gz"
    nib.save(image, path)
    volume = only(ingest([path], tmp_path / "work"))
    copy = volume.source_files[0]
    assert WORD.encode() not in gzip.decompress(copy.read_bytes()) and WORD not in copy.name
    assert WORD not in volume.description
    again = nib.load(copy)
    assert np.array_equal(np.asarray(again.dataobj), data)
    np.testing.assert_array_equal(again.affine, image.affine)


@pytest.mark.parametrize(
    ("text", "kept"),
    [
        ("AX T1 POST Smith 12/03/2020", "AX T1 POST"),
        ("T1 without contrast Dr. Miller", "T1 without contrast"),
        ("T2 W/O", "T2 without"),
        ("Doe^Jane", ""),
        ("4711", ""),
        ("t1_mprage_sag_p2_iso", "t1 mprage sag iso"),
        ("CT Atten Cor Head, Miller", "CT Atten Cor Head"),
        ("Region of interest", "Region of interest"),
        # A word that only joins two others goes with them
        ("Carcinoma of Miller", ""),
        ("Head of Miller", "Head"),
        ("Miller and tumor", "tumor"),
        ("T1 and T2", "T1 and T2"),
    ],
)
def test_descriptions_keep_only_technical_words(text: str, kept: str) -> None:
    assert clean_description(text) == kept
