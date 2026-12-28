"""DICOM import against analytic scenes: geometry, sorting, splitting, damaged and odd series."""

from __future__ import annotations

from pathlib import Path

import numpy as np
import pydicom
import pytest
from dicom_factory import SCREENSHOT, Series, enhanced, markers, ramp
from imaging_helpers import codes, errors, ingest, only
from pydicom.dataset import Dataset
from pydicom.sequence import Sequence
from pydicom.uid import (
    DeflatedExplicitVRLittleEndian,
    ExplicitVRBigEndian,
    ImplicitVRLittleEndian,
    JPEG2000Lossless,
    RLELossless,
    generate_uid,
)
from scipy.spatial.transform import Rotation

TURN = Rotation.from_euler("xyz", [20, -15, 10], degrees=True).as_matrix()
AXIAL = np.array([1.0, 0, 0, 0, 1, 0])
SAGITTAL = np.array([0.0, 1, 0, 0, 0, -1])
CORONAL = np.array([1.0, 0, 0, 0, 0, -1])


@pytest.mark.parametrize(
    ("orientation", "plane"),
    [
        (AXIAL, "axial"),
        (np.array([-1.0, 0, 0, 0, -1, 0]), "axial"),  # patient on the stomach
        (np.array([-1.0, 0, 0, 0, 1, 0]), "axial"),  # feet first
        (SAGITTAL, "sagittal"),
        (CORONAL, "coronal"),
        (np.concatenate([TURN @ SAGITTAL[:3], TURN @ SAGITTAL[3:]]), "sagittal"),
        (np.concatenate([TURN @ AXIAL[:3], TURN @ AXIAL[3:]]), "axial"),
    ],
)
def test_every_orientation_puts_each_voxel_where_it_was(
    tmp_path: Path, orientation: np.ndarray, plane: str
) -> None:
    series = Series(tmp_path / "in", orientation=orientation)
    volume = only(ingest(series.write(), tmp_path / "work"))
    assert errors(volume, markers).max() <= 1
    # Canonical order: +i right, +j anterior, +k superior
    assert (np.diag(volume.affine[:3, :3]) > 0).all()
    assert volume.data.dtype == np.int16
    assert volume.acquisition_plane == plane
    assert len(volume.source_files) == 33


def test_enhanced_multiframe_equals_the_single_frames(tmp_path: Path) -> None:
    series = Series(tmp_path / "in")
    single = only(ingest(series.write(), tmp_path / "a"))
    multi = only(ingest([enhanced(series, tmp_path / "enhanced.dcm")], tmp_path / "b"))
    assert np.array_equal(single.data, multi.data)
    np.testing.assert_allclose(single.affine, multi.affine, atol=1e-6)


@pytest.mark.parametrize("degrees", [-20, 8, 15])
def test_gantry_tilt_is_corrected_and_reported(tmp_path: Path, degrees: float) -> None:
    angle = np.radians(degrees)
    series = Series(
        tmp_path / "in",
        modality="CT",
        scene=ramp,
        orientation=np.array([1.0, 0, 0, 0, np.cos(angle), np.sin(angle)]),
        direction=np.array([0, 0, 1.0]),
        intercept=-1024,
        dtype="uint16",
        header={"GantryDetectorTilt": str(degrees)},
    )
    volume = only(ingest(series.write(), tmp_path / "work"))
    inside = volume.data > -1000
    assert errors(volume, ramp)[inside].max() < 2.5  # in a scene that changes by up to 7 per voxel
    assert inside.mean() > 0.7
    assert "gantry_tilt" in codes(volume.warnings)
    axes = volume.affine[:3, :3] / np.linalg.norm(volume.affine[:3, :3], axis=0)
    np.testing.assert_allclose(axes.T @ axes, np.eye(3), atol=1e-9)  # no shear left in the grid


