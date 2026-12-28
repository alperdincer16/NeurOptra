"""Formats that spread an image or a model over two files.

Folders often hold files of the same names. The headers here state another voxel size in every
folder and the voxels have another brightness, so a header that gets the voxels of another folder
is noticed.
"""

from __future__ import annotations

import gzip
import io
import json
import unicodedata
import warnings
import zipfile
from collections.abc import Callable
from pathlib import Path

import nibabel as nib
import numpy as np
import pytest
from dicom_factory import Series
from imaging_helpers import codes, ingest, only

from neuroptra.imaging.types import IngestResult

Files = dict[str, bytes]
FIRST, SECOND = (1.0, 100), (2.0, 200)  # voxel size in the header, brightness of the voxels
DIMS = (12, 13, 14)


def voxels(brightness: int, dims: tuple[int, ...] = DIMS) -> np.ndarray:
    data = np.full(dims, 3, np.int16)
    data[4:8, 4:8, 4:8] = brightness
    data[5, 5, 5] = brightness - 1  # two values only would look like a mask
    return data


# ------------------------------------------------------------- the same names in every folder


def _pair(kind: type, size: float, brightness: int) -> Files:
    image = kind(voxels(brightness), np.diag([size, size, size, 1.0]))
    files = {name: nib.FileHolder(fileobj=io.BytesIO()) for name in ("header", "image")}
    image.to_file_map(files)
    return {"T1.hdr": files["header"].fileobj.getvalue(), "T1.img": files["image"].fileobj.getvalue()}


def nifti(size: float, brightness: int) -> Files:
    return _pair(nib.Nifti1Pair, size, brightness)


def nifti2(size: float, brightness: int) -> Files:
    return _pair(nib.Nifti2Pair, size, brightness)


def analyze(size: float, brightness: int) -> Files:
    return _pair(nib.AnalyzeImage, size, brightness)


def compressed(size: float, brightness: int) -> Files:
    return {f"{name}.gz": gzip.compress(content) for name, content in nifti(size, brightness).items()}


def nrrd_header(size: float, data_file: str, encoding: str = "raw") -> bytes:
    steps = " ".join(str(tuple(row)).replace(" ", "") for row in (np.eye(3) * size).tolist())
    return (
        "NRRD0004\ntype: short\ndimension: 3\nspace: right-anterior-superior\n"
        f"sizes: {DIMS[0]} {DIMS[1]} {DIMS[2]}\nspace directions: {steps}\nspace origin: (0,0,0)\n"
        f"endian: little\nencoding: {encoding}\ndata file: {data_file}\n"
    ).encode()


def raw(brightness: int) -> bytes:
    return voxels(brightness).tobytes(order="F")


def nrrd(size: float, brightness: int) -> Files:
    return {"T1.nhdr": nrrd_header(size, "T1.raw"), "T1.raw": raw(brightness)}


def nrrd_gzip(size: float, brightness: int) -> Files:
    return {
        "T1.nhdr": nrrd_header(size, "./T1.raw.gz", "gzip"),
        "T1.raw.gz": gzip.compress(raw(brightness)),
    }


def gltf(size: float, brightness: int) -> Files:
    """A model of ``brightness`` millimeters that its header moves by ``size`` centimeters."""
    points = np.array([[0, 0, 0], [1, 0, 0], [0, 1, 0], [0, 0, 1]], np.float32) * np.float32(
        brightness / 1000
    )
    faces = np.array([[0, 2, 1], [0, 1, 3], [0, 3, 2], [1, 2, 3]], np.uint32)
    header = {
        "asset": {"version": "2.0"},
        "scene": 0,
        "scenes": [{"nodes": [0]}],
        "nodes": [{"mesh": 0, "translation": [size / 100, 0, 0]}],
        "meshes": [{"primitives": [{"attributes": {"POSITION": 0}, "indices": 1, "material": 0}]}],
        "materials": [{"pbrMetallicRoughness": {"baseColorTexture": {"index": 0}}}],
        "textures": [{"source": 0}],
        "images": [{"uri": "never uploaded.png"}],
        "buffers": [{"uri": "the%20model.bin", "byteLength": 96}],
        "bufferViews": [
            {"buffer": 0, "byteOffset": 0, "byteLength": 48},
            {"buffer": 0, "byteOffset": 48, "byteLength": 48},
        ],
        "accessors": [
            {
                **{"bufferView": 0, "componentType": 5126, "count": 4, "type": "VEC3"},
                **{"min": points.min(axis=0).tolist(), "max": points.max(axis=0).tolist()},
            },
            {"bufferView": 1, "componentType": 5125, "count": 12, "type": "SCALAR"},
        ],
    }
    return {"model.gltf": json.dumps(header).encode(), "the model.bin": points.tobytes() + faces.tobytes()}


