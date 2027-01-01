"""Files that do not say what they seem to say, and what an import or export keeps of their origin."""

from __future__ import annotations

import gzip
import json
import struct
import tracemalloc
from collections.abc import Callable, Sequence
from pathlib import Path
from typing import Any

import highdicom as hd
import nibabel as nib
import nrrd
import numpy as np
import pydicom
import pytest
import SimpleITK as sitk
from dicom_factory import Series, enhanced, ramp
from imaging_helpers import ball, codes, errors, ingest, only
from pydicom.dataset import Dataset
from pydicom.encaps import encapsulate, get_frame
from pydicom.sr.codedict import codes as dicom_codes
from pydicom.uid import JPEG2000Lossless, JPEGLSLossless, RLELossless

from neuroptra.imaging import registration
from neuroptra.imaging.types import (
    ORIGINAL_FRAME,
    GridReference,
    IngestResult,
    MaskOrigin,
    MeshGeometry,
    ScaledProgress,
    Volume,
)
from neuroptra.meshing.exporters import export_mesh
from neuroptra.segmentation.exporters import export_masks

UNDECODABLE = "The image compression could not be decoded; the file is damaged or uses a rare variant."
OTHER_SIZE = (
    "The compressed image has another size than its header announces. Export it again without compression."
)

# ------------------------------------------------------------ the decoder for DICOM segmentations


def _label_map(files: Sequence[Path], path: Path, syntax: str) -> np.ndarray:
    """A compressed label map with two structures on the slices of a series, and its labels [i, j, k]."""
    images = sorted((pydicom.dcmread(file) for file in files), key=lambda image: image.InstanceNumber)
    labels = np.zeros((len(images), images[0].Rows, images[0].Columns), dtype=np.uint8)
    labels[1:5, 4:12, 3:9], labels[2:4, 20:26, 15:24] = 1, 2
    hd.seg.Segmentation(
        images,
        labels,
        "LABELMAP",
        [
            hd.seg.SegmentDescription(
                number,
                name,
                dicom_codes.SCT.MorphologicallyAbnormalStructure,
                dicom_codes.SCT.Neoplasm,
                hd.seg.SegmentAlgorithmTypeValues.MANUAL,
            )
            for number, name in enumerate(("Tumor", "Edema"), start=1)
        ],
        hd.UID(),
        1,
        hd.UID(),
        1,
        "Maker",
        "Model",
        "1",
        "0",
        transfer_syntax_uid=syntax,
    ).save_as(path)
    return labels


def _holding(path: Path, frame: bytes, bits: int = 8) -> None:
    """Puts another compressed image into every frame of a file, which goes on to say how large it is."""
    dataset = pydicom.dcmread(path)
    dataset.PixelData = encapsulate([frame] * dataset.NumberOfFrames)
    dataset.BitsAllocated = dataset.BitsStored = bits
    dataset.HighBit = bits - 1
    dataset.save_as(path)


@pytest.mark.parametrize("syntax", [RLELossless, JPEG2000Lossless, JPEGLSLossless])
def test_a_compressed_label_map_is_read(tmp_path: Path, syntax: str) -> None:
    files = Series(tmp_path / "in", rows=32, columns=32, offsets=np.arange(0, 18, 3.0)).write()
    labels = _label_map(files, tmp_path / "seg.dcm", syntax)
    assert pydicom.dcmread(tmp_path / "seg.dcm").file_meta.TransferSyntaxUID == syntax
    found = ingest([*files, tmp_path / "seg.dcm"], tmp_path / "work")
    assert found.rejected == [] and [item.upload_volume_index for item in found.masks] == [0, 0]
    for number, item in enumerate(found.masks, start=1):
        drawn = (labels == number).transpose(2, 1, 0)[::-1, ::-1]  # in DICOM x runs to the left, y backward
        assert np.array_equal(item.mask.data, drawn)


@pytest.mark.parametrize(
    ("syntax", "reason"),
    [(RLELossless, UNDECODABLE), (JPEG2000Lossless, OTHER_SIZE), (JPEGLSLossless, OTHER_SIZE)],
)
def test_a_segmentation_that_holds_more_than_it_says_costs_only_itself(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, syntax: str, reason: str
) -> None:
    """Runs that go on behind the last pixel end the decoder with an error that is none for Python, and an
    image of another size is unpacked whole."""
    from pydicom.pixels.decoders.base import DecodeRunner

    series = Series(tmp_path / "in", scene=ramp, rows=32, columns=32, offsets=np.arange(0, 18, 3.0))
    files = series.write()
    _label_map(files, tmp_path / "seg.dcm", syntax)
    if syntax == RLELossless:
        runs = b"\x81\x01" * 8192  # each repeats one value 128 times; the first and the second byte of them
        frame = struct.pack("<16L", 2, 64, 64 + len(runs), *[0] * 13) + 2 * runs
        _holding(tmp_path / "seg.dcm", frame, bits=16)
    else:
        large = Series(tmp_path, rows=512, columns=512, dtype="uint8").dataset(1, np.zeros(3))
        large.compress(syntax)
        _holding(tmp_path / "seg.dcm", get_frame(large.PixelData, 0, number_of_frames=1))
    unpacked: list[int] = []
    real = DecodeRunner._decode_frame

    def noting(self: DecodeRunner, data: bytes) -> bytes | bytearray:
        found = real(self, data)
        unpacked.append(len(found))
        return found

    monkeypatch.setattr(DecodeRunner, "_decode_frame", noting)
    found = ingest([*files, tmp_path / "seg.dcm"], tmp_path / "work")
    assert found.rejected == [("seg.dcm", reason)] and found.masks == []
    [volume] = found.volumes
    assert errors(volume, ramp).max() <= 1
    assert unpacked == []


# ------------------------------------------------------------ the frame of reference, in one form for all


def test_the_frame_of_a_series_does_not_depend_on_what_was_removed(tmp_path: Path) -> None:
    """Otherwise nobody could tell whether two series are of one examination."""
    scan = Series(tmp_path / "in")
    files = scan.write()
    _label_map(files, tmp_path / "seg.dcm", RLELossless)
    for name, file in (("scan", files), ("mask", [tmp_path / "seg.dcm"])):
        removed, kept = (ingest(file, tmp_path / f"{name} {way}", deidentify=way) for way in (True, False))
        one, other = (
            found.volumes[0] if found.volumes else found.masks[0].volume for found in (removed, kept)
        )
        assert one is not None and other is not None
        assert one.frame_of_reference_uid == other.frame_of_reference_uid not in (None, scan.frame_uid)
        assert other.metadata[ORIGINAL_FRAME] == scan.frame_uid  # noted where it was not to be removed
        assert scan.frame_uid not in str(one)