def test_missing_slices_stay_empty_at_their_place(tmp_path: Path) -> None:
    series = Series(tmp_path / "in")
    files = series.write(lambda index, ds: None if index in (10, 11, 20) else ds)
    volume = only(ingest(files, tmp_path / "work"))
    assert volume.dims[2] == 33
    assert np.flatnonzero(~volume.data.any(axis=(0, 1))).tolist() == [10, 11, 20]
    present = np.delete(errors(volume, markers), [10, 11, 20], axis=2)
    assert present.max() <= 1
    found = next(warning for warning in volume.warnings if warning.code == "missing_slices")
    assert found.severity == "error"
    assert "3" in found.message


def test_a_series_that_lacks_every_fourth_slice_says_so(tmp_path: Path) -> None:
    """Seen in a public archive: too many holes to leave them empty."""
    series = Series(tmp_path / "in", scene=ramp)
    files = series.write(lambda index, ds: None if index % 4 == 3 else ds)
    volume = only(ingest(files, tmp_path / "work"))
    assert volume.dims[2] == 33 and errors(volume, ramp).max() <= 1.5
    [found] = [warning for warning in volume.warnings if warning.code == "uneven_spacing"]
    assert "8 of 33 slices seem to be missing" in found.message and "interpolated" in found.message


def test_thicker_slices_in_one_part_are_not_called_missing(tmp_path: Path) -> None:
    """A usual way to scan a head: thin slices through the base of the skull, thicker ones above."""
    offsets = np.concatenate([np.arange(-45, 0, 2.5), np.arange(0, 50, 5.0)])
    series = Series(tmp_path / "in", scene=ramp, offsets=offsets, header={"SliceThickness": "2.5"})
    volume = only(ingest(series.write(), tmp_path / "work"))
    assert errors(volume, ramp).max() <= 1.5
    [found] = [warning for warning in volume.warnings if warning.code == "uneven_spacing"]
    assert "missing" not in found.message and "2.50 to 5.00 mm" in found.message


def test_uneven_spacing_is_resampled_and_reported(tmp_path: Path) -> None:
    offsets = np.concatenate([np.arange(-48, 0, 2.5), np.arange(0, 50, 5.0)])
    series = Series(tmp_path / "in", scene=ramp, offsets=offsets, header={"SliceThickness": "5"})
    volume = only(ingest(series.write(), tmp_path / "work"))
    assert errors(volume, ramp).max() < 1.5
    assert any("spac" in warning.code for warning in volume.warnings)


def test_separate_blocks_become_separate_volumes(tmp_path: Path) -> None:
    offsets = np.concatenate([np.arange(-48, -30, 3.0), np.arange(10, 40, 3.0)])
    result = ingest(Series(tmp_path / "in", offsets=offsets).write(), tmp_path / "work")
    assert sorted(volume.dims[2] for volume in result.volumes) == [6, 10]
    assert all(errors(volume, markers).max() <= 1 for volume in result.volumes)


def test_instance_numbers_do_not_matter(tmp_path: Path) -> None:
    def scramble(index: int, ds: Dataset) -> Dataset:
        ds.InstanceNumber = (index * 7) % 33 if index % 3 else 1
        return ds

    volume = only(ingest(Series(tmp_path / "in").write(scramble), tmp_path / "work"))
    assert errors(volume, markers).max() <= 1


def test_too_few_slices_and_localizers_are_rejected(tmp_path: Path) -> None:
    few = ingest(Series(tmp_path / "few", offsets=[0, 3, 6]).write(), tmp_path / "a")
    assert not few.volumes and "slices" in few.rejected[0][1]
    files: list[Path] = []
    for number, orientation in enumerate((AXIAL, SAGITTAL, CORONAL)):
        files += Series(
            tmp_path / "loc",
            orientation=orientation,
            offsets=[-10, 0, 10],
            series_uid="1.2.3",
            prefix=f"p{number}_",
        ).write()
    planes = ingest(files, tmp_path / "b")
    assert not planes.volumes and "directions" in planes.rejected[0][1]


