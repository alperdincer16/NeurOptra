"""Images and masks that an import has to refuse, to correct or to warn about.

Masks whose files state no orientation, files that claim more than they hold, compressed data without
an end, what a cleaned copy still tells, and the limits of archives.
"""

from __future__ import annotations

import bz2
import gzip
import io
import time
import tracemalloc
import zipfile
import zlib
from collections.abc import Callable
from pathlib import Path, PurePosixPath

import nibabel as nib
import numpy as np
import pydicom
import pytest
from dicom_factory import Series, enhanced, markers
from imaging_helpers import ball, codes, errors, ingest, only, world
from pydicom.dataset import Dataset
from pydicom.uid import DeflatedExplicitVRLittleEndian, ImplicitVRLittleEndian

from neuroptra.imaging import dicom_headers
from neuroptra.imaging import ingest as ingest_module
from neuroptra.imaging.archive import InputFile, Limits, inflated, unpack
from neuroptra.imaging.types import GridReference, IngestResult, NullProgress

# --------------------------------------------------------------- masks without orientation

# A series of the patient: 2 mm voxels, off the center of the world as every real scan is
DIMS = (48, 56, 40)
AFFINE = np.array([[2.0, 0, 0, -47.0], [0, 2.0, 0, -80.0], [0, 0, 2.0, -21.0], [0, 0, 0, 1]])
TUMOR = (20.0, -30.0, 10.0)
UNSAID = "does not say how the patient lies"


def _picture(path: Path, affine: np.ndarray | None, seed: int = 0) -> Path:
    """An image of the patient. Without an affine the file states no orientation."""
    points = world(DIMS, AFFINE)
    noise = np.random.default_rng(seed).integers(0, 40, DIMS)
    data = (400 * np.exp(-np.linalg.norm(points - TUMOR, axis=-1) / 30) + noise).astype(np.int16)
    return _save(path, data, affine)


def _save(path: Path, data: np.ndarray, affine: np.ndarray | None) -> Path:
    image = nib.Nifti1Image(data, AFFINE if affine is None else affine)
    if affine is None:
        image.set_sform(AFFINE, 0)
        image.set_qform(AFFINE, 0)
    nib.save(image, path)
    return path


def _mask(path: Path, affine: np.ndarray | None = None) -> Path:
    """The tumor as it was drawn on the series, in a file that says where it lies or does not."""
    return _save(path, ball(DIMS, AFFINE, TUMOR, 9), affine)


def _made_up() -> np.ndarray:
    """The grid that a file without orientation is given: its voxel size around the center of the world."""
    affine = np.diag([2.0, 2.0, 2.0, 1.0])
    affine[:3, 3] = -(np.asarray(DIMS) - 1.0)
    return affine


@pytest.mark.parametrize("way", ["known series", "named series", "read as mask", "with its image"])
def test_a_mask_without_orientation_is_not_laid_onto_a_series(tmp_path: Path, way: str) -> None:
    mask = _mask(tmp_path / "tumor_mask.nii.gz")
    files, references, options = [mask], [GridReference(DIMS, AFFINE)], {}
    if way == "named series":
        options = {"preferred_reference": 0}
    elif way == "read as mask":
        options = {"kind": "mask", "preferred_reference": 0}
    elif way == "with its image":
        files, references = [mask, _picture(tmp_path / "t1.nii.gz", AFFINE)], []
    result = ingest(files, tmp_path / "work", references, **options)
    assert result.masks == []
    assert len(result.volumes) == len(files) - 1  # no image is made of the mask either
    [(name, reason)] = result.rejected
    assert name == "tumor_mask.nii.gz"
    assert UNSAID in reason and "guess" in reason


def test_a_nrrd_mask_without_a_space_is_not_laid_onto_a_series(tmp_path: Path) -> None:
    data = ball(DIMS, AFFINE, TUMOR, 9)
    header = (
        "NRRD0004\ntype: unsigned char\ndimension: 3\n"
        f"sizes: {DIMS[0]} {DIMS[1]} {DIMS[2]}\nspacings: 2 2 2\nendian: little\nencoding: raw\n\n"
    )
    (tmp_path / "tumor_mask.nrrd").write_bytes(header.encode() + data.tobytes(order="F"))
    for options in ({}, {"preferred_reference": 0}):
        work = tmp_path / f"work{len(options)}"
        result = ingest([tmp_path / "tumor_mask.nrrd"], work, [GridReference(DIMS, AFFINE)], **options)
        assert result.masks == [] and result.volumes == []
        [(name, reason)] = result.rejected
        assert name == "tumor_mask.nrrd" and UNSAID in reason