def test_a_deformed_copy_keeps_the_frame_of_the_series_it_lies_on(tmp_path: Path) -> None:
    fixed, moving = (
        only(ingest(Series(tmp_path / name).write(), tmp_path / f"work {name}", deidentify=False))
        for name in ("fixed", "moving")
    )
    progress = ScaledProgress(type("Nobody", (), {"report": lambda *_: None})(), 0, 1)
    copy = registration._apply(fixed, moving, lambda points: points, progress)  # type: ignore[arg-type]
    assert copy.frame_of_reference_uid == fixed.frame_of_reference_uid
    assert copy.metadata[ORIGINAL_FRAME] == fixed.metadata[ORIGINAL_FRAME]


@pytest.mark.parametrize("deidentify", [True, False], ids=["removed", "kept"])
def test_an_exported_segmentation_names_the_frame_of_its_images(tmp_path: Path, deidentify: bool) -> None:
    """Other programs compare it with the images that they have."""
    scan = Series(tmp_path / "in")
    volume = only(ingest(scan.write(), tmp_path / "work", deidentify=deidentify))
    mask = ball(volume.dims, volume.affine, (10, 5, 30), 9)
    item = ("Tumor", "tumor", "#33cc77", mask)
    [(_, content)] = export_masks([item], volume.affine, volume, volume.source_files, "dicom-seg", True)
    (tmp_path / "out.dcm").write_bytes(content)
    frame = pydicom.dcmread(tmp_path / "out.dcm").FrameOfReferenceUID
    assert frame == (volume.frame_of_reference_uid if deidentify else scan.frame_uid)


# ------------------------------------------------- an image that does not say how the patient lies in it

SHAPE = (24, 28, 20)
LESION = np.zeros(SHAPE, dtype=np.uint8)
LESION[3:8, 15:22, 11:16] = 1  # to one side in every direction


def _without_orientation(path: Path, shape: tuple[int, int, int] = SHAPE) -> Path:
    """An image with voxels of 2 mm in a file that states neither sform nor qform."""
    image = nib.Nifti1Image(np.random.default_rng(1).integers(0, 900, shape, dtype=np.int16), None)
    image.header.set_zooms((2, 2, 2))
    nib.save(image, path)
    assert nib.load(path).header["sform_code"] == nib.load(path).header["qform_code"] == 0
    return path


def _drawn_with(program: str, image: Path, path: Path) -> Path:
    """The lesion voxel by voxel on that image. Each program writes the orientation that it assumed."""
    if program == "ITK":
        mask = sitk.GetImageFromArray(LESION.T)
        mask.CopyInformation(sitk.ReadImage(str(image)))
        sitk.WriteImage(mask, str(path))
    elif program == "nibabel":  # the same grid as here, but it counts from the other side
        nib.save(nib.Nifti1Image(LESION, nib.load(image).affine), path)
    else:
        nib.save(
            nib.Nifti1Image(LESION, np.array([[2, 0, 0, -9], [0, 2, 0, -40], [0, 0, 2, 5], [0, 0, 0, 1]])),
            path,
        )
    assert nib.load(path).header["sform_code"] > 0
    return path


def _known(volume: Volume) -> GridReference:
    return GridReference(
        volume.dims, volume.affine, oriented=volume.metadata.get("orientation_source") != "none"
    )


@pytest.mark.parametrize("program", ["ITK", "nibabel", "a scanner"])
def test_a_mask_is_not_laid_onto_an_image_by_coordinates_that_were_made_up(
    tmp_path: Path, program: str
) -> None:
    image = _without_orientation(tmp_path / "t1.nii.gz")
    mask = _drawn_with(program, image, tmp_path / "tumor_mask.nii.gz")
    volume = only(ingest([image], tmp_path / "images"))
    together = ingest([image, mask], tmp_path / "together")
    for found in (together, ingest([mask], tmp_path / "later", [_known(volume)])):
        [item] = found.masks
        assert found.rejected == [] and item.reference_index is None and item.upload_volume_index is None
        assert item.volume is not None and np.array_equal(np.sort(item.volume.dims), np.sort(SHAPE))
        assert np.count_nonzero(item.mask.data) == np.count_nonzero(LESION)
        [warning] = [entry for entry in found.warnings if entry.code == "mask_without_series"]
        assert (
            "does not say how the patient lies in it" in warning.message and warning in item.volume.warnings
        )
    named = ingest([mask], tmp_path / "named", [_known(volume)], preferred_reference=0)
    assert named.masks == [] and named.volumes == []
    [(_, reason)] = named.rejected
    assert "chosen series does not say how the patient lies" in reason and "guess" in reason


def test_a_mask_exported_here_returns_to_its_image_without_orientation(tmp_path: Path) -> None:
    """It was written on exactly the grid that was made up for the image."""
    volume = only(ingest([_without_orientation(tmp_path / "t1.nii.gz")], tmp_path / "images"))
    for fmt, named in (("nifti", {}), ("nrrd", {"preferred_reference": 0})):
        item = ("Tumor", "tumor", "#33cc77", LESION)
        [(name, content)] = export_masks([item], volume.affine, volume, [], fmt, False)
        (tmp_path / name).write_bytes(content)
        found = ingest([tmp_path / name], tmp_path / fmt, [_known(volume)], **named)
        [back] = found.masks
        assert back.reference_index == 0 and not found.warnings
        assert np.array_equal(back.mask.data, LESION)


def test_a_series_that_is_named_says_why_a_mask_without_orientation_does_not_fit(tmp_path: Path) -> None:
    mask = nib.Nifti1Image(LESION, None)
    mask.header.set_zooms((2, 2, 2))
    nib.save(mask, tmp_path / "tumor_mask.nii.gz")
    larger = only(ingest([_without_orientation(tmp_path / "t1.nii.gz", (30, 30, 30))], tmp_path / "images"))
    for reference, reason in (
        (GridReference(SHAPE, np.diag([2.0, 2, 2, 1])), "The chosen series does say it"),
        (_known(larger), "Its voxel grid is not that of the chosen series."),
    ):
        found = ingest(
            [tmp_path / "tumor_mask.nii.gz"], tmp_path / "work", [reference], preferred_reference=0
        )
        assert found.masks == [] and reason in found.rejected[0][1]


