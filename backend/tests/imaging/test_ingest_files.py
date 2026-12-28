"""NIfTI, Analyze, NRRD, gradient tables, sidecars, archives and the bookkeeping of an upload."""

from __future__ import annotations

import gzip
import io
import json
import struct
import zipfile
from pathlib import Path

import nibabel as nib
import nrrd
import numpy as np
import pytest
from dicom_factory import Series, markers, ramp
from imaging_helpers import codes, errors, ingest, only, world

from neuroptra.imaging.archive import Limits, unpack
from neuroptra.imaging.types import Cancelled, IngestOptions, NullProgress

DIMS = (40, 50, 30)
AFFINE = np.array([[-2.0, 0, 0, 39], [0, 2, 0, -49], [0, 0, 3, -44], [0, 0, 0, 1]])


def scene_on(dims: tuple[int, int, int], affine: np.ndarray, scene=markers) -> np.ndarray:  # type: ignore[no-untyped-def]
    return np.rint(scene(world(dims, affine))).astype(np.int16)


def save(
    path: Path, data: np.ndarray, affine: np.ndarray, kind: type = nib.Nifti1Image, **header: object
) -> Path:
    image = kind(data, affine)
    for key, value in header.items():
        image.header[key] = value
    if hasattr(image.header, "set_xyzt_units"):
        image.header.set_xyzt_units("mm", "sec")
    nib.save(image, path)
    return path


# ------------------------------------------------------------------------------------- NIfTI


@pytest.mark.parametrize("extension", [".nii", ".nii.gz"])
@pytest.mark.parametrize("kind", [nib.Nifti1Image, nib.Nifti2Image])
@pytest.mark.parametrize("axes", [(0, 1, 2), (2, 0, 1), (1, 2, 0)])
def test_any_storage_order_gives_the_same_image(
    tmp_path: Path, extension: str, kind: type, axes: tuple[int, int, int]
) -> None:
    data = scene_on(DIMS, AFFINE)
    order = np.eye(4)[:, [*axes, 3]]
    path = save(tmp_path / f"t2{extension}", np.transpose(data, axes), AFFINE @ order, kind)
    volume = only(ingest([path], tmp_path / "work"))
    assert errors(volume, markers).max() <= 1
    assert (np.diag(volume.affine[:3, :3]) > 0).all()
    assert volume.sequence == "T2" and volume.sequence_source == "inferred"


def test_scale_factors_are_applied(tmp_path: Path) -> None:
    data = scene_on(DIMS, AFFINE, ramp).astype(np.float32) / 7
    image = nib.Nifti1Image(data, AFFINE)
    image.set_data_dtype(np.int16)
    nib.save(image, tmp_path / "t1.nii.gz")
    volume = only(ingest([tmp_path / "t1.nii.gz"], tmp_path / "work"))
    assert volume.data.dtype == np.float32
    assert errors(volume, lambda points: np.rint(ramp(points)) / 7).max() < 0.01


def test_conflicting_and_missing_orientation_are_reported(tmp_path: Path) -> None:
    data = scene_on(DIMS, AFFINE)
    image = nib.Nifti1Image(data, AFFINE)
    image.set_qform(AFFINE @ np.diag([1, 1, 1, 1.0]) + np.array([[0, 0, 0, 25.0]] + [[0] * 4] * 3), 1)
    image.set_sform(AFFINE, 1)
    nib.save(image, tmp_path / "t1_conflict.nii.gz")
    volume = only(ingest([tmp_path / "t1_conflict.nii.gz"], tmp_path / "a"))
    assert "affine_conflict" in codes(volume.warnings)
    assert errors(volume, markers).max() <= 1  # sform wins

    image.set_qform(AFFINE, 0)
    image.set_sform(AFFINE, 0)
    nib.save(image, tmp_path / "t1_lost.nii.gz")
    volume = only(ingest([tmp_path / "t1_lost.nii.gz"], tmp_path / "b"))
    found = next(warning for warning in volume.warnings if warning.code == "no_orientation")
    assert found.severity == "error"


def test_header_and_image_pairs(tmp_path: Path) -> None:
    data = scene_on(DIMS, AFFINE)
    nib.save(nib.Nifti1Pair(data, AFFINE), tmp_path / "t1.img")
    both = only(ingest([tmp_path / "t1.hdr", tmp_path / "t1.img"], tmp_path / "work"))
    assert errors(both, markers).max() <= 1
    assert sorted(path.suffix for path in both.source_files) == [".hdr", ".img"]
    alone = ingest([tmp_path / "t1.hdr"], tmp_path / "alone")
    assert not alone.volumes and ".img" in alone.rejected[0][1]