def test_a_mask_without_orientation_stays_on_the_image_it_shares_its_voxels_with(tmp_path: Path) -> None:
    """Neither file says where it lies, so nothing is made up for the mask that is not for the image."""
    files = [_mask(tmp_path / "tumor_mask.nii.gz"), _picture(tmp_path / "t1.nii.gz", None)]
    result = ingest(files, tmp_path / "work")
    assert result.rejected == []
    [volume], [found] = result.volumes, result.masks
    assert found.volume is volume and found.upload_volume_index == 0 and found.reference_index is None
    assert np.array_equal(found.mask.data, ball(DIMS, AFFINE, TUMOR, 9))  # voxel by voxel
    # Both say that their sides are unknown: the series, and the mask to whoever reads it later
    assert "no_orientation" in codes(volume.warnings)
    assert any(UNSAID in note and "swapped" in note for note in found.mask.limitations)
    assert any(item.code == "no_orientation" and item.severity == "error" for item in result.warnings)


def test_a_mask_without_orientation_goes_to_a_named_series_of_the_same_grid_only(tmp_path: Path) -> None:
    mask = _mask(tmp_path / "tumor_mask.nii.gz")
    same, other = GridReference(DIMS, _made_up()), GridReference(DIMS, AFFINE)

    # Nobody said which series it belongs to: not placed, but told how it can be
    result = ingest([mask], tmp_path / "a", [other, same])
    assert result.masks == [] and result.volumes == []
    assert "choose the series" in result.rejected[0][1]

    result = ingest([mask], tmp_path / "b", [other, same], preferred_reference=1)
    assert result.rejected == []
    [found] = result.masks
    assert found.reference_index == 1 and found.volume is None
    assert np.array_equal(found.mask.data, ball(DIMS, AFFINE, TUMOR, 9))
    assert any(UNSAID in note for note in found.mask.limitations)

    # The same matrix is not enough: the series is kept in another order of axes than its file was
    result = ingest([mask], tmp_path / "c", [other, same], preferred_reference=0)
    assert result.masks == []
    assert "The chosen series does say it" in result.rejected[0][1]


def test_a_mask_without_orientation_is_not_given_to_one_of_several_images(tmp_path: Path) -> None:
    files = [
        _mask(tmp_path / "tumor_mask.nii.gz"),
        _picture(tmp_path / "t1.nii.gz", None),
        _picture(tmp_path / "t2.nii.gz", None, seed=1),
    ]
    result = ingest(files, tmp_path / "work")
    assert len(result.volumes) == 2 and result.masks == []
    [(name, reason)] = result.rejected
    assert name == "tumor_mask.nii.gz" and "not certain which one" in reason


def test_masks_that_say_where_they_lie_are_placed_as_before(tmp_path: Path) -> None:
    mask = _mask(tmp_path / "tumor_mask.nii.gz", AFFINE)
    result = ingest([mask], tmp_path / "work", [GridReference(DIMS, AFFINE)])
    assert result.rejected == []
    [found] = result.masks
    assert found.reference_index == 0 and not found.mask.limitations
    assert np.array_equal(found.mask.data, ball(DIMS, AFFINE, TUMOR, 9))


# ------------------------------------------------------- DICOM without the file header


def _bare(series: Series) -> list[Path]:
    """The slices as older scanners and some archives write them: the data set alone, without the
    preamble and the header of the file format, so that no file names its transfer syntax."""
    series.folder.mkdir(parents=True, exist_ok=True)
    paths = []
    for index, position in enumerate(series.positions()):
        dataset = series.dataset(index + 1, position)
        del dataset.file_meta
        paths.append(series.folder / f"IM{index:04d}")
        pydicom.dcmwrite(paths[-1], dataset, implicit_vr=True, little_endian=True, enforce_file_format=False)
    return paths