# ------------------------------------------------------- a mask that fits the scans of two examinations


def test_a_mask_that_fits_two_examinations_is_not_placed_on_one_of_them(tmp_path: Path) -> None:
    """One protocol gives both the same voxel grid. The patient lay differently. The file names no scan."""
    day_1, day_2 = (
        only(ingest(Series(tmp_path / day).write(), tmp_path / f"work {day}")) for day in ("day 1", "day 2")
    )
    assert day_1.frame_of_reference_uid != day_2.frame_of_reference_uid
    lesion = ball(day_2.dims, day_2.affine, (10, 5, 30), 9)
    part = lesion[10:60, 20:70, 10:60]  # cut out, as 3D Slicer does
    corner = day_2.affine.copy()
    corner[:3, 3] += day_2.affine[:3, :3] @ (10, 20, 10)
    nib.save(nib.Nifti1Image(lesion, day_2.affine), tmp_path / "whole_mask.nii.gz")
    nib.save(nib.Nifti1Image(part, corner), tmp_path / "part_mask.nii.gz")
    known = [
        GridReference(day.dims, day.affine, day.frame_of_reference_uid, day.series_uid)
        for day in (day_1, day_2)
    ]
    again = Series(tmp_path / "day 2")
    for name in ("whole_mask.nii.gz", "part_mask.nii.gz"):
        found = ingest([tmp_path / name], tmp_path / "a" / name, known)
        assert found.masks == [] and found.volumes == []
        assert "several examinations" in found.rejected[0][1] and "choose the series" in found.rejected[0][1]
        [item] = ingest([tmp_path / name], tmp_path / "b" / name, known, preferred_reference=1).masks
        assert item.reference_index == 1 and np.array_equal(item.mask.data, lesion)
        # One of them alone, or the one that it came with, is no question
        [item] = ingest([tmp_path / name], tmp_path / "c" / name, known[1:]).masks
        assert item.reference_index == 0
        files = [*again.write(), tmp_path / name]
        found = ingest(files, tmp_path / "d" / name, known[:1])
        [item] = found.masks
        assert item.upload_volume_index == 0 and np.array_equal(item.mask.data, lesion)
        assert "mask_without_series" not in codes(found.warnings)


# ------------------------------------------------------------- where the voxels of a NIfTI file begin


@pytest.mark.parametrize("packed", [True, False], ids=["nii.gz", "nii"])
@pytest.mark.parametrize("flag", [True, False], ids=["behind the flag", "behind the header"])
@pytest.mark.parametrize("kind", [nib.Nifti1Image, nib.Nifti2Image])
@pytest.mark.parametrize("order", ["<", ">"])
def test_a_nifti_file_that_leaves_open_where_its_voxels_begin_is_not_shifted(
    tmp_path: Path, order: str, kind: type, flag: bool, packed: bool
) -> None:
    """Zero stands there in some files. Read from the first byte on, the header would become voxels."""
    affine = np.array([[2.0, 0, 0, -20], [0, 2, 0, -30], [0, 0, 2, -10], [0, 0, 0, 1]])
    data = np.random.default_rng(3).integers(-50, 900, (12, 14, 10), dtype=np.int16)
    header = kind.header_class(endianness=order)
    header.set_data_dtype(np.int16)
    content = kind(data, affine, header).to_bytes()
    size, place, form = (540, 168, "q") if kind is nib.Nifti2Image else (348, 108, "f")
    content = content[:place] + struct.pack(order + form, 0) + content[place + struct.calcsize(form) :]
    if not flag:
        content = content[:size] + content[size + 4 :]
    path = tmp_path / ("t1.nii.gz" if packed else "t1.nii")
    for files, trailing in ((1, b""), (0, b"something more")):
        path.write_bytes(gzip.compress(content + trailing) if packed else content + trailing)
        found = ingest([path], tmp_path / f"work{files}")
        if trailing:  # the length of the file does not tell it either
            assert found.volumes == [] and "where its voxels begin" in found.rejected[0][1]
            continue
        volume = only(found)
        assert np.array_equal(volume.data, data) and np.allclose(volume.affine, affine)
        [copy] = volume.source_files  # other programs read the cleaned copy from the right place as well
        assert np.array_equal(np.asanyarray(nib.load(copy).dataobj), data)


# --------------------------------------------------- what masks are called when they come back from here

GRID = np.array([[2.0, 0, 0, -20], [0, 2, 0, -30], [0, 0, 2, -10], [0, 0, 0, 1]])


def _masks_here() -> list[tuple[str, str, str, np.ndarray]]:
    """Three masks side by side. The names of two do not tell what they show."""
    boxes = [np.zeros(SHAPE, dtype=np.uint8) for _ in range(3)]
    for number, box in enumerate(boxes):
        box[7 * number + 1 : 7 * number + 6, 4:20, 3:15] = 1
    return [
        ("腫瘍", "tumor", "#33cc77", boxes[0]),
        ("Ödem", "edema", "#cc3377", boxes[1]),
        ("Κύστη", "custom", "#3377cc", boxes[2]),
    ]


@pytest.mark.parametrize("deidentify", [True, False], ids=["removed", "kept"])
@pytest.mark.parametrize("fmt", ["nifti", "nrrd", "dicom-seg"])
def test_masks_from_here_keep_their_names_and_structures(tmp_path: Path, fmt: str, deidentify: bool) -> None:
    """A free name does not survive that identifying texts are removed. What the mask shows does."""
    masks = _masks_here()
    source, files = None, []
    if fmt == "dicom-seg":
        source = only(ingest(Series(tmp_path / "in").write(), tmp_path / "images"))
        files, shape = source.source_files, source.dims
        masks = [
            (name, structure, color, np.pad(mask, [(0, n - m) for n, m in zip(shape, SHAPE, strict=True)]))
            for name, structure, color, mask in masks
        ]
    affine = GRID if source is None else source.affine
    for name, content in export_masks(masks, affine, source, files, fmt, True):
        (tmp_path / name.replace("segmentation", "Case 7 day 2")).write_bytes(content)
    known = [] if source is None else [_known(source)]
    found = ingest(sorted(tmp_path.glob("Case 7*")), tmp_path / "work", known, deidentify=deidentify)
    assert found.rejected == []
    shown = ["Tumor", "Peritumoral edema", "Segment 3"] if deidentify else [name for name, _, _, _ in masks]
    assert [item.mask.name for item in found.masks] == shown
    assert [item.mask.structure for item in found.masks] == ["tumor", "edema", "custom"]
    assert "unnamed_labels" not in codes(found.warnings)
    for item, (_, _, _, mask) in zip(found.masks, masks, strict=True):
        assert np.array_equal(item.mask.data, mask)


