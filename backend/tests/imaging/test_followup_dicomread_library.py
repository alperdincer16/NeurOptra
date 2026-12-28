"""Reading DICOM files that are larger than they look, damaged, converted or compressed with loss.

What a file says about itself decides how much memory is taken for it, so these tests give the import
small limits and small files that claim to be large.
"""

from __future__ import annotations

import re
import struct
import tracemalloc
import warnings
import zlib
from collections.abc import Callable
from itertools import pairwise
from pathlib import Path, PurePosixPath
from typing import Any

import nibabel as nib
import numpy as np
import pydicom
import pytest
from dicom_factory import Series, enhanced, markers, meta, ramp
from imaging_helpers import codes, errors, ingest, only, world
from pydicom.datadict import dictionary_VR, tag_for_keyword
from pydicom.dataset import Dataset
from pydicom.encaps import encapsulate, get_frame
from pydicom.sequence import Sequence
from pydicom.uid import (
    JPEG2000,
    DeflatedExplicitVRLittleEndian,
    JPEG2000Lossless,
    JPEGLSLossless,
    RLELossless,
    generate_uid,
)

from neuroptra.imaging import dicom_headers, dicom_read
from neuroptra.imaging.archive import InputFile
from neuroptra.imaging.dicom_headers import SEGMENTATION, Headers, read_headers
from neuroptra.imaging.dicom_pixels import CodedImage, coded_image
from neuroptra.imaging.types import DataWarning, ImagingError, IngestResult, Volume
from neuroptra.imaging.values import to_supported, without_invalid
from neuroptra.imaging.volume import default_window, intensity_summary

MEGABYTE = 1 << 20
UNDECODABLE = "The image compression could not be decoded; the file is damaged or uses a rare variant."


def _flat(points: np.ndarray) -> np.ndarray:
    """Nearly empty: a bright corner, so that a compressed slice of any size takes a few hundred bytes."""
    return np.where(points.max(axis=-1) > points.max() - 6, 100.0, 0.0)


def _warning(volume: Volume, code: str) -> DataWarning:
    [found] = [warning for warning in volume.warnings if warning.code == code]
    return found


# ------------------------------------------------------------- the memory a volume needs


def _compressed(syntax: str) -> Callable[[int, Dataset], Dataset]:
    def change(_: int, ds: Dataset) -> Dataset:
        ds.compress(syntax)
        return ds

    return change


def _sideways(pixels: int) -> Callable[[int, Dataset], Dataset]:
    """Every slice lies so many pixels further to the side than the one before."""

    def change(index: int, ds: Dataset) -> Dataset:
        x, y, z = (float(value) for value in ds.ImagePositionPatient)
        moved = index * pixels * float(ds.PixelSpacing[1])
        ds.ImagePositionPatient = [f"{x + moved:.3f}", f"{y:.3f}", f"{z:.3f}"]
        return ds

    return change


@pytest.fixture
def decoded(monkeypatch: pytest.MonkeyPatch) -> list[str]:
    """The names of the files whose pixels were decoded."""
    seen: list[str] = []
    real = dicom_read._Reader.decode

    def noting(self: object, file: dicom_headers.DicomFile, indices: list[int]) -> dict:
        seen.append(file.item.path.name)
        return real(self, file, indices)

    monkeypatch.setattr(dicom_read._Reader, "decode", noting)
    return seen


@pytest.mark.parametrize("case", ["large images", "displaced slices", "many time frames", "one file"])
def test_a_series_that_needs_too_much_memory_is_refused_before_it_is_decoded(
    tmp_path: Path, decoded: list[str], case: str
) -> None:
    offsets = np.arange(0, 12, 3.0)
    if case == "large images":  # 4 x 1024 x 1024 x 2 bytes
        series = Series(tmp_path / "in", scene=_flat, rows=1024, columns=1024, offsets=offsets)
        files, enough = series.write(_compressed(JPEG2000Lossless)), 8
        assert sum(path.stat().st_size for path in files) < 10_000
    elif case == "displaced slices":  # 16 rows, but 60,016 columns to hold all four slices
        series = Series(tmp_path / "in", scene=ramp, rows=16, columns=16, spacing=(1, 0.05), offsets=offsets)
        files, enough = series.write(_sideways(20_000)), 8
    elif case == "many time frames":  # 12 x 4 slices of 128 x 128
        files, enough = [], 2
        first = Series(tmp_path / "in", rows=128, columns=128, offsets=offsets)
        for time in range(12):
            same = {
                "series_uid": first.series_uid,
                "study_uid": first.study_uid,
                "frame_uid": first.frame_uid,
            }
            header = {"TemporalPositionIdentifier": time + 1}

            def brighter(points: np.ndarray, time: int = time) -> np.ndarray:
                return markers(points) + time

            again = Series(
                tmp_path / f"in{time}", rows=128, columns=128, offsets=offsets, header=header, **same
            )
            again.scene = brighter
            files += again.write()
    else:  # a multi-frame object: 33 x 256 x 256 x 2 bytes
        files, enough = [enhanced(Series(tmp_path / "in", rows=256, columns=256), tmp_path / "one.dcm")], 5
    small = ingest(files, tmp_path / "small", max_volume_mb=enough - 1)
    assert small.volumes == [] and decoded == []
    [(name, reason)] = small.rejected
    assert name.endswith(files[0].name if len(files) == 1 else f" and {len(files) - 1} more")
    assert "MB of memory" in reason and f"up to {enough - 1} MB" in reason

    volume = only(ingest(files, tmp_path / "enough", max_volume_mb=enough))
    assert volume.data.nbytes <= enough * MEGABYTE
    assert volume.data.nbytes > (enough - 1) * MEGABYTE


@pytest.mark.parametrize("case", ["known from the header", "seen in the values", "interpolated"])
def test_values_that_need_twice_the_memory_are_measured_as_such(
    tmp_path: Path, decoded: list[str], case: str
) -> None:
    """Whole numbers of 16 bits take 2 bytes per voxel, everything else 4: 0.75 MB or 1.5 MB here."""
    shape = {
        "rows": 256,
        "columns": 256,
        "offsets": np.arange(0, 18, 3.0),
        "scene": ramp,
        "spacing": (0.5, 0.5),
    }
    if case == "known from the header":
        files = Series(tmp_path / "in", slope=0.5, **shape).write()
    elif case == "seen in the values":
        shape["scene"] = lambda points: ramp(points) + 40_000
        files = Series(tmp_path / "in", dtype="uint16", **shape).write()
    else:  # uneven distances and values that are not whole
        shape["offsets"] = np.array([0, 3, 6, 8, 11, 15.0])
        files = Series(tmp_path / "in", slope=0.5, **shape).write()
    whole = Series(tmp_path / "whole", **{**shape, "scene": ramp}).write()
    refused = ingest(files, tmp_path / "work", max_volume_mb=1)
    assert refused.volumes == [] and len(refused.rejected) == 1
    assert "2 MB of memory" in refused.rejected[0][1]
    assert bool(decoded) == (case == "seen in the values")
    assert only(ingest(files, tmp_path / "more", max_volume_mb=2)).data.dtype == np.float32
    assert only(ingest(whole, tmp_path / "other", max_volume_mb=1)).data.dtype == np.int16


def test_the_series_of_an_upload_share_the_memory_of_one_image(tmp_path: Path, decoded: list[str]) -> None:
    """They stay in memory together, so a few kilobytes must not announce many images of the largest size."""

    def series(folder: str, change: Callable[[int, Dataset], Dataset] | None) -> list[list[Path]]:
        offsets = np.arange(0, 12, 3.0)  # 4 x 512 x 512 x 2 bytes
        return [
            Series(
                tmp_path / folder / name, scene=_flat, rows=512, columns=512, offsets=offsets, prefix=name
            ).write(change)
            for name in ("a", "b", "c")
        ]

    packed = series("packed", _compressed(JPEG2000Lossless))
    files = [path for paths in packed for path in paths]
    assert sum(path.stat().st_size for path in files) < 20_000
    found = ingest(files, tmp_path / "work", max_volume_mb=2)
    assert [volume.data.shape for volume in found.volumes] == [(512, 512, 4)]
    reason = (
        "The image needs too much memory together with the other series of this upload. Upload it by itself."
    )
    names = [f"{paths[0].parent.name}/{paths[0].name} and 3 more" for paths in packed]
    assert found.rejected == [(name, reason) for name in names[1:]]
    assert decoded == [path.name for path in packed[0]]  # the others were refused before that
    for paths in packed:
        assert (
            only(ingest(paths, tmp_path / paths[0].parent.name, max_volume_mb=2)).data.nbytes == 2 * MEGABYTE
        )

    # A study whose files are as large as its images is no trick, whatever it needs altogether
    files = [path for paths in series("plain", None) for path in paths]
    found = ingest(files, tmp_path / "other", max_volume_mb=2)
    assert found.rejected == [] and len(found.volumes) == 3