FORMATS = [nifti, nifti2, analyze, compressed, nrrd, nrrd_gzip, gltf]


def found(result: IngestResult) -> list[tuple[float, int]]:
    """What came from the header and what from the second file, for each image or model."""
    images = [(round(float(volume.spacing[0]), 3), int(volume.data.max())) for volume in result.volumes]
    models = [mesh.geometry.vertices.astype(float) for mesh in result.meshes]
    models = [points[:, [0, 2, 1]] * [1, 1, -1] for points in models]  # as in the file: +Y is up
    sizes = [(abs(points[:, 0]).min() / 10, np.ptp(points, axis=0).max()) for points in models]
    return sorted([*images, *((round(place, 3), round(size)) for place, size in sizes)])


# ---------------------------------------------------------------------------- ways to upload


def write(folder: Path, files: Files) -> list[Path]:
    for name, content in files.items():
        (folder / name).parent.mkdir(parents=True, exist_ok=True)
        (folder / name).write_bytes(content)
    return [folder / name for name in files]


def zipped(files: Files) -> bytes:
    target = io.BytesIO()
    with zipfile.ZipFile(target, "w") as archive:
        for name, content in files.items():
            archive.writestr(name, content)
    return target.getvalue()


def inside(folder: str, files: Files, slash: str = "/") -> Files:
    return {f"{folder}{slash}{name}": content for name, content in files.items()}


def as_folders(root: Path, a: Files, b: Files) -> list[Path]:
    return write(root, inside("study/a", a) | inside("study/b", b))


def as_zip(root: Path, a: Files, b: Files) -> list[Path]:
    return write(root, {"study.zip": zipped(inside("a", a) | inside("b", b))})


def as_zip_from_windows(root: Path, a: Files, b: Files) -> list[Path]:
    return write(root, {"study.zip": zipped(inside("a", a, "\\") | inside("b", b, "\\"))})


def as_two_zips(root: Path, a: Files, b: Files) -> list[Path]:
    return write(root, {"a.zip": zipped(a), "b.zip": zipped(b)})


def as_nested_zips(root: Path, a: Files, b: Files) -> list[Path]:
    return write(root, {"study.zip": zipped({"a.zip": zipped(a), "b.zip": zipped(b)})})


def as_folder_and_zip(root: Path, a: Files, b: Files) -> list[Path]:
    return write(root, a | {"b.zip": zipped(b)})


WAYS = [as_folders, as_zip, as_zip_from_windows, as_two_zips, as_nested_zips, as_folder_and_zip]


@pytest.mark.parametrize("way", WAYS)
@pytest.mark.parametrize("make", FORMATS)
def test_equal_names_in_two_folders_keep_their_own_voxels(
    tmp_path: Path, make: Callable[..., Files], way: Callable[..., list[Path]]
) -> None:
    files = way(tmp_path / "upload", make(*FIRST), make(*SECOND))
    for number, order in enumerate((files, files[::-1])):
        result = ingest(order, tmp_path / f"work{number}")
        assert not result.rejected
        assert found(result) == [FIRST, SECOND]


