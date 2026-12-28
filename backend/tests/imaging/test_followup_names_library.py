"""Names of files and series, archives, and what an import says about files it left out."""

from __future__ import annotations

import json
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
import pytest
import trimesh
from dicom_factory import Series, ramp
from imaging_helpers import ingest, only

from neuroptra.imaging.archive import InputFile, Limits, Refused, unpack
from neuroptra.imaging.dicom_read import DicomResult
from neuroptra.imaging.naming import (
    body_part,
    clean_description,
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
    assert result.rejected == [("4 other files", LEFT_OUT)]
    assert places(result.rejected[0]) == (([0], [0]) if packed else ([0, 1, 3, 4], []))


def test_an_upload_without_any_image_says_what_it_held(tmp_path: Path) -> None:
    [path] = written(tmp_path, {"readme.txt": b"Read this first."})
    assert ingest([path], tmp_path / "work").rejected == [("1 other file", LEFT_OUT)]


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


@pytest.mark.parametrize("name", ["CTA_pre_coil", "CTA_without_bone", "CTA_w/o_bone", "CTA_pre_clipping"])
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


def test_an_angiography_of_an_mr_scanner_stays_one(tmp_path: Path) -> None:
    [path] = written(tmp_path, {"angio_head.nii": nifti()})
    assert only(ingest([path], tmp_path / "work")).sequence == "MRA"


def test_a_ct_by_its_name_is_judged_like_one_by_its_values(tmp_path: Path) -> None:
    """The values of this one do not tell, for example because the air was cut off."""
    for name, sequence in (("CT_angio_head", "CTA"), ("AngioCT", "CTA"), ("CT_angioma_pre_op", "CT")):
        [path] = written(tmp_path, {f"{name}.nii": nifti()})
        volume = only(ingest([path], tmp_path / f"work_{name}"))
        assert (volume.modality, volume.sequence) == ("CT", sequence), name
