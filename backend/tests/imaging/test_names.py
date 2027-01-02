"""Names of files and series, archives, and what an import says about files it left out."""

from __future__ import annotations

import json
import random
import re
import time
import warnings
import zipfile
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import Any

import nibabel as nib
import nrrd
import numpy as np
import pydicom
import pytest
import trimesh
from dicom_factory import Series, ramp
from imaging_helpers import ingest, only

from neuroptra.imaging.archive import InputFile, Limits, Refused, unpack
from neuroptra.imaging.dicom_read import DicomResult
from neuroptra.imaging.naming import (
    body_part,
    clean_description,
    clean_name,
    mentions_contrast,
    method_from_text,
    sequence_from_text,
    without_phase,
)
from neuroptra.imaging.types import NullProgress
from neuroptra.segmentation.ct import contrast_said


@contextmanager
def within(seconds: float) -> Iterator[None]:
    """Limits the computing time of this process, which other programs on the machine do not change."""
    start = time.process_time()
    yield
    spent = time.process_time() - start
    assert spent < seconds, f"took {spent:.1f} s"


def nifti(seed: int = 1) -> bytes:
    data = (np.random.default_rng(seed).random((12, 12, 12)) * 100).astype(np.int16)
    return bytes(nib.Nifti1Image(data, np.eye(4)).to_bytes())


def archive(path: Path, members: dict[str, bytes], compress: int = zipfile.ZIP_DEFLATED) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(path, "w", compress) as target:
        for name, data in members.items():
            target.writestr(name, data)
    return path


# ------------------------------------------------------------------------------ long texts in files


def test_a_long_series_description_does_not_stall_the_import(tmp_path: Path) -> None:
    files = Series(
        tmp_path / "series",
        scene=ramp,
        rows=16,
        columns=16,
        offsets=np.arange(0, 12, 3.0),
        header={"SeriesDescription": "l" * 100_000},
    ).write()
    with within(5.0):  # 40 s before texts were cut
        volume = only(ingest(files, tmp_path / "work"))
    assert volume.description == ""


def test_a_long_name_in_an_archive_does_not_stall_the_import(tmp_path: Path) -> None:
    packed = archive(tmp_path / "upload.zip", {"l" * 60_000 + ".nii": nifti()})
    with within(5.0):  # 27 s before texts were cut
        only(ingest([packed], tmp_path / "work"))