@pytest.mark.parametrize("way", WAYS)
@pytest.mark.parametrize("make", FORMATS)
def test_a_header_without_its_voxels_does_not_take_those_of_another_folder(
    tmp_path: Path, make: Callable[..., Files], way: Callable[..., list[Path]]
) -> None:
    a, b = make(*FIRST), make(*SECOND)
    header, data = b
    result = ingest(way(tmp_path / "1", a, {header: b[header]}), tmp_path / "work1")
    assert found(result) == [FIRST]
    ((name, reason),) = result.rejected
    assert (name.endswith(header) and "second file" in reason) or "needs the .img file" in reason

    # Voxels without a header are of no use, and it is said that they were left out
    result = ingest(way(tmp_path / "2", a, {data: b[data]}), tmp_path / "work2")
    assert found(result) == [FIRST]
    assert [Path(name).name for name, _ in result.rejected] == [data]


@pytest.mark.parametrize("make", FORMATS)
def test_files_of_equal_names_are_refused_when_their_folders_are_unknown(
    tmp_path: Path, make: Callable[..., Files]
) -> None:
    """The names are those that an upload stores when several files arrive with the same one."""
    a, b = make(*FIRST), make(*SECOND)
    header, data = a
    second = {name: f"{name.partition('.')[0]} (2).{name.partition('.')[2]}" for name in a}
    uploads = {
        "all, in another order": a | {second[header]: b[header], second[data]: b[data]},
        "the first header lacks its voxels": {header: a[header], second[header]: b[header], data: b[data]},
        "the first voxels lack their header": {header: b[header], data: a[data], second[data]: b[data]},
    }
    for number, files in enumerate(uploads.values()):
        result = ingest(write(tmp_path / str(number), files), tmp_path / f"work{number}")
        assert found(result) == []
        assert {name for name, _ in result.rejected} == set(files)
        reasons = {reason for name, reason in result.rejected if Path(name).suffix == Path(header).suffix}
        assert any("not certain" in reason for reason in reasons)


@pytest.mark.parametrize("make", FORMATS)
def test_an_archive_with_the_same_path_twice_is_not_resolved_by_chance(
    tmp_path: Path, make: Callable[..., Files]
) -> None:
    target = tmp_path / "study.zip"
    with warnings.catch_warnings(), zipfile.ZipFile(target, "w") as archive:
        warnings.simplefilter("ignore")  # about the names
        for files in (make(*FIRST), make(*SECOND)):
            for name, content in files.items():
                archive.writestr(name, content)
    result = ingest([target], tmp_path / "work")
    assert found(result) == [] and len(result.rejected) == 4


def test_numbers_that_the_user_gave_are_part_of_the_name(tmp_path: Path) -> None:
    a, b = nifti(*FIRST), nifti(*SECOND)
    files = {name.replace("T1", "T1 (1)"): content for name, content in a.items()}
    files |= {name.replace("T1", "T1 (2)"): content for name, content in b.items()}
    result = ingest(write(tmp_path / "upload", files), tmp_path / "work")
    assert found(result) == [FIRST, SECOND] and not result.rejected
    # but a number is not ignored either
    odd = {"T1 (2).hdr": b["T1.hdr"], "T1.img": a["T1.img"]}
    result = ingest(write(tmp_path / "odd", odd), tmp_path / "work2")
    assert not result.volumes and len(result.rejected) == 2


def test_complete_images_may_have_the_extension_of_voxels(tmp_path: Path) -> None:
    """Many scanners export DICOM files as IM000001.IMG, and some programs write NIfTI like that."""
    for number, path in enumerate(Series(tmp_path / "dicom").write()):
        path.rename(path.with_name(f"IM{number:06d}.IMG"))
    only(ingest(sorted((tmp_path / "dicom").iterdir()), tmp_path / "work1"))
    single = nib.Nifti1Image(voxels(100), np.eye(4)).to_bytes()
    only(ingest(write(tmp_path / "nifti", {"T1.img": single}), tmp_path / "work2"))


def test_letters_in_another_case_are_the_same_name(tmp_path: Path) -> None:
    files = {name.upper(): content for name, content in nifti(*FIRST).items()}
    files["t1.IMG"] = files.pop("T1.IMG")
    assert found(ingest(write(tmp_path / "upload", files), tmp_path / "work")) == [FIRST]