@pytest.mark.parametrize(
    "content",
    [
        b"{",
        b"[1, 2]",
        b'{"labels": {"tumor": 1}}',
        b'{"labels": [1, {"label": true, "name": "x"}, {"label": 1}, {"label": "1", "name": "x"}]}',
        b'{"labels": ' + b"[" * 200_000,
        b'{"labels": [], "note": "' + b"x" * (1 << 20) + b'"}',
    ],
)
def test_a_list_of_labels_that_cannot_be_used_does_not_cost_the_mask(tmp_path: Path, content: bytes) -> None:
    [(name, data), (legend, _)] = export_masks(_masks_here(), GRID, None, [], "nifti", True)
    (tmp_path / name).write_bytes(data)
    (tmp_path / legend).write_bytes(content)
    found = ingest([tmp_path / name, tmp_path / legend], tmp_path / "work")
    assert [item.mask.name for item in found.masks] == ["Label 1", "Label 2", "Label 3"]
    assert "unnamed_labels" in codes(found.warnings)
    assert [file for file, _ in found.rejected] == [legend]  # said not to have been used


def test_a_list_of_labels_counts_for_the_file_beside_it_only(tmp_path: Path) -> None:
    [(name, data), (legend, text)] = export_masks(_masks_here(), GRID, None, [], "nifti", True)
    for folder in ("a", "b"):
        (tmp_path / folder).mkdir()
        (tmp_path / folder / name).write_bytes(data)
    (tmp_path / "a" / legend).write_bytes(text)
    wrong = {"labels": [{"label": 1, "name": "Thing", "structure": "no such thing"}]}
    (tmp_path / "b" / "other_labels.json").write_text(json.dumps(wrong))
    found = ingest(
        [tmp_path / "b" / name, tmp_path / "b" / "other_labels.json"], tmp_path / "work", deidentify=False
    )
    assert [item.mask.name for item in found.masks] == ["Label 1", "Label 2", "Label 3"]
    (tmp_path / "b" / "other_labels.json").rename(tmp_path / "b" / legend)
    found = ingest([tmp_path / "b" / name, tmp_path / "b" / legend], tmp_path / "again", deidentify=False)
    assert [(item.mask.name, item.mask.structure) for item in found.masks][:2] == [
        ("Thing", "custom"),
        ("Label 2", "custom"),
    ]


# ------------------------------------------------------------ what the file of a mask says about its origin

NOT_CLINICAL = "Research and education only. Not for clinical use."
RULES = {"name": "Bone from Hounsfield units", "version": "1.0", "kind": "classical", "params": {"at": 300}}
HEAD = {"name": "Average head", "version": "2", "kind": "atlas", "params": {}}
MODEL = {"name": "Network | of the ward", "version": "7.1", "kind": "ai_model", "params": {"files": "ab12"}}
# How a mask was made; the same in the words of a file; the type and the name of its algorithm in DICOM
ORIGINS = [
    (MaskOrigin("manual", "approved"), "manual, approved", "MANUAL", None),
    (
        MaskOrigin("automated", "unreviewed", RULES),
        "automated, not reviewed",
        "AUTOMATIC",
        "Bone from Hounsfield units 1.0",
    ),
    (
        MaskOrigin("automated", "rejected", MODEL),
        "automated, rejected",
        "AUTOMATIC",
        "Network of the ward 7.1",
    ),
    (
        MaskOrigin("estimated", "unreviewed", HEAD),
        "estimated, not reviewed",
        "AUTOMATIC",
        "Average head 2",
    ),
    (
        MaskOrigin("estimated", "unreviewed", HEAD, edited=True),
        "estimated, edited, not reviewed",
        "SEMIAUTOMATIC",
        "Average head 2",
    ),
    (
        MaskOrigin("edited", "approved", RULES, edited=True),
        "edited, approved",
        "SEMIAUTOMATIC",
        "Bone from Hounsfield units 1.0",
    ),
    (MaskOrigin("imported"), "imported, not reviewed", "SEMIAUTOMATIC", "Not recorded"),
    (MaskOrigin("manual", simulated=True), "simulated, not reviewed", "SEMIAUTOMATIC", "Not recorded"),
]


def _with_origins(shape: Sequence[int]) -> list[tuple[str, str, str, np.ndarray, MaskOrigin]]:
    """Masks side by side, one for each way in which a mask can be made."""
    masks = []
    for number, (origin, *_) in enumerate(ORIGINS):
        mask = np.zeros(shape, dtype=np.uint8)
        mask[2 * number : 2 * number + 2, 4:9, 1:4] = 1
        masks.append((f"Part {number}", "tumor", "#33cc77", mask, origin))
    return masks


def test_a_dicom_segmentation_says_how_each_segment_was_made(tmp_path: Path) -> None:
    source = only(ingest(Series(tmp_path / "in").write(), tmp_path / "images"))
    masks = _with_origins(source.dims)
    [(_, content)] = export_masks(masks, source.affine, source, source.source_files, "dicom-seg", True)
    (tmp_path / "masks.dcm").write_bytes(content)
    written = pydicom.dcmread(tmp_path / "masks.dcm")
    assert written.ContentDescription == NOT_CLINICAL
    for segment, (origin, words, kind, algorithm) in zip(written.SegmentSequence, ORIGINS, strict=True):
        assert segment.SegmentDescription.lower() == f"{words}."
        assert segment.SegmentAlgorithmType == kind
        assert segment.get("SegmentAlgorithmName") == algorithm
        # Only trained models belong to a family for which DICOM has a code
        identified = segment.get("SegmentationAlgorithmIdentificationSequence")
        assert (identified is not None) is (origin.algorithm is MODEL)
        if identified:
            assert identified[0].AlgorithmFamilyCodeSequence[0].CodeMeaning == "Artificial Intelligence"
            assert identified[0].AlgorithmVersion == "7.1"
    assert "ab12" not in str(written)  # what an algorithm has worked on stays here