@pytest.mark.parametrize("way", ["along the stack", "sideways"])
def test_slices_farther_apart_than_any_patient_is_long_are_refused(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, way: str
) -> None:
    """Between them, the grid would have thousands of slices or columns that nobody took."""
    if way == "along the stack":
        offsets = [*np.arange(0, 60, 1.0), *(60 + 39.0 * np.arange(1, 141))]
        series = Series(tmp_path / "in", rows=4, columns=4, offsets=offsets, header={"SliceThickness": "1"})
        files = series.write()
    else:
        series = Series(tmp_path / "in", rows=4, columns=4, spacing=(1, 1), offsets=np.arange(0, 12, 3.0))
        files = series.write(_sideways(2000))

    def never(*_: object) -> None:
        raise AssertionError("no grid may be laid out for such positions")

    monkeypatch.setattr(dicom_read, "layout", never)
    result = ingest(files, tmp_path / "work")
    assert result.volumes == []
    [(_, reason)] = result.rejected
    assert reason == (
        "The slices lie more than 5 m apart, so the positions in their headers cannot be right."
    )


# ------------------------------------------------- images larger than their header says


def _holding(side: int, syntax: str) -> Callable[[int, Dataset], Dataset]:
    """The first slice says 64 x 64 like all others and holds a compressed image of another size."""

    def change(index: int, ds: Dataset) -> Dataset:
        if index == 0:
            pixels = np.zeros((side, side), dtype="<i2")
            pixels[:8, :8] = 100
            ds.Rows = ds.Columns = side
            ds.PixelData = pixels.tobytes()
        ds.compress(syntax)
        ds.Rows = ds.Columns = 64
        return ds

    return change


@pytest.fixture
def given(monkeypatch: pytest.MonkeyPatch) -> list[bytes]:
    """The compressed images that a decoder got."""
    from pydicom.pixels.decoders.base import DecodeRunner

    seen: list[bytes] = []
    real = DecodeRunner._decode_frame

    def noting(self: DecodeRunner, data: bytes) -> bytes | bytearray:
        seen.append(bytes(data))
        return real(self, data)

    monkeypatch.setattr(DecodeRunner, "_decode_frame", noting)
    return seen


@pytest.mark.parametrize("syntax", [JPEG2000Lossless, JPEGLSLossless], ids=["JPEG 2000", "JPEG-LS"])
def test_a_compressed_image_of_another_size_never_reaches_a_decoder(
    tmp_path: Path, given: list[bytes], syntax: str
) -> None:
    series = Series(tmp_path / "in", scene=ramp, rows=64, columns=64, offsets=np.arange(0, 18, 3.0))
    files = series.write(_holding(512, syntax))
    found = ingest(files, tmp_path / "work")
    assert found.rejected == [
        (
            files[0].name,
            "The compressed image has another size than its header announces. Export it again without "
            "compression.",
        )
    ]
    [volume] = found.volumes
    assert volume.data.shape == (64, 64, 5) and errors(volume, ramp).max() <= 1
    assert len(given) == 5  # the slices that are sound


def test_a_size_that_decoders_pass_over_is_not_believed(tmp_path: Path, given: list[bytes]) -> None:
    """JPEG can state the size of an image that is stored in several resolutions in front of its own."""

    def change(index: int, ds: Dataset) -> Dataset:
        ds = _holding(512, JPEGLSLossless)(index, ds)
        if index == 0:
            image = get_frame(ds.PixelData, 0, number_of_frames=1)
            assert coded_image(image) == CodedImage(512, 512, 1)
            stated = struct.pack(">2B H B 2H 4B", 0xFF, 0xDE, 11, 16, 64, 64, 1, 1, 0x11, 0)
            ds.PixelData = encapsulate([image[:2] + stated + image[2:]])
        return ds

    series = Series(tmp_path / "in", scene=ramp, rows=64, columns=64, offsets=np.arange(0, 18, 3.0))
    files = series.write(change)
    found = ingest(files, tmp_path / "work")
    assert found.rejected == [(files[0].name, UNDECODABLE)]
    assert [volume.data.shape for volume in found.volumes] == [(64, 64, 5)] and len(given) == 5


@pytest.mark.parametrize(
    ("length", "reason"),
    [(255, "The file is incomplete: it ends before the last pixel."), (4096, UNDECODABLE)],
    ids=["too short", "too long"],
)
def test_a_damaged_run_length_code_costs_only_its_own_file(tmp_path: Path, length: int, reason: str) -> None:
    """Where it holds far more than the 256 values of the slice, the decoder ends with something that
    Python does not even count among the exceptions."""

    def change(index: int, ds: Dataset) -> Dataset:
        ds.compress(RLELossless)
        if index == 0:
            runs, left = b"", length
            while left:
                run = min(left, 128)
                runs += bytes([257 - run if run > 1 else 0, 1])
                left -= run
            runs += b"\0" * (len(runs) % 2)
            frame = struct.pack("<16L", 2, 64, 64 + len(runs), *[0] * 13) + 2 * runs
            ds.PixelData = pydicom.encaps.encapsulate([frame])
        return ds

    series = Series(tmp_path / "in", scene=ramp, rows=16, columns=16, offsets=np.arange(0, 18, 3.0))
    files = series.write(change)
    found = ingest(files, tmp_path / "work")
    assert found.rejected == [(files[0].name, reason)]
    assert found.volumes[0].data.shape == (16, 16, 5)


@pytest.mark.parametrize("rest", [b"\x01\x05", b"\x20\x20", b". BilU\r"], ids=["a run", "blanks", "a note"])
def test_a_few_bytes_behind_a_run_length_code_do_no_harm(tmp_path: Path, rest: bytes) -> None:
    """Every value of the slice is there, and some programs let more bytes follow than they should."""

    def change(_: int, ds: Dataset) -> Dataset:
        ds.compress(RLELossless)
        frame = get_frame(ds.PixelData, 0, number_of_frames=1)
        count, *starts = struct.unpack("<16L", frame[:64])
        segments = [frame[at:end] + rest for at, end in pairwise([*starts[:count], len(frame)])]
        starts = [64 + sum(map(len, segments[:number])) for number in range(count)]
        code = struct.pack("<16L", count, *starts, *[0] * (15 - count)) + b"".join(segments)
        ds.PixelData = encapsulate([code + b"\0" * (len(code) % 2)])
        return ds

    series = Series(tmp_path / "in", scene=ramp, rows=16, columns=16, offsets=np.arange(0, 18, 3.0))
    volume = only(ingest(series.write(change), tmp_path / "work"))
    assert volume.data.shape == (16, 16, 6) and errors(volume, ramp).max() <= 1


def _pieces(*sizes: int, precision: int = 11, tile: int = 0) -> bytes:
    """The beginning of a JPEG 2000 image with one component: its size and that of its tiles."""
    columns, rows, left, top = sizes
    tiles = tile or columns, tile or rows, 0, 0
    size = struct.pack(">HH8IH3B", 41, 0, columns, rows, left, top, *tiles, 1, precision, 1, 1)
    return b"\xff\x4f\xff\x51" + size


def _transformed(
    reversible: int = 1, *, layers: int = 1, block: int = 64, precinct: int = 0, component: bool = False
) -> bytes:
    """How it was transformed and divided, in five steps. Sizes in pixels; no ``precinct`` means one."""
    precincts = 6 * bytes([(precinct.bit_length() - 1) * 0x11]) if precinct else b""
    side = block.bit_length() - 3
    style = struct.pack(">5B", 5, side, side, 0, reversible) + precincts
    if component:  # the same for one component, which goes first
        return b"\xff\x53" + struct.pack(">HBB", 4 + len(style), 0, bool(precinct)) + style
    return b"\xff\x52" + struct.pack(">HBBHB", 7 + len(style), bool(precinct), 0, layers, 0) + style