# ------------------------------------------------------------------- headers that name a folder


@pytest.mark.parametrize("way", [as_folders, as_zip, as_nested_zips])
def test_a_path_in_a_header_starts_at_its_folder(tmp_path: Path, way: Callable[..., list[Path]]) -> None:
    a, b = (
        {
            "head/T1.nhdr": nrrd_header(size, "../voxels/T1.raw"),
            "voxels/T1.raw": raw(brightness),
            "T1.raw": raw(77),  # beside the folder of the header, and not meant
            "head/voxels/T1.raw": raw(78),
        }
        for size, brightness in (FIRST, SECOND)
    )
    result = ingest(way(tmp_path / "upload", a, b), tmp_path / "work")
    assert found(result) == [FIRST, SECOND]
    assert len(result.rejected) == 4  # the voxels that no header names


def test_a_path_that_does_not_exist_is_not_replaced_by_a_similar_one(tmp_path: Path) -> None:
    files = {"T1.nhdr": nrrd_header(1.0, "voxels/T1.raw"), "T1.raw": raw(100), "other/T1.raw": raw(100)}
    result = ingest(write(tmp_path / "upload", files), tmp_path / "work")
    assert not result.volumes and "T1.nhdr" in dict(result.rejected)


@pytest.mark.parametrize("path", [r"C:\scans\T1.raw", "/home/user/scans/T1.raw", "Schädel.raw"])
def test_other_ways_to_name_the_file_beside_the_header(tmp_path: Path, path: str) -> None:
    """Of a path on another computer only the name can be used, and only in the own folder."""
    name = path.replace("\\", "/").split("/")[-1]
    a, b = ({"T1.nhdr": nrrd_header(size, path), name: raw(value)} for size, value in (FIRST, SECOND))
    result = ingest(as_folders(tmp_path / "upload", a, b), tmp_path / "work")
    assert found(result) == [FIRST, SECOND] and not result.rejected
    result = ingest(as_folders(tmp_path / "again", a, {"T1.nhdr": b["T1.nhdr"]}), tmp_path / "work2")
    assert found(result) == [FIRST] and len(result.rejected) == 1


def test_accents_are_compared_in_one_spelling(tmp_path: Path) -> None:
    """Some systems write an accent as a character of its own, also in archives."""
    a, b = (
        {
            unicodedata.normalize("NFC", "Köpfe/T1.nhdr"): nrrd_header(size, "../Schädel/Müller.raw"),
            unicodedata.normalize("NFD", "Schädel/Müller.raw"): raw(value),
        }
        for size, value in (FIRST, SECOND)
    )
    for number, way in enumerate((as_folders, as_zip)):
        result = ingest(way(tmp_path / str(number), a, b), tmp_path / f"work{number}")
        assert found(result) == [FIRST, SECOND] and not result.rejected


# ------------------------------------------------------------------- voxels that do not fit


@pytest.mark.parametrize("make", [nifti, analyze, compressed, nrrd, nrrd_gzip])
def test_voxels_of_another_size_are_refused(tmp_path: Path, make: Callable[..., Files]) -> None:
    for number, slices in enumerate((-1, 1)):
        files = make(*FIRST)
        name = list(files)[1]
        content = gzip.decompress(files[name]) if name.endswith(".gz") else files[name]
        content = content[: len(content) + min(slices, 0) * 312] + bytes(max(slices, 0) * 312)
        files[name] = gzip.compress(content) if name.endswith(".gz") else content
        result = ingest(write(tmp_path / str(number), files), tmp_path / f"work{number}")
        assert not result.volumes
        ((_, reason),) = result.rejected
        assert ("larger than its header says" if slices > 0 else "ends before all voxels") in reason


