"""Reformats, projections, maps and phase images: named for what they show and linked to their source.

The headers follow those of a clinical examination: the contrast agent is mentioned only in the
description of the acquired series, and a b-value of zero is written into every image.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import nibabel as nib
import numpy as np
import pytest
from dicom_factory import Series, markers
from imaging_helpers import codes, ingest, only, world
from pydicom.dataset import Dataset
from pydicom.sequence import Sequence
from pydicom.uid import generate_uid

from neuroptra.imaging.types import IngestResult, Volume

STUDY, SPACE = generate_uid(), generate_uid()
ACQUIRED = ("ORIGINAL", "PRIMARY", "M", "FFE")
REFORMAT = ("DERIVED", "PRIMARY", "MPR", "M", "FFE")
T1 = {
    "ScanningSequence": "GR",
    "SequenceVariant": "SP",
    "RepetitionTime": 8.1,
    "EchoTime": 3.7,
    "FlipAngle": 8,
}
FLAIR = {"ScanningSequence": ["SE", "IR"], "RepetitionTime": 4800, "EchoTime": 280, "InversionTime": 1650}
ECHO_PLANAR = {"ScanningSequence": ["SE", "EP"], "RepetitionTime": 5200, "EchoTime": 90}
CORONAL = np.array([1.0, 0, 0, 0, 0, -1])


def scan(
    folder: Path,
    name: str,
    acquisition: int | None = None,
    kind: tuple[str, ...] = ACQUIRED,
    timing: dict[str, Any] = T1,
    **more: Any,
) -> Series:
    """A series of one examination. ``acquisition`` stands for its number and time in the header."""
    when = {} if acquisition is None else {"AcquisitionNumber": acquisition, "AcquisitionDate": "20240105"}
    if acquisition is not None:
        when["AcquisitionTime"] = f"10{acquisition:02d}15.25"
    header = {"SeriesDescription": name, "ImageType": list(kind), "DiffusionBValue": 0.0, **timing, **when}
    return Series(
        folder / name.replace(" ", "_"),
        study_uid=STUDY,
        frame_uid=SPACE,
        header=header | more.pop("header", {}),
        **more,
    )


def study(folder: Path, *series: Series) -> dict[str, Volume]:
    """The imported volumes by their description."""
    result = ingest([path for item in series for path in item.write()], folder / "work")
    found = {volume.description: volume for volume in result.volumes}
    assert len(found) == len(result.volumes)
    return found


def source(volume: Volume, volumes: list[Volume]) -> str | None:
    return None if volume.derived_from is None else volumes[volume.derived_from].description


@pytest.mark.parametrize("backwards", [False, True])
def test_reformats_are_labeled_like_the_series_they_were_made_from(tmp_path: Path, backwards: bool) -> None:
    series = [
        scan(tmp_path, "Sag T1 3D", 7),
        scan(tmp_path, "Post Sag T1 3D", 8),
        scan(tmp_path, "Cor T1 mpr", 8, REFORMAT, orientation=CORONAL),
        scan(tmp_path, "Ax T1 mpr", 8, REFORMAT),
        scan(tmp_path, "Post Sag Flair 3D", 9, ("ORIGINAL", "PRIMARY", "M", "IR"), FLAIR),
        scan(tmp_path, "Ax Flair mpr", 9, ("DERIVED", "PRIMARY", "MPR", "M", "IR"), FLAIR),
    ]
    files = [path for item in (reversed(series) if backwards else series) for path in item.write()]
    plain = tmp_path / "t2.nii.gz"
    nib.Nifti1Image(np.random.default_rng(1).normal(100, 9, (20, 20, 20)), np.eye(4)).to_filename(plain)
    volumes = ingest([plain, *files], tmp_path / "work").volumes
    found = {volume.description: volume for volume in volumes}

    expected = {
        "Sag T1 3D": ("T1", None, None),
        "Post Sag T1 3D": ("T1C", True, None),
        "Cor T1 mpr": ("T1C", True, "Post Sag T1 3D"),
        "Ax T1 mpr": ("T1C", True, "Post Sag T1 3D"),
        "Post Sag Flair 3D": ("FLAIR", True, None),
        "Ax Flair mpr": ("FLAIR", True, "Post Sag Flair 3D"),
        "t2": ("T2", None, None),
    }
    assert {
        name: (volume.sequence, volume.metadata.get("contrast_agent"), source(volume, volumes))
        for name, volume in found.items()
    } == expected
    reformat = found["Cor T1 mpr"]
    assert reformat.metadata["role"] == "reformat"
    assert reformat.metadata["derived_from"] == "Post Sag T1 3D"
    note = next(item for item in reformat.warnings if item.code == "calculated_series")
    assert note.severity == "info" and "'Post Sag T1 3D'" in note.message
    assert "calculated_series" not in codes(found["Post Sag T1 3D"].warnings)


def test_the_source_named_in_the_header_counts_without_any_times(tmp_path: Path) -> None:
    before, after = scan(tmp_path, "Sag T1 3D"), scan(tmp_path, "Post Sag T1 3D")
    paths = before.write()
    uids: list[str] = []

    def remember(_: int, ds: Dataset) -> Dataset:
        uids.append(ds.SOPInstanceUID)
        return ds

    def refer(index: int, ds: Dataset) -> Dataset:
        item = Dataset()
        item.ReferencedSOPClassUID, item.ReferencedSOPInstanceUID = ds.SOPClassUID, uids[index]
        ds.SourceImageSequence = Sequence([item])
        return ds

    paths += after.write(remember)
    paths += scan(tmp_path, "Cor T1 mpr", None, REFORMAT, orientation=CORONAL).write(refer)
    volumes = ingest(paths, tmp_path / "work").volumes
    reformat = next(volume for volume in volumes if volume.description == "Cor T1 mpr")
    assert (reformat.sequence, source(reformat, volumes)) == ("T1C", "Post Sag T1 3D")


@pytest.mark.parametrize("times", ["missing", "all the same", "zero"])
def test_a_reformat_without_a_certain_source_is_not_called_unenhanced(tmp_path: Path, times: str) -> None:
    """Anonymized headers often have no usable times: then nothing may be concluded from them."""
    header = {"all the same": {"AcquisitionTime": "120000"}, "zero": {"AcquisitionTime": "000000"}}.get(
        times, {}
    )
    found = study(
        tmp_path,
        scan(tmp_path, "Sag T1 3D", header=header),
        scan(tmp_path, "Post Sag T1 3D", header=header),
        scan(tmp_path, "Ax T1 mpr", None, REFORMAT, header=header),
    )
    reformat = found["Ax T1 mpr"]
    assert reformat.derived_from is None and "contrast_agent" not in reformat.metadata
    assert (reformat.sequence, reformat.sequence_source) == ("T1", "inferred")
    assert next(item for item in reformat.warnings if item.code == "contrast_unknown").severity == "warning"
    assert found["Post Sag T1 3D"].sequence == "T1C" and found["Sag T1 3D"].sequence == "T1"


def test_what_only_the_reformat_says_holds_for_its_source_too(tmp_path: Path) -> None:
    found = study(
        tmp_path, scan(tmp_path, "Sag T1 3D", 8), scan(tmp_path, "Ax T1 mpr post contrast", 8, REFORMAT)
    )
    acquired = found["Sag T1 3D"]
    assert (acquired.sequence, acquired.sequence_source) == ("T1C", "inferred")
    assert acquired.metadata["contrast_agent"] is True and "contrast_taken_over" in codes(acquired.warnings)
    assert found["Ax T1 mpr post contrast"].sequence == "T1C"


def test_a_contradiction_about_contrast_agent_is_reported_and_not_decided(tmp_path: Path) -> None:
    found = study(
        tmp_path,
        scan(tmp_path, "Post Sag T1 3D", 8),
        scan(tmp_path, "Ax T1 mpr without contrast", 8, REFORMAT),
    )
    assert found["Post Sag T1 3D"].sequence == "T1C"
    reformat = found["Ax T1 mpr without contrast"]
    assert reformat.sequence == "T1"
    note = next(item for item in reformat.warnings if item.code == "calculated_series")
    assert note.severity == "warning" and "disagree" in note.message


def test_acquired_images_are_not_called_reformats(tmp_path: Path) -> None:
    """Some collections write "MPR" into the type of every image, and "mpr" into names for "mprage"."""
    found = study(
        tmp_path,
        scan(tmp_path, "Ax T1 mpr", 3, ("ORIGINAL", "PRIMARY", "M", "ND")),
        scan(tmp_path, "Sag T1 3D", 4, ("ORIGINAL", "PRIMARY", "MPR")),
    )
    assert set(found) == {"Ax T1 mpr", "Sag T1 3D"}
    assert not any("role" in volume.metadata or volume.warnings for volume in found.values())


def test_a_ct_reformat_belongs_to_the_reconstruction_with_its_kernel(tmp_path: Path) -> None:
    def head(name: str, kind: tuple[str, ...], kernel: str, **more: Any) -> Series:
        header = {"ConvolutionKernel": kernel}
        return scan(
            tmp_path,
            name,
            2,
            kind,
            {},
            modality="CT",
            intercept=-1024.0,
            dtype="uint16",
            header=header,
            **more,
        )

    acquired = ("ORIGINAL", "PRIMARY", "AXIAL", "CT_SOM5 SPI")
    volumes = ingest(
        [
            path
            for item in (
                head("Head without", acquired, "H31s"),
                head("Head without bone", acquired, "H70h"),
                head(
                    "Cor head", ("DERIVED", "SECONDARY", "AXIAL", "CT_SOM5 MPR"), "H31s", orientation=CORONAL
                ),
                head("Cor head smooth", ("DERIVED", "SECONDARY", "AXIAL", "CT_SOM5 MPR"), "H20s"),
            )
            for path in item.write()
        ],
        tmp_path / "work",
    ).volumes
    assert {volume.description: source(volume, volumes) for volume in volumes} == {
        "Head without": None,
        "Head without bone": None,
        "Cor head (reformat)": "Head without",
        "Cor head smooth (reformat)": None,
    }
    assert {volume.sequence for volume in volumes} == {"CT"}
    assert volumes[2].metadata["contrast_agent"] is False


def test_the_choice_of_the_user_is_never_overridden(tmp_path: Path) -> None:
    files = scan(tmp_path, "Post Sag T1 3D", 8).write() + scan(tmp_path, "Ax T1 mpr", 8, REFORMAT).write()
    result: IngestResult = ingest(files, tmp_path / "work", sequence="T1")
    assert [(volume.sequence, volume.sequence_source) for volume in result.volumes] == [("T1", "user")] * 2


def test_diffusion_maps_are_told_apart(tmp_path: Path) -> None:
    """Four series of one scan whose names lose the part that tells what they show."""

    def with_background(slope: float, offset: float) -> dict[str, Any]:
        def scene(points: np.ndarray) -> np.ndarray:
            return np.where(markers(points) > 0, markers(points), offset)  # stored as zero

        return {"scene": scene, "slope": slope, "intercept": offset, "dtype": "uint16"}

    adc = ("DERIVED", "PRIMARY", "ADC", "ADC", "UNSPECIFIED")
    exponential = ("DERIVED", "PRIMARY", "EADC", "EADC", "UNSPECIFIED")
    anisotropy = ("DERIVED", "PRIMARY", "FA", "FA", "UNSPECIFIED")
    mean = ("DERIVED", "PRIMARY", "M", "M", "UNSPECIFIED")
    found = study(
        tmp_path,
        scan(
            tmp_path,
            "dADC Ax DTI Low",
            3,
            adc,
            ECHO_PLANAR,
            header={"RescaleType": "10^-6 mm^2/s"},
            **with_background(0.95, -23.1984),
        ),
        scan(
            tmp_path,
            "eeADC Ax DTI Low",
            3,
            exponential,
            ECHO_PLANAR,
            header={"RescaleType": "normalized"},
            **with_background(0.25, -6.005),
        ),
        scan(tmp_path, "isoISO Ax DTI Low", 3, mean, ECHO_PLANAR, header={"DiffusionBValue": 1000.0}),
        scan(tmp_path, "faFA Ax DTI Low", 3, anisotropy, ECHO_PLANAR),
    )
    assert {name: (volume.sequence, volume.unit) for name, volume in found.items()} == {
        "Ax DTI Low (apparent diffusion coefficient)": ("ADC", "10⁻⁶ mm²/s"),
        "Ax DTI Low (exponential ADC)": ("OTHER", "a.u."),
        "Ax DTI Low (mean of all directions, b 1000)": ("DWI", "a.u."),
        "Ax DTI Low (fractional anisotropy)": ("DTI", "a.u."),
    }
    for volume in list(found.values())[:2]:
        # A stored zero means that nothing was calculated there, not a negative coefficient
        assert volume.data.min() == 0 and volume.data[0, 0, 0] == 0
        assert volume.data.max() == pytest.approx(1000, abs=0.5)
    assert all(volume.derived_from is None for volume in found.values())  # the acquired series is missing
    assert "exponential_adc" in codes(found["Ax DTI Low (exponential ADC)"].warnings)


@pytest.mark.parametrize(
    ("name", "header", "expected"),
    [
        ("Ax DWI", {}, "Ax DWI (mean of all directions, b 1000)"),
        (
            "Ax DWI",
            {"DiffusionGradientOrientation": [0.0, 0.0, 0.0]},
            "Ax DWI (mean of all directions, b 1000)",
        ),
        (
            "Ax DWI",
            {"DiffusionGradientOrientation": [1.0, 0.0, 0.0], "DiffusionDirectionality": "ISOTROPIC"},
            "Ax DWI (mean of all directions, b 1000)",
        ),
        (
            "isoISO Ax DWI",
            {"DiffusionGradientOrientation": [1.0, 0.0, 0.0]},
            "Ax DWI (mean of all directions, b 1000)",
        ),
        ("Ax DWI", {"DiffusionGradientOrientation": [1.0, 0.0, 0.0]}, "Ax DWI"),
        ("Ax DWI TRACEW", {}, "Ax DWI TRACEW"),
    ],
)
def test_the_mean_of_all_directions_is_named(tmp_path: Path, name: str, header: Any, expected: str) -> None:
    kind = ("DERIVED", "PRIMARY", "M", "M", "UNSPECIFIED")
    header = {"DiffusionBValue": 1000.0} | header
    volume = only(
        ingest(scan(tmp_path, name, 3, kind, ECHO_PLANAR, header=header).write(), tmp_path / "work")
    )
    assert (volume.description, volume.sequence) == (expected, "DWI")
    assert volume.metadata.get("role") == ("average" if "mean" in expected or "TRACEW" in expected else None)


@pytest.mark.parametrize(("kind", "lowest"), [("DERIVED", 0.0), ("ORIGINAL", -8.0)])
def test_places_without_a_value_do_not_change_from_slice_to_slice(
    tmp_path: Path, kind: str, lowest: float
) -> None:
    """Every slice has its own offset. A stored zero is no value in calculated images only."""

    def scale(index: int, ds: Dataset) -> Dataset:
        stored = np.frombuffer(ds.PixelData, "<i2")
        ds.RescaleSlope, ds.RescaleIntercept = "1", str(-8 + index % 5)
        ds.PixelData = np.where(stored > 0, stored + 8 - index % 5, 0).astype("<i2").tobytes()
        return ds

    series = scan(
        tmp_path, "Ax DWI", 3, (kind, "PRIMARY", "M"), ECHO_PLANAR, header={"DiffusionBValue": 1000.0}
    )
    volume = only(ingest(series.write(scale), tmp_path / "work"))
    assert volume.data.min() == lowest
    tissue = volume.data[markers(world(volume.dims, volume.affine)) > 0]
    assert set(np.unique(tissue)) == {100, 400, 700, 1000}  # nothing else was touched


@pytest.mark.parametrize("told_by", ["image type", "component", "unit", "offset"])
def test_magnitude_and_phase_of_one_series_are_two_images(tmp_path: Path, told_by: str) -> None:
    """Susceptibility-weighted images come as magnitudes followed by phases at the same positions."""
    header = {"component": {"ComplexImageComponent": "PHASE"}, "unit": {"RescaleType": "mrad"}}
    timing = {"ScanningSequence": "GR", "RepetitionTime": 31, "FlipAngle": 17}
    kinds = [("ORIGINAL", "PRIMARY", part, part, "FFE") for part in ("SW_M", "SW_P")]
    first = scan(tmp_path, "Ax SWI", 5, kinds[0], timing)
    second = scan(
        tmp_path / "phase",
        "Ax SWI",
        5,
        kinds[told_by == "image type"],
        timing,
        scene=lambda points: 3 * markers(points) - 2000 if told_by != "unit" else markers(points),
        slope=1.5,
        intercept=0.0 if told_by == "unit" else -3142.0,
        series_uid=first.series_uid,
        number_from=34,
        header=header.get(told_by, {}),
    )
    volumes = ingest(first.write() + second.write(), tmp_path / "work").volumes
    assert [volume.frames for volume in volumes] == [1, 1]
    assert not any("frame_spacing_s" in volume.metadata for volume in volumes)
    magnitude, phase = volumes
    assert magnitude.sequence == "SWI" and magnitude.data.min() == 0
    if told_by == "offset":
        assert magnitude.description == "Ax SWI"
        assert phase.description == "Ax SWI (values below zero, probably phase)"
    else:
        assert magnitude.description == "Ax SWI (magnitude)"
        assert (phase.description, phase.sequence) == ("Ax SWI (phase)", "OTHER")
        assert phase.unit == ("mrad" if told_by == "unit" else "a.u.")


def test_images_that_differ_in_nothing_known_are_not_called_a_time_series(tmp_path: Path) -> None:
    first = scan(tmp_path, "Ax SWI", 5)
    second = scan(tmp_path / "again", "Ax SWI", 5, series_uid=first.series_uid, number_from=34, slope=2.0)
    second.scene = lambda points: 2 * markers(points)
    volume = only(ingest(first.write() + second.write(), tmp_path / "work"))
    assert volume.frames == 2 and "frame_spacing_s" not in volume.metadata
    assert "unexplained_images" in codes(volume.warnings)


def test_the_time_between_frames_comes_from_times(tmp_path: Path) -> None:
    def dynamic(folder: Path, timing: dict[str, Any], clock: bool) -> Volume:
        uid = generate_uid()
        files: list[Path] = []
        for number in range(3):
            when = {"AcquisitionTime": f"1000{12 * number:02d}.5"} if clock else {}
            part = scan(folder / str(number), "Ax dynamic", None, timing=timing, header=when, series_uid=uid)
            part.number_from = 1 + 33 * number
            part.scene = lambda points, number=number: (1 + number) * markers(points)
            files += part.write()
        return only(ingest(files, folder / "work"))

    perfusion = dynamic(tmp_path / "a", T1, clock=True)
    assert perfusion.frames == 3 and perfusion.metadata["frame_spacing_s"] == 12.0
    echo_planar = {"ScanningSequence": "EP", "RepetitionTime": 2000, "EchoTime": 30}
    functional = dynamic(tmp_path / "b", echo_planar, clock=False)
    assert functional.metadata["frame_spacing_s"] == 2.0
    unknown = dynamic(tmp_path / "c", T1, clock=False)
    assert "frame_spacing_s" not in unknown.metadata and "unexplained_images" in codes(unknown.warnings)
    assert "unexplained_images" not in codes(perfusion.warnings) | codes(functional.warnings)


def test_a_projection_says_that_its_slices_are_slabs(tmp_path: Path) -> None:
    timing = {"ScanningSequence": "GR", "RepetitionTime": 31, "FlipAngle": 17}
    found = study(
        tmp_path,
        scan(tmp_path, "Ax SWI", 5, ("ORIGINAL", "PRIMARY", "SW_M", "SW_M", "FFE"), timing),
        scan(
            tmp_path,
            "SWI-MIP",
            5,
            ("DERIVED", "PRIMARY", "MIN_IP", "SW_M", "FFE"),
            timing,
            header={"SliceThickness": "10"},
        ),
    )
    projection = found["SWI MIP (minimum intensity projection)"]
    assert projection.sequence == "SWI" and projection.metadata["derived_from"] == "Ax SWI"
    note = next(item for item in projection.warnings if item.code == "projection")
    assert note.severity == "warning" and "10 mm" in note.message


@pytest.mark.parametrize(
    ("name", "beside", "expected"),
    [
        ("TOF_3D_MIP", {}, True),
        ("sub-01_desc-mIP_angio", {}, True),
        ("TOF_3D", {"ImageType": ["DERIVED", "PRIMARY", "PROJECTION IMAGE", "MIP"]}, True),
        ("TOF_3D", {"SeriesDescription": "TOF maximum intensity projection"}, True),
        ("TOF_3D", {"ImageType": ["ORIGINAL", "PRIMARY", "M", "TOF"]}, False),
        ("TOF_mippy_ship", {}, False),
        ("TOF_3D_PJN", {}, True),
        ("TOF_3D_for_MIP", {}, False),
        ("projection_fibers", {}, False),
        ("TOF_projections", {}, True),
        ("SWI_collapsed", {}, True),
        ("max_projection", {}, True),
        ("Collapse", {"SeriesDescription": "Collapse", "ProtocolName": "TOF 3D"}, True),
        # A tract, a reconstruction of CT, and images of several slices at once
        ("thalamic_projections", {}, False),
        ("CT_filtered_back_projection", {}, False),
        ("CTA_back_projection", {}, False),
        ("T2_multiband_collapsed", {}, False),
    ],
)
def test_a_projection_in_a_file_without_a_header(
    tmp_path: Path, name: str, beside: dict[str, Any], expected: bool
) -> None:
    """NIfTI files say it in their name or in the file beside them. Nothing can be measured in them."""
    path = tmp_path / "in" / f"{name}.nii.gz"
    path.parent.mkdir()
    data = (np.random.default_rng(1).random((12, 12, 12)) * 100).astype(np.int16)
    nib.save(nib.Nifti1Image(data, np.eye(4)), path)
    files = [path]
    if beside:
        files.append(path.with_name(f"{name}.json"))
        files[1].write_text(json.dumps({"Modality": "MR", "EchoTime": 0.003, **beside}))
    volume = only(ingest(files, tmp_path / "work"))
    assert (volume.metadata.get("role") == "projection") == expected
    assert ("projection" in codes(volume.warnings)) == expected