def test_screenshots_dose_reports_and_mosaics_are_rejected_with_a_reason(tmp_path: Path) -> None:
    def screenshot(_: int, ds: Dataset) -> Dataset:
        ds.SOPClassUID = SCREENSHOT
        ds.file_meta.MediaStorageSOPClassUID = SCREENSHOT
        for keyword in ("ImagePositionPatient", "ImageOrientationPatient"):
            delattr(ds, keyword)
        return ds

    def mosaic(_: int, ds: Dataset) -> Dataset:
        ds.ImageType = ["ORIGINAL", "PRIMARY", "M", "MOSAIC"]
        return ds

    def color(_: int, ds: Dataset) -> Dataset:
        ds.SamplesPerPixel, ds.PhotometricInterpretation, ds.PlanarConfiguration = 3, "RGB", 0
        ds.PixelData = bytes(ds.Rows * ds.Columns * 3)
        ds.BitsAllocated = ds.BitsStored = 8
        ds.HighBit, ds.PixelRepresentation = 7, 0
        return ds

    report = Dataset()
    report.SOPClassUID = "1.2.840.10008.5.1.4.1.1.88.67"  # radiation dose report
    report.SOPInstanceUID, report.SeriesInstanceUID = generate_uid(), generate_uid()
    report.StudyInstanceUID, report.Modality = generate_uid(), "SR"
    path = tmp_path / "report.dcm"
    from dicom_factory import meta

    report.file_meta = meta(report)
    pydicom.dcmwrite(path, report, enforce_file_format=True)

    for name, files in (
        ("screenshot", Series(tmp_path / "shot").write(screenshot)),
        ("mosaic", Series(tmp_path / "mosaic").write(mosaic)),
        ("color", Series(tmp_path / "color").write(color)),
        ("report", [path]),
    ):
        result = ingest(files, tmp_path / f"work_{name}")
        assert not result.volumes, name
        assert result.rejected and len(result.rejected[0][1]) > 20, name


@pytest.mark.parametrize(
    ("sop_class", "hint"),
    [
        ("1.2.840.10008.5.1.4.1.1.481.3", "Convert them to a mask"),  # contours of radiotherapy planning
        ("1.2.840.10008.5.1.4.1.1.481.2", "Radiotherapy"),
        ("1.2.840.10008.5.1.4.1.1.104.1", "documents"),
        ("1.2.840.10008.5.1.4.1.1.11.1", "Presentation"),
        ("1.2.840.10008.5.1.4.1.1.66.5", "STL"),
        ("1.2.840.10008.5.1.4.1.1.66.1", "registration"),
        ("1.2.840.10008.5.1.4.1.1.1.1", "radiographs"),
        ("1.2.840.10008.5.1.4.1.1.12.1", "angiography"),
        ("1.2.840.10008.5.1.4.1.1.6.1", "Ultrasound"),
    ],
)
def test_other_dicom_objects_are_named(tmp_path: Path, sop_class: str, hint: str) -> None:
    def other(_: int, ds: Dataset) -> Dataset:
        ds.SOPClassUID = ds.file_meta.MediaStorageSOPClassUID = sop_class
        return ds

    result = ingest(Series(tmp_path / "in").write(other)[:1], tmp_path / "work")
    assert not result.volumes and not result.masks
    assert [reason for _, reason in result.rejected if hint in reason], result.rejected


def test_positron_emission_images_are_volumes(tmp_path: Path) -> None:
    """Their object class begins with the digits of the class for plain radiographs."""

    def pet(_: int, ds: Dataset) -> Dataset:
        ds.SOPClassUID = ds.file_meta.MediaStorageSOPClassUID = "1.2.840.10008.5.1.4.1.1.128"
        ds.Modality = "PT"
        return ds

    volume = only(ingest(Series(tmp_path / "in").write(pet), tmp_path / "work"))
    assert (volume.modality, volume.sequence) == ("OTHER", "OTHER")


def test_the_same_series_sent_twice_is_imported_once(tmp_path: Path) -> None:
    first = Series(tmp_path / "one")
    again = Series(
        tmp_path / "two",
        series_uid=first.series_uid,
        study_uid=first.study_uid,
        frame_uid=first.frame_uid,
    )
    result = ingest(first.write() + again.write(), tmp_path / "work")
    assert len(result.volumes) == 1
    assert result.volumes[0].frames == 1
    assert errors(result.volumes[0], markers).max() <= 1


