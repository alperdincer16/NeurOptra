"""What kind of image a series is: typical protocols of the large manufacturers, and file names."""

from __future__ import annotations

from typing import Any

import pytest

from neuroptra.imaging.classify import Acquisition, agent_given, classify, modality_of
from neuroptra.imaging.naming import sequence_from_text


def mr(kinds: str = "SE", tr: float = 0, te: float = 0, ti: float = 0, **more: Any) -> Acquisition:
    return Acquisition("MR", scanning_sequence=tuple(kinds.split()), tr=tr, te=te, ti=ti or None, **more)


@pytest.mark.parametrize(
    ("acquisition", "sequence"),
    [
        (mr("GR IR", 2300, 2.98, 900, flip=9, sequence_variant=("SK", "SP", "MP")), "T1"),  # MPRAGE
        (mr("GR", 8.2, 3.2, 450, flip=12), "T1"),  # spoiled gradient echo with preparation pulse
        (mr("GR", 6.7, 3.0, flip=15, sequence_variant=("SP",)), "T1"),
        (mr("SE", 500, 9), "T1"),
        (mr("SE", 5000, 99), "T2"),
        (mr("SE", 3200, 408), "T2"),  # three-dimensional turbo spin echo
        (mr("SE IR", 9000, 81, 2500), "FLAIR"),
        (mr("SE IR", 5000, 388, 1800), "FLAIR"),
        (mr("SE", 3000, 11), "PD"),
        (mr("SE IR", 4000, 60, 160), "T2"),  # fat suppression by inversion, common in the spine
        (mr("GR", 5.9, 2.6, flip=50, sequence_name="*ci3d1r34"), "T2"),  # constructive interference
        (mr("GR", 620, 20, flip=20), "OTHER"),  # T2*
        (mr("GR", 21, 3.4, flip=18, sequence_name="fi3d1r_tof"), "MRA"),
        (mr("SE EP", 8000, 90, b_values=(0, 1000), directions=3), "DWI"),
        (mr("SE EP", 8000, 90, b_values=(0, 1000), directions=30), "DTI"),
        (mr("SE EP", 8000, 90, image_type=("DERIVED", "PRIMARY", "DIFFUSION", "ADC")), "ADC"),
        (mr("SE EP", 8000, 90, image_type=("DERIVED", "PRIMARY", "PERFUSION", "RCBV")), "OTHER"),
        (mr("GR", 28, 20, flip=15, image_type=("ORIGINAL", "PRIMARY", "M", "SWI")), "SWI"),
    ],
)
def test_the_acquisition_decides(acquisition: Acquisition, sequence: str) -> None:
    found = classify(acquisition)
    assert (found.sequence, found.source) == (sequence, "header")


@pytest.mark.parametrize(
    ("agent", "text", "sequence", "source"),
    [
        ("Gadobutrol 7.5 ml", "", "T1C", "header"),
        ("GADAVIST", "Ax T1 SE +C", "T1C", "header"),
        (None, "t1 mprage sag post gad", "T1C", "header"),
        (None, "T1 axial", "T1", "header"),
        ("None", "T1 axial", "T1", "header"),
        ("without", "", "T1", "header"),
        # Often filled for the whole examination, also for the images before the injection
        ("Gadobutrol", "T1 pre contrast", "T1", "inferred"),
    ],
)
def test_contrast_agent(agent: str | None, text: str, sequence: str, source: str) -> None:
    found = classify(mr("SE", 500, 9, agent=agent, text=text))
    assert (found.sequence, found.source) == (sequence, source)
    assert bool(found.notes) == (source == "inferred")


def test_a_wrong_description_does_not_win() -> None:
    found = classify(mr("SE", 5000, 99, text="T1 axial"))
    assert (found.sequence, found.source) == ("T2", "inferred")
    assert "T1" in found.notes[0] and "T2" in found.notes[0]


def test_nothing_is_claimed_without_a_reason() -> None:
    assert classify(Acquisition("MR")).sequence == "OTHER"
    assert classify(Acquisition("MR", text="axial")).sequence == "OTHER"
    assert classify(mr("GR EP", 2000, 30)).sequence == "OTHER"
    assert classify(Acquisition("US", text="T1")).sequence == "OTHER"
    only_text = classify(Acquisition("MR", text="T2 tse tra"))
    assert (only_text.sequence, only_text.source) == ("T2", "inferred")


def test_computed_tomography() -> None:
    plain = classify(Acquisition("CT", text="Head 5mm"))
    assert (plain.sequence, plain.source) == ("CT", "header")
    vessels = classify(Acquisition("CT", text="CTA head and neck", agent="Iohexol"))
    assert (vessels.sequence, vessels.source, vessels.contrast) == ("CTA", "header", True)
    assert classify(Acquisition("CT", text="CTA head")).source == "inferred"
    assert modality_of("CTA") == "CT" and modality_of("FLAIR") == "MR" and modality_of("OTHER") == "OTHER"


@pytest.mark.parametrize(
    ("value", "given"),
    [(None, None), ("", False), ("NO", False), ("n/a", False), ("Gadovist", True), ("OMNIPAQUE 350", True)],
)
def test_agent_field(value: str | None, given: bool | None) -> None:
    assert agent_given(value) is given


@pytest.mark.parametrize(
    ("name", "sequence"),
    [
        ("sub-01_T1w", "T1"),
        ("sub-01_ce-gadolinium_T1w", "T1C"),
        ("sub-01_T2w", "T2"),
        ("sub-01_FLAIR", "FLAIR"),
        ("sub-01_dir-AP_dwi", "DWI"),
        ("BraTS-GLI-00001-000-t1n", "T1"),
        ("BraTS-GLI-00001-000-t1c", "T1C"),
        ("BraTS-GLI-00001-000-t2w", "T2"),
        ("BraTS-GLI-00001-000-t2f", "FLAIR"),
        ("BraTS20_Training_001_t1ce", "T1C"),
        ("mprage_postcontrast", "T1C"),
        ("Ax T2 FLAIR", "FLAIR"),
        ("CTA_head", "CTA"),
        ("ct bone", "CT"),
        ("ADC map", "ADC"),
        ("tof_3d", "MRA"),
        ("sag T2 STIR", "T2"),
        ("result", None),
        ("contact", None),
        ("image_2", None),
    ],
)
def test_file_names(name: str, sequence: str | None) -> None:
    assert sequence_from_text(name) == sequence