@pytest.mark.parametrize(
    "unit",
    [
        "l",
        "t1",
        "t1 ",
        "9",
        "b7",
        "w ",
        "w/",
        "aB",
        " ",
        "-",
        "gre ",
        "enhanced ",
        "legacy converted ",
        "SPINE",
        "fMRI",
        "pre ",
        "without ",
        "anat",
        "_gad" * 83 + "_" * 668,
    ],
)
def test_the_time_to_read_a_name_is_limited(unit: str) -> None:
    text = unit * (40_000 // len(unit))
    with within(2.0):
        sequence_from_text(text)
        method_from_text(text)
        mentions_contrast(text)
        without_phase(text)
        clean_description(text)
        body_part(text)


@pytest.mark.parametrize(
    "long",
    [
        {"ImageType": ["DERIVED", "PRIMARY", "ADC_" * 25_000 + "!"]},
        {"ImageType": ["DERIVED"] * 100_000},
        {"ScanningSequence": ["l" * 100_000], "SequenceVariant": ["\t" * 100_000 + "x"]},
        {"SeriesDescription": "l" * 100_000, "ProtocolName": "x" + " " * 100_000 + "x"},
    ],
    ids=["image type", "many values", "sequence", "description"],
)
def test_a_long_text_beside_an_image_does_not_stall_the_import(tmp_path: Path, long: dict[str, Any]) -> None:
    beside = json.dumps({"Modality": "MR", **long}).encode()
    files = written(tmp_path, {"scan.nii": nifti(), "scan.json": beside})
    with within(4.0):  # 12 s for the image type before texts were cut
        only(ingest(files, tmp_path / "work"))


# --------------------------------------------------------------------------- what a name says


@pytest.mark.parametrize(
    ("name", "sequence"),
    [
        ("fMRI", "FMRI"),
        ("fMRI motor task", "FMRI"),
        ("fMRI_fingertapping", "FMRI"),
        ("sub-01_fMRI_motor", "FMRI"),
        ("FMRI_motor", "FMRI"),
        ("fmri_motor", "FMRI"),
        ("fMRI_motor SENSE", "FMRI"),
        ("rs-fMRI", "FMRI"),
        ("rsfMRI", "FMRI"),
        ("RSFMRI", "FMRI"),
        ("rfMRI_REST1_LR", "FMRI"),
        ("tfmri_motor", "FMRI"),
        ("rfmri_rest", "FMRI"),
        ("ep2d_fMRI_language", "FMRI"),
        ("fMRI_T2star_epi", "FMRI"),
        ("T1_session/fMRI_motor", "FMRI"),
        ("dMRI_dir98_AP", "DWI"),
        # Images of the anatomy and maps of the field that belong to a functional examination
        ("t1_mprage_fMRI", "T1"),
        ("FMRI T1 3D", "T1"),
        ("T2 FLAIR fMRI", "FLAIR"),
        ("fMRI_T2_anat", "T2"),
        ("sub-01_T2w_fMRI_session", "T2"),
        ("fMRI_anatomy", "OTHER"),
        ("gre_field_mapping_fMRI", "OTHER"),
        ("fieldmap_fMRI", "OTHER"),
        # The letter before MRI can be an initial
        ("DOE_JANE_F_MRI_T1", "T1"),
        ("DOE_JANE_D_MRI_T1", "T1"),
        ("F MRI Brain T2 FLAIR", "FLAIR"),
        ("Venous BOLD", "SWI"),
        ("VenoBOLD", "SWI"),
        ("VEN_BOLD_HR", "SWI"),
        ("BOLD motor", "FMRI"),
        # Words that were found within others before
        ("sag_3dmprage_iso", "T1"),
        ("ax fspgr", "T1"),
        ("t2spgrx", "T2"),
        # A tumor of vessels is no image of vessels
        ("T2_angioma", "T2"),
        ("angioma_pre_op", "OTHER"),
        ("venous_angioma", "OTHER"),
        # Veins are named beside the method
        ("TOF_venous", "MRV"),
        ("2D TOF veno", "MRV"),
        ("PC venous", "MRV"),
        ("3D PCA SAG VENO", "MRV"),
        ("tof_fl2d_cor_veins", "MRV"),
        ("2D TOF VEINS", "MRV"),
        ("MRA vein", "MRV"),
        ("TOF without veins", "MRA"),
        ("MRA no veins", "MRA"),
        ("TOF sat veins", "MRA"),
        ("TOF_veins_suppressed", "MRA"),
        ("tof_venous_sat", "MRA"),
        ("3D TOF SAT VEINS AX", "MRA"),
        # Something else was saturated: fat, the arteries, or what flows in from below
        ("TOF fat sat veins", "MRV"),
        ("3D PC FAT SAT VENOUS", "MRV"),
        ("2D TOF art sat veins", "MRV"),
        ("TOF veno sat art", "MRV"),
        ("AX 2D TOF INF SAT VEINS", "MRV"),
        ("2D TOF venous sat inf", "MRV"),
        ("TOF neck sat veins", "MRA"),
        ("TOF COW sat veins", "MRA"),
        ("TOF venous sat neck", "MRA"),
        ("TOF venous sat MIP", "MRA"),
        ("TOF venous sat band", "MRA"),
        ("2D TOF neck inf sat veins", "MRV"),
        ("TOF vein of Galen", "MRA"),  # a malformation with this name, shown with its arteries
        ("TOF_3D", "MRA"),
        ("MRAHead", "MRA"),
    ],
)
def test_the_kind_of_image_is_read_from_the_name_of_a_file(tmp_path: Path, name: str, sequence: str) -> None:
    beside = f"{Path(name).parent}/notes.txt"  # the names of folders are kept where there are several
    files = written(tmp_path / "in", {f"{name}.nii": nifti(), beside: b"text", "other.txt": b"text"})
    volume = ingest(files, tmp_path / "work").volumes[0]
    assert (volume.sequence, volume.sequence_source) == (sequence, "inferred")


SPIN_ECHO = {"ScanningSequence": "SE", "SequenceVariant": "SK", "RepetitionTime": "4500", "EchoTime": "102"}
GRADIENT_ECHO = {"ScanningSequence": "GR", "SequenceVariant": "SP", "RepetitionTime": "8", "EchoTime": "3"}
DARK_FLUID = {"ScanningSequence": ["SE", "IR"], "RepetitionTime": "9000", "EchoTime": "120"}
ECHO_PLANAR = {"ScanningSequence": "EP", "SequenceVariant": "SK", "RepetitionTime": "2000", "EchoTime": "30"}
LONG_GRADIENT_ECHO = {"ScanningSequence": "GR", "RepetitionTime": "2000", "EchoTime": "30", "FlipAngle": "77"}
RESEARCH = {"ScanningSequence": "RM", "RepetitionTime": "2000", "EchoTime": "30"}
TIMES_ONLY = {"RepetitionTime": "2000", "EchoTime": "30"}


@pytest.mark.parametrize("deidentify", [True, False])
@pytest.mark.parametrize("protocol", ["Brain fMRI", "Brain FMRI"])
@pytest.mark.parametrize(
    ("description", "header", "sequence", "source"),
    [
        ("Ax T2 FSE", SPIN_ECHO, "T2", "header"),
        ("t2_tse_tra_fMRI", SPIN_ECHO, "T2", "header"),
        ("Ax", SPIN_ECHO, "T2", "header"),
        ("Ax 3D +C", GRADIENT_ECHO | {"FlipAngle": "12", "ContrastBolusAgent": "Gadavist"}, "T1C", "header"),
        ("3D Volume", GRADIENT_ECHO | {"FlipAngle": "12"}, "T1", "header"),
        ("Sag dark", DARK_FLUID | {"InversionTime": "2500"}, "FLAIR", "header"),
        ("fMRI finger tapping", ECHO_PLANAR, "FMRI", "inferred"),
        ("rsfMRI_AP", ECHO_PLANAR, "FMRI", "inferred"),
        ("tfMRI_MOTOR_LR", ECHO_PLANAR, "FMRI", "inferred"),
        ("fMRI_motor", LONG_GRADIENT_ECHO, "FMRI", "inferred"),
        ("FMRI_motor", LONG_GRADIENT_ECHO, "FMRI", "inferred"),
        ("fmri_motor", RESEARCH, "FMRI", "inferred"),
        ("fMRI_motor SENSE", TIMES_ONLY, "FMRI", "inferred"),
        ("Fingertapping", ECHO_PLANAR, "FMRI", "inferred"),
        # A calibration, a map of the field, what a screen showed
        ("ASSET Calibration", GRADIENT_ECHO | {"EchoTime": "1.5", "FlipAngle": "5"}, "OTHER", "inferred"),
        ("B0 Map", {}, "OTHER", "inferred"),
        ("Screen save", {}, "OTHER", "inferred"),
    ],
)
def test_the_acquisition_outweighs_the_name_of_a_functional_examination(
    tmp_path: Path,
    description: str,
    header: dict[str, Any],
    sequence: str,
    source: str,
    protocol: str,
    deidentify: bool,
) -> None:
    """Every series of the examination has this name in its header, also the images of the anatomy."""
    files = Series(
        tmp_path / "in",
        scene=ramp,
        rows=16,
        columns=16,
        offsets=np.arange(0, 24, 3.0),
        header={"SeriesDescription": description, "ProtocolName": protocol, **header},
    ).write()
    volume = only(ingest(files, tmp_path / "work", deidentify=deidentify))
    assert (volume.modality, volume.sequence, volume.sequence_source) == ("MR", sequence, source)
    assert volume.warnings == []


SPIN_ECHO_T1 = {"ScanningSequence": "SE", "SequenceVariant": "SK", "RepetitionTime": "500", "EchoTime": "9"}
DIFFUSION = {"ScanningSequence": ["SE", "EP"], "RepetitionTime": "8000", "EchoTime": "90"}
ALL_KINDS = {
    "Ax T1": (SPIN_ECHO_T1, "T1"),
    "Ax T1 +C": (SPIN_ECHO_T1 | {"ContrastBolusAgent": "Gadavist"}, "T1C"),
    "Ax T2": (SPIN_ECHO, "T2"),
    "Ax FLAIR": (DARK_FLUID | {"InversionTime": "2500"}, "FLAIR"),
}


@pytest.mark.parametrize(
    "protocol",
    ["BRAIN DTI", "MRA HEAD AND BRAIN", "BRAIN SWI STROKE", "BOLD MAPPING", "Brain MRV", "Brain CISS"],
)
def test_a_protocol_named_after_the_whole_examination_names_none_of_its_series(
    tmp_path: Path, protocol: str
) -> None:
    """Some scanners write the name of the examination into every series, however it was taken."""
    for number, (description, (header, sequence)) in enumerate(ALL_KINDS.items()):
        for name in (description, "Ax"):  # with and without a name of its own
            files = Series(
                tmp_path / f"{number}{name}",
                scene=ramp,
                rows=16,
                columns=16,
                offsets=np.arange(0, 12, 3.0),
                header={"SeriesDescription": name, "ProtocolName": protocol, **header},
            ).write()
            volume = only(ingest(files, tmp_path / f"work{number}{name}"))
            assert (volume.sequence, volume.sequence_source) == (sequence, "header"), (name, protocol)


@pytest.mark.parametrize(
    ("protocol", "header", "sequence"),
    [
        ("ep2d_diff_mddw_30", DIFFUSION, "DWI"),
        ("BRAIN DTI", DIFFUSION, "DTI"),
        ("AX DWI", DIFFUSION, "DWI"),
        ("fMRI_motor", ECHO_PLANAR, "FMRI"),
        ("TOF_3D_multi-slab", {"ScanningSequence": "GR", "RepetitionTime": "21", "EchoTime": "3.4"}, "MRA"),
        ("3D PCA SAG VENO", {"ScanningSequence": "GR", "RepetitionTime": "18", "EchoTime": "6"}, "MRV"),
        ("t2_swi_tra", {"ScanningSequence": "GR", "RepetitionTime": "28", "EchoTime": "20"}, "SWI"),
    ],
)
@pytest.mark.parametrize("description", ["", "Ax"])
def test_a_protocol_names_a_series_that_was_taken_like_it(
    tmp_path: Path, description: str, protocol: str, header: dict[str, Any], sequence: str
) -> None:
    files = Series(
        tmp_path / "in",
        scene=ramp,
        rows=16,
        columns=16,
        offsets=np.arange(0, 12, 3.0),
        header={"SeriesDescription": description, "ProtocolName": protocol, **header},
    ).write()
    assert only(ingest(files, tmp_path / "work")).sequence == sequence


@pytest.mark.parametrize("protocol", ["BRAIN DTI", "MRA HEAD AND BRAIN", "Brain fMRI"])
def test_a_protocol_in_the_name_of_a_converted_file_names_no_series_either(
    tmp_path: Path, protocol: str
) -> None:
    """dcm2niix writes the protocol into the name of the file and both names into the JSON file beside it."""
    for description, (header, sequence) in ALL_KINDS.items():
        numbers = {
            "EchoTime": float(header["EchoTime"]) / 1000,
            "RepetitionTime": float(header["RepetitionTime"]) / 1000,
        }
        if "InversionTime" in header:
            numbers["InversionTime"] = float(header["InversionTime"]) / 1000
        kinds = header["ScanningSequence"]
        beside = {
            "Modality": "MR",
            "SeriesDescription": description.replace(" ", "_"),
            "ProtocolName": protocol.replace(" ", "_"),
            "ScanningSequence": kinds if isinstance(kinds, str) else "_".join(kinds),
            **numbers,
        }
        if "ContrastBolusAgent" in header:
            beside["ContrastBolusIngredient"] = "GADOLINIUM"
        stem = f"study_{protocol.replace(' ', '_')}_20200101_{len(description)}"
        folder = tmp_path / stem
        files = written(folder, {f"{stem}.nii": nifti(), f"{stem}.json": json.dumps(beside).encode()})
        volume = only(ingest(files, tmp_path / f"work_{stem}"))
        assert volume.sequence == sequence, (description, protocol)
        assert volume.description == description.replace(" +C", "") or "T1" in volume.description


def test_the_protocol_does_not_say_that_a_series_was_taken_with_contrast_agent(tmp_path: Path) -> None:
    for description, protocol, sequence in (
        ("Sag T1", "BRAIN WITH CONTRAST", "T1"),
        ("Sag T1", "BRAIN W WO CONTRAST", "T1"),
        ("Sag T1 post", "BRAIN WITHOUT CONTRAST", "T1C"),
        ("", "T1 WITH CONTRAST", "T1C"),
    ):
        files = Series(
            tmp_path / f"{description}{protocol}",
            scene=ramp,
            rows=16,
            columns=16,
            offsets=np.arange(0, 12, 3.0),
            header={"SeriesDescription": description, "ProtocolName": protocol, **SPIN_ECHO_T1},
        ).write()
        volume = only(ingest(files, tmp_path / f"work{description}{protocol}"))
        assert volume.sequence == sequence, (description, protocol)


@pytest.mark.parametrize(
    "text",
    [
        "CTA HEAD W/WO CONTRAST",
        "CTA_HEAD_W_WO_CONTRAST",
        "CT HEAD W+WO",
        "MR BRAIN W AND W/O CONTRAST",
        "T1 W/O W CONTRAST",
        "HEAD WITH AND WITHOUT CONTRAST",
        "HEAD WITHOUT/WITH",
        "CT HEAD WITH & WITHOUT CONTRAST",
        "Kopf ohne und mit KM",
        "Kopf mit/ohne KM",
    ],
)
def test_a_name_with_both_phases_says_nothing_about_contrast_agent(text: str) -> None:
    assert mentions_contrast(text) is None
    kept = clean_description(text)
    assert mentions_contrast(kept) is None, kept  # what is kept of it must not say the opposite


@pytest.mark.parametrize(
    ("text", "kept"),
    [
        ("CTA_HEAD_W_WO_CONTRAST", "CTA HEAD with WO CONTRAST"),
        ("head_w_o_bone", "head without bone"),
        ("T1 W/O CONTRAST", "T1 without CONTRAST"),
        ("CTAHead", "CTA Head"),
        ("MRAneck", "MRA neck"),
        ("CarotidAngio 0.6", "Carotid Angio 0.6"),
        ("frontal_sinus_right_seg", "frontal sinus right seg"),
        ("temporal horn right", "temporal horn right"),
        ("white matter", "white matter"),
        ("fMRI left hand motor", "fMRI left hand motor"),
        ("ASSET Calibration", "ASSET Calibration"),
        # These words are names of people as well
        ("Anna Horn T1", "T1"),
        ("Jack White T1", "T1"),
        ("Gray^Dorian T2", "T2"),
        ("Hand, Peter T1", "T1"),
        ("McTemporal", ""),
        ("Horn", ""),
    ],
)
def test_the_words_of_a_name_that_are_kept(text: str, kept: str) -> None:
    assert clean_description(text) == kept


@pytest.mark.parametrize(
    ("text", "kept"),
    [
        ("Motor_hand_L_zstat", "Motor hand zstat, L"),
        ("Motor_L_hand_zstat", "Motor zstat, L"),
        ("Finger tapping R vs rest", "Finger tapping rest, R"),
        ("T2_temporal_R", "T2 temporal, R"),
        ("FLAIR_left", "FLAIR left"),
        ("T2 TSE left L", "T2 TSE left"),
        # Both sides, and not only the one whose neighbors are known
        ("Motor L and R hand", "Motor, L and R"),
        ("Tumor L and R Smith", "Tumor, L and R"),
        # The lumbar spine and its vertebrae
        ("T2 L SPINE", "T2 SPINE"),
        ("T2 TSE SAG L 3-4", "T2 TSE SAG"),
        # Initials
        ("T1_MPRAGE_Smith_R", "T1 MPRAGE"),
        ("AX T1 R SMITH", "AX T1"),
        ("Smith_L", ""),
        ("L", ""),
    ],
)
def test_the_side_of_a_series_outlives_the_removal_of_names(text: str, kept: str) -> None:
    assert clean_name(text) == kept


@pytest.mark.parametrize(
    ("text", "kept"),
    [
        ("FMRI HAND R > HAND L", "FMRI, R and L"),
        ("FMRI HAND L > HAND R", "FMRI, L and R"),
        ("FMRI_L_hand+R_hand", "FMRI, L and R"),
        ("DTI CST R & ARCUATE L", "DTI CST ARCUATE, R and L"),
        ("DTI CST R-+-Left-arcuate", "DTI CST arcuate, left and R"),
        ("BOLD left hand vs RH hand", "BOLD left hand, RH"),
        ("T1 +C R temporal", "T1 +C temporal, R"),
        ("T1 C+ R temporal", "T1 C+ temporal, R"),
        ("AX T1 FS+C R IAC", "AX T1 FS +C IAC, R"),
        ("AX T1 IAC L+C", "AX T1 IAC +C, L"),
        ("tfMRI hand R", "tfMRI, R"),
        ("T1 IAC L + C", "T1 IAC, L"),
        ("CT HEAD R C-", "CT HEAD noncontrast, R"),
        # Nothing tells whether the second letter belongs to a person
        ("FMRI MOTOR R HAND L QUASTEL", "FMRI MOTOR"),
        ("FLAIR TEMPORAL L MILLER R", "FLAIR TEMPORAL"),
        ("t1 mprage miller rh", "t1 mprage"),
        ("miller_lh_flair", "flair"),
        ("HAND R CT HEAD", "CT HEAD"),
        ("CISS KERN L, CN V R", "CISS CN V"),
        ("DTI AF L/R", "DTI AF"),
        ("fMRI M1 R and L", "fMRI M1, R and L"),
        ("DTI AF L FA", "DTI AF L FA"),
        ("t-map hand R", "map, R"),
        # How much faster it was, and what was to be ruled out
        ("BOLD R=2", "BOLD"),
        ("T2 TSE R=3 TEMPORAL", "T2 TSE TEMPORAL"),
        ("T2 TSE GRAPPA R 2 TEMPORAL L", "T2 TSE TEMPORAL, L"),
        ("T1 L TEMPORAL R/O TUMOR", "T1 TEMPORAL TUMOR, L"),
    ],
)
def test_a_name_keeps_both_sides_or_none_and_no_initials(text: str, kept: str) -> None:
    assert clean_name(text) == kept


def test_no_order_of_known_words_loses_one_of_two_sides() -> None:
    draw = random.Random(5)
    words = [
        "FMRI",
        "BOLD",
        "motor",
        "T1",
        "FLAIR",
        "tumor",
        "temporal",
        "CST",
        "hand",
        "foot",
        "MCA",
        "AF",
        "M1",
        "CN V",
        "Kern",
    ]
    joining = [" ", "_", "-", " > ", " + ", " & ", " and ", " vs ", "/", ", ", " | ", "+", " - "]
    for _ in range(3000):
        name = draw.choice(words)
        for side in draw.choice(["LR", "RL"]):
            first, second = draw.choice(words), side.lower() if draw.random() < 0.2 else side
            pair = [first, second] if draw.random() < 0.5 else [second, first]
            name += draw.choice(joining) + draw.choice([" ", "_", "-"]).join(pair)
        kept = clean_name(name)
        for text in (kept, clean_name(kept)):  # a cleaned copy can be imported again
            assert set(re.findall(r"\b[LR]\b", text.upper())) in (set(), {"L", "R"}), (name, text)


def test_a_long_name_loses_words_and_not_a_side() -> None:
    """The name of a series is read from its copy, in which it can have 64 characters."""
    for text in (
        "AX T1 W/O CONTRAST TEMPORAL BONE HIGH RESOLUTION IAC L and R",
        "AX T2 W/O CONTRAST TEMPORAL BONE THIN HIGH RESOLUTION L and R",
    ):
        kept = clean_name(text, 64)
        assert len(kept) <= 64
        assert kept.startswith("AX T")
        assert kept.endswith(", L and R")
        assert clean_name(kept, 64) == kept
    written = "AX T1 W/O CONTRAST TEMPORAL BONE HIGH RESOLUTION LEFT AND RIGHT"
    assert clean_name(written, 64) == "AX T1 without CONTRAST TEMPORAL BONE HIGH RESOLUTION LEFT RIGHT"
    written = "CT TEMPORAL BONE HIGH RESOLUTION THIN W/O CONTRAST RIGHT"
    assert clean_name(written, 50) == "CT TEMPORAL BONE HIGH without CONTRAST RIGHT"


def test_two_activation_maps_keep_their_sides(tmp_path: Path) -> None:
    """Those of the left and of the right hand had the same name afterwards."""
    for side in "LR":
        (tmp_path / f"Motor_hand_{side}_zstat.nii.gz").write_bytes(nifti(ord(side)))
        (tmp_path / f"Foot_{side}_contrast.nii.gz").write_bytes(nifti(ord(side) + 100))
    maps = ingest(sorted(tmp_path.glob("*.nii.gz")), tmp_path / "work", kind="activation")
    names = ["contrast, L", "contrast, R", "Motor hand zstat, L", "Motor hand zstat, R"]
    assert [volume.description for volume in maps.volumes] == names


@pytest.mark.parametrize(
    ("text", "kept"),
    [
        ("T2 temporal R", "T2 temporal, R"),
        # Cleaned for a second time, these lost a side: beside a word that is not known, and behind the cut
        ("TEMPORAL BONE L AX 0.6MM", "TEMPORAL BONE AX 0.6MM, L"),
        (
            "AX T1 W/O CONTRAST TEMPORAL BONE HIGH RESOLUTION IAC L and R",
            "AX T1 without CONTRAST TEMPORAL BONE HIGH RESOLUTION, L and R",
        ),
    ],
)
def test_a_series_and_its_cleaned_copy_keep_their_side(tmp_path: Path, text: str, kept: str) -> None:
    header = {"SeriesDescription": text, "PatientName": "Smith^Robin"}
    small = {"rows": 16, "columns": 16, "offsets": np.arange(0, 12, 3.0)}
    files = Series(tmp_path / "dicom", scene=ramp, header=header, **small).write()
    volume = only(ingest(files, tmp_path / "work"))
    copy = pydicom.dcmread(volume.source_files[0], stop_before_pixels=True)
    assert volume.description == copy.SeriesDescription == kept


@pytest.mark.parametrize(
    ("text", "contrast"),
    [
        ("T1 (enhanced conversion)", None),
        ("T1 non-contrast (enhanced conversion)", False),
        ("T1 + C (enhanced conversion)", True),
        ("Legacy Converted Enhanced MR Image", None),
        ("LEGACY_CONVERTED_ENHANCED_CT", None),
        ("Enhanced MR Image", None),
        ("enhanced ct image storage", None),
        ("T1 enhanced", True),
        ("Contrast enhanced CT image", True),
        ("Gd enhanced MR image", True),
        ("Non-enhanced CT image", False),
        ("T1 non enhanced", False),
        ("unenhanced", False),
    ],
)
def test_the_name_of_a_format_is_no_contrast_agent(text: str, contrast: bool | None) -> None:
    assert mentions_contrast(text) is contrast


def test_a_kept_description_does_not_name_a_format() -> None:
    assert clean_description("T1 MPRAGE (enhanced conversion)") == "T1 MPRAGE"
    assert clean_description("Enhanced CT image") == "CT"
    assert clean_description("Non-enhanced CT image") == "Non enhanced CT"
    assert clean_description("Contrast enhanced CT image") == "Contrast enhanced CT"
    assert clean_description("T1 enhanced") == "T1 enhanced"


# ------------------------------------------------------------------------------------- archives

# Clears a terminal, begins another line, turns the direction of writing around and rings the bell
HOSTILE = "T1 \x1b[2J\x1b[31m\r\nroot@server:~# \u202egnp.exe\x07\x7f\x85\u2028\u2066"
CONTROL = re.compile(r"[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]")


def test_names_from_an_archive_are_cleaned_and_shortened(tmp_path: Path) -> None:
    inner = archive(tmp_path / "inner.zip", {f"{HOSTILE}.nii": nifti(1)}).read_bytes()
    packed = archive(
        tmp_path / "upload.zip",
        {
            f"{HOSTILE}/scan.nii": nifti(2),
            "é" * 9000 + ".nii.gz": nifti(3),
            "/".join(["deep"] * 40) + "/T1.nii": nifti(4),
            f"{HOSTILE}/../out.nii": nifti(5),
            f"{HOSTILE}.zip": inner,
            "\x1b": b"text",
        },
    )
    found = unpack([packed], tmp_path / "work", NullProgress())
    names = [item.name for item in found.files]
    clean = "T1 [2J[31mroot@server:~# gnp.exe"
    assert names[0] == f"{clean}/scan.nii"
    assert names[1] == "é" * 96 + ".nii.gz"  # 199 bytes: half a letter is none
    assert names[2] == "/".join(["deep"] * 15) + "/T1.nii"
    assert names[3:] == [f"{clean}.zip/{clean}.nii", "file"]
    assert [name for name, _ in found.rejected] == [f"{clean}/../out.nii"]
    assert not any(CONTROL.search(name) for name in names)
    # What belongs together is still told by the folders as they were
    assert HOSTILE in str(found.files[0].place)


def test_many_small_archives_are_judged_like_a_large_one(tmp_path: Path) -> None:
    """Each of them stays at the size up to which the compression of an archive is not judged."""
    noise = np.random.default_rng(7).integers(0, 256, 400_000, dtype=np.uint8).tobytes()
    files = [archive(tmp_path / f"part{n}.zip", {"a.nii": bytes(1 << 20)}) for n in range(5)]
    files.insert(3, archive(tmp_path / "small.zip", {"b.nii": noise[:1000]}))
    files.append(archive(tmp_path / "good.zip", {"c.nii": noise}))
    found = unpack(files, tmp_path / "work", NullProgress(), Limits(ratio_from=1 << 20))
    assert [item.name for item in found.files] == ["part0.zip/a.nii", "small.zip/b.nii", "good.zip/c.nii"]
    assert [name for name, _ in found.rejected] == [f"part{n}.zip" for n in range(1, 5)]
    for _, reason in found.rejected:
        assert "ratio" in reason and "with the archives before it" in reason
    assert len([item for item in (tmp_path / "work").rglob("*") if item.is_file()]) == 3


# ------------------------------------------------------------- what is said about files left out

LEFT_OUT = "Not medical images or surface models: text files, documents, the index of a disc and the like."
INDEX = "This is only the index of a disc, without images. Upload the folder with the images."
JPG = b"\xff\xd8\xff\xe0" + bytes(60)


def written(folder: Path, files: dict[str, bytes]) -> list[Path]:
    for name, data in files.items():
        (folder / name).parent.mkdir(parents=True, exist_ok=True)
        (folder / name).write_bytes(data)
    return [folder / name for name in files]


def places(entry: Any) -> tuple[list[int], list[int]]:
    """The uploaded files that a line stands for, and those of them that only hold what it is about."""
    return (
        sorted({file.index for file in entry.files}),
        sorted({file.index for file in entry.files if file.packed}),
    )


@pytest.mark.parametrize("packed", [True, False])
def test_files_that_are_no_images_are_counted_in_one_line(tmp_path: Path, packed: bool) -> None:
    files = {
        "DICOMDIR": bytes(128) + b"DICM" + bytes(20) + b"1.2.840.10008.1.3.10" + bytes(60),
        "readme.txt": b"Read this first.",
        "T1.nii": nifti(),
        "other.json": b'{"EchoTime": 0.1}',  # describes no image of the upload
        "notes/style.css": b"p { color: red }",
        # What the system of a computer leaves behind, which nobody has put there
        "notes/.DS_Store": b"\0\0\0\1Bud1" + bytes(20),
        "notes/Thumbs.db": b"\xd0\xcf\x11\xe0" + bytes(20),
    }
    paths = [archive(tmp_path / "disc.zip", files)] if packed else written(tmp_path / "disc", files)
    result = ingest(paths, tmp_path / "work")
    assert len(result.volumes) == 1
    index, *others = result.rejected
    assert index == ("DICOMDIR", INDEX)
    if packed:  # what comes along in an archive
        assert others == [("3 other files", LEFT_OUT)]
        assert places(others[0]) == ([0], [0])
    else:  # what somebody chose
        assert {line[0]: places(line) for line in others} == {
            "readme.txt": ([1], []),
            "other.json": ([3], []),
            "notes/style.css": ([4], []),
        }
        assert {reason for _, reason in others} == {LEFT_OUT}


def test_an_upload_without_any_image_says_what_it_held(tmp_path: Path) -> None:
    [path] = written(tmp_path, {"readme.txt": b"Read this first."})
    assert ingest([path], tmp_path / "work").rejected == [("readme.txt", LEFT_OUT)]


def test_the_index_of_a_disc_with_its_images_is_one_of_the_other_files(tmp_path: Path) -> None:
    [index] = written(
        tmp_path, {"DICOMDIR": bytes(128) + b"DICM" + bytes(20) + b"1.2.840.10008.1.3.10" + bytes(60)}
    )
    images = Series(tmp_path / "in", scene=ramp, rows=16, columns=16, offsets=[0.0, 3.0, 6.0, 9.0]).write()
    result = ingest([index, *images], tmp_path / "work")
    assert len(result.volumes) == 1 and result.rejected == [("DICOMDIR", LEFT_OUT)]


def office(path: Path, members: list[str]) -> Path:
    """A file of an office program. Inside, it is a ZIP file with pictures and texts."""
    return archive(path, dict.fromkeys(members, b"<x/>"))


WORD = ["[Content_Types].xml", "_rels/.rels", "word/document.xml", "word/media/image1.png"]
CHOSEN = {
    "notes.txt": LEFT_OUT,
    "read.md": LEFT_OUT,
    "data.json": LEFT_OUT,
    "table.csv": LEFT_OUT,
    "report.pdf": LEFT_OUT,
    "old.doc": LEFT_OUT,
    "letter.docx": LEFT_OUT,
    "table.xlsx": LEFT_OUT,
    "talk.odp": LEFT_OUT,
    "viewer.exe": LEFT_OUT,
    "nothing.zip": "The ZIP file holds no files.",
    "folders.zip": "The ZIP file holds no files.",
    "pack.7z": "This archive format is not supported. Use ZIP or upload the files directly.",
    "DICOMDIR": INDEX,
}


def chosen_file(folder: Path, name: str) -> Path:
    path, ending = folder / name, Path(name).suffix
    folder.mkdir(parents=True, exist_ok=True)
    if ending in (".docx", ".xlsx"):
        return office(
            path, WORD if ending == ".docx" else ["[Content_Types].xml", "_rels/.rels", "xl/book.xml"]
        )
    if ending == ".odp":
        return office(path, ["mimetype", "content.xml", "Pictures/a.png"])
    if ending == ".zip":
        with zipfile.ZipFile(path, "w") as target:
            if name.startswith("folders"):
                target.writestr("a/", "")
                target.writestr("a/b/", "")
        return path
    starts = {
        ".pdf": b"%PDF-1.4\n" + b"x" * 90,
        ".doc": b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1" + bytes(600),
        ".7z": b"7z\xbc\xaf\x27\x1c" + bytes(90),
        ".exe": b"MZ" + bytes(300),
        ".json": b'{"a": 1}',
        "": bytes(128) + b"DICM" + bytes(20) + b"1.2.840.10008.1.3.10" + bytes(60),
    }
    path.write_bytes(starts.get(ending, b"some text, 1\n"))
    return path


@pytest.mark.parametrize("beside", [False, True], ids=["alone", "beside an image"])
@pytest.mark.parametrize("name", CHOSEN)
def test_every_file_that_was_chosen_is_named_with_a_reason(tmp_path: Path, name: str, beside: bool) -> None:
    files = [chosen_file(tmp_path / "in", name)]
    if beside:
        files += written(tmp_path / "in", {"T1.nii": nifti()})
    result = ingest(files, tmp_path / "work")
    assert len(result.volumes) == beside
    assert result.rejected == [(name, CHOSEN[name])]
    assert places(result.rejected[0]) == ([0], [])


def test_a_document_in_an_archive_is_one_file_and_not_its_parts(tmp_path: Path) -> None:
    letter = chosen_file(tmp_path / "x", "letter.docx").read_bytes()
    packed = archive(tmp_path / "study.zip", {"T1.nii": nifti(), "letter.docx": letter, "notes.txt": b"text"})
    result = ingest([packed], tmp_path / "work")
    assert len(result.volumes) == 1
    assert result.rejected == [("2 other files", LEFT_OUT)]


def test_many_chosen_documents_share_a_line(tmp_path: Path) -> None:
    files = written(tmp_path, {f"note{number}.txt": b"text" for number in range(9)})
    assert ingest(files, tmp_path / "work").rejected == [("9 other files", LEFT_OUT)]


def test_a_line_for_many_kinds_of_pictures_counts_every_file(tmp_path: Path) -> None:
    kinds = ("jpg", "png", "bmp", "gif", "tif")
    files = written(tmp_path, {f"{kind}/{number}.{kind}": JPG for kind in kinds for number in range(6)})
    [(label, _)] = ingest(files, tmp_path / "work").rejected
    assert label == "6 .jpg files and 24 more"


def test_every_line_knows_the_uploaded_files_it_stands_for(tmp_path: Path) -> None:
    """For a de-identified upload the names in the lines are not kept, but these places can be."""
    few = Series(tmp_path / "few", offsets=[0.0, 3.0], header={"SeriesDescription": "AX T1"}).write()
    broken = nifti()[:900]
    inside = {"DOE_JANE/a.nii": broken, "../out.nii": nifti(), "b/T1.nii": nifti(), "b/c.dcm": b"text"}
    study = archive(tmp_path / "x" / "study.zip", inside)
    files = [
        *written(tmp_path / "x", {"T2.nii": nifti(2), "damaged.nii": broken}),  # 0 and 1
        study,  # 2
        *written(tmp_path / "x", {f"many/{number}.nii": b"text" for number in range(6)}),  # 3 to 8
        *few,  # 9 and 10
        *written(tmp_path / "x", {f"PREVIEW/{number}.jpg": JPG for number in range(5)}),  # 11 to 15
        *written(tmp_path / "x", {"cut.zip": study.read_bytes()[:200]}),  # 16
        *written(tmp_path / "x", {"model.stl": b"solid a\nfacet normal 0 0 0\n"}),  # 17
    ]
    result = ingest(files, tmp_path / "work")
    assert len(result.volumes) == 2
    lines = {entry[0]: places(entry) for entry in result.rejected}
    assert lines.pop(f"few/{few[0].name} and 1 more")[0][0] == 9  # the first one at least, see below
    assert lines == {
        "x/study.zip/../out.nii": ([2], [2]),
        "x/cut.zip": ([16], []),
        "x/damaged.nii": ([1], []),
        "x/study.zip/DOE_JANE/a.nii": ([2], [2]),
        "x/model.stl": ([17], []),
        "x/study.zip/b/c.dcm and 6 more": ([2, 3, 4, 5, 6, 7, 8], [2]),
        "5 .jpg files": ([11, 12, 13, 14, 15], []),
    }


def test_a_series_that_was_refused_is_traced_to_its_archive(tmp_path: Path) -> None:
    header = {"SeriesDescription": "AX T1"}
    first, second = (Series(tmp_path / name, offsets=[0.0, 3.0], header=header).write() for name in "ab")
    packed = [
        archive(tmp_path / f"{number}.zip", {path.name: path.read_bytes() for path in files})
        for number, files in enumerate((first, second))
    ]
    [entry] = ingest(packed[:1], tmp_path / "one").rejected
    assert entry[0] == f"{first[0].name} and 1 more"
    assert places(entry) == ([0], [0]) and len(entry.files) == 2
    entries = ingest(packed, tmp_path / "two").rejected
    assert [places(entry) for entry in entries] == [([0], [0]), ([1], [1])]


def _said_of(
    folder: Path,
    monkeypatch: pytest.MonkeyPatch,
    archives: dict[str, list[str]],
    lines: Callable[[list[InputFile]], list[tuple[str, str]]],
) -> Any:
    """What becomes of a line that the DICOM reader makes of the images in these archives."""
    [image, *_] = Series(folder / "images", offsets=[0.0]).write()
    files = []
    for name, members in archives.items():
        files.append(folder / name)
        with zipfile.ZipFile(files[-1], "w") as target, warnings.catch_warnings():
            warnings.simplefilter("ignore")  # that an archive holds the same name twice
            for member in members:
                target.writestr(member, image.read_bytes())
    target = "neuroptra.imaging.ingest.read_dicom"
    monkeypatch.setattr(target, lambda items, *_: DicomResult(rejected=lines(items)))
    [entry] = ingest(files, folder / "work").rejected
    return entry


@pytest.mark.parametrize(
    ("archives", "label", "found", "count"),
    [
        ({"a.zip": ["1", "2"]}, "1 and 1 more", ([0], [0]), 2),  # both can only be there
        ({"a.zip": ["1", "2"], "b.zip": ["3"]}, "a.zip/1 and 1 more", ([0], [0]), 1),
        ({"a.zip": ["1", "1"]}, "1 and 1 more", ([], []), 0),  # which of the two is not known
    ],
)
def test_the_places_of_files_that_the_dicom_reader_only_counts_are_not_guessed(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    archives: dict[str, list[str]],
    label: str,
    found: tuple[list[int], list[int]],
    count: int,
) -> None:
    entry = _said_of(tmp_path, monkeypatch, archives, lambda _: [(label, "Because.")])
    assert entry == (label, "Because.") and places(entry) == found and len(entry.files) == count


def test_the_files_that_the_dicom_reader_tells_are_taken_as_they_are(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    archives = {"a.zip": ["1", "2"], "b.zip": ["3"]}
    entry = _said_of(
        tmp_path, monkeypatch, archives, lambda items: [Refused("2 and 1 more", "Because.", items[1:])]
    )
    assert entry == ("2 and 1 more", "Because.") and places(entry) == ([0, 1], [0, 1])


def test_the_files_behind_what_was_imported_are_known(tmp_path: Path) -> None:
    """Also behind the cleaned copies, so that whoever stores them can name what does not work out."""
    pair = nib.Nifti1Pair((np.random.default_rng(3).random((12, 12, 12)) * 100).astype(np.int16), np.eye(4))
    nib.save(pair, tmp_path / "T2.hdr")
    ball = trimesh.creation.icosphere(subdivisions=1, radius=9.0)
    [stl] = written(tmp_path, {"tumor.stl": ball.export(file_type="stl")})
    packed = archive(tmp_path / "study.zip", {"b/T1.nii": nifti()})
    files = [tmp_path / "T2.hdr", tmp_path / "T2.img", stl, packed]
    for deidentify in (True, False):
        result = ingest(files, tmp_path / f"work{deidentify}", deidentify=deidentify)
        paths = [path for volume in result.volumes for path in volume.source_files]
        paths += [mesh.source_file for mesh in result.meshes]
        found = sorted((result.sources[path].name, result.sources[path].index) for path in paths)
        assert found == [("T2.hdr", 0), ("T2.img", 1), ("study.zip/b/T1.nii", 3), ("tumor.stl", 2)]


# -------------------------------------------------------------- CT angiography in NIfTI and NRRD


def head_ct() -> Any:
    """Air, soft tissue and bone in Hounsfield units."""
    data = np.full((24, 24, 24), -1000, np.int16)
    data[4:20, 4:20, 4:20] = 40
    data[4:20, 4:20, 4] = 900
    return data


@pytest.mark.parametrize(
    ("name", "sequence", "agent"),
    [
        ("CTA_head", "CTA", None),
        ("CT_angio_head", "CTA", None),
        ("CT Angiography COW", "CTA", None),
        ("AngioCT", "CTA", None),
        ("angio_head", "CTA", None),  # by its values it is a CT
        # Before a treatment, or without something else than contrast agent
        ("CTA_pre_coil", "CTA", None),
        ("CTA_pre_coiling", "CTA", None),
        ("CTA_pre_clipping", "CTA", None),
        ("CTA_pre_embolization", "CTA", None),
        ("CTA_pre_treatment", "CTA", None),
        ("CTA_pre-stent", "CTA", None),
        ("CTA_without_bone", "CTA", None),
        ("CTA_wo_bone", "CTA", None),
        ("CTA_w_o_bone", "CTA", None),
        ("CTA_without_mask", "CTA", None),
        ("CTA_pre", "CTA", None),
        ("preCTA", "CTA", None),
        ("angio_head_pre", "CTA", None),
        ("CTA_native", "CTA", None),
        ("CT_pre_clipping", "CT", None),
        ("CT_post_coiling", "CT", None),
        ("CT_head_with_contrast", "CT", True),
        ("CT_head_post", "CT", True),
        ("CT_head_native", "CT", False),
        ("CTA_pre_contrast", "CT", False),
        ("CTA_unenhanced", "CT", False),
        ("CT_angio_head_without_contrast", "CT", False),
        # Written together
        ("CTAHead_pre", "CTA", None),
        ("CTAHeadNeck_pre", "CTA", None),
        ("CTAHead_native", "CTA", None),
        ("CarotidAngio", "CTA", None),
        # Both phases
        ("CTA_with_and_without_contrast", "CTA", None),
        ("CTA_head_w_wo_contrast", "CTA", None),
        # After an angiography, not one
        ("CT_post_angio", "CT", None),
        ("CT_control_after_angiography", "CT", None),
        ("CT_head", "CT", None),
        ("CT_angioma", "CT", None),
        ("head", "CT", None),
        ("t1_mprage", "CT", None),
    ],
)
@pytest.mark.parametrize("extension", [".nii", ".nrrd"])
def test_a_ct_is_called_an_angiography_as_in_dicom(
    tmp_path: Path, name: str, sequence: str, agent: bool | None, extension: str
) -> None:
    path = tmp_path / f"{name}{extension}"
    if extension == ".nii":
        nib.save(nib.Nifti1Image(head_ct(), np.eye(4)), path)
    else:
        nrrd.write(str(path), head_ct(), {"space": "right-anterior-superior", "space directions": np.eye(3)})
    volume = only(ingest([path], tmp_path / "work"))
    assert (volume.modality, volume.sequence, volume.sequence_source) == ("CT", sequence, "inferred")
    assert volume.metadata.get("contrast_agent") is agent


@pytest.mark.parametrize("name", ["CT_pre_clipping", "CT_post_coiling", "CT_pre_stent", "CT_post_resection"])
def test_the_name_that_is_kept_claims_nothing_about_contrast_agent(tmp_path: Path, name: str) -> None:
    """The segmentation reads it. Without the treatment, "pre" and "post" would speak of the injection."""
    path = tmp_path / f"{name}.nii"
    nib.save(nib.Nifti1Image(head_ct(), np.eye(4)), path)
    volume = only(ingest([path], tmp_path / "work"))
    assert volume.description == name.replace("_", " ")
    assert contrast_said(volume) is None


@pytest.mark.parametrize("beside", [{"Modality": "CT"}, {}])
def test_a_ct_angiography_before_a_treatment_stays_one_with_a_file_of_parameters(
    tmp_path: Path, beside: dict[str, Any]
) -> None:
    files = written(tmp_path, {"CTA_pre.json": json.dumps(beside | {"SeriesDescription": "Neck"}).encode()})
    nib.save(nib.Nifti1Image(head_ct(), np.eye(4)), tmp_path / "CTA_pre.nii")
    volume = only(ingest([tmp_path / "CTA_pre.nii", *files], tmp_path / "work"))
    assert (volume.modality, volume.sequence) == ("CT", "CTA")
    assert "contrast_agent" not in volume.metadata


@pytest.mark.parametrize(
    "name",
    [
        "CTA_pre_coil",
        "CTA_without_bone",
        "CTA_w/o_bone",
        "CTA_pre_clipping",
        "CTA with and without contrast",
        "Angio 0.75 I26f",
        "Head Angio",
        "CarotidAngio 0.6",
    ],
)
def test_a_ct_angiography_of_a_scanner_is_one_whatever_was_done_later(tmp_path: Path, name: str) -> None:
    files = Series(
        tmp_path / "in",
        scene=ramp,
        rows=16,
        columns=16,
        offsets=np.arange(0, 24, 3.0),
        modality="CT",
        intercept=-1024.0,
        header={"SeriesDescription": name, "ContrastBolusAgent": "Ultravist"},
    ).write()
    volume = only(ingest(files, tmp_path / "work"))
    assert (volume.sequence, volume.sequence_source) == ("CTA", "header")
    assert volume.metadata["contrast_agent"] is True


def ct_named(folder: Path, description: str, protocol: str, agent: str | None = None) -> list[Path]:
    given = {"ContrastBolusAgent": agent} if agent is not None else {}
    return Series(
        folder,
        scene=ramp,
        rows=16,
        columns=16,
        offsets=np.arange(0, 24, 3.0),
        modality="CT",
        intercept=-1024.0,
        header={"SeriesDescription": description, "ProtocolName": protocol, **given},
    ).write()


@pytest.mark.parametrize("agent", [None, "NONE"])
def test_a_plain_scan_of_an_angiography_protocol_is_a_plain_scan(tmp_path: Path, agent: str | None) -> None:
    volume = only(ingest(ct_named(tmp_path / "in", "Head 5.0 H31s", "HeadAngio", agent), tmp_path / "work"))
    assert (volume.sequence, volume.sequence_source) == ("CT", "header")
    assert volume.metadata.get("contrast_agent") is not True


@pytest.mark.parametrize("name", ["Head W/O Bone 2.0", "Head without mask 0.6"])
def test_an_angiography_without_the_bone_was_taken_with_contrast_agent(tmp_path: Path, name: str) -> None:
    """Only the protocol says that it is an angiography. The name says what was taken out of it."""
    volume = only(ingest(ct_named(tmp_path / "in", name, "CTA Head", "Ultravist"), tmp_path / "work"))
    assert volume.sequence == "CTA" and volume.metadata["contrast_agent"] is True


@pytest.mark.parametrize("name", ["CT HEAD W/O BONE", "Head without bone kernel 5.0"])
def test_a_plain_ct_without_bone_kernel_has_no_contrast_agent(tmp_path: Path, name: str) -> None:
    volume = only(ingest(ct_named(tmp_path / "in", name, "HEAD ROUTINE"), tmp_path / "work"))
    assert volume.sequence == "CT" and contrast_said(volume) is False


def test_an_angiography_of_an_mr_scanner_stays_one(tmp_path: Path) -> None:
    [path] = written(tmp_path, {"angio_head.nii": nifti()})
    assert only(ingest([path], tmp_path / "work")).sequence == "MRA"


def test_a_ct_by_its_name_is_judged_like_one_by_its_values(tmp_path: Path) -> None:
    """The values of this one do not tell, for example because the air was cut off."""
    for name, sequence in (("CT_angio_head", "CTA"), ("AngioCT", "CTA"), ("CT_angioma_pre_op", "CT")):
        [path] = written(tmp_path, {f"{name}.nii": nifti()})
        volume = only(ingest([path], tmp_path / f"work_{name}"))
        assert (volume.modality, volume.sequence) == ("CT", sequence), name