def test_echoes_of_one_series_are_split_and_classified(tmp_path: Path) -> None:
    header = {"RepetitionTime": "3000", "ScanningSequence": "SE"}
    first = Series(tmp_path / "e1", header={**header, "EchoTime": "20"})
    second = Series(
        tmp_path / "e2",
        series_uid=first.series_uid,
        study_uid=first.study_uid,
        frame_uid=first.frame_uid,
        header={**header, "EchoTime": "90"},
    )
    result = ingest(first.write() + second.write(), tmp_path / "work")
    assert sorted(volume.sequence for volume in result.volumes) == ["PD", "T2"]


def test_truncated_files_are_named_and_leave_a_gap(tmp_path: Path) -> None:
    files = Series(tmp_path / "in").write()
    victim = files[5]
    victim.write_bytes(victim.read_bytes()[:-2000])
    result = ingest(files, tmp_path / "work")
    assert len(result.volumes) == 1
    assert {"undecodable_images"} <= codes(result.volumes[0].warnings)
    assert [name for name, _ in result.rejected] == [victim.name]
    assert np.count_nonzero(~result.volumes[0].data.any(axis=(0, 1))) == 1


def test_values_are_rescaled_per_slice_without_loss(tmp_path: Path) -> None:
    def rescale(index: int, ds: Dataset) -> Dataset:
        # PET-like scaling: another slope in every slice
        slope = 1 + index % 3
        stored = np.frombuffer(ds.PixelData, "<i2")
        ds.PixelData = (stored // slope).astype("<i2").tobytes()
        ds.RescaleSlope, ds.RescaleIntercept = str(slope), "0"
        return ds

    volume = only(ingest(Series(tmp_path / "in").write(rescale), tmp_path / "work"))
    assert volume.data.dtype == np.int16
    assert errors(volume, markers).max() <= 2  # the integer division above
    half = only(ingest(Series(tmp_path / "half", slope=0.5, intercept=3).write(), tmp_path / "b"))
    assert half.data.dtype == np.float32
    assert errors(half, markers).max() == 0


def test_large_unsigned_values_survive(tmp_path: Path) -> None:
    def bright(points: np.ndarray) -> np.ndarray:
        return markers(points) * 50

    volume = only(ingest(Series(tmp_path / "in", dtype="uint16", scene=bright).write(), tmp_path / "work"))
    assert volume.data.dtype == np.float32
    assert errors(volume, bright).max() == 0


def test_monochrome1_is_turned_so_that_bright_means_bright(tmp_path: Path) -> None:
    normal = only(ingest(Series(tmp_path / "a").write(), tmp_path / "x"))
    header = {"PhotometricInterpretation": "MONOCHROME1"}
    turned = only(ingest(Series(tmp_path / "b", header=header).write(), tmp_path / "y"))
    assert np.array_equal(turned.data, 1000 - normal.data)


@pytest.mark.parametrize(
    "syntax",
    [
        ImplicitVRLittleEndian,
        DeflatedExplicitVRLittleEndian,
        ExplicitVRBigEndian,
        RLELossless,
        JPEG2000Lossless,
    ],
)
def test_transfer_syntaxes_give_identical_voxels(tmp_path: Path, syntax: str) -> None:
    def convert(_: int, ds: Dataset) -> Dataset:
        if syntax in (RLELossless, JPEG2000Lossless):
            ds.compress(syntax)
        else:
            if syntax == ExplicitVRBigEndian:
                ds.PixelData = np.frombuffer(ds.PixelData, "<i2").astype(">i2").tobytes()
            ds.file_meta.TransferSyntaxUID = syntax
        return ds

    volume = only(ingest(Series(tmp_path / "in").write(convert), tmp_path / "work"))
    assert errors(volume, markers).max() <= 1
    # The cleaned copies keep the compressed pixels as they were
    copy = pydicom.dcmread(volume.source_files[0])
    assert copy.file_meta.TransferSyntaxUID == syntax


@pytest.mark.parametrize("name", ["JPEGLosslessProcess14_1", "JPEGLSLossless"])
def test_lossless_jpeg_variants(tmp_path: Path, name: str) -> None:
    gdcm = pytest.importorskip("gdcm")
    files = Series(tmp_path / "in").write()
    for path in files:
        reader = gdcm.ImageReader()
        reader.SetFileName(str(path))
        assert reader.Read()
        change = gdcm.ImageChangeTransferSyntax()
        change.SetTransferSyntax(gdcm.TransferSyntax(getattr(gdcm.TransferSyntax, name)))
        change.SetInput(reader.GetImage())
        assert change.Change()
        writer = gdcm.ImageWriter()
        writer.SetFileName(str(path))
        writer.SetFile(reader.GetFile())
        writer.SetImage(change.GetOutput())
        assert writer.Write()
    volume = only(ingest(files, tmp_path / "work"))
    assert errors(volume, markers).max() <= 1
    assert volume.metadata["compression"].startswith("JPEG")


def _diffusion(folder: Path, change: object = None) -> list[Path]:
    """A series with one unweighted and six weighted volumes, all with the same series UID."""
    base = Series(folder)
    directions = [(1, 0, 0), (0, 1, 0), (0, 0, 1), (1, 1, 0), (0, 1, 1), (1, 0, 1)]
    files: list[Path] = []
    for number, vector in enumerate([None, *directions]):
        weight = 0 if vector is None else 1000

        def label(
            _: int, ds: Dataset, weight: int = weight, vector: object = vector, number: int = number
        ) -> Dataset:
            if change == "private":
                block = ds.private_block(0x0019, "SIEMENS MR HEADER", create=True)
                block.add_new(0x0C, "IS", str(weight))
                if vector is not None:
                    unit = np.asarray(vector, float) / np.linalg.norm(vector)  # type: ignore[arg-type]
                    block.add_new(0x0E, "FD", [float(v) for v in unit])
            else:
                ds.DiffusionBValue = float(weight)
                if vector is not None:
                    unit = np.asarray(vector, float) / np.linalg.norm(vector)  # type: ignore[arg-type]
                    ds.DiffusionGradientOrientation = [float(v) for v in unit]
            stored = np.frombuffer(ds.PixelData, "<i2")
            ds.PixelData = (stored // (1 if weight == 0 else 2 + number)).astype("<i2").tobytes()
            return ds

        files += Series(
            folder,
            series_uid=base.series_uid,
            study_uid=base.study_uid,
            frame_uid=base.frame_uid,
            prefix=f"v{number}_",
            number_from=1 + 33 * number,
        ).write(label)
    return files


@pytest.mark.parametrize("where", ["standard", "private"])
def test_diffusion_series_become_one_volume_with_directions(tmp_path: Path, where: str) -> None:
    volume = only(ingest(_diffusion(tmp_path / "in", where), tmp_path / "work"))
    assert volume.frames == 7
    assert volume.sequence == "DTI"
    assert volume.metadata["b_values"] == [0, 1000, 1000, 1000, 1000, 1000, 1000]
    vectors = np.array(volume.metadata["b_vectors_ras"])
    np.testing.assert_allclose(vectors[1], [-1, 0, 0], atol=1e-3)  # patient left in DICOM
    np.testing.assert_allclose(vectors[3], [0, 0, 1], atol=1e-3)
    assert errors(volume, markers).max() <= 1
    means = volume.data.reshape(-1, 7).mean(axis=0)
    assert (np.diff(means) < 0).all()  # frames kept in the order of the directions


def test_dynamic_series_become_frames_in_time_order(tmp_path: Path) -> None:
    base = Series(tmp_path / "in")
    files: list[Path] = []
    for time in (2, 0, 1):

        def frame(_: int, ds: Dataset, time: int = time) -> Dataset:
            ds.TemporalPositionIdentifier = time + 1
            ds.AcquisitionNumber = time + 1
            ds.AcquisitionTime = f"12000{time}"
            stored = np.frombuffer(ds.PixelData, "<i2")
            ds.PixelData = (stored + 10 * time * (stored > 0)).astype("<i2").tobytes()
            return ds

        files += Series(
            tmp_path / "in",
            series_uid=base.series_uid,
            study_uid=base.study_uid,
            frame_uid=base.frame_uid,
            prefix=f"t{time}_",
            number_from=1 + 33 * time,
        ).write(frame)
    volume = only(ingest(files, tmp_path / "work"))
    assert volume.frames == 3
    maxima = volume.data.reshape(-1, 3).max(axis=0)
    assert maxima.tolist() == [1000, 1010, 1020]


def test_magnitude_and_phase_are_not_mixed(tmp_path: Path) -> None:
    first = Series(tmp_path / "m")
    phase = Series(
        tmp_path / "p",
        series_uid=first.series_uid,
        study_uid=first.study_uid,
        frame_uid=first.frame_uid,
        scene=lambda points: ramp(points),
        header={"ImageType": ["ORIGINAL", "PRIMARY", "P"]},
    )
    result = ingest(first.write() + phase.write(), tmp_path / "work")
    assert len(result.volumes) == 2
    assert min(errors(volume, markers).max() for volume in result.volumes) <= 1


def test_several_patients_are_reported_without_naming_them(tmp_path: Path) -> None:
    one = Series(tmp_path / "a", header={"PatientName": "Doe^Jane", "PatientID": "4711"})
    two = Series(tmp_path / "b", header={"PatientName": "Roe^Rick", "PatientID": "4712"})
    result = ingest(one.write() + two.write(), tmp_path / "work")
    warning = next(item for item in result.warnings if item.code == "several_patients")
    assert warning.severity == "error"
    assert not any(word in warning.message for word in ("Doe", "Roe", "4711", "4712"))


def test_original_files_are_untouched_without_deidentification(tmp_path: Path) -> None:
    files = Series(tmp_path / "in", header={"SeriesDescription": "AX T1 Smith"}).write()
    before = {path: path.read_bytes() for path in files}
    volume = only(ingest(files, tmp_path / "work", deidentify=False))
    assert sorted(volume.source_files) == sorted(files)
    assert {path: path.read_bytes() for path in files} == before
    assert volume.description == "AX T1 Smith"
    assert not volume.deidentified


def test_header_facts_and_contrast(tmp_path: Path) -> None:
    header = {
        "SeriesDescription": "AX T1 POST",
        "RepetitionTime": "600",
        "EchoTime": "10",
        "ScanningSequence": "SE",
        "ContrastBolusAgent": "Gadolinium 7 ml, given by Dr. Smith",
        "MagneticFieldStrength": "3",
        "WindowCenter": "400",
        "WindowWidth": "900",
    }
    volume = only(ingest(Series(tmp_path / "in", header=header).write(), tmp_path / "work"))
    assert (volume.sequence, volume.sequence_source, volume.modality) == ("T1C", "header", "MR")
    assert volume.window == (400, 900)
    assert volume.metadata["repetition_time_ms"] == 600
    assert volume.metadata["contrast_agent"] is True
    assert "Smith" not in str(volume.metadata)


def test_ct_units(tmp_path: Path) -> None:
    good = Series(tmp_path / "a", modality="CT", intercept=-1024, dtype="uint16")
    assert only(ingest(good.write(), tmp_path / "x")).unit == "HU"
    raw = Series(tmp_path / "b", modality="CT")
    volume = only(ingest(raw.write(), tmp_path / "y"))
    assert volume.unit == "a.u."
    assert "not_hounsfield" in codes(volume.warnings)


def test_burned_in_text_is_reported(tmp_path: Path) -> None:
    files = Series(tmp_path / "in", header={"BurnedInAnnotation": "YES"}).write()
    warning = next(
        item for item in only(ingest(files, tmp_path / "work")).warnings if item.code == "burned_in_text"
    )
    assert warning.severity == "error"


def test_nested_values_do_not_break_the_reader(tmp_path: Path) -> None:
    def odd(index: int, ds: Dataset) -> Dataset:
        item = Dataset()
        item.PatientName = "Doe^Jane"
        ds.ReferencedImageSequence = Sequence([item])
        if index == 3:
            ds.add_new(0x00280030, "DS", ["2.0", "2.5"])
            ds.WindowCenter = ""
        return ds

    assert errors(only(ingest(Series(tmp_path / "in").write(odd), tmp_path / "w")), markers).max() <= 1