@pytest.mark.parametrize("deidentify", [True, False])
def test_dicom_without_the_file_header_is_imported_and_cleaned(tmp_path: Path, deidentify: bool) -> None:
    files = _bare(Series(tmp_path / "in"))
    volume = only(ingest(files, tmp_path / "work", deidentify=deidentify))
    assert errors(volume, markers).max() <= 1
    assert volume.deidentified is deidentify and len(volume.source_files) == len(files)
    if deidentify:
        for path in volume.source_files:  # complete files now, in the encoding they were read in
            copy = pydicom.dcmread(path)
            assert copy.file_meta.TransferSyntaxUID == ImplicitVRLittleEndian
            assert copy.PatientIdentityRemoved == "YES" and not copy.PatientName
            assert "PHANTOM" not in path.read_bytes().decode("latin-1")


def test_a_fault_while_reading_dicom_does_not_cost_the_other_files(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """One series that the reader stumbles over must not take the images of other formats with it."""

    def stumble(*_: object) -> None:
        raise AttributeError("an oddity of one file that nobody foresaw")

    monkeypatch.setattr(ingest_module, "read_dicom", stumble)
    files = [*Series(tmp_path / "in").write(), _picture(tmp_path / "t1.nii.gz", AFFINE)]
    result = ingest(files, tmp_path / "work")
    assert len(result.volumes) == 1 and result.volumes[0].source_format == "nifti"
    [(name, reason)] = result.rejected
    assert name.endswith(f"{files[0].name} and {len(files) - 2} more")
    assert "DICOM files could not be read" in reason


# ------------------------------------------------------------------ the limits of archives


def _archives(folder: Path, *counts: int, content: bytes | None = None) -> list[Path]:
    """One ZIP file per number, with so many files of 400 kB that hardly compress."""
    noise = np.random.default_rng(7).integers(0, 256, 400_000, dtype=np.uint8).tobytes()
    folder.mkdir(exist_ok=True)
    paths = []
    for number, count in enumerate(counts):
        paths.append(folder / f"part{number}.zip")
        with zipfile.ZipFile(paths[-1], "w", zipfile.ZIP_DEFLATED) as archive:
            for index in range(count):
                archive.writestr(f"{index}.nii", noise if content is None else content)
    return paths


def _on_disk(folder: Path) -> int:
    return len([item for item in folder.rglob("*") if item.is_file()])


@pytest.mark.parametrize(
    ("limits", "kept", "word"),
    [
        (Limits(files=5), [0], "too many files"),  # every archive alone has fewer
        (Limits(total_bytes=2_500_000), [0, 1], "more data"),  # every archive alone holds 1.2 MB
    ],
)
def test_the_limits_of_archives_hold_for_the_whole_upload(
    tmp_path: Path, limits: Limits, kept: list[int], word: str
) -> None:
    files = _archives(tmp_path, 3, 3, 3)
    found = unpack(files, tmp_path / "work", NullProgress(), limits)
    assert len(found.files) == 3 * len(kept) == _on_disk(tmp_path / "work")
    assert {item.name.split("/")[0] for item in found.files} == {f"part{n}.zip" for n in kept}
    assert [name for name, _ in found.rejected] == [f"part{n}.zip" for n in range(3) if n not in kept]
    for _, reason in found.rejected:
        assert word in reason and "with the archives before it" in reason


def test_an_archive_that_was_given_up_does_not_count_against_the_next(tmp_path: Path) -> None:
    files = _archives(tmp_path, 3, 3, 2)
    found = unpack(files, tmp_path / "work", NullProgress(), Limits(files=5))
    assert [name for name, _ in found.rejected] == ["part1.zip"]
    assert len(found.files) == 5 == _on_disk(tmp_path / "work")


def test_the_compression_of_each_archive_is_judged_by_itself(tmp_path: Path) -> None:
    """An ordinary archive next to it does not make a bomb look harmless."""
    [good] = _archives(tmp_path, 4)
    [bomb] = _archives(tmp_path / "more", 8, content=bytes(5_000_000))
    found = unpack([good, bomb], tmp_path / "work", NullProgress(), Limits(ratio_from=1 << 20))
    assert len(found.files) == 4
    [(name, reason)] = found.rejected
    assert name == "more/part0.zip" and "ratio" in reason and "archives before it" not in reason


# ----------------------------------------------------------- compressed data without an end

SMALL = (8, 9, 10)
EXCESS = 64_000_000  # bytes of zeros behind the voxels: a few hundred kilobytes when compressed
FOREIGN = "larger than its header says"


def _voxels() -> np.ndarray:
    return np.random.default_rng(3).integers(1, 900, SMALL, dtype=np.int16)


def _nrrd_header(encoding: str, data_file: str = "") -> bytes:
    lines = [
        "NRRD0004",
        "type: short",
        "dimension: 3",
        "space: right-anterior-superior",
        f"sizes: {SMALL[0]} {SMALL[1]} {SMALL[2]}",
        "space directions: (2,0,0) (0,2,0) (0,0,2)",
        "space origin: (0,0,0)",
        "endian: little",
        f"encoding: {encoding}",
    ]
    lines += [f"data file: {data_file}"] if data_file else []
    return ("\n".join(lines) + "\n\n").encode()


def _overfull(folder: Path, kind: str) -> list[Path]:
    """An image whose compressed data goes on behind its voxels: what a header says is not what unpacks."""
    image = nib.Nifti1Image(_voxels(), np.diag([2.0, 2, 2, 1]))
    stored = _voxels().tobytes(order="F")
    files: dict[str, bytes] = {}
    if kind == "nii.gz":
        files["t1.nii.gz"] = gzip.compress(image.to_bytes() + bytes(EXCESS), 1)
    elif kind == "img.gz":
        pair = nib.Nifti1Pair(_voxels(), np.diag([2.0, 2, 2, 1]))
        nib.save(pair, folder / "t1.hdr")
        files["t1.img.gz"] = gzip.compress((folder / "t1.img").read_bytes() + bytes(EXCESS), 1)
        (folder / "t1.img").unlink()
    elif kind == "nrrd gzip":
        files["t1.nrrd"] = _nrrd_header("gzip") + gzip.compress(stored + bytes(EXCESS), 1)
    elif kind == "nrrd bzip2":
        files["t1.nrrd"] = _nrrd_header("bzip2") + bz2.compress(stored + bytes(EXCESS))
    else:
        files["t1.nhdr"] = _nrrd_header("gzip", "t1.raw.gz")
        files["t1.raw.gz"] = gzip.compress(stored + bytes(EXCESS), 1)
    for name, content in files.items():
        (folder / name).write_bytes(content)
    return sorted(path for path in folder.iterdir() if path.is_file())


def _peak(action: Callable[[], IngestResult]) -> tuple[IngestResult, int]:
    """What an import returns, and the most memory it held at one time."""
    tracemalloc.start()
    try:
        return action(), tracemalloc.get_traced_memory()[1]
    finally:
        tracemalloc.stop()


@pytest.mark.parametrize(
    ("kind", "imported"),
    [("nii.gz", True), ("img.gz", False), ("nrrd gzip", True), ("nrrd bzip2", True), ("nhdr", False)],
)
def test_compressed_voxels_are_not_unpacked_beyond_what_the_header_announces(
    tmp_path: Path, kind: str, imported: bool
) -> None:
    (tmp_path / "in").mkdir()
    files = _overfull(tmp_path / "in", kind)
    assert sum(path.stat().st_size for path in files) < 1_000_000
    result, peak = _peak(lambda: ingest(files, tmp_path / "work"))
    assert peak < EXCESS // 8
    if imported:  # what follows the voxels is no part of the image
        [volume] = result.volumes
        assert result.rejected == [] and np.array_equal(volume.data, _voxels())
    else:  # a data file of its own must be the one that the header describes
        assert result.volumes == []
        assert [FOREIGN in reason for _, reason in result.rejected] == [True]


@pytest.mark.parametrize("pair", [False, True])
def test_a_compressed_image_with_long_extensions_is_read_as_before(tmp_path: Path, pair: bool) -> None:
    """The header says where the voxels begin; what lies before them can be longer than the header."""
    image = (nib.Nifti1Pair if pair else nib.Nifti1Image)(_voxels(), np.diag([2.0, 2, 2, 1]))
    image.header.extensions.append(nib.nifti1.Nifti1Extension("comment", b"Mustermann " * 2000))
    nib.save(image, tmp_path / ("t1.hdr" if pair else "t1.nii"))
    files = []
    for path in sorted(tmp_path.iterdir()):
        files.append(path.with_name(path.name + ".gz"))
        files[-1].write_bytes(gzip.compress(path.read_bytes()))
        path.unlink()
    volume = only(ingest(files, tmp_path / "work", deidentify=True))
    assert np.array_equal(volume.data, _voxels())
    for copy in volume.source_files:
        content = copy.read_bytes()
        assert b"Mustermann" not in (inflated(content, 10**6) if copy.suffix == ".gz" else content)
    assert np.array_equal(only(ingest(volume.source_files, tmp_path / "again")).data, _voxels())


def test_the_copy_of_a_compressed_image_ends_with_its_voxels(tmp_path: Path) -> None:
    (tmp_path / "in").mkdir()
    [volume] = ingest(_overfull(tmp_path / "in", "nii.gz"), tmp_path / "work").volumes
    [copy] = volume.source_files
    assert len(inflated(copy.read_bytes(), 10**6)) == 352 + _voxels().nbytes
    assert np.array_equal(np.asarray(nib.load(copy).dataobj), _voxels())


@pytest.mark.parametrize("field", ["voxels", "where they begin"])
def test_an_announced_size_beyond_the_limit_is_refused_before_anything_is_unpacked(
    tmp_path: Path, field: str
) -> None:
    image = nib.Nifti1Image(_voxels(), np.diag([2.0, 2, 2, 1]))
    raw = bytearray(image.to_bytes())
    if field == "voxels":
        raw[40:48] = np.array([3, 4000, 4000, 4000], dtype="<i2").tobytes()  # dim: 128 GB of voxels
    else:
        raw[108:112] = np.array([1e12], dtype="<f4").tobytes()  # vox_offset: behind a terabyte of extensions
    (tmp_path / "t1.nii.gz").write_bytes(gzip.compress(bytes(raw) + bytes(EXCESS), 1))
    result, peak = _peak(lambda: ingest([tmp_path / "t1.nii.gz"], tmp_path / "work"))
    assert peak < EXCESS // 8 and result.volumes == []
    assert result.rejected == [("t1.nii.gz", "The image is too large to be opened here.")]


# ------------------------------------------------------------ numbers a header states about itself


def _announcing(folder: Path, kind: str) -> list[Path]:
    """A small file that announces far more images than it holds."""
    if kind == "enhanced":  # eight images, each described, and a number a thousand times as large
        path = enhanced(Series(folder / "series", offsets=[3.0 * n for n in range(8)]), folder / "all.dcm")
        dataset = pydicom.dcmread(path)
        dataset.NumberOfFrames = 8000
        dataset.save_as(path)
        return [path]

    def more(_: int, dataset: pydicom.Dataset) -> pydicom.Dataset:
        dataset.NumberOfFrames = "2147483647" if kind == "beyond any file" else "150000"
        return dataset

    return Series(folder / "series", offsets=[0.0]).write(more)


@pytest.mark.parametrize(
    ("kind", "reason"),
    [
        ("classic", "The file holds several images but does not say where each of them lies."),
        ("enhanced", "The file announces more images than it describes."),
        ("beyond any file", "The file holds too many images to be opened here."),
    ],
)
def test_no_work_is_done_for_images_that_a_file_only_announces(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, kind: str, reason: str
) -> None:
    files = _announcing(tmp_path, kind)
    assert sum(path.stat().st_size for path in files) < 100_000

    def built(*_: object) -> None:
        raise RuntimeError("An image that the file does not hold was read from its header.")

    monkeypatch.setattr(dicom_headers, "_frame", built)
    result = ingest(files, tmp_path / "work", deidentify=False)
    assert result.volumes == [] and [why for _, why in result.rejected] == [reason]


def test_a_file_that_describes_each_of_its_images_is_read_as_before(tmp_path: Path) -> None:
    series = Series(tmp_path / "series", offsets=[3.0 * n for n in range(8)])
    volume = only(ingest([enhanced(series, tmp_path / "all.dcm")], tmp_path / "work", deidentify=False))
    assert volume.data.shape[2] == 8


def _skipping(lines: int, present: int) -> bytes:
    """An NRRD file whose header skips lines of another program before its voxels."""
    header = _nrrd_header("raw").replace(b"encoding: raw\n", f"encoding: raw\nline skip: {lines}\n".encode())
    return header + (b"x" * 199 + b"\n") * present + _voxels().tobytes(order="F")


def test_skipped_lines_cost_one_pass_over_the_file(tmp_path: Path) -> None:
    (tmp_path / "t1.nrrd").write_bytes(_skipping(60_000, 60_000))  # 12 MB
    start = time.process_time()
    volume = only(ingest([tmp_path / "t1.nrrd"], tmp_path / "work", deidentify=False))
    assert time.process_time() - start < 2  # cutting the rest anew for every line takes half a minute
    assert np.array_equal(volume.data, _voxels())


def test_a_header_cannot_skip_more_lines_than_the_file_has(tmp_path: Path) -> None:
    (tmp_path / "t1.nrrd").write_bytes(_skipping(2_000_000_000, 3))
    result = ingest([tmp_path / "t1.nrrd"], tmp_path / "work", deidentify=False)
    assert result.volumes == []
    assert result.rejected == [("t1.nrrd", "The NRRD header skips more lines than the file has.")]


# ------------------------------------------------------------- what a cleaned NRRD copy still tells

NAMES = [b"ustermann", b"Max", b"4711", b"1962"]
PLANTED = """NRRD0005
# Created for Mustermann, Max
type: short
dimension: 3
space: left-posterior-superior
sizes: 8 9 10
space directions: (-2,0,0) (0,-2,0) (0,0,2)
kinds: domain domain domain
endian: little
encoding: gzip
space origin: (32,32,-20) Mustermann
content: Mustermann Max T1
patient name: Mustermann Max
subject: 4711 born 1962-05-12
Mustermann Max, 1962
old min: 0
max: Mustermann
labels: "Mustermann" "Max" "1962"
space units: "mm" "mm" "mm"
units: "Mustermann" "Max" "mm"
PatientName:=Mustermann^Max
modality:=DWMRI
DWMRI_b-value:=1000
DWMRI_gradient_0000:=0 0 0
DWMRI_gradient_0001:=1 0 0
DWMRI_note:=Mustermann
DWMRI_Mustermann:=1
Segment0_Name:=Mustermann glioma left
Segment0_Tags:=Patient.Name:Mustermann|
Segmentation_ReferenceImageGeometry:=Mustermann_Max_T1.nrrd

"""
CLEAN = """NRRD0005
type: short
dimension: 3
space: left-posterior-superior
sizes: 8 9 10
space directions: (-2,0,0) (0,-2,0) (0,0,2)
kinds: domain domain domain
endian: little
encoding: gzip
space origin: (32,32,-20)
old min: 0
space units: "mm" "mm" "mm"
modality:=DWMRI
DWMRI_b-value:=1000
DWMRI_gradient_0000:=0 0 0
DWMRI_gradient_0001:=1 0 0
Segment0_Name:=glioma left

"""


def _copy_of(files: list[Path], work: Path) -> tuple[bytes, bytes]:
    """Header and voxels of the copy that a de-identified import keeps of an NRRD image."""
    volume = only(ingest(files, work, deidentify=True))
    [copy] = volume.source_files
    header, _, payload = copy.read_bytes().partition(b"\n\n")
    again = only(ingest([copy], work / "again", deidentify=True))
    assert np.array_equal(again.data, volume.data) and np.array_equal(again.affine, volume.affine)
    assert again.metadata == volume.metadata
    return header + b"\n\n", payload


def test_the_copy_of_an_nrrd_image_says_only_what_reading_it_needs(tmp_path: Path) -> None:
    stored = _voxels().tobytes(order="F")
    (tmp_path / "t1.nrrd").write_bytes(PLANTED.encode() + gzip.compress(stored))
    header, payload = _copy_of([tmp_path / "t1.nrrd"], tmp_path / "work")
    assert header.decode() == CLEAN and gzip.decompress(payload) == stored


def _named_gzip(content: bytes, name: str) -> bytes:
    """Compressed as the gzip program does it: the stream carries the name of the file."""
    stream = io.BytesIO()
    with gzip.GzipFile(filename=name, mode="wb", fileobj=stream) as packed:
        packed.write(content)
    return stream.getvalue()


@pytest.mark.parametrize("case", ["bytes of another file", "lines of another file", "packed with a name"])
def test_the_copy_of_an_nrrd_image_holds_nothing_around_its_voxels(tmp_path: Path, case: str) -> None:
    stored = _voxels().tobytes(order="F")
    foreign = b"Patient: Mustermann, Max\nborn 1962-05-12, number 4711\n"
    (tmp_path / "in").mkdir()
    if case == "bytes of another file":  # a header that describes a part of a file of another kind
        skipping = f"byte skip: {len(foreign)}\ndata file".encode()
        header = _nrrd_header("raw", "t1.dat").replace(b"data file", skipping)
        files = {"t1.nhdr": header, "t1.dat": foreign + stored + foreign}
    elif case == "lines of another file":
        header = _nrrd_header("raw").replace(b"encoding: raw", b"line skip: 2\nencoding: raw")
        files = {"t1.nrrd": header + foreign + stored + foreign}
    else:
        files = {"t1.nrrd": _nrrd_header("gzip") + _named_gzip(stored + foreign, "Mustermann_Max_1962.raw")}
    for name, content in files.items():
        (tmp_path / "in" / name).write_bytes(content)
    header, payload = _copy_of(sorted((tmp_path / "in").iterdir()), tmp_path / "work")
    assert b"skip" not in header and b"data file" not in header
    assert (gzip.decompress(payload) if case == "packed with a name" else payload) == stored
    assert [name for name in NAMES if name in header + payload] == []


def test_the_reason_for_refusing_an_nrrd_file_repeats_no_text_of_its_header(tmp_path: Path) -> None:
    for number, (encoding, reason) in enumerate(
        {
            "hex": "NRRD files with 'hex' encoding are not supported.",
            "Mustermann": "NRRD files with this encoding are not supported.",
        }.items()
    ):
        path = tmp_path / f"t{number}.nrrd"
        path.write_bytes(_nrrd_header(encoding) + _voxels().tobytes(order="F"))
        assert ingest([path], tmp_path / f"work{number}").rejected == [(path.name, reason)]


# ------------------------------------------------------------------- deflated DICOM files
#
# In this transfer syntax the whole data set of a file is compressed, and pydicom unpacks it at once.

OVERFULL = "The compressed file holds more data than its header announces."


def _deflated(_: int, ds: Dataset) -> Dataset:
    ds.file_meta.TransferSyntaxUID = DeflatedExplicitVRLittleEndian
    return ds


def _data_set(path: Path) -> tuple[bytes, bytes]:
    """A deflated file up to its data set, and the data set unpacked."""
    raw = path.read_bytes()
    assert raw[128:136] == b"DICM\x02\x00\x00\x00"
    start = 144 + int.from_bytes(raw[140:144], "little")  # behind the file meta information
    return raw[:start], zlib.decompress(raw[start:], -zlib.MAX_WBITS)


def _packed(*parts: bytes) -> bytes:
    packer = zlib.compressobj(1, wbits=-zlib.MAX_WBITS)
    return b"".join(packer.compress(part) for part in parts) + packer.flush()


def test_a_deflated_dicom_file_is_not_unpacked_beyond_what_its_header_announces(tmp_path: Path) -> None:
    files = Series(tmp_path / "in", offsets=np.arange(0, 18, 3.0)).write(_deflated)
    start, data_set = _data_set(files[0])
    files[0].write_bytes(start + _packed(data_set, bytes(EXCESS)))
    assert files[0].stat().st_size < EXCESS // 100
    found, peak = _peak(lambda: ingest(files, tmp_path / "work"))
    assert found.rejected == [(files[0].name, f"{OVERFULL} Export it again without compression.")]
    assert [volume.data.shape for volume in found.volumes] == [(48, 64, 5)]  # the slices that are sound
    assert peak < EXCESS // 8


@pytest.mark.parametrize("first", [1 << 20, 64], ids=["at once", "bit by bit"])
def test_deflated_dicom_files_are_read_as_before(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, first: int
) -> None:
    """Also when the header is longer than what is unpacked first, and holds a small picture of its own."""
    monkeypatch.setattr(dicom_headers, "_FIRST", first, raising=False)
    icon = Dataset()
    icon.Rows = icon.Columns = 4
    icon.PixelData = bytes(16)
    icon["PixelData"].VR = "OB"
    series = Series(tmp_path / "in", header={"IconImageSequence": [icon]})
    volume = only(ingest(series.write(_deflated), tmp_path / "work"))
    assert errors(volume, markers).max() <= 1
    copy = pydicom.dcmread(volume.source_files[0])
    assert copy.file_meta.TransferSyntaxUID == DeflatedExplicitVRLittleEndian

    # A file without pixels is still told by what it is
    report = series.dataset(1, series.positions()[0])
    report.SOPClassUID = report.file_meta.MediaStorageSOPClassUID = "1.2.840.10008.5.1.4.1.1.88.11"
    del report.PixelData
    pydicom.dcmwrite(tmp_path / "report", _deflated(0, report), enforce_file_format=True)
    rejected = ingest([tmp_path / "report"], tmp_path / "other").rejected
    assert rejected == [("report", "Structured reports hold text, not images.")]


@pytest.mark.parametrize(
    ("fault", "reason"),
    [
        ("damaged", "The DICOM header is damaged."),
        ("ends in the header", "The compressed file is incomplete. Export it again."),
        ("ends in the pixels", "The compressed file is incomplete. Export it again."),
    ],
)
def test_a_deflated_file_that_cannot_be_unpacked_costs_only_itself(
    tmp_path: Path, fault: str, reason: str
) -> None:
    files = Series(tmp_path / "in").write()
    [other] = Series(tmp_path / "other", offsets=[0.0], prefix="single").write(_deflated)
    start, data_set = _data_set(other)
    packed = _packed(data_set)
    if fault == "damaged":
        packed = packed[:40] + b"\xff\xff\xff\xff" + packed[44:]
    else:
        packed = packed[:100] if fault == "ends in the header" else packed[:-20]
    other.write_bytes(start + packed)
    found = ingest([*files, other], tmp_path / "work")
    assert found.rejected == [("other/single0000", reason)]
    assert len(found.volumes) == 1 and errors(found.volumes[0], markers).max() <= 1


def test_a_deflated_header_without_an_end_is_refused(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(dicom_headers, "_FIRST", 64, raising=False)
    monkeypatch.setattr(dicom_headers, "_MOST_BEFORE_PIXELS", 256, raising=False)
    files = Series(tmp_path / "in", offsets=[0.0]).write(_deflated)
    rejected = ingest(files, tmp_path / "work").rejected
    assert rejected == [(files[0].name, "The DICOM header is too large to be opened here.")]


def test_the_headers_of_deflated_files_are_kept_without_their_pixels(tmp_path: Path) -> None:
    def nothing(points: np.ndarray) -> np.ndarray:
        return np.zeros(points.shape[:-1])

    series = Series(tmp_path / "in", scene=nothing, rows=1024, columns=1024, offsets=np.arange(0, 24, 3.0))
    items = [InputFile(path, path.name, PurePosixPath(path.name)) for path in series.write(_deflated)]
    pixels = 8 * 1024 * 1024 * 2
    assert sum(item.path.stat().st_size for item in items) < pixels // 100
    tracemalloc.start()
    try:
        headers = dicom_headers.read_headers(items, lambda *_: None)
        kept, peak = tracemalloc.get_traced_memory()
    finally:
        tracemalloc.stop()
    assert len(headers.files) == 8 and not headers.rejected
    assert kept < pixels // 16 and peak < pixels // 4  # before, every header held the pixels of its file