def test_a_slicer_segmentation_says_how_each_segment_was_made(tmp_path: Path) -> None:
    masks = _with_origins(SHAPE)
    [(name, content)] = export_masks(masks, GRID, None, [], "nrrd", True)
    (tmp_path / name).write_bytes(content)
    _, header = nrrd.read(str(tmp_path / name))
    assert header["NeurOptra.Notice"] == NOT_CLINICAL
    for number, (origin, words, _, algorithm) in enumerate(ORIGINS):
        pairs = [pair.split(":", 1) for pair in header[f"Segment{number}_Tags"].split("|")]
        assert pairs.pop() == [""]  # 3D Slicer expects a separator behind the last one as well
        tags = {key.removeprefix("NeurOptra."): value for key, value in pairs}
        assert tags["Structure"] == "tumor"
        assert tags["Method"] == words.rpartition(", ")[0]
        assert tags["Review"] == origin.review_status
        assert tags.get("Algorithm", "Not recorded") == (algorithm or "Not recorded")
    found = ingest([tmp_path / name], tmp_path / "work")
    assert [item.mask.structure for item in found.masks] == ["tumor"] * len(masks)


def test_a_nifti_mask_says_how_it_was_made(tmp_path: Path) -> None:
    masks = _with_origins(SHAPE)
    names = []
    for (name, content), (_, words, *_) in zip(
        export_masks(masks, GRID, None, [], "nifti", False), ORIGINS, strict=True
    ):
        (tmp_path / name).write_bytes(content)
        said = bytes(nib.load(tmp_path / name).header["descrip"]).rstrip(b"\0").decode("ascii")
        assert said == f"NeurOptra, not for clinical use: {words}"
        names.append(name.removesuffix(".nii.gz"))
    # Nobody reads a header before using a file, so the name says it where it matters most
    assert names == [
        *("Part_0", "Part_1", "Part_2", "Part_3_estimated"),
        *("Part_4_estimated", "Part_5", "Part_6", "Part_7_simulated"),
    ]


def test_a_label_map_says_how_its_labels_were_made(tmp_path: Path) -> None:
    masks = _with_origins(SHAPE)
    [(name, content), (legend, text)] = export_masks(masks, GRID, None, [], "nifti", True)
    (tmp_path / name).write_bytes(content)
    said = bytes(nib.load(tmp_path / name).header["descrip"]).rstrip(b"\0").decode("ascii")
    assert said == "NeurOptra, not for clinical use: partly estimated, partly simulated"
    assert len(f"{said}, partly edited") > 80  # no room for the rest, which the list has
    listed = json.loads(text)
    assert legend == "segmentation_labels.json" and listed["notice"] == NOT_CLINICAL
    for entry, (origin, _, _, algorithm) in zip(listed["labels"], ORIGINS, strict=True):
        assert (entry["method"], entry["review_status"]) == (origin.method, origin.review_status)
        assert (entry["edited"], entry["simulated"]) == (origin.edited, origin.simulated)
        assert (entry["algorithm"] or "Not recorded") == (algorithm or "Not recorded")
    assert "ab12" not in text.decode()


def test_every_mask_gets_a_file_name_of_its_own() -> None:
    """Two files of one name in an archive: one of them is lost when it is unpacked."""
    mask = np.ones((4, 4, 4), dtype=np.uint8)
    for given, expected in (
        (("Edema", "Edema", "Edema 2"), ["Edema", "Edema_2", "Edema_2_2"]),
        (("Metastasis 2", "Metastasis", "metastasis"), ["Metastasis_2", "Metastasis", "metastasis_3"]),
        (("x" * 90, "x" * 95, "腫瘍", "脳室"), ["x" * 80, f"{'x' * 80}_2", "mask", "mask_2"]),
    ):
        masks = [(name, "custom", "#33cc77", mask) for name in given]
        for fmt, ending in (("nifti", ".nii.gz"), ("nrrd", ".seg.nrrd")):
            files = export_masks(masks, GRID, None, [], fmt, False)
            assert [name for name, _ in files] == [f"{name}{ending}" for name in expected]


# ------------------------------------------------------------------------- weightings of diffusion images


def _table(rows: Sequence[Sequence[float]]) -> bytes:
    return "\n".join(" ".join(str(value) for value in row) for row in rows).encode()


@pytest.mark.parametrize(
    ("weights", "directions", "expected"),
    [
        (3, 5, "The file with the diffusion weightings lists 3 values for 5 volumes. They were not used."),
        (7, None, "The file with the diffusion weightings lists 7 values for 5 volumes. They were not used."),
        (None, 4, "The file with the diffusion directions lists 4 values for 5 volumes. They were not used."),
        (
            5,
            4,
            "The file with the diffusion directions lists 4 values for 5 volumes. They were not used. "
            "Neither were the weightings.",
        ),
        (5, 5, None),
        (None, None, None),
    ],
)
def test_a_table_of_weightings_that_does_not_fit_is_not_dropped_without_a_word(
    tmp_path: Path, weights: int | None, directions: int | None, expected: str | None
) -> None:
    picture = np.random.default_rng(0).integers(0, 900, (*SHAPE, 5), dtype=np.int16)
    nib.save(nib.Nifti1Image(picture, GRID), tmp_path / "scan.nii.gz")
    if weights is not None:
        (tmp_path / "scan.bval").write_bytes(_table([[0] + [1000] * (weights - 1)]))
    if directions is not None:
        (tmp_path / "scan.bvec").write_bytes(_table([[1] * directions, [0] * directions, [0] * directions]))
    found = ingest(sorted(tmp_path.glob("scan.*")), tmp_path / "work")
    [volume] = found.volumes
    told = [item.message for item in volume.warnings if item.code == "diffusion_table_mismatch"]
    assert told == ([expected] if expected else [])
    assert ("b_values" in volume.metadata) is (weights == directions == 5)
    # The list of the files that were not imported says it as well
    assert bool(found.rejected) is (expected is not None)