def test_a_header_may_skip_what_is_not_its_own(tmp_path: Path) -> None:
    """NRRD headers can describe a part of a file of another program."""
    for number, (field, content) in enumerate(
        {
            "byte skip: 100": bytes(100) + raw(100) + bytes(50),
            "byte skip: -1": bytes(100) + raw(100),
            "line skip: 2": b"a\nb\n" + raw(100),
        }.items()
    ):
        header = nrrd_header(1.0, "T1.raw").replace(b"data file", field.encode() + b"\ndata file")
        files = {"T1.nhdr": header, "T1.raw": content}
        assert found(ingest(write(tmp_path / str(number), files), tmp_path / f"w{number}")) == [FIRST]


def test_the_stored_copy_of_a_pair_can_be_read_again(tmp_path: Path) -> None:
    for number, make in enumerate((nifti, compressed)):
        paths = write(tmp_path / str(number), make(*SECOND))
        (volume,) = ingest(paths, tmp_path / f"work{number}").volumes
        header, data = volume.source_files
        assert (header.suffix, data.suffix) == (".hdr", ".img") and data.read_bytes() == raw(200)
        assert found(ingest(volume.source_files, tmp_path / f"again{number}")) == [SECOND]


# ------------------------------------------------------------- gradient tables and descriptions


def diffusion(frames: int) -> bytes:
    image = nib.Nifti1Image(np.repeat(voxels(100)[..., None], frames, axis=3), np.eye(4))
    return gzip.compress(image.to_bytes())


def tables(b_value: int, frames: int, bval: str, bvec: str) -> Files:
    angle = np.linspace(0, np.pi, frames)
    rows = np.stack([np.cos(angle), np.sin(angle), np.zeros(frames)])
    rows[:, 0] = 0
    values = [0, *[b_value] * (frames - 1)]
    return {
        bval: " ".join(map(str, values)).encode(),
        bvec: "\n".join(" ".join(f"{v:.5f}" for v in row) for row in rows).encode(),
    }


def b_values(result: IngestResult) -> list[float]:
    """The largest b-value of every image, 0 for those without a table."""
    return sorted(max(volume.metadata.get("b_values", [0])) for volume in result.volumes)


@pytest.mark.parametrize("way", WAYS)
@pytest.mark.parametrize("names", [("data.bval", "data.bvec"), ("bvals", "bvecs")])
def test_gradient_tables_stay_in_their_folder(
    tmp_path: Path, names: tuple[str, str], way: Callable[..., list[Path]]
) -> None:
    a, b = ({"data.nii.gz": diffusion(9)} | tables(b_value, 9, *names) for b_value in (1000, 3000))
    result = ingest(way(tmp_path / "1", a, b), tmp_path / "work1")
    assert b_values(result) == [1000, 3000] and not result.rejected
    # A table that is the only one of the upload does not belong to an image in another folder
    lonely = {name: b[name] for name in names}
    result = ingest(way(tmp_path / "2", {"data.nii.gz": diffusion(9)}, lonely), tmp_path / "work2")
    assert b_values(result) == [0] and len(result.rejected) == 2
    assert {volume.sequence for volume in result.volumes}.isdisjoint({"DWI", "DTI"})


def test_a_gradient_table_is_not_given_to_two_images(tmp_path: Path) -> None:
    named = {"a.nii.gz": diffusion(9), "b.nii.gz": diffusion(9)} | tables(1000, 9, "b.bval", "b.bvec")
    result = ingest(write(tmp_path / "1", named), tmp_path / "work1")
    assert b_values(result) == [0, 1000] and not result.rejected
    either = {"a.nii.gz": diffusion(9), "b.nii.gz": diffusion(9)} | tables(1000, 9, "bvals", "bvecs")
    result = ingest(write(tmp_path / "2", either), tmp_path / "work2")
    assert b_values(result) == [0, 0]
    assert {name for name, _ in result.rejected} == {"bvals", "bvecs"}
    # A mask or an image without directions in the same folder does not make it unclear
    usual = {"data.nii.gz": diffusion(9), "nodif.nii.gz": diffusion(1)} | tables(1000, 9, "bvals", "bvecs")
    result = ingest(write(tmp_path / "3", usual), tmp_path / "work3")
    assert b_values(result) == [0, 1000] and not result.rejected
    doubled = {"d.nii.gz": diffusion(9), "d (2).nii.gz": diffusion(9)} | tables(1000, 9, "d.bval", "d.bvec")
    result = ingest(write(tmp_path / "4", doubled), tmp_path / "work4")
    assert b_values(result) == [0, 0] and len(result.rejected) == 2