def _part(header: bytes = b"", length: int | None = None) -> bytes:
    """A part of a tile, with whatever its own header says and hardly any data."""
    size = 12 + len(header) + 3 if length is None else length
    return b"\xff\x90" + struct.pack(">HHIBB", 10, 0, size, 0, 0) + header + b"\xff\x93\0"


def _box(kind: bytes, content: bytes, length: int | None = None) -> bytes:
    return struct.pack(">I4s", 8 + len(content) if length is None else length, kind) + content


_QUANTIZED = b"\xff\x5c" + struct.pack(">H17B", 19, 0x40, *[8] * 16)


@pytest.mark.parametrize(
    "parts",
    [
        _pieces(1024, 1024, 0, 0, tile=1) + _transformed(),
        _pieces(1024, 1024, 0, 0) + _transformed(precinct=1),
        _pieces(1024, 1024, 0, 0) + _transformed(precinct=16, layers=65_535),
        _pieces(2048, 2048, 0, 0) + _transformed(block=4),
        _pieces(1024, 1024, 0, 0) + _transformed() + _transformed(precinct=1, component=True),
        _pieces(1024, 1024, 0, 0) + _transformed() + _part(_transformed(precinct=1)),
        _pieces(1024, 1024, 0, 0)
        + _transformed()
        + _part()
        + _part(_transformed(precinct=1, component=True)),
        _pieces(1024, 1024, 0, 0) + _transformed() + b"\xff\x30\0\x04\xff\x52" + _part(),
        _pieces(1024, 1024, 0, 0) + _transformed() + _part(length=8),
    ],
    ids=[
        "tiles",
        "precincts",
        "layers",
        "code blocks",
        "one component",
        "one tile",
        "a later part of a tile",
        "an unknown segment",
        "an impossible length",
    ],
)
def test_an_image_divided_into_countless_parts_gets_no_decoder(parts: bytes) -> None:
    """A decoder takes memory for every part, though a kilobyte is enough to announce millions of them."""
    assert coded_image(parts + b"\xff\xd9") is None


def test_images_divided_as_usual_get_a_decoder() -> None:
    plain = CodedImage(1024, 1024, 1, False)
    for tile, styles in (
        (0, _transformed()),
        (128, _transformed(block=32)),
        (0, _transformed(precinct=128, layers=20)),
        (0, _transformed() + _transformed(precinct=256, component=True)),
        (512, _transformed(block=16, layers=5)),
    ):
        head = _pieces(1024, 1024, 0, 0, tile=tile) + styles + _QUANTIZED
        assert coded_image(head) == plain
        assert coded_image(head + 4 * _part() + _part(_transformed(precinct=128) + _QUANTIZED)) == plain
    # A tile can depart from the others in what it loses, too
    lossy = _pieces(1024, 1024, 0, 0, tile=512) + _transformed() + _part() + _part(_transformed(0))
    assert coded_image(lossy) == CodedImage(1024, 1024, 1, True)


def test_a_slice_divided_into_countless_parts_costs_only_its_own_file(
    tmp_path: Path, given: list[bytes]
) -> None:
    def change(index: int, ds: Dataset) -> Dataset:
        ds.compress(JPEG2000Lossless)
        if index == 0:
            tiles = _pieces(80, 80, 0, 0, precision=15, tile=1)
            ds.PixelData = encapsulate([tiles + _transformed() + _QUANTIZED + _part() + b"\xff\xd9"])
        return ds

    series = Series(tmp_path / "in", scene=ramp, rows=80, columns=80, offsets=np.arange(0, 18, 3.0))
    files = series.write(change)
    found = ingest(files, tmp_path / "work")
    assert found.rejected == [(files[0].name, UNDECODABLE)]
    assert [volume.data.shape for volume in found.volumes] == [(80, 80, 5)] and len(given) == 5


def test_the_size_and_the_kind_of_compression_are_read_from_the_compressed_image() -> None:
    lossy, lossless = _pieces(512, 256, 0, 0) + _transformed(0), _pieces(512, 256, 0, 0) + _transformed(1)
    assert coded_image(lossy) == CodedImage(512, 256, 1, True)
    assert coded_image(lossless) == CodedImage(512, 256, 1, False)
    # Other parts may lie between the two, as in the high-throughput variant
    extended = _pieces(512, 256, 0, 0) + b"\xff\x50" + struct.pack(">HIH", 8, 1 << 17, 0) + _transformed(0)
    assert coded_image(extended) == CodedImage(512, 256, 1, True)
    # The image does not begin at the corner of its canvas
    assert coded_image(_pieces(532, 260, 20, 4) + _transformed(1)) == CodedImage(512, 256, 1, False)

    # The whole JPEG 2000 file instead of the code stream alone, as some programs store it
    signature = _box(b"jP  ", b"\r\n\x87\n")
    head = _box(b"jp2h", _box(b"ihdr", bytes(14)))
    assert coded_image(signature + _box(b"ftyp", b"jp2 ") + head + _box(b"jp2c", lossy)) == CodedImage(
        512, 256, 1, True
    )
    # A palette makes many images of one, and a box without a length sends pydicom into an endless loop
    palette = _box(b"jp2h", _box(b"ihdr", bytes(14)) + _box(b"pclr", bytes(20)))
    assert coded_image(signature + palette + _box(b"jp2c", lossy)) is None
    assert coded_image(signature + _box(b"free", b"", length=0) + _box(b"jp2c", lossy)) is None

    def jpeg(marker: int, before: bytes = b"\xff\xe0\x00\x04ab") -> bytes:
        return b"\xff\xd8" + before + struct.pack(">BBHBHHB", 0xFF, marker, 11, 12, 256, 512, 1)

    for marker in (0xC0, 0xC1, 0xC3, 0xF7):
        assert coded_image(jpeg(marker)) == CodedImage(512, 256, 1)
    assert coded_image(jpeg(0xC3, before=b"\xff\xff\xff\xe0\x00\x04ab")) == CodedImage(512, 256, 1)
    # Whatever is not an image from its first byte on is not one
    for data in (
        b"",
        b"\xff\xd8",
        jpeg(0xC3)[:12],
        lossy[:30],
        b"\0" + lossy,
        jpeg(0xC3, before=b"\0\0"),
        b"GIF89a",
    ):
        assert coded_image(data) is None, data


# ---------------------------------------------------------- deflated files that announce too much

EXCESS = 64_000_000  # bytes of zeros: a few hundred kilobytes when compressed
OVERFULL = (
    "The compressed file holds more data than its header announces. Export it again without compression."
)


def _peak(action: Callable[[], IngestResult]) -> tuple[IngestResult, int]:
    """What an import returns, and the most memory it held at one time."""
    tracemalloc.start()
    try:
        return action(), tracemalloc.get_traced_memory()[1]
    finally:
        tracemalloc.stop()


def _deflated(_: int, ds: Dataset) -> Dataset:
    ds.file_meta.TransferSyntaxUID = DeflatedExplicitVRLittleEndian
    return ds


def _announcing(path: Path, more: int) -> None:
    """Makes the pixel element of a deflated file longer than its image, in its length and in fact."""
    raw = path.read_bytes()
    start = 144 + int.from_bytes(raw[140:144], "little")  # behind the file meta information
    data = zlib.decompress(raw[start:], -zlib.MAX_WBITS)
    at = data.index(b"\xe0\x7f\x10\x00") + 8  # behind the tag and its type
    size = int.from_bytes(data[at : at + 4], "little")
    packer = zlib.compressobj(1, wbits=-zlib.MAX_WBITS)
    parts = [data[:at] + (size + more).to_bytes(4, "little") + data[at + 4 : at + 4 + size], bytes(more)]
    path.write_bytes(raw[:start] + b"".join(packer.compress(part) for part in parts) + packer.flush())