def test_the_only_tables_of_a_folder_are_no_reason_to_warn(tmp_path: Path) -> None:
    """They need not belong to the image that lies there as well."""
    picture = np.random.default_rng(0).integers(0, 900, (*SHAPE, 5), dtype=np.int16)
    nib.save(nib.Nifti1Image(picture, GRID), tmp_path / "scan.nii.gz")
    (tmp_path / "bvals").write_bytes(_table([[0, 1000, 1000]]))
    found = ingest([tmp_path / "scan.nii.gz", tmp_path / "bvals"], tmp_path / "work")
    [volume] = found.volumes
    assert "diffusion_table_mismatch" not in codes(volume.warnings)
    assert [name for name, _ in found.rejected] == ["bvals"]


def test_a_volume_without_a_stated_weighting_is_not_called_unweighted(tmp_path: Path) -> None:
    """A scanner can put the average of all directions behind them, and say nothing about its weighting."""
    one, files = Series(tmp_path), []
    for number, header in enumerate(({"DiffusionBValue": 0.0}, {"DiffusionBValue": 1000.0}, {})):
        part = Series(
            tmp_path / "in",
            scene=lambda points, number=number: 100.0 * (number + 1) + points[..., 0] % 7,
            series_uid=one.series_uid,
            study_uid=one.study_uid,
            frame_uid=one.frame_uid,
            prefix=f"v{number}_",
            number_from=1 + 100 * number,
            header={"AcquisitionTime": f"12000{number}", **header},
            rows=40,
            columns=40,
        )
        files += part.write()
    volume = only(ingest(files, tmp_path / "work"))
    frames = [int(volume.data[..., number].min()) for number in range(3)]
    assert dict(zip(frames, volume.metadata["b_values"], strict=True)) == {100: 0.0, 200: 1000.0, 300: None}


# --------------------------------------------------------------------------- descriptions beside images


@pytest.mark.parametrize(
    ("more", "told"),
    [
        ("", None),
        (
            ', "More": [',
            "It could not be read, so what it says about the image of the same name was not used.",
        ),
        (f', "More": "{"x" * 2_000_000}"', "Not medical images or surface models: text files, documents, "),
    ],
    ids=["good", "broken", "huge"],
)
def test_a_description_that_was_not_used_is_named(tmp_path: Path, more: str, told: str | None) -> None:
    picture = np.random.default_rng(0).integers(0, 900, SHAPE, dtype=np.int16)
    nib.save(nib.Nifti1Image(picture, GRID), tmp_path / "scan.nii.gz")
    (tmp_path / "scan.json").write_text(
        '{"Modality": "MR", "EchoTime": 0.09, "RepetitionTime": 5, "FlipAngle": 90' + more + "}"
    )
    found = ingest([tmp_path / "scan.nii.gz", tmp_path / "scan.json"], tmp_path / "work")
    [volume] = found.volumes
    assert (volume.metadata.get("echo_time_ms") == 90) is (told is None)
    if told is None:
        assert not found.rejected
    else:
        [(name, reason)] = found.rejected
        assert name == "scan.json" and reason.startswith(told)


# ------------------------------------------------------------------------- where an NRRD file puts an image


@pytest.mark.parametrize("kind", ["image", "mask"])
@pytest.mark.parametrize("origin", ["(-20,-30,-10)", "(nan,6,7)", None])
def test_a_position_that_an_nrrd_file_does_not_give_is_not_passed_over(
    tmp_path: Path, origin: str | None, kind: str
) -> None:
    picture = np.random.default_rng(0).integers(0, 900, SHAPE, dtype=np.int16)
    if kind == "mask":
        picture = (picture > 800).astype(np.int16)
    header = ["NRRD0004", "type: short", "dimension: 3", "space: RAS", "encoding: raw", "endian: little"]
    header += ["sizes: " + " ".join(map(str, SHAPE)), "space directions: (2,0,0) (0,2,0) (0,0,2)"]
    header += [f"space origin: {origin}"] if origin else []
    path = tmp_path / "scan.nrrd"
    path.write_bytes("\n".join([*header, "", ""]).encode() + picture.tobytes(order="F"))
    found = ingest([path], tmp_path / "work", kind=kind)
    volume = found.masks[0].volume if kind == "mask" else only(found)
    assert volume is not None
    told = [item.message for item in volume.warnings if item.code == "no_position"]
    if origin == "(-20,-30,-10)":
        assert not told and volume.affine[:3, 3].tolist() == [-20, -30, -10]
    else:
        assert len(told) == 1 and "does not say where the image lies" in told[0]
        assert volume.affine[:3, 3].tolist() == [0, 0, 0]
    assert "no_orientation" not in codes(volume.warnings)


# ------------------------------------------------------------------------ surfaces nobody knows enough about


@pytest.mark.parametrize("fmt", ["stl", "ply", "obj", "glb"])
@pytest.mark.parametrize(
    ("source", "told"),
    [
        ("unknown", "It is not known how this surface was made. It may be estimated."),
        (
            "automated+unknown",
            "The file joins several surfaces and does not say how all of them were made. "
            "Some may be estimated.",
        ),
        ("automated+manual", None),
        ("automated", None),
    ],
)
def test_a_surface_of_unknown_origin_says_so_when_it_comes_back(
    tmp_path: Path, fmt: str, source: str, told: str | None
) -> None:
    corners = np.array([[0, 0, 0], [20, 0, 0], [0, 20, 0], [0, 0, 20]], dtype=np.float32)
    faces = np.array([[0, 2, 1], [0, 1, 3], [0, 3, 2], [1, 2, 3]], dtype=np.uint32)
    item = ("Tumor", MeshGeometry(corners, faces), "#33cc77", {"KIND": "original", "SOURCE": source})
    for name, content in export_mesh([item], fmt, "RAS"):
        (tmp_path / name).write_bytes(content)
    files = [path for path in tmp_path.iterdir() if path.suffix != ".mtl"]
    [mesh] = ingest(files, tmp_path / "work").meshes
    assert mesh.name == "Tumor"
    told_here = [item.message for item in mesh.warnings if item.code == "sources_unknown"]
    assert told_here == ([told] if told else [])


# -------------------------------------------------------------- series without their first or last images