def test_gradient_tables_are_turned_into_patient_directions(tmp_path: Path) -> None:
    data = np.stack([scene_on(DIMS, AFFINE)] + [scene_on(DIMS, AFFINE) // 2] * 3, axis=-1)
    # AFFINE has a negative determinant (radiological storage): FSL directions follow the voxel axes
    save(tmp_path / "sub_dwi.nii.gz", data, AFFINE)
    (tmp_path / "sub_dwi.bval").write_text("0 1000 1000 1000\n")
    (tmp_path / "sub_dwi.bvec").write_text("0 1 0 0\n0 0 1 0\n0 0 0 1\n")
    files = [tmp_path / f"sub_dwi.{end}" for end in ("nii.gz", "bval", "bvec")]
    volume = only(ingest(files, tmp_path / "a"))
    assert volume.metadata["b_values"] == [0, 1000, 1000, 1000]
    np.testing.assert_allclose(
        volume.metadata["b_vectors_ras"], [[0, 0, 0], [-1, 0, 0], [0, 1, 0], [0, 0, 1]], atol=1e-6
    )
    # The same scan stored the other way round (positive determinant): FSL flips x
    flipped = AFFINE.copy()
    flipped[0] = [2, 0, 0, -39]
    save(tmp_path / "sub_dwi.nii.gz", data[::-1], flipped)
    again = only(ingest(files, tmp_path / "b"))
    np.testing.assert_allclose(again.metadata["b_vectors_ras"][1], [-1, 0, 0], atol=1e-6)
    assert np.array_equal(again.data, volume.data)


def test_sidecar_describes_the_sequence(tmp_path: Path) -> None:
    save(tmp_path / "scan.nii.gz", scene_on(DIMS, AFFINE), AFFINE)
    sidecar = {
        "Modality": "MR",
        "SeriesDescription": "Smith ax flair",
        "RepetitionTime": 9,
        "EchoTime": 0.12,
        "InversionTime": 2.5,
        "ScanningSequence": "SE_IR",
        "MagneticFieldStrength": 3,
        "PatientName": "Smith",
    }
    (tmp_path / "scan.json").write_text(json.dumps(sidecar))
    volume = only(ingest([tmp_path / "scan.nii.gz", tmp_path / "scan.json"], tmp_path / "work"))
    assert (volume.sequence, volume.sequence_source) == ("FLAIR", "header")
    assert volume.metadata["echo_time_ms"] == 120
    assert "Smith" not in f"{volume.description}{volume.metadata}"


def test_statistic_maps(tmp_path: Path) -> None:
    data = np.random.default_rng(1).normal(size=DIMS).astype(np.float32)
    save(tmp_path / "zstat1.nii.gz", data, AFFINE)
    volume = only(ingest([tmp_path / "zstat1.nii.gz"], tmp_path / "work", kind="activation"))
    assert (volume.sequence, volume.unit) == ("FMRI", "z")
    assert volume.metadata["role"] == "activation"
    assert volume.data.dtype == np.float32


def test_a_chosen_sequence_wins(tmp_path: Path) -> None:
    save(tmp_path / "a.nii", scene_on(DIMS, AFFINE), AFFINE)
    volume = only(ingest([tmp_path / "a.nii"], tmp_path / "work", sequence="SWI"))
    assert (volume.sequence, volume.sequence_source) == ("SWI", "user")


# -------------------------------------------------------------------------------------- NRRD


def _nrrd_header(space: str) -> dict[str, object]:
    matrix = AFFINE[:3, :3].T
    origin = AFFINE[:3, 3]
    if space.startswith("left-posterior"):
        matrix, origin = matrix * [-1, -1, 1], origin * [-1, -1, 1]
    return {
        "space": space,
        "space directions": matrix,
        "space origin": origin,
        "kinds": ["domain"] * 3,
        "encoding": "gzip",
    }


@pytest.mark.parametrize("space", ["left-posterior-superior", "right-anterior-superior"])
def test_nrrd_spaces(tmp_path: Path, space: str) -> None:
    nrrd.write(str(tmp_path / "t1.nrrd"), scene_on(DIMS, AFFINE), _nrrd_header(space))
    volume = only(ingest([tmp_path / "t1.nrrd"], tmp_path / "work"))
    assert errors(volume, markers).max() <= 1
    assert volume.source_format == "nrrd"
    again = only(ingest(volume.source_files, tmp_path / "again"))
    assert np.array_equal(again.data, volume.data)


@pytest.mark.parametrize("encoding", ["raw", "gzip"])
def test_detached_nrrd_uses_only_files_of_the_upload(tmp_path: Path, encoding: str) -> None:
    header = _nrrd_header("left-posterior-superior") | {"encoding": encoding}
    nrrd.write(str(tmp_path / "t1.nhdr"), scene_on(DIMS, AFFINE), header, detached_header=True)
    data = next(path for path in tmp_path.iterdir() if path.suffix != ".nhdr")
    volume = only(ingest([tmp_path / "t1.nhdr", data], tmp_path / "work"))
    assert errors(volume, markers).max() <= 1
    alone = ingest([tmp_path / "t1.nhdr"], tmp_path / "alone")
    assert not alone.volumes and "not" in alone.rejected[0][1]


def test_detached_nrrd_cannot_reach_other_files(tmp_path: Path) -> None:
    secret = tmp_path / "server_secret"
    secret.write_bytes(bytes(40 * 50 * 30 * 2))
    header = (
        "NRRD0004\ntype: short\ndimension: 3\nspace: right-anterior-superior\nsizes: 40 50 30\n"
        "space directions: (1,0,0) (0,1,0) (0,0,1)\nspace origin: (0,0,0)\nendian: little\n"
        f"encoding: raw\ndata file: {secret}\n"
    )
    folder = tmp_path / "upload"
    folder.mkdir()
    (folder / "t1.nhdr").write_text(header)
    result = ingest([folder / "t1.nhdr"], tmp_path / "work")
    assert not result.volumes and result.rejected
    assert "server_secret" not in str(result.rejected)


# ---------------------------------------------------------------------------------- archives


def zipped(path: Path, entries: dict[str, bytes], **options: object) -> Path:
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED, **options) as archive:  # type: ignore[arg-type]
        for name, content in entries.items():
            archive.writestr(name, content)
    return path


def nifti_bytes(name: str = "t1.nii.gz") -> bytes:
    image = nib.Nifti1Image(scene_on(DIMS, AFFINE), AFFINE)
    return gzip.compress(image.to_bytes()) if name.endswith(".gz") else image.to_bytes()


def test_zip_with_folders_clutter_and_a_nested_zip(tmp_path: Path) -> None:
    inner = io.BytesIO()
    with zipfile.ZipFile(inner, "w") as archive:
        archive.writestr("deep/flair.nii.gz", nifti_bytes())
    path = zipped(
        tmp_path / "study.zip",
        {
            "a/t1.nii.gz": nifti_bytes(),
            "a/Thumbs.db": b"x",
            "__MACOSX/a/._t1.nii.gz": b"x",
            "b/inner.zip": inner.getvalue(),
            "readme.txt": b"hello",
        },
    )
    result = ingest([path], tmp_path / "work")
    assert sorted(volume.sequence for volume in result.volumes) == ["FLAIR", "T1"]
    assert not any("Thumbs" in name or "MACOSX" in name for name, _ in result.rejected)


def test_zip_members_cannot_leave_the_work_folder(tmp_path: Path) -> None:
    path = zipped(
        tmp_path / "evil.zip",
        {"../../escaped.nii.gz": nifti_bytes(), "/abs.nii.gz": nifti_bytes(), "ok/t1.nii.gz": nifti_bytes()},
    )
    work = tmp_path / "x" / "y" / "work"
    result = ingest([path], work)
    outside = [found for found in tmp_path.rglob("*") if found.is_file() and work not in found.parents]
    assert outside == [path]
    assert any(volume.sequence == "T1" for volume in result.volumes)


def test_zip_links_and_passwords_are_refused(tmp_path: Path) -> None:
    link = zipfile.ZipInfo("t1.nii.gz")
    link.create_system, link.external_attr = 3, 0o120777 << 16
    path = tmp_path / "link.zip"
    with zipfile.ZipFile(path, "w") as archive:
        archive.writestr(link, "/etc/hostname")
    result = ingest([path], tmp_path / "a")
    assert not result.volumes and result.rejected

    raw = bytearray(zipped(tmp_path / "locked.zip", {"t1.nii.gz": nifti_bytes()}).read_bytes())
    for signature, offset in ((b"PK\x03\x04", 6), (b"PK\x01\x02", 8)):  # set the "encrypted" flag
        raw[raw.index(signature) + offset] |= 1
    (tmp_path / "locked.zip").write_bytes(raw)
    result = ingest([tmp_path / "locked.zip"], tmp_path / "b")
    assert not result.volumes and "password" in result.rejected[0][1].lower()


@pytest.mark.parametrize(
    ("limits", "word"),
    [
        (Limits(ratio_from=1 << 20), "ratio"),
        (Limits(total_bytes=1 << 20), "more data"),
        (Limits(files=3), "files"),
    ],
)
def test_zip_bombs_are_stopped_and_leave_nothing_behind(tmp_path: Path, limits: Limits, word: str) -> None:
    path = zipped(tmp_path / "bomb.zip", {f"{n}.nii": bytes(5_000_000) for n in range(8)})
    good = tmp_path / "t1.nii.gz"
    good.write_bytes(nifti_bytes())
    found = unpack([path, good], tmp_path / "work", NullProgress(), limits)
    assert [item.path for item in found.files] == [good]
    assert found.rejected[0][0] == "bomb.zip" and word in found.rejected[0][1]
    assert not [item for item in (tmp_path / "work").rglob("*") if item.is_file()]


def test_zip_members_that_share_their_bytes_are_refused(tmp_path: Path) -> None:
    raw = zipped(tmp_path / "a.zip", {"a.nii": bytes(9000), "b.nii": bytes(9000)}).read_bytes()
    # Let the second directory entry point at the first member
    second = raw.rindex(b"PK\x01\x02")
    (tmp_path / "a.zip").write_bytes(raw[: second + 42] + bytes(4) + raw[second + 46 :])
    result = ingest([tmp_path / "a.zip"], tmp_path / "work")
    assert not result.volumes and "malformed" in result.rejected[0][1]


def test_a_damaged_zip_is_named(tmp_path: Path) -> None:
    raw = zipped(tmp_path / "a.zip", {"t1.nii.gz": nifti_bytes()}).read_bytes()
    (tmp_path / "a.zip").write_bytes(raw[: len(raw) // 2])
    result = ingest([tmp_path / "a.zip"], tmp_path / "work")
    assert [name for name, _ in result.rejected] == ["a.zip"]


# -------------------------------------------------------------------------------- bookkeeping


def test_every_file_is_imported_or_rejected_with_a_reason(tmp_path: Path) -> None:
    save(tmp_path / "t1.nii.gz", scene_on(DIMS, AFFINE), AFFINE)
    broken = tmp_path / "broken.nii.gz"
    broken.write_bytes((tmp_path / "t1.nii.gz").read_bytes()[:3000])
    contents = {
        "empty.nii": b"",
        "photo.png": b"\x89PNG\r\n\x1a\n" + bytes(50),
        "notes.docx": b"\0\1\2\3" * 100,
        "scan.rar": b"Rar!\x1a\x07\x01\x00" + bytes(100),
        "zeros.nii": nib.Nifti1Image(np.zeros((9, 9, 9), np.int16), np.eye(4)).to_bytes(),
        "lonely.bval": b"0 1000 1000\n",
    }
    for name, content in contents.items():
        (tmp_path / name).write_bytes(content)
    files = [tmp_path / "t1.nii.gz", broken, *(tmp_path / name for name in contents)]
    result = ingest(files, tmp_path / "work")
    assert len(result.volumes) == 1
    assert {name for name, _ in result.rejected} == {"broken.nii.gz", *contents}
    assert all(len(reason) > 15 and reason.endswith(".") for _, reason in result.rejected)


def _disc(folder: Path) -> list[Path]:
    """What a hospital hands out: images, a picture of every image and a viewer program."""
    images = Series(folder / "DICOM", header={"SeriesDescription": "AX T1"}).write()
    cut = folder / "DICOM" / "00000999"
    cut.write_bytes(images[3].read_bytes()[:3000])
    images[3].unlink()
    contents = {f"PREVIEW/{number:05d}.JPG": b"\xff\xd8\xff\xe0" + bytes(60) for number in range(1, 31)}
    contents |= {f"PREVIEW/ICONS/{number}.png": b"\x89PNG\r\n\x1a\n" + bytes(60) for number in range(3)}
    contents |= {f"VIEWER/lib{number}.dll": b"MZ\x90\0" + bytes([number] * 60) for number in range(12)}
    contents |= {"VIEWER/VERSION": b"7\n", "VIEWER/start.exe": b"MZ\x90\0" + bytes(90), "autorun.inf": b"[a]"}
    contents |= {"VIEWER/empty.cfg": b"", "scan.nii.gz": nifti_bytes()[:900]}
    for name, content in contents.items():
        (folder / name).parent.mkdir(parents=True, exist_ok=True)
        (folder / name).write_bytes(content)
    return sorted(path for path in folder.rglob("*") if path.is_file())


@pytest.mark.parametrize("packed", [True, False])
def test_the_files_of_a_hospital_disc_are_summed_up(tmp_path: Path, packed: bool) -> None:
    files = _disc(tmp_path / "disc")
    if packed:
        entries = {str(path.relative_to(tmp_path / "disc")): path.read_bytes() for path in files}
        files = [zipped(tmp_path / "disc.zip", entries)]
    result = ingest(files, tmp_path / "work")
    assert len(result.volumes) == 1
    reasons = {name.rsplit("/", 1)[-1]: reason for name, reason in result.rejected}
    assert len(reasons) == len(result.rejected)
    # What somebody could miss is named, the rest is counted
    assert "incomplete" in reasons.pop("00000999")
    assert "incomplete" in reasons.pop("scan.nii.gz")
    assert reasons.pop("30 .jpg files").startswith("Pictures are not medical images")
    assert all(reasons.pop(f"{number}.png").startswith("Pictures") for number in range(3))
    assert "viewer program" in reasons.pop("16 other files")
    assert not reasons


def test_a_few_unknown_files_are_named(tmp_path: Path) -> None:
    entries = {"t1.nii.gz": nifti_bytes(), "notes.txt": b"hello", "scan.xyz": b"\1\2\3" * 50}
    result = ingest([zipped(tmp_path / "a.zip", entries)], tmp_path / "a")
    assert [name for name, _ in result.rejected] == ["scan.xyz", "1 other file"]
    entries = {"t1.nii.gz": nifti_bytes()} | {f"part{n}.xyz": b"\1\2\3" * 50 for n in range(30)}
    result = ingest([zipped(tmp_path / "b.zip", entries)], tmp_path / "b")
    assert result.rejected == [("30 other files", "The files are not in a format NeurOptra reads.")]


def test_many_series_with_the_same_fault_take_one_line(tmp_path: Path) -> None:
    files = []
    for number in range(7):
        folder = tmp_path / str(number)
        files += Series(folder, offsets=[0.0, 3.0], header={"SeriesDescription": "AX T1"}).write()
    result = ingest(files, tmp_path / "work")
    assert len(result.rejected) == 1
    name, reason = result.rejected[0]
    assert name.endswith("and 13 more") and "Fewer than 4" in reason


def test_a_header_that_claims_huge_dimensions_is_harmless(tmp_path: Path) -> None:
    raw = bytearray(nib.Nifti1Image(np.ones((4, 4, 4), np.int16), np.eye(4)).to_bytes())
    struct.pack_into("<8h", raw, 40, 3, 30000, 30000, 30000, 1, 1, 1, 1)
    (tmp_path / "t1.nii").write_bytes(raw)
    result = ingest([tmp_path / "t1.nii"], tmp_path / "work")
    assert not result.volumes and result.rejected


def test_cancelling_stops_the_import(tmp_path: Path) -> None:
    from neuroptra.imaging.ingest import ingest_files

    class Stop(NullProgress):
        def report(self, fraction: float, stage: str) -> None:
            if fraction > 0.2:
                raise Cancelled

    files = Series(tmp_path / "in").write()
    with pytest.raises(Cancelled):
        ingest_files(files, IngestOptions(), [], tmp_path / "work", Stop())


def test_progress_never_runs_backward(tmp_path: Path) -> None:
    from neuroptra.imaging.ingest import ingest_files

    seen: list[float] = []

    class Log(NullProgress):
        def report(self, fraction: float, stage: str) -> None:
            assert stage and 0 <= fraction <= 1
            seen.append(fraction)

    files = Series(tmp_path / "in").write()
    save(tmp_path / "t1.nii.gz", scene_on(DIMS, AFFINE), AFFINE)
    ingest_files([*files, tmp_path / "t1.nii.gz"], IngestOptions(), [], tmp_path / "work", Log())
    assert seen == sorted(seen) and seen[-1] == 1.0