def _segmentation(folder: Path, side: int = 32, frames: int = 6) -> Path:
    """A binary DICOM segmentation in the deflated transfer syntax."""
    ds = Dataset()
    ds.SOPClassUID, ds.SOPInstanceUID = SEGMENTATION, generate_uid()
    ds.SeriesInstanceUID, ds.StudyInstanceUID = generate_uid(), generate_uid()
    ds.FrameOfReferenceUID, ds.Modality = generate_uid(), "SEG"
    ds.Rows, ds.Columns, ds.NumberOfFrames, ds.SamplesPerPixel = side, side, frames, 1
    ds.PhotometricInterpretation, ds.SegmentationType = "MONOCHROME2", "BINARY"
    ds.BitsAllocated, ds.BitsStored, ds.HighBit, ds.PixelRepresentation = 1, 1, 0, 0
    turned, sizes, shared = Dataset(), Dataset(), Dataset()
    turned.ImageOrientationPatient = ["1", "0", "0", "0", "1", "0"]
    sizes.PixelSpacing, sizes.SliceThickness, sizes.SpacingBetweenSlices = ["1", "1"], "1", "1"
    shared.PlaneOrientationSequence, shared.PixelMeasuresSequence = Sequence([turned]), Sequence([sizes])
    ds.SharedFunctionalGroupsSequence = Sequence([shared])
    groups = []
    for level in range(frames):
        group, place, segment = Dataset(), Dataset(), Dataset()
        place.ImagePositionPatient, segment.ReferencedSegmentNumber = ["0", "0", str(level)], 1
        group.PlanePositionSequence = Sequence([place])
        group.SegmentIdentificationSequence = Sequence([segment])
        groups.append(group)
    ds.PerFrameFunctionalGroupsSequence = Sequence(groups)
    ds.PixelData = b"\xff" * (side * side // 8 * frames)
    ds["PixelData"].VR = "OB"
    ds.file_meta = meta(ds, DeflatedExplicitVRLittleEndian)
    folder.mkdir(parents=True, exist_ok=True)
    pydicom.dcmwrite(folder / "seg", ds, enforce_file_format=True)
    return folder / "seg"


def test_a_deflated_file_is_measured_by_the_size_of_its_image_not_by_what_its_pixels_announce(
    tmp_path: Path,
) -> None:
    files = Series(tmp_path / "in", offsets=np.arange(0, 18, 3.0)).write(_deflated)
    _announcing(files[0], EXCESS)
    assert files[0].stat().st_size < EXCESS // 100
    found, peak = _peak(lambda: ingest(files, tmp_path / "work"))
    assert found.rejected == [(files[0].name, OVERFULL)]
    assert [volume.data.shape for volume in found.volumes] == [(48, 64, 5)]  # the slices that are sound
    assert peak < EXCESS // 8


def test_a_deflated_file_that_counts_no_images_holds_one(tmp_path: Path) -> None:
    """Some programs write a number of images of zero into files with a single one."""

    def change(index: int, ds: Dataset) -> Dataset:
        ds.NumberOfFrames = 0
        return _deflated(index, ds)

    offsets = np.arange(0, 12, 3.0)  # each slice is larger than what may lie behind the pixels
    files = Series(tmp_path / "in", scene=ramp, rows=1024, columns=1024, offsets=offsets).write(change)
    found = ingest(files, tmp_path / "work")
    assert found.rejected == [] and only(found).data.shape == (1024, 1024, 4)


def test_a_deflated_segmentation_is_measured_in_the_same_way(tmp_path: Path) -> None:
    sound = _segmentation(tmp_path / "sound")
    [mask] = ingest([sound], tmp_path / "work").masks
    assert mask.mask.data.shape == (32, 32, 6) and mask.mask.data.all()
    lying = _segmentation(tmp_path / "lying")
    _announcing(lying, EXCESS)
    found, peak = _peak(lambda: ingest([lying], tmp_path / "other"))
    assert found.masks == [] and found.rejected == [(lying.name, OVERFULL)]
    assert peak < EXCESS // 8


@pytest.mark.parametrize("kind", ["images", "segmentation"])
def test_a_deflated_file_with_more_pixels_than_a_volume_may_have_is_refused(
    tmp_path: Path, kind: str
) -> None:
    """Both later steps unpack such a file whole, so its size has to be settled where it is read first."""
    if kind == "images":
        series = Series(tmp_path / "in", scene=_flat, rows=2048, columns=2048, offsets=np.arange(0, 12, 3.0))
        files, most = series.write(_deflated), 7  # one file holds 8 MB, the volume needs 32
    else:
        files, most = [_segmentation(tmp_path / "in", side=1024, frames=64)], 7
    assert sum(path.stat().st_size for path in files) < MEGABYTE
    found, peak = _peak(lambda: ingest(files, tmp_path / "work", max_volume_mb=most))
    assert found.volumes == [] and found.masks == []
    [(_, reason)] = found.rejected
    assert "8 MB of memory" in reason and "up to 7 MB" in reason
    assert peak < 4 * MEGABYTE


# --------------------------------------------------- headers that take more memory than their files

NO_ROOM = "The DICOM headers of this upload need too much memory. Upload fewer files at a time."
_EMPTY_ITEM = b"\xfe\xff\x00\xe0\0\0\0\0"


def _element(tag: int, kind: bytes, value: bytes) -> bytes:
    """An element with a type and a length."""
    start = struct.pack("<HH", tag >> 16, tag & 0xFFFF) + kind
    if kind in (b"OB", b"SQ", b"UN", b"UT"):
        return start + struct.pack("<HL", 0, len(value)) + value
    return start + struct.pack("<H", len(value)) + value


def _open_sequence(tag: int, items: bytes) -> bytes:
    """A sequence that does not say how long it is, so that it has to be read to find its end."""
    start = struct.pack("<HH2sHL", tag >> 16, tag & 0xFFFF, b"SQ", 0, 0xFFFFFFFF)
    return start + items + b"\xfe\xff\xdd\xe0\0\0\0\0"


def _add(path: Path, elements: bytes, *, behind: bool = False) -> None:
    """Adds elements to a file, deflated or not, in front of its pixels or behind them."""
    raw = path.read_bytes()
    packed = pydicom.dcmread(path, stop_before_pixels=True).file_meta.TransferSyntaxUID.is_deflated
    start = 144 + int.from_bytes(raw[140:144], "little") if packed else 0
    data = zlib.decompress(raw[start:], -zlib.MAX_WBITS) if packed else raw
    at = len(data) if behind else data.index(b"\xe0\x7f\x10\x00")
    data = data[:at] + elements + data[at:]
    if packed:
        packer = zlib.compressobj(1, wbits=-zlib.MAX_WBITS)
        data = raw[:start] + packer.compress(data) + packer.flush()
    path.write_bytes(data)


def _headers(files: list[Path]) -> tuple[Headers, int, int]:
    """What the first pass over the files finds, and the memory it holds then and held at most."""
    items = [InputFile(path, path.name, PurePosixPath(path.name)) for path in files]
    tracemalloc.start()
    try:
        return read_headers(items, lambda *_: None), *tracemalloc.get_traced_memory()
    finally:
        tracemalloc.stop()


@pytest.mark.parametrize("change", [None, _deflated], ids=["plain", "deflated"])
@pytest.mark.parametrize("tag", [0x00211000, 0x00204000], ids=["of a vendor", "of the standard"])
def test_what_the_import_never_reads_does_not_stay_in_memory(
    tmp_path: Path, change: Callable[[int, Dataset], Dataset] | None, tag: int
) -> None:
    """All headers of an upload do, and a deflated one can be a thousand times larger than its file."""
    files = Series(tmp_path / "in", scene=ramp, offsets=np.arange(0, 24, 3.0)).write(change)
    for path in files:
        _add(path, _element(tag, b"OB", bytes(MEGABYTE)))
    found, kept, _ = _headers(files)
    assert len(found.files) == 8 and kept < MEGABYTE
    volume = only(ingest(files, tmp_path / "work"))
    assert volume.data.shape == (48, 64, 8) and errors(volume, ramp).max() <= 1


def test_the_headers_of_an_upload_share_their_memory(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(dicom_headers, "_MOST_HEADERS", 3 * MEGABYTE)
    monkeypatch.setattr(dicom_headers, "_PER_FILE", 0)
    files = Series(tmp_path / "in", offsets=np.arange(0, 24, 3.0)).write(_deflated)
    for path in files:  # with a megabyte each that could be of interest, as far as its size tells
        _add(path, b"".join(_element(0x00220000 + 2 * n, b"LO", 4000 * b" ") for n in range(262)))
    assert sum(path.stat().st_size for path in files) < MEGABYTE
    found, kept, peak = _headers(files)
    assert [file.item.path for file in found.files] == files[:2]
    assert [(item.path, reason) for item, _, reason in found.rejected] == [
        (path, NO_ROOM) for path in files[2:]
    ]
    assert kept < 3 * MEGABYTE and peak < 8 * MEGABYTE


@pytest.mark.parametrize("change", [None, _deflated], ids=["plain", "deflated"])
@pytest.mark.parametrize("case", ["unread", "frames", "frames with a length", "elements"])
def test_a_header_of_countless_parts_is_refused_while_it_is_read(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    change: Callable[[int, Dataset], Dataset] | None,
    case: str,
) -> None:
    """Eight bytes in a file become an object of a kilobyte. pydicom reads some sequences at once, and
    others when they are used."""
    monkeypatch.setattr(dicom_headers, "_MOST_HEADERS", 2 * MEGABYTE)
    sound = Series(tmp_path / "a", scene=ramp, offsets=np.arange(0, 12, 3.0)).write()
    files = Series(tmp_path / "b", scene=ramp, offsets=np.arange(0, 18, 3.0), prefix="other").write(change)
    count = 12_000
    parts = {
        "unread": _open_sequence(0x00081115, count * _EMPTY_ITEM),
        "frames": _open_sequence(0x52009230, count * _EMPTY_ITEM),
        "frames with a length": _element(0x52009230, b"SQ", count * _EMPTY_ITEM),
        "elements": b"".join(_element(0x00220000 + 2 * n, b"LO", b"") for n in range(count)),
    }
    _add(files[0], parts[case])
    found, _, peak = _headers([*sound, *files])
    assert [(item.path, reason) for item, _, reason in found.rejected] == [(files[0], NO_ROOM)]
    assert peak < 5 * MEGABYTE
    result = ingest([*sound, *files], tmp_path / "work")
    assert [volume.data.shape for volume in result.volumes] == [(48, 64, 4), (48, 64, 5)]
    assert result.rejected == [(f"b/{files[0].name}", NO_ROOM)]


def test_the_memory_for_a_header_is_known_about_right(tmp_path: Path) -> None:
    """The limit is only as good as this estimate, which rests on how pydicom keeps a header."""
    one = Series(tmp_path / "in", offsets=np.arange(300) * 0.1, rows=4, columns=4)
    for files in ([enhanced(one, tmp_path / "enhanced.dcm")], one.write()):
        items = [InputFile(path, path.name, PurePosixPath(path.name)) for path in files]
        read_headers(items[:2], lambda *_: None)  # what is only prepared once
        found, kept, _ = _headers(files)
        images = 300 * dicom_headers._IMAGE  # these are made of it later
        assert 0.6 < (sum(file.memory for file in found.files) - images) / kept < 1.6


@pytest.mark.parametrize("behind", [True, False], ids=["behind the pixels", "instead of the pixels"])
def test_no_more_than_the_pixels_is_read_with_the_pixels(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, behind: bool
) -> None:
    """The first look at a file ends in front of them, so what follows was never measured."""
    monkeypatch.setattr(dicom_headers, "_MOST_HEADERS", 2 * MEGABYTE)
    files = Series(tmp_path / "in", scene=ramp, offsets=np.arange(0, 18, 3.0)).write()
    items = 12_000 * _EMPTY_ITEM
    if behind:
        _add(files[0], _open_sequence(0xFFFAFFFA, items), behind=True)
    else:
        raw = files[0].read_bytes()
        files[0].write_bytes(raw[: raw.index(b"\xe0\x7f\x10\x00")] + _open_sequence(0x7FE00010, items))
    found, peak = _peak(lambda: ingest(files, tmp_path / "work"))
    assert [volume.data.shape for volume in found.volumes] == [(48, 64, 6 if behind else 5)]
    assert errors(found.volumes[0], ramp).max() <= 1
    assert found.rejected == ([] if behind else [(files[0].name, NO_ROOM)])
    assert peak < 6 * MEGABYTE


def test_every_sequence_that_the_import_reads_is_kept() -> None:
    """All others are let go of while the headers are read."""
    folder = Path(dicom_headers.__file__).parent
    named = {
        name for path in folder.glob("*.py") for name in re.findall(r'"(\w+Sequence)"', path.read_text())
    }
    read = {tag for name in named if (tag := tag_for_keyword(name)) and dictionary_VR(tag) == "SQ"}
    assert len(read) > 10 and read == dicom_headers._SEQUENCES


@pytest.mark.parametrize(
    ("block", "values", "b_value", "direction"),
    [
        (
            (0x0019, "SIEMENS MR HEADER"),
            {0x0C: ("IS", "1000"), 0x0E: ("FD", [0.0, 0.6, 0.8])},
            1000,
            (0, 0.6, 0.8),
        ),
        ((0x0043, "GEMS_PARM_01"), {0x39: ("IS", ["1000000800", "8", "0", "0"])}, 800, None),
        ((0x2001, "Philips Imaging DD 001"), {0x03: ("FL", 700.0)}, 700, None),
    ],
    ids=["Siemens", "GE", "Philips"],
)
def test_the_private_elements_that_are_read_are_kept(
    tmp_path: Path,
    block: tuple[int, str],
    values: dict[int, tuple[str, Any]],
    b_value: float,
    direction: tuple[float, ...] | None,
) -> None:
    def weighted(_: int, ds: Dataset) -> Dataset:
        own = ds.private_block(*block, create=True)
        for element, (kind, value) in values.items():
            own.add_new(element, kind, value)
        own.add_new(0x40, "LO", "of no interest")
        return ds

    files = Series(tmp_path / "in", offsets=np.arange(0, 12, 3.0)).write(weighted)
    found, _, _ = _headers(files)
    for file in found.files:
        [frame] = dicom_headers.frames_of(file)
        assert (frame.b_value, frame.b_vector) == (b_value, direction)
        assert sum(element.tag.is_private for element in file.dataset) == 1 + len(values)


# ------------------------------------------------------------------------------ damaged files


def _damaged(files: list[Path], way: str) -> Path:
    """Damages one file of a series."""
    victim = files[4]
    raw = bytearray(victim.read_bytes())
    if way == "cut off within an element":
        raw = raw[:155]
    elif way == "cut off within a length":
        raw = raw[:142]
    elif way == "unknown value representation":
        raw[raw.index(b"\x02\x00\x10\x00UI") + 4] ^= 1
    else:
        dataset = pydicom.dcmread(victim)
        del dataset.SOPInstanceUID
        pydicom.dcmwrite(victim, dataset, enforce_file_format=False)
        return victim
    victim.write_bytes(raw)
    return victim


@pytest.mark.parametrize(
    "way",
    [
        "cut off within an element",
        "cut off within a length",
        "unknown value representation",
        "without its own number",
    ],
)
def test_a_damaged_file_costs_only_itself_and_is_named(tmp_path: Path, way: str) -> None:
    kept = Series(tmp_path / "a", offsets=np.arange(0, 30, 3.0)).write()
    files = Series(tmp_path / "b", offsets=np.arange(0, 30, 3.0), prefix="other").write()
    victim = _damaged(files, way)
    result = ingest([*kept, *files], tmp_path / "work")
    assert len(result.volumes) == 2
    assert all(errors(volume, markers)[:, :, [0, 1, 7, 8]].max() <= 1 for volume in result.volumes)
    [(name, reason)] = result.rejected
    assert name == f"b/{victim.name}" and "header is" in reason


def test_every_kind_of_damage_to_a_header_ends_with_a_reason(tmp_path: Path) -> None:
    [path] = Series(tmp_path / "in", offsets=[0.0], rows=4, columns=4).write()
    item = InputFile(path, path.name, PurePosixPath(path.name))
    raw = path.read_bytes()
    pixels = raw.index(b"\xe0\x7f\x10\x00")
    copies = [raw[:cut] for cut in range(132, pixels)]  # cut off anywhere
    rng = np.random.default_rng(11)
    for place, change in zip(rng.integers(132, pixels, 400), rng.integers(1, 256, 400), strict=True):
        copies.append(raw[:place] + bytes([raw[place] ^ change]) + raw[place + 1 :])
    refused = 0
    with warnings.catch_warnings():
        warnings.simplefilter("ignore")
        for copy in copies:
            path.write_bytes(copy)
            try:
                dicom_headers.read_header(item)
            except ImagingError as problem:
                refused += 1
                assert problem.code == "damaged_file"
    assert refused > 100


@pytest.mark.parametrize(
    "damage",
    [
        _element(0x00080060, b"ZZ", b"ab"),  # a type that does not exist
        _element(0x00280010, b"US", b"abc"),  # three bytes for a number of two
        b"",
    ],
    ids=["an unknown type", "an odd length", "nothing at all"],
)
def test_a_text_that_is_a_sequence_costs_only_its_own_file(tmp_path: Path, damage: bytes) -> None:
    """Such a value can be taken for a text and then fails far from where it was read."""
    kept = Series(tmp_path / "a", scene=ramp, rows=12, columns=12, offsets=np.arange(0, 12, 3.0)).write()
    header = {
        "StudyDate": "20240101",
        "SeriesDescription": "T1",
        "AnatomicalOrientationType": "BIPED",
        "ScanningSequence": "SE",
        "ProtocolName": "T1",
        "AcquisitionTime": "120000",
    }
    other = Series(
        tmp_path / "b", scene=ramp, rows=12, columns=12, offsets=np.arange(0, 18, 3.0), header=header
    )
    files = other.write()
    raw, content = files[2].read_bytes(), struct.pack("<HHL", 0xFFFE, 0xE000, len(damage)) + damage
    whole = pydicom.dcmread(files[2])
    names = ["SOPClassUID", "SOPInstanceUID", "StudyInstanceUID", "SeriesInstanceUID", "FrameOfReferenceUID"]
    names += ["Modality", "ImageType", "PatientName", "PatientID", "PhotometricInterpretation", *header]
    for name in names:
        tag, value = whole[name].tag, whole[name].file_tell
        start = value - 8  # of a short element, as all of these are
        end = value + int.from_bytes(raw[value - 2 : value], "little")
        assert raw[start : start + 4] == struct.pack("<HH", tag.group, tag.element), name
        files[2].write_bytes(raw[:start] + _element(tag, b"SQ", content) + raw[end:])
        result = ingest([*kept, *files], tmp_path / f"work_{name}")
        assert {volume.data.shape for volume in result.volumes} == {(12, 12, 4), (12, 12, 6)}, name
        assert {rejected for rejected, _ in result.rejected} <= {f"b/{files[2].name}"}, name


def test_a_header_that_nobody_foresaw_costs_only_its_file(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    files = Series(tmp_path / "in", scene=ramp, offsets=np.arange(0, 30, 3.0)).write()
    real = dicom_headers.reason_against

    def stumble(file: dicom_headers.DicomFile) -> str | None:
        if file.item.path == files[0]:
            raise ArithmeticError("an oddity")
        return real(file)

    monkeypatch.setattr(dicom_headers, "reason_against", stumble)
    result = ingest(files, tmp_path / "work")
    assert [volume.data.shape for volume in result.volumes] == [(48, 64, 9)]
    assert errors(result.volumes[0], ramp).max() <= 1
    assert result.rejected == [(files[0].name, "The DICOM header is damaged.")]


@pytest.mark.parametrize(
    ("step", "before"), [("frames_of", 10), ("geometry_groups", 1), ("_describe", 1), ("_origin", 1)]
)
def test_a_series_the_reader_stumbles_over_costs_only_itself(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture, step: str, before: int
) -> None:
    """``before`` is how often a step is taken for the first series, which is a sound one."""
    good = Series(tmp_path / "good", offsets=np.arange(0, 30, 3.0))
    odd = Series(tmp_path / "odd", offsets=np.arange(0, 30, 3.0), prefix="odd", rows=32)
    files = good.write() + odd.write()
    real, calls = getattr(dicom_read, step), [0]

    def stumble(*given: object) -> object:
        calls[0] += 1
        if calls[0] > before:
            raise ArithmeticError("an oddity that nobody foresaw")
        return real(*given)

    monkeypatch.setattr(dicom_read, step, stumble)
    result = ingest(files, tmp_path / "work")
    assert [volume.data.shape for volume in result.volumes] == [(48, 64, 10)]
    [(name, reason)] = result.rejected
    assert name.startswith("odd/odd") and name.endswith(" and 9 more") and "damaged" in reason
    # The operator learns where it happened, but nothing about the files
    assert "ArithmeticError in stumble" in caplog.text and "odd/" not in caplog.text


def test_a_damaged_length_does_not_ask_for_more_memory_than_the_file_has(tmp_path: Path) -> None:
    files = Series(tmp_path / "in", offsets=np.arange(0, 21, 3.0)).write()
    for path, element in ((files[0], b"\xe0\x7f\x10\x00OW"), (files[6], b"\x02\x00\x01\x00OB")):
        raw = bytearray(path.read_bytes())
        at = raw.index(element) + 8
        raw[at : at + 4] = b"\xf0\xff\xff\x7f"  # 2 GB
        path.write_bytes(raw)
    found, peak = _peak(lambda: ingest(files, tmp_path / "work"))
    assert peak < 16 * MEGABYTE
    # Nothing follows the pixels, so the first file lost nothing
    assert [name for name, _ in found.rejected] == [files[6].name]
    [volume] = found.volumes
    assert volume.data.shape == (48, 64, 6) and errors(volume, markers).max() <= 1


def test_a_header_that_needs_too_much_memory_costs_only_its_file(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    files = Series(tmp_path / "in").write()
    real = pydicom.dcmread

    def short(source: object, **options: object) -> Dataset:
        if getattr(source, "name", "") == str(files[3]):
            raise MemoryError
        return real(source, **options)

    monkeypatch.setattr(dicom_headers.pydicom, "dcmread", short)
    result = ingest(files, tmp_path / "work")
    assert len(result.volumes) == 1
    assert result.rejected == [(files[3].name, "The file is too large to be opened here.")]


def test_a_series_without_enough_sound_images_names_what_is_wrong_with_each(tmp_path: Path) -> None:
    files = Series(tmp_path / "in", offsets=np.arange(0, 15, 3.0)).write()
    for path in files[:2]:
        path.write_bytes(path.read_bytes()[:-2000])
    rejected = ingest(files, tmp_path / "work").rejected
    assert sorted(rejected) == [
        (f"{files[0].name} and 1 more", "The file is incomplete: it ends before the last pixel."),
        (f"{files[2].name} and 2 more", "Too few images of the series could be decoded."),
    ]


# ------------------------------------------------------------- series converted into one file

_CLASSIC = {
    "PatientBirthDate": "",
    "PatientSex": "",
    "StudyDate": "20240101",
    "StudyTime": "120000",
    "AccessionNumber": "",
    "StudyID": "1",
    "ReferringPhysicianName": "",
    "SeriesNumber": 3,
    "Manufacturer": "X",
    "PatientPosition": "HFS",
    "AcquisitionNumber": 1,
}


@pytest.mark.parametrize("deidentify", [True, False])
@pytest.mark.parametrize("modality", ["MR", "CT"])
def test_classic_slices_converted_into_one_file_give_the_same_volume(
    tmp_path: Path, modality: str, deidentify: bool
) -> None:
    import highdicom as hd

    if modality == "MR":
        convert = hd.legacy.LegacyConvertedEnhancedMRImage
        header = {"SeriesDescription": "T1 axial", "ScanningSequence": "SE", "SequenceVariant": "NONE"}
        series = Series(
            tmp_path / "in", header={**_CLASSIC, **header, "EchoTime": "10", "RepetitionTime": "500"}
        )
    else:
        convert = hd.legacy.LegacyConvertedEnhancedCTImage
        header = {"SeriesDescription": "Head thin", "KVP": "120"}
        series = Series(
            tmp_path / "in", modality="CT", intercept=-1024, dtype="uint16", header={**_CLASSIC, **header}
        )
    files = series.write()
    with warnings.catch_warnings():
        warnings.simplefilter("ignore")
        converted = convert([pydicom.dcmread(path) for path in files], generate_uid(), 1, generate_uid(), 1)
        converted.save_as(tmp_path / "converted.dcm")
    assert converted.SeriesDescription.endswith(" (enhanced conversion)")
    before = only(ingest(files, tmp_path / "work", deidentify=deidentify))
    after = only(ingest([tmp_path / "converted.dcm"], tmp_path / "other", deidentify=deidentify))
    assert np.array_equal(after.data, before.data) and np.allclose(after.affine, before.affine)
    assert (after.modality, after.sequence, after.unit) == (before.modality, before.sequence, before.unit)
    assert before.sequence == ("T1" if modality == "MR" else "CT")
    # "Enhanced" is the kind of DICOM object here and says nothing about a contrast agent
    assert "contrast_agent" not in after.metadata or after.metadata["contrast_agent"] is False
    assert after.description == before.description == header["SeriesDescription"]
    if deidentify:  # the cleaned copy does not claim one either
        assert pydicom.dcmread(after.source_files[0]).SeriesDescription == header["SeriesDescription"]


def test_color_images_of_an_enhanced_mr_are_named_as_such(tmp_path: Path) -> None:
    def color(_: int, ds: Dataset) -> Dataset:
        ds.SOPClassUID = ds.file_meta.MediaStorageSOPClassUID = "1.2.840.10008.5.1.4.1.1.4.3"
        return ds

    result = ingest(Series(tmp_path / "in").write(color), tmp_path / "work")
    assert [reason for _, reason in result.rejected] == ["Color MR images are not supported."]


# ------------------------------------------------------------------------ compression with loss


def _textured(points: np.ndarray) -> np.ndarray:
    """Something to lose."""
    return markers(points) + 20 * np.sin(points[..., 0] / 3) * np.cos(points[..., 1] / 4)


def test_jpeg_2000_with_loss_is_noted_without_a_word_in_the_header(tmp_path: Path) -> None:
    def write(folder: str, change: Callable[[int, Dataset], Dataset]) -> Volume:
        series = Series(tmp_path / folder, scene=_textured, offsets=np.arange(0, 18, 3.0))
        return only(ingest(series.write(change), tmp_path / f"work_{folder}"))

    def lossy(_: int, ds: Dataset) -> Dataset:
        ds.compress(JPEG2000, j2k_cr=[8])
        assert "LossyImageCompression" not in ds
        return ds

    def one_lossy(index: int, ds: Dataset) -> Dataset:
        return lossy(index, ds) if index == 0 else _compressed(JPEG2000Lossless)(index, ds)

    def unsaid(_: int, ds: Dataset) -> Dataset:
        ds.compress(JPEG2000Lossless)  # the same code in the syntax that allows both
        ds.file_meta.TransferSyntaxUID = JPEG2000
        return ds

    def said(index: int, ds: Dataset) -> Dataset:
        ds = unsaid(index, ds)
        ds.LossyImageCompression = "00"
        return ds

    original = write("plain", lambda _, ds: ds)
    noted = {"lossy_compression", "compression_unstated"}
    for folder, change in (("lossy", lossy), ("one", one_lossy)):
        volume = write(folder, change)
        assert np.abs(volume.data.astype(int) - original.data).max() > 0
        assert codes(volume.warnings) & noted == {"lossy_compression"}, folder
        assert "compressed with loss" in _warning(volume, "lossy_compression").message
    for folder, change in (("lossless", _compressed(JPEG2000Lossless)), ("said", said)):
        volume = write(folder, change)
        assert np.array_equal(volume.data, original.data)
        assert codes(volume.warnings) & noted == set(), folder
    volume = write("unsaid", unsaid)
    assert np.array_equal(volume.data, original.data)
    assert codes(volume.warnings) & noted == {"compression_unstated"}
    assert _warning(volume, "compression_unstated").severity == "info"


@pytest.mark.parametrize("lossy", [None, 0, 4])
def test_loss_in_any_image_of_a_file_is_noted(tmp_path: Path, lossy: int | None) -> None:
    series = Series(tmp_path, scene=_textured, offsets=np.arange(0, 18, 3.0))
    path = enhanced(series, tmp_path / "enhanced.dcm")
    whole = pydicom.dcmread(path)
    images = []
    for number, pixels in enumerate(whole.pixel_array):
        one = series.dataset(1, series.positions()[0])
        one.PixelData = pixels.astype("<i2").tobytes()
        if number == lossy:
            one.compress(JPEG2000, j2k_cr=[8])
        else:
            one.compress(JPEG2000Lossless)
        images.append(get_frame(one.PixelData, 0, number_of_frames=1))
    whole.PixelData = encapsulate(images)
    whole["PixelData"].VR, whole["PixelData"].is_undefined_length = "OB", True
    whole.file_meta.TransferSyntaxUID = JPEG2000
    whole.save_as(path)
    volume = only(ingest([path], tmp_path / "work"))
    noted = codes(volume.warnings) & {"lossy_compression", "compression_unstated"}
    assert noted == ({"compression_unstated"} if lossy is None else {"lossy_compression"})


# ------------------------------------------------------------------- numbers that are too large


def _ordered(volume: Volume) -> dict[str, float]:
    """The intensity summary, which has to agree with itself."""
    found = intensity_summary(volume)
    assert np.isfinite(list(found.values())).all(), found
    assert found["min"] <= found["p01"] <= found["p50"] <= found["p99"] <= found["max"], found
    center, width = default_window(volume)
    assert np.isfinite([center, width]).all() and width > 0
    return found


def test_values_beyond_the_range_of_the_stored_numbers_are_set_aside(tmp_path: Path) -> None:
    rng = np.random.default_rng(5)
    voxels = rng.normal(300, 20, (24, 20, 16))
    voxels[3, 4, 5], voxels[6, 7, 8] = 1e300, -1e300
    nib.save(nib.Nifti1Image(voxels, np.diag([2.0, 2, 2, 1])), tmp_path / "one.nii.gz")
    volume = only(ingest([tmp_path / "one.nii.gz"], tmp_path / "a"))
    assert np.isfinite(volume.data).all() and np.count_nonzero(volume.data == 0) == 2
    assert _warning(volume, "not_finite").message.startswith("2 voxels ")
    assert _warning(volume, "not_finite").severity == "warning"  # the file had a number there
    found = _ordered(volume)
    assert found["min"] == 0 and 300 < found["max"] < 500

    whole = rng.integers(0, 60, (24, 20, 16)).astype(np.int16)
    image = nib.Nifti1Image(whole, np.diag([2.0, 2, 2, 1]))
    image.header.set_slope_inter(1e37, 0)
    nib.save(image, tmp_path / "scaled.nii.gz")
    volume = only(ingest([tmp_path / "scaled.nii.gz"], tmp_path / "b"))
    assert np.isfinite(volume.data).all()
    assert np.array_equal(volume.data > 0, (whole > 0) & (whole <= 34))
    assert "not_finite" in codes(volume.warnings)
    _ordered(volume)


def test_only_numbers_that_cannot_be_stored_are_replaced() -> None:
    values = np.array([1.5, 1e300, -1e300, np.inf, np.nan, 3e38])
    data, [warning] = to_supported(values)
    assert data.dtype == np.float32 and data.tolist() == [1.5, 0, 0, 0, 0, float(np.float32(3e38))]
    assert warning.code == "not_finite" and warning.message.startswith("4 voxels ")
    # As before where the file itself says that there is no value
    data, [warning] = to_supported(np.array([1.5, np.nan, 2.5], dtype=np.float32))
    assert data.tolist() == [1.5, 0, 2.5] and warning.severity == "info"
    assert warning.message == "1 voxel without a valid value was set to 0."


@pytest.mark.parametrize(
    ("values", "severity", "message"),
    [
        ([1.5, np.nan], "info", "1 voxel without a valid value was set to 0."),
        ([np.nan, -2.5, np.inf], "info", "2 voxels without a valid value were set to -2.5."),
        ([1.5, 1e300], "warning", "1 voxel has no valid value or one that is too large. It was set to 0."),
        (
            [np.nan, -1e300, 5],
            "warning",
            "2 voxels have no valid value or one that is too large. They were set to 0.",
        ),
    ],
    ids=["one missing", "two missing", "one too large", "both"],
)
def test_a_note_about_replaced_values_says_how_many_and_why(
    values: list[float], severity: str, message: str
) -> None:
    """Where the file itself has no value, that is no defect. A number that cannot be stored is lost."""
    data, [warning] = without_invalid(np.array(values))
    assert np.isfinite(data).all()
    assert (warning.code, warning.severity, warning.message) == ("not_finite", severity, message)


def test_numbers_lost_by_their_scale_are_a_warning() -> None:
    data, [warning] = to_supported(np.array([0, 1, 2], dtype=np.int16), 3e38)
    assert data.tolist() == [0, float(np.float32(3e38)), 0]
    assert warning.severity == "warning"
    assert warning.message == "1 voxel has no valid value or one that is too large. It was set to 0."


def test_the_summary_leaves_out_voxels_without_a_value() -> None:
    data = np.linspace(-50, 200, 4096, dtype=np.float32).reshape(16, 16, 16)
    data[0, 0, :3] = np.inf, -np.inf, np.nan
    volume = Volume(data, np.eye(4), "MR", "T1", "image", source_format="nifti")
    assert _ordered(volume)["max"] == 200
    huge = np.linspace(-3.3e38, 3.3e38, 4096, dtype=np.float32).reshape(16, 16, 16)
    _ordered(Volume(huge, np.eye(4), "MR", "T1", "image", source_format="nifti"))


@pytest.mark.parametrize("modality", ["MR", "CT"])
def test_dicom_values_beyond_the_range_are_set_aside_as_well(tmp_path: Path, modality: str) -> None:
    def scaled(index: int, ds: Dataset) -> Dataset:
        # A power of ten too much in one slice: 1 stays a number, everything above is beyond the range
        ds.RescaleSlope, ds.RescaleIntercept = ("3e38" if index == 2 else "0.5"), "0"
        return ds

    series = Series(tmp_path / "in", modality=modality, offsets=np.arange(0, 18, 3.0))
    series.scene = lambda points: np.where(np.linalg.norm(points[..., :2], axis=-1) < 30, 700.0, 1.0)
    volume = only(ingest(series.write(scaled), tmp_path / "work"))
    assert np.isfinite(volume.data).all()
    replaced = volume.data == (-1024 if modality == "CT" else 0)
    levels = np.flatnonzero(replaced.any(axis=(0, 1)))
    assert levels.tolist() == [2]
    count = int(np.count_nonzero(replaced))
    note = _warning(volume, "not_finite")
    assert note.severity == "warning"  # these were numbers, unlike those that a file marks as missing
    assert note.message.startswith(f"{count:,} voxels have no valid value or one that is too large.")
    _ordered(volume)


def test_a_scale_that_loses_every_value_is_named(tmp_path: Path) -> None:
    def scaled(_: int, ds: Dataset) -> Dataset:
        ds.RescaleSlope, ds.RescaleIntercept = "1e37", "0"
        return ds

    series = Series(tmp_path / "in", scene=ramp, offsets=np.arange(0, 18, 3.0))
    found = ingest(series.write(scaled), tmp_path / "work")  # values from 300 to 700
    reason = "The scale in the headers makes the values of the series too large to be used."
    assert found.volumes == [] and [reason for _, reason in found.rejected] == [reason]
    series = Series(
        tmp_path / "black", scene=lambda points: 0 * points[..., 0], offsets=np.arange(0, 18, 3.0)
    )
    found = ingest(series.write(), tmp_path / "other")
    assert [reason for _, reason in found.rejected] == [
        "Every pixel of the series has the same value; it is empty."
    ]


@pytest.mark.parametrize(("signed", "padding"), [(1, -(2**31)), (0, 2**32 - 1)], ids=["lowest", "highest"])
def test_the_number_around_a_ct_image_does_not_decide_how_it_is_stored(
    tmp_path: Path, signed: int, padding: int
) -> None:
    """Nothing was measured there. That number is often the largest there is, and would make fractions of
    whole numbers and twice the memory."""

    def padded(_: int, ds: Dataset) -> Dataset:
        values = np.frombuffer(ds.PixelData, "<i2").reshape(ds.Rows, ds.Columns).astype("<i8")
        values[:6] = padding
        ds.BitsAllocated, ds.BitsStored, ds.HighBit, ds.PixelRepresentation = 32, 32, 31, signed
        ds.PixelData = values.astype("<i4" if signed else "<u4").tobytes()
        ds.add_new("PixelPaddingValue", "SL" if signed else "UL", padding)
        return ds

    offsets = np.arange(0, 72, 3.0)  # 24 x 128 x 128 x 2 bytes: three quarters of a megabyte
    series = Series(
        tmp_path / "in",
        scene=markers,
        rows=128,
        columns=128,
        offsets=offsets,
        modality="CT",
        spacing=(1.0, 1.0),
        dtype="int16",
    )
    volume = only(ingest(series.write(padded), tmp_path / "work", max_volume_mb=1))
    assert volume.data.dtype == np.int16
    around = volume.data == -1024
    assert np.count_nonzero(around) == 6 * 128 * 24
    assert errors(volume, markers)[~around].max() == 0


def test_the_scale_is_turned_around_without_leaving_the_range(tmp_path: Path) -> None:
    def inverted(_: int, ds: Dataset) -> Dataset:
        ds.PhotometricInterpretation = "MONOCHROME1"  # low values are bright
        ds.RescaleSlope, ds.RescaleIntercept = "3e38", "0"
        return ds

    series = Series(tmp_path / "in", offsets=np.arange(0, 18, 3.0))
    series.scene = lambda points: np.where(points[..., 0] > 0, 1.0, -1.0)
    volume = only(ingest(series.write(inverted), tmp_path / "work"))
    assert volume.data.dtype == np.float32
    assert np.array_equal(volume.data, (-3e38 * series.scene(world(volume.dims, volume.affine))).astype("f4"))
    _ordered(volume)


def test_float_pixels_without_a_value_are_set_to_the_background(tmp_path: Path) -> None:
    def floats(index: int, ds: Dataset) -> Dataset:
        values = np.frombuffer(ds.PixelData, "<i2").astype("<f4") + 0.25
        if index == 1:
            values[:5] = np.nan, np.inf, -np.inf, np.nan, np.nan
        del ds.PixelData, ds.PixelRepresentation, ds.HighBit, ds.BitsStored
        ds.BitsAllocated, ds.FloatPixelData = 32, values.tobytes()
        return ds

    files = Series(tmp_path / "in", offsets=np.arange(0, 18, 3.0)).write(floats)
    volume = only(ingest(files, tmp_path / "work"))
    assert np.isfinite(volume.data).all() and np.count_nonzero(volume.data == 0) == 5
    assert _warning(volume, "not_finite").message.startswith("5 voxels ")
    _ordered(volume)


@pytest.mark.parametrize("slope", ["10000000", "10000000000"])
def test_whole_numbers_beyond_32_bits_are_not_folded_back(tmp_path: Path, slope: str) -> None:
    def black(index: int, ds: Dataset) -> Dataset:
        if index == 0:
            ds.PixelData = bytes(len(ds.PixelData))
        return ds

    def scaled(index: int, ds: Dataset) -> Dataset:
        ds.RescaleSlope, ds.RescaleIntercept = slope, "0"
        return black(index, ds)

    offsets = np.arange(0, 18, 3.0)
    plain = only(ingest(Series(tmp_path / "plain", offsets=offsets).write(black), tmp_path / "a"))
    volume = only(ingest(Series(tmp_path / "in", offsets=offsets).write(scaled), tmp_path / "b"))
    assert volume.data.dtype == np.float32
    assert np.allclose(volume.data, plain.data.astype(np.float64) * float(slope), rtol=1e-6)


def test_the_largest_whole_numbers_keep_their_sign_in_displaced_slices(tmp_path: Path) -> None:
    def change(index: int, ds: Dataset) -> Dataset:
        values = np.full((ds.Rows, ds.Columns), 2**31 - 1, dtype="<i4")
        values[:, :20] = 5
        ds.BitsAllocated, ds.BitsStored, ds.HighBit, ds.PixelRepresentation = 32, 32, 31, 1
        ds.PixelData = values.tobytes()
        return _sideways(1)(index, ds)

    files = Series(tmp_path / "in", spacing=(1, 1), offsets=np.arange(0, 18, 3.0)).write(change)
    volume = only(ingest(files, tmp_path / "work"))
    assert codes(volume.warnings) >= {"gantry_tilt"}
    assert volume.data.min() == 0 and volume.data.max() == 2**31