def _cut(start: int = 0, end: int = 0, **header: object) -> Callable[[int, Dataset], Dataset | None]:
    """Leaves out images at the beginning and at the end of a series of 33, and adds to the header."""

    def change(index: int, image: Dataset) -> Dataset | None:
        for key, value in header.items():
            setattr(image, key, value)
        return image if start <= index < 33 - end else None

    return change


def _ends(result: IngestResult) -> list[list[tuple[str, str]]]:
    """The notes about missing ends, for every volume."""
    wanted = ("fewer_images", "late_first_image")
    return [
        [(n.severity, n.message) for n in volume.warnings if n.code in wanted] for volume in result.volumes
    ]


def _fewer(stated: int, arrived: int) -> list[tuple[str, str]]:
    text = f"The header speaks of {stated} images, {arrived} arrived. The series may be incomplete at its "
    return [("warning", text + "beginning or end.")]


LATE = [("info", "The first image has the number 11. Check that the series begins where it should.")]


@pytest.mark.parametrize(
    ("cut", "told"),
    [
        (_cut(ImagesInAcquisition=33), []),
        (_cut(10, ImagesInAcquisition=33), _fewer(33, 23)),
        (_cut(0, 10, ImagesInAcquisition=33), _fewer(33, 23)),
        (_cut(10), LATE),
        (_cut(0, 10), []),  # nothing tells it
        (_cut(10, ImagesInAcquisition=23), []),  # numbered from 11 on, and complete
        (_cut(10, ImageType=["DERIVED", "PRIMARY", "M"], ImagesInAcquisition=66), []),
    ],
)
def test_a_series_without_its_first_or_last_images_says_so(
    tmp_path: Path, cut: Callable[[int, Dataset], Dataset | None], told: list[tuple[str, str]]
) -> None:
    series = Series(tmp_path / "in", header={"AcquisitionNumber": 1, "AcquisitionTime": "120000"})
    found = ingest(series.write(cut), tmp_path / "work")
    assert _ends(found) == [told]
    assert "missing_slices" not in codes(only(found).warnings)  # there is no gap


def _more(series: Series, number: int = 1, **header: object) -> Series:
    """Another series of the same examination."""
    parts = {"study_uid": series.study_uid, "frame_uid": series.frame_uid, "number_from": number}
    return Series(
        series.folder, prefix=f"s{len(header)}{number}_", header=dict(series.header, **header), **parts
    )


@pytest.mark.parametrize(
    "case", ["two echoes", "echoes apart", "weightings", "reconstructions", "counted on", "one file"]
)
def test_an_ordinary_series_has_no_note_about_missing_images(tmp_path: Path, case: str) -> None:
    common = {"AcquisitionNumber": 1, "AcquisitionTime": "120000", "ImagesInAcquisition": 66}
    one = Series(tmp_path / "in", header={**common, "EchoTime": 20})
    if case == "two echoes":
        two = _more(one, 34, EchoTime=90)
        two.series_uid = one.series_uid
    elif case == "echoes apart":
        two = _more(one, 34, EchoTime=90)
    elif case == "weightings":
        one.header["DiffusionBValue"] = 0.0
        two = _more(one, 34, DiffusionBValue=1000.0)
        two.series_uid = one.series_uid
    elif case == "reconstructions":
        one = Series(one.folder, modality="CT", intercept=-1024, dtype="uint16", header=dict(common))
        one.header |= {"ConvolutionKernel": "H30", "ImagesInAcquisition": 33}
        two = _more(one, ConvolutionKernel="H60")
        two.modality, two.intercept, two.dtype = "CT", -1024, "uint16"
    elif case == "counted on":  # one after the other through the whole examination
        del one.header["ImagesInAcquisition"]
        two = _more(one, 34, AcquisitionNumber=2, AcquisitionTime="121000")
    else:
        one.header["ImagesInAcquisition"] = 99
        found = ingest([enhanced(one, tmp_path / "all.dcm")], tmp_path / "work")
        assert _ends(found) == [[]]
        return
    found = ingest([*one.write(), *two.write()], tmp_path / "work")
    assert found.volumes and not any(_ends(found))


def test_an_image_that_is_missing_in_between_is_not_looked_for_at_the_ends(tmp_path: Path) -> None:
    header = {"AcquisitionNumber": 1, "ImagesInAcquisition": 33}
    files = Series(tmp_path / "in", header=header).write(lambda index, image: None if index == 9 else image)
    found = ingest(files, tmp_path / "work")
    assert _ends(found) == [[]] and "missing_slices" in codes(only(found).warnings)


def test_a_cut_series_beside_a_complete_one_is_the_one_that_says_so(tmp_path: Path) -> None:
    """Most scanners number the acquisitions of every series from one."""
    common = {"AcquisitionNumber": 1, "ImagesInAcquisition": 33}
    one = Series(tmp_path / "in", header={**common, "AcquisitionTime": "120000"})
    two = _more(one, AcquisitionTime="121000")
    found = ingest([*one.write(), *two.write(_cut(0, 10))], tmp_path / "work")
    told = {volume.dims[2]: notes for volume, notes in zip(found.volumes, _ends(found), strict=True)}
    assert told == {33: [], 23: _fewer(33, 23)}


# ----------------------------------------------------------------------- images larger than the server takes

LARGE = (256, 256, 400)  # 52,428,800 bytes with two for each voxel


def _large(folder: Path, form: str) -> list[Path]:
    """An image that is almost empty, so that its file is small."""
    folder.mkdir()
    header = nib.Nifti1Header()
    header.set_data_shape(LARGE)
    header.set_data_dtype(np.int16)
    header.set_sform(np.diag([1.0, 1, 1, 1]), code=1)
    some = np.arange(-400, 400, dtype="<i2").tobytes()
    voxels = gzip.compress(some + bytes((1 << 20) - len(some))) + gzip.compress(bytes(1 << 20)) * 49
    if form == "pair":
        header["magic"], header["vox_offset"] = b"ni1", 0
        (folder / "scan.hdr").write_bytes(header.binaryblock)
        (folder / "scan.img.gz").write_bytes(voxels)
    elif form == "nifti":
        header["vox_offset"] = 352
        (folder / "scan.nii.gz").write_bytes(gzip.compress(header.binaryblock + bytes(4)) + voxels)
    else:
        lines = ["NRRD0004", "type: short", "dimension: 3", "space: RAS", "encoding: gzip", "endian: little"]
        lines += [f"sizes: {' '.join(map(str, LARGE))}", "space directions: (1,0,0) (0,1,0) (0,0,1)"]
        lines += ["space origin: (0,0,0)"] + (["data file: scan.raw.gz"] if form == "detached" else [])
        text = "\n".join([*lines, "", ""]).encode()
        (folder / "scan.nrrd").write_bytes(text if form == "detached" else text + voxels)
        if form == "detached":
            (folder / "scan.raw.gz").write_bytes(voxels)
    return sorted(folder.iterdir())