@pytest.mark.parametrize("way", WAYS)
def test_descriptions_stay_in_their_folder(tmp_path: Path, way: Callable[..., list[Path]]) -> None:
    image = gzip.compress(nib.Nifti1Image(voxels(100), np.eye(4)).to_bytes())
    flair = {"EchoTime": 0.12, "RepetitionTime": 9.0, "InversionTime": 2.5, "SeriesDescription": "FLAIR"}
    t1 = {"EchoTime": 0.003, "RepetitionTime": 1.9, "InversionTime": 0.9, "SeriesDescription": "T1 MPRAGE"}
    a, b = ({"scan.nii.gz": image, "scan.json": json.dumps(text).encode()} for text in (flair, t1))
    result = ingest(way(tmp_path / "1", a, b), tmp_path / "work1")
    assert {volume.sequence: volume.metadata["echo_time_ms"] for volume in result.volumes} == {
        "FLAIR": 120.0,
        "T1": 3.0,
    }
    result = ingest(
        way(tmp_path / "2", {"scan.nii.gz": image}, {"scan.json": b["scan.json"]}), tmp_path / "w"
    )
    assert "echo_time_ms" not in result.volumes[0].metadata


def test_a_description_that_fits_two_images_is_left_out(tmp_path: Path) -> None:
    image = gzip.compress(nib.Nifti1Image(voxels(100), np.eye(4)).to_bytes())
    text = json.dumps({"EchoTime": 0.12, "RepetitionTime": 9.0, "SeriesDescription": "FLAIR"}).encode()
    files = {"scan.nii.gz": image, "scan (2).nii.gz": image, "scan.json": text}
    result = ingest(write(tmp_path / "upload", files), tmp_path / "work")
    assert [volume.metadata.get("echo_time_ms") for volume in result.volumes] == [None, None]
    assert [name for name, _ in result.rejected] == ["scan.json"]


# ------------------------------------------------------------------------- names in messages


def test_rejected_files_are_named_with_the_folders_that_tell_them_apart(tmp_path: Path) -> None:
    folder = tmp_path / "Doe John 1960"  # shared by all files, so there is no use in repeating it
    files = {"a/T1.hdr": nifti(*FIRST)["T1.hdr"], "b/T1.hdr": nifti(*SECOND)["T1.hdr"]}
    result = ingest(write(folder, files), tmp_path / "work1")
    assert [name for name, _ in result.rejected] == ["a/T1.hdr", "b/T1.hdr"]
    result = ingest(write(folder, {"T1.hdr": files["a/T1.hdr"]}), tmp_path / "work2")
    assert [name for name, _ in result.rejected] == ["T1.hdr"]
    zips = {name: zipped({"T1.hdr": files["a/T1.hdr"]}) for name in ("a.zip", "b.zip")}
    result = ingest(write(folder, zips), tmp_path / "work3")
    assert [name for name, _ in result.rejected] == ["a.zip/T1.hdr", "b.zip/T1.hdr"]
    assert "Doe" not in str(result.rejected)


def test_nothing_imported_repeats_the_folders(tmp_path: Path) -> None:
    folder = tmp_path / "Doe John 1960"
    result = ingest(as_folders(folder, nifti(*FIRST), nrrd(*SECOND)), tmp_path / "work")
    assert found(result) == [FIRST, SECOND]
    for volume in result.volumes:
        kept = f"{volume.description} {volume.metadata} {[path.name for path in volume.source_files]}"
        assert "Doe" not in kept and "study" not in kept
        assert codes(volume.warnings).isdisjoint({"no_orientation"})