@pytest.mark.parametrize("form", ["nifti", "pair", "nrrd", "detached"])
def test_an_image_above_the_limit_is_refused_before_it_is_unpacked(tmp_path: Path, form: str) -> None:
    """A file of 100 kB can announce gigabytes, and hold them."""
    files = _large(tmp_path / "in", form)
    tracemalloc.start()
    try:
        found = ingest(files, tmp_path / "work", max_volume_mb=49)
        peak = tracemalloc.get_traced_memory()[1]
    finally:
        tracemalloc.stop()
    assert not found.volumes and peak < 5_000_000
    assert found.rejected[0][1] == (
        "The image needs 50 MB of memory; this server accepts up to 49 MB. Crop or downsample it."
    )
    assert only(ingest(files, tmp_path / "again", max_volume_mb=50)).dims == LARGE


@pytest.mark.parametrize("name", ["scan.nii.gz", "scan.nrrd"])
def test_the_limit_is_for_the_image_in_memory_not_for_its_file(tmp_path: Path, name: str) -> None:
    """Numbers of eight bytes take half of that, or less, once they have been read."""
    picture = np.random.default_rng(0).normal(0, 100, (128, 128, 100))  # 12.5 MB in the file, then 6.25 MB
    if name.endswith("nrrd"):
        nrrd.write(str(tmp_path / name), picture, {"space": "RAS", "space directions": np.eye(3)})
    else:
        nib.save(nib.Nifti1Image(picture, np.eye(4)), tmp_path / name)
    assert only(ingest([tmp_path / name], tmp_path / "work", max_volume_mb=7)).data.dtype == np.float32
    found = ingest([tmp_path / name], tmp_path / "again", max_volume_mb=6)
    assert found.volumes == [] and found.rejected[0][1].startswith("The image needs 7 MB of memory")


# ------------------------------------------------------------------------------- volumes of one series


@pytest.mark.parametrize(
    ("title", "names"),
    [
        ("Head", ["Head (phase, echo time 5 ms)", "Head (phase, echo time 10 ms)"]),
        ("Head phase", ["Head phase (echo time 5 ms)", "Head phase (echo time 10 ms)"]),
    ],
)
def test_phase_images_of_two_echoes_have_different_names(
    tmp_path: Path, title: str, names: list[str]
) -> None:
    header = {"SeriesDescription": title, "ImageType": ["ORIGINAL", "PRIMARY", "P", "ND"]}
    one = Series(tmp_path / "in", header={**header, "EchoTime": 5})
    two = _more(one, 34, EchoTime=10)
    two.series_uid = one.series_uid
    found = ingest([*one.write(), *two.write()], tmp_path / "work")
    assert [volume.description for volume in found.volumes] == names


def _without_a_description(
    folder: Path, images: int, *, slices: int = 9, announced: int = 0, place: list[float] | None = None
) -> list[Path]:
    """Files with several images each and, as in older ones, a single position for all of them."""

    def more(_: int, dataset: pydicom.Dataset) -> pydicom.Dataset:
        first = np.frombuffer(dataset.PixelData, dtype="<i2")
        dataset.PixelData = b"".join((first + 100 * n).astype("<i2").tobytes() for n in range(images))
        dataset.NumberOfFrames = announced or images
        if place is not None:
            dataset.ImagePositionPatient = place
        return dataset

    return Series(folder, offsets=[3.0 * n for n in range(slices)]).write(more)


@pytest.mark.parametrize("images", [2, 3])
def test_files_with_several_images_of_one_slice_are_read(tmp_path: Path, images: int) -> None:
    volume = only(ingest(_without_a_description(tmp_path / "in", images), tmp_path / "work"))
    assert volume.data.shape == (48, 64, 9, images) and volume.data.min() == 0
    assert all(np.array_equal(volume.data[..., n], volume.data[..., 0] + 100 * n) for n in range(images))
    assert "unexplained_images" in codes(volume.warnings) and "frame_spacing_s" not in volume.metadata


@pytest.mark.parametrize(
    ("case", "reason"),
    [
        (
            {"images": 33, "slices": 1},
            "The file holds several images but does not say where each of them lies.",
        ),
        (
            {"images": 5, "place": [0.0, 0.0, 0.0]},
            "The file holds several images but does not say where each of them lies.",
        ),
        ({"images": 1, "announced": 500}, "The file is incomplete: it ends before the last pixel."),
    ],
    ids=["a volume in one file", "volumes over time", "announced only"],
)
def test_several_images_with_one_position_are_not_taken_for_a_volume(
    tmp_path: Path, case: dict[str, Any], reason: str
) -> None:
    found = ingest(_without_a_description(tmp_path / "in", **case), tmp_path / "work")
    assert found.volumes == [] and {why for _, why in found.rejected} == {reason}


@pytest.mark.parametrize(
    ("far", "words"),
    [
        ([200.0], "1 slice of the same series lies"),
        ([200.0, 203.0, 206.0], "3 slices of the same series lie"),
    ],
)
def test_slices_that_were_left_out_are_named_at_the_volume_that_stays(
    tmp_path: Path, far: list[float], words: str
) -> None:
    near = [3.0 * n for n in range(9)]
    found = ingest(Series(tmp_path / "in", offsets=[*near, *far]).write(), tmp_path / "work")
    [volume] = found.volumes
    assert volume.dims == (48, 64, 9)
    assert [why for _, why in found.rejected] == ["Fewer than 4 parallel slices do not form a volume."]
    [note] = [warning for warning in volume.warnings if warning.code == "slices_left_out"]
    assert note.message.startswith(words) and note.severity == "info"
    whole = only(ingest(Series(tmp_path / "whole", offsets=near).write(), tmp_path / "again"))
    assert "slices_left_out" not in codes(whole.warnings)
