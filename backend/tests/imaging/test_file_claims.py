"""Files that do not say what they seem to say, and what an import or export keeps of their origin."""

from __future__ import annotations

import gzip
import json
import shutil
import struct
import tracemalloc
import zipfile
from collections.abc import Callable, Sequence
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any

import highdicom as hd
import nibabel as nib
import nrrd
import numpy as np
import pydicom
import pytest
import SimpleITK as sitk
import trimesh
from dicom_factory import Series, enhanced, ramp
from imaging_helpers import ball, codes, errors, ingest, only
from pydicom.dataset import Dataset
from pydicom.encaps import encapsulate, get_frame
from pydicom.sr.codedict import codes as dicom_codes
from pydicom.uid import (
    ExplicitVRLittleEndian,
    JPEG2000Lossless,
    JPEGLSLossless,
    RLELossless,
    generate_uid,
)

from neuroptra.imaging import archive, dicom_headers, dicom_read, dicom_seg, naming, nrrdfile, registration
from neuroptra.imaging import ingest as ingest_module
from neuroptra.imaging.classify import agent_given
from neuroptra.imaging.masks import display_name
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
from neuroptra.segmentation.catalogue import structure_from_name
from neuroptra.segmentation.exporters import export_masks

UNDECODABLE = "The image compression could not be decoded; the file is damaged or uses a rare variant."
INCOMPLETE = "The file is incomplete: it ends before the last pixel."
OTHER_SIZE = (
    "The compressed image has another size than its header announces. Export it again without compression."
)
UNKNOWN_SIZE = (
    "The file does not say how large its voxels are, so nothing can be measured in it. Export it again with "
    "the voxel size."
)

# ------------------------------------------------------------ the decoder for DICOM segmentations


def _label_map(files: Sequence[Path], path: Path, syntax: str, kind: str = "LABELMAP") -> np.ndarray:
    """A compressed label map with two structures on the slices of a series, and its labels [i, j, k]."""
    images = sorted((pydicom.dcmread(file) for file in files), key=lambda image: image.InstanceNumber)
    labels = np.zeros((len(images), images[0].Rows, images[0].Columns), dtype=np.uint8)
    labels[1:5, 4:12, 3:9], labels[2:4, 20:26, 15:24] = 1, 2
    hd.seg.Segmentation(
        images,
        labels,
        kind,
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


@pytest.mark.parametrize(
    ("stated", "sizes"),
    [(80, [30, 50, 40]), (80, [50, 70]), (80, [50, 80]), (320, [64]), (60, [30])],
    ids=["three reconstructions", "two reconstructions", "one of them", "thick slices", "one echo of two"],
)
def test_the_number_of_other_images_is_not_taken_for_that_of_a_series(
    tmp_path: Path, stated: int, sizes: list[int]
) -> None:
    """The header of thick slices can tell how many thin ones were calculated from the same data."""
    first, files = Series(tmp_path / "in"), []
    for number, size in enumerate(sizes):
        series = Series(first.folder, ramp, rows=16, columns=12, offsets=np.linspace(0, 150, size))
        series.study_uid, series.frame_uid, series.prefix = first.study_uid, first.frame_uid, f"s{number}_"
        series.header = {"AcquisitionNumber": 1, "ImagesInAcquisition": stated}
        files += series.write(lambda _, image, n=number: _at(image, f"1200{10 * n:02d}"))  # type: ignore[misc]
    found = ingest(files, tmp_path / "work")
    assert sorted(volume.dims[2] for volume in found.volumes) == sorted(sizes) and not any(_ends(found))


def _at(image: Dataset, time: str) -> Dataset:
    image.AcquisitionTime = time
    return image


@pytest.mark.parametrize("cut", [_cut(0, 10), _cut(10)], ids=["at the end", "at the beginning"])
def test_a_reformat_does_not_hide_that_its_series_was_cut(
    tmp_path: Path, cut: Callable[[int, Dataset], Dataset | None]
) -> None:
    """It repeats the number of its source and is complete by itself."""
    common = {"AcquisitionNumber": 1, "ImagesInAcquisition": 33}
    one = Series(tmp_path / "in", header={**common, "AcquisitionTime": "120000"})
    two = _more(one, AcquisitionTime="121000", ImageType=["DERIVED", "SECONDARY", "REFORMATTED"])
    two.offsets = np.arange(-40, 41, 4.0)
    found = ingest([*one.write(cut), *two.write()], tmp_path / "work")
    told = {volume.dims[2]: notes for volume, notes in zip(found.volumes, _ends(found), strict=True)}
    assert told == {23: _fewer(33, 23), 21: []}


@pytest.mark.parametrize("case", ["a scout", "the rest was left out", "reconstructions at other times"])
def test_what_else_the_upload_holds_explains_the_numbers_of_a_series(tmp_path: Path, case: str) -> None:
    common = {"AcquisitionNumber": 1, "AcquisitionTime": "120000"}
    one = Series(tmp_path / "in", header=dict(common))
    if case == "a scout":
        one.number_from = 34
        two = _more(one, ImageType=["ORIGINAL", "PRIMARY", "LOCALIZER"], AcquisitionTime="115500")
        files = [*one.write(), *two.write()]
    elif case == "the rest was left out":
        one.header["ImagesInAcquisition"] = 66
        two = _more(one, ImageType=["ORIGINAL", "PRIMARY", "LOCALIZER"])
        files = [*one.write(), *two.write()]
    else:
        one.header["ImagesInAcquisition"] = 33
        two = _more(one, AcquisitionTime="120500")
        files = [*one.write(_cut(0, 20)), *two.write(_cut(13))]
    found = ingest(files, tmp_path / "work")
    assert len(found.volumes) == (2 if case == "reconstructions at other times" else 1)
    assert len(found.rejected) == 2 - len(found.volumes) and not any(_ends(found))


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


NOT_PLACED = "The file holds several images but does not say where each of them lies."


@pytest.mark.parametrize(
    ("images", "apart", "header"),
    [
        (5, 15.0, {"SpacingBetweenSlices": "3"}),
        (2, 6.0, {}),
        (
            10,
            30.0,
            {"FrameIncrementPointer": 0x00182005, "SliceLocationVector": [3.0 * n for n in range(10)]},
        ),
        (3, 3.0, {"FrameIncrementPointer": 0x00182005}),
        (3, 3.0, {"SliceThickness": None}),
    ],
    ids=["five slices each", "two slices each", "ten slices each", "the header says slices", "no thickness"],
)
def test_neighboring_slices_in_one_file_are_not_taken_for_images_of_one_slice(
    tmp_path: Path, images: int, apart: float, header: dict[str, Any]
) -> None:
    def more(_: int, dataset: Dataset) -> Dataset:
        dataset.PixelData *= images
        dataset.NumberOfFrames = images
        return dataset

    scan = Series(tmp_path / "in", offsets=[apart * n for n in range(6)], header=header)
    found = ingest(scan.write(more), tmp_path / "work")
    assert found.volumes == [] and {why for _, why in found.rejected} == {NOT_PLACED}


def test_slices_with_gaps_between_them_can_hold_several_images_each(tmp_path: Path) -> None:
    def more(_: int, dataset: Dataset) -> Dataset:
        first = np.frombuffer(dataset.PixelData, dtype="<i2")
        dataset.PixelData = b"".join((first + 100 * n).astype("<i2").tobytes() for n in range(4))
        dataset.NumberOfFrames = 4
        return dataset

    scan = Series(tmp_path / "in", offsets=[4.0 * n for n in range(6)])  # slices of 3 mm
    assert only(ingest(scan.write(more), tmp_path / "work")).data.shape == (48, 64, 6, 4)


@pytest.mark.parametrize("syntax", [None, RLELossless], ids=["plain", "compressed"])
def test_images_that_a_file_cannot_hold_cost_nothing(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, syntax: str | None
) -> None:
    """Otherwise every one of a thousand announced images was described before the first was looked for."""
    described: list[int] = []
    real = dicom_headers._frame
    monkeypatch.setattr(dicom_headers, "_frame", lambda file, index: described.append(1) or real(file, index))

    def announce(_: int, dataset: Dataset) -> Dataset:
        if syntax:
            dataset.compress(syntax)
        dataset.NumberOfFrames = 1000
        return dataset

    found = ingest(
        Series(tmp_path / "in", lambda points: points[..., 0] * 0).write(announce), tmp_path / "work"
    )
    assert found.volumes == [] and {why for _, why in found.rejected} == {INCOMPLETE}
    assert described == []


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


# ----------------------------------------------------- which of several images a mask was drawn on


def _stored(volume: Volume, **more: Any) -> GridReference:
    """A series of the case as the platform hands it over."""
    frame, unstated = volume.frame_of_reference_uid, volume.unstated
    return GridReference(
        volume.dims,
        volume.affine,
        frame,
        volume.series_uid,
        oriented=unstated != "how",
        positioned=unstated != "where",
        other_frames=tuple(volume.known_frames - {frame}),
        **more,
    )


def _cut_out(
    path: Path, center: Sequence[float], radius: float = 9, size: float = 1.5, pixels: int = 28
) -> Path:
    """A ball on a small grid of its own, as a program writes it that works with other voxels."""
    grid = np.diag([size, size, size, 1.0])
    grid[:3, 3] = np.array(center) - size * (pixels - 1) / 2
    nib.save(nib.Nifti1Image(ball((pixels,) * 3, grid, center, radius), grid), path)
    return path


def test_the_image_that_came_with_a_mask_goes_before_one_with_more_similar_voxels(tmp_path: Path) -> None:
    """The head lies elsewhere on the second day, and the mask was drawn there on a grid of its own."""
    days = [
        Series(tmp_path / f"day {number}", spacing=(size, size), center=np.array(center, float))
        for number, size, center in ((1, 2.0, (0, 0, 0)), (2, 2.1, (9, -7, 6)))
    ]
    mask = _cut_out(tmp_path / "Tumor.nii.gz", (-5, 10, 12))
    first, second = (only(ingest(day.write(), tmp_path / f"work {n}")) for n, day in enumerate(days))
    found = ingest([*days[1].write(), mask], tmp_path / "with its image", [_stored(first)])
    [item] = found.masks
    assert item.reference_index is None and item.upload_volume_index == 0
    [note] = [warning for warning in found.warnings if warning.code == "several_series_fit"]
    assert note.severity == "info" and "one that came with it" in note.message
    for files, known in (
        ([mask], [_stored(first), _stored(second)]),
        ([*days[0].write(), *days[1].write(), mask], []),
    ):
        found = ingest(files, tmp_path / f"{len(files)} files", known)
        assert found.masks == []
        [(name, reason)] = found.rejected
        assert name == "Tumor.nii.gz" and "several examinations show the place" in reason
        assert "choose the series" in reason
    [item] = ingest(
        [mask], tmp_path / "named", [_stored(first), _stored(second)], preferred_reference=1
    ).masks
    assert item.reference_index == 1


def _without_position(path: Path, data: np.ndarray, space: str = "left-posterior-superior") -> Path:
    """An NRRD file with the directions of its axes, but without the line that says where it lies."""
    header = {"space": space, "space directions": np.diag([-2.0, -2, 2]), "encoding": "gzip"}
    nrrd.write(str(path), data, header)
    assert b"space origin" not in path.read_bytes()[:500]
    return path


@pytest.mark.parametrize("form", ["nii.gz", "nrrd"], ids=["no orientation", "no position"])
def test_two_scans_with_the_same_made_up_coordinates_do_not_share_a_mask(tmp_path: Path, form: str) -> None:
    """A lesion drawn on the second one and exported here fits the first one just as well."""
    scans = []
    for number in range(2):
        path = tmp_path / f"scan {number}.{form}"
        if form == "nrrd":
            _without_position(path, np.random.default_rng(number).integers(0, 900, SHAPE, dtype=np.int16))
        else:
            _without_orientation(path)
        scans.append(path)
    known = [only(ingest([path], tmp_path / f"work {path.name}")) for path in scans]
    item = ("Tumor", "tumor", "#33cc77", LESION)
    [(name, content)] = export_masks([item], known[1].affine, known[1], [], "nifti", False)
    (tmp_path / name).write_bytes(content)
    found = ingest([tmp_path / name], tmp_path / "later", [_stored(scan) for scan in known])
    assert found.masks == []
    [(_, reason)] = found.rejected
    assert "nothing tells on which of them it was drawn" in reason and "choose the series" in reason
    references = [_stored(scan) for scan in known]
    [item] = ingest([tmp_path / name], tmp_path / "named", references, preferred_reference=1).masks
    assert item.reference_index == 1 and np.array_equal(item.mask.data, LESION)
    # Another image that a registration put onto the same grid is no other place
    copied = [_stored(known[1], copied=True), _stored(known[1])]
    [item] = ingest([tmp_path / name], tmp_path / "copy", copied).masks
    assert item.reference_index == 1
    # The image that came with it is taken
    [item] = ingest([scans[1], tmp_path / name], tmp_path / "together", references[:1]).masks
    assert item.upload_volume_index == 0


def test_a_mask_says_that_several_images_without_a_frame_fit_it(tmp_path: Path) -> None:
    """NIfTI files do not say whether two scans are of one examination."""
    grid = np.array([[2.0, 0, 0, -24], [0, 2, 0, -28], [0, 0, 2, -20], [0, 0, 0, 1]])
    scans = []
    for number in range(2):
        picture = np.random.default_rng(number).integers(0, 900, SHAPE, dtype=np.int16)
        nib.save(nib.Nifti1Image(picture, grid), tmp_path / f"scan {number}.nii.gz")
        scans.append(only(ingest([tmp_path / f"scan {number}.nii.gz"], tmp_path / f"work {number}")))
    nib.save(nib.Nifti1Image(LESION, grid), tmp_path / "tumor_mask.nii.gz")
    for known, told in ((scans, "the first of them"), (scans[:1], None)):
        found = ingest([tmp_path / "tumor_mask.nii.gz"], tmp_path / "work", [_stored(scan) for scan in known])
        assert found.masks[0].reference_index == 0
        notes = [warning.message for warning in found.warnings if warning.code == "several_series_fit"]
        assert [told in note for note in notes] == ([True] if told else [])


def test_images_on_one_grid_share_their_masks_with_the_reference_series(tmp_path: Path) -> None:
    """All fit the FLAIR as well, which came first. Every mask had a note of its own that named neither."""
    grid = np.array([[2.0, 0, 0, -24], [0, 2, 0, -28], [0, 0, 2, -20], [0, 0, 0, 1]])
    files = []
    for number, name in enumerate(("flair axial", "t1 contrast", "t2 axial")):
        picture = np.random.default_rng(number).integers(0, 900, SHAPE, dtype=np.int16)
        files.append(tmp_path / f"{name}.nii.gz")
        nib.save(nib.Nifti1Image(picture, grid), files[-1])
    names = ("tumor", "edema", "ventricles", "brain", "scalp", "skull")
    for name in names:
        files.append(tmp_path / f"{name}.nii.gz")
        nib.save(nib.Nifti1Image(LESION, grid), files[-1])

    def told(files: list[Path]) -> str:
        found = ingest(files, tmp_path / "work")
        assert [found.volumes[item.upload_volume_index].sequence for item in found.masks] == ["T1C"] * len(
            found.masks
        )
        [note] = [warning for warning in found.warnings if warning.code == "several_series_fit"]
        assert note.severity == "info"
        return note.message

    assert told(files) == (
        "Several images fit 6 masks ('Tumor', 'Peritumoral edema', 'Ventricles', 'Brain' and 2 more), and "
        "the files do not say on which of them they were drawn. They were put onto 't1 contrast', one that "
        "came with them. If that is not the right one, upload the masks again as segmentation masks and "
        "choose the series."
    )
    assert told(files[:4]).startswith(
        "Several images fit the mask 'Tumor', and the file does not say on which "
    )


# ------------------------------------------------------------ names that nothing was left of


def _bundle(path: Path) -> Path:
    lines = [np.array([[0, 0, 0], [1, 2, 3], [2, 4, 6]], dtype=np.float32)]
    nib.streamlines.save(nib.streamlines.Tractogram(lines, affine_to_rasmm=np.eye(4)), str(path))
    return path


def test_names_without_a_known_word_can_be_told_apart(tmp_path: Path) -> None:
    """Four bundles were called "left", and the report said nothing of it."""
    names = ("Kx1_left", "Kx2_left", "AF_left", "Kx3")
    files = [_bundle(tmp_path / f"{name}.trk") for name in names]
    for name in ("Miller", "Smith"):
        trimesh.creation.icosphere(1, 10).export(tmp_path / f"{name} tumor.stl")
        files.append(tmp_path / f"{name} tumor.stl")
    found = ingest(files, tmp_path / "work")
    assert [item.name for item in found.tractograms] == [
        "Imported tracts, left",
        "Imported tracts, left 2",
        "AF left",
        "Imported tracts",
    ]
    assert [item.name for item in found.meshes] == ["Tumor", "Tumor 2"]
    [note] = [warning for warning in found.warnings if warning.code == "names_shortened"]
    assert note.severity == "info" and note.message == (
        "Only words that NeurOptra knows were kept of the names of files and structures, because a name can "
        "identify a patient. These say little now: 'Tumor 2', 'Imported tracts, left', "
        "'Imported tracts, left 2', 'Imported tracts'. Compare them with your files and rename them."
    )
    for some, removed in (([files[2], files[4]], True), (files, False)):
        found = ingest(some, tmp_path / "again", deidentify=removed)
        assert "names_shortened" not in codes(found.warnings)


def test_the_note_on_shortened_names_holds_only_what_was_imported(tmp_path: Path) -> None:
    """It asked to rename masks that were refused."""
    label = np.zeros(SHAPE, dtype=np.uint8)
    label[5:9, 5:9, 5:9] = 1
    away = GRID.copy()
    away[:3, 3] += 500
    files = [tmp_path / "Kx1.nii.gz", tmp_path / "Kx2.nii.gz"]
    for path, grid in zip(files, (away, GRID), strict=True):
        nib.save(nib.Nifti1Image(label, grid), path)
    first, second = (
        GridReference(SHAPE, GRID, f"1.2.{n}", f"1.2.{n}.1", name=name) for n, name in ((3, "T1"), (4, "T2"))
    )
    found = ingest(files, tmp_path / "work", [first], kind="mask", preferred_reference=0)
    assert [item.mask.name for item in found.masks] == ["Imported mask"] and len(found.rejected) == 1
    [note] = [warning.message for warning in found.warnings if warning.code == "names_shortened"]
    assert "These say little now: 'Imported mask'. Compare" in note
    found = ingest(files[1:], tmp_path / "again", [first, second])  # images of two examinations fit
    assert not found.masks and len(found.rejected) == 1
    assert "names_shortened" not in codes(found.warnings)


def test_labels_of_several_files_can_be_told_apart(tmp_path: Path) -> None:
    labels = np.zeros(SHAPE, dtype=np.uint8)
    labels[4:8, 4:8, 4:8], labels[12:16, 12:16, 12:16] = 1, 2
    files = [tmp_path / f"first labels {number}.nii.gz" for number in range(2)]
    for path in files:
        nib.save(nib.Nifti1Image(labels, GRID), path)
    found = ingest(files, tmp_path / "work", kind="mask")
    assert [item.mask.name for item in found.masks] == ["Label 1", "Label 2", "Label 1 (2)", "Label 2 (2)"]


# ------------------------------------------------------------ a disc, and what was chosen beside it


def test_a_viewer_in_an_archive_does_not_own_what_was_chosen_beside_it(tmp_path: Path) -> None:
    """Notes of the user and reports of findings were called a part of the viewer program."""
    entries = {"VIEWER/start.exe": b"MZ\x90\0" + bytes(90), "VIEWER/lib.dll": b"MZ\x90\0" + bytes(60)}
    entries |= {"README.TXT": b"read me", "autorun.inf": b"[a]"}
    entries |= {f"REPORTS/{number}.pdf": b"%PDF-1.4\n" + bytes(50) for number in range(3)}
    disc = tmp_path / "disc.zip"
    with zipfile.ZipFile(disc, "w") as archive:
        for name, content in entries.items():
            archive.writestr(name, content)
    (tmp_path / "notes.txt").write_bytes(b"my notes")
    (tmp_path / "values.xyz").write_bytes(b"\1\2\3" * 50)
    scan = Series(tmp_path / "in").write()
    lines = ingest([*scan, disc, tmp_path / "notes.txt", tmp_path / "values.xyz"], tmp_path / "work").rejected
    viewer = "Not medical images: a viewer program and what belongs to it."
    nothing = "Not medical images or surface models: text files, documents, the index of a disc and the like."
    assert dict(lines) == {
        "values.xyz": "The file is not in a format NeurOptra reads.",
        "notes.txt": nothing,
        "4 other files": viewer,
        "3 other files": nothing,
    }


def test_a_mask_with_the_voxels_of_another_examination_than_the_chosen_series_says_so(tmp_path: Path) -> None:
    """A person decides, and both series are named. If the grid speaks for no other one, nothing is said."""
    scan = Series(tmp_path / "head", spacing=(2.0, 2.0))
    head = only(ingest(scan.write(), tmp_path / "a"))
    bold = only(ingest(Series(tmp_path / "bold", spacing=(3.0, 3.0)).write(), tmp_path / "b"))
    thick = Series(tmp_path / "thick", spacing=(3.0, 3.0), study_uid=scan.study_uid, frame_uid=scan.frame_uid)
    same_day = only(ingest(thick.write(), tmp_path / "c"))
    lesion = ball(bold.dims, bold.affine, (10, 5, 30), 9)
    lesion[10, 10] = 1  # in every slice, because a DICOM segmentation leaves out those without an outline
    nib.save(nib.Nifti1Image(lesion, bold.affine), tmp_path / "tumor.nii.gz")
    corner, box = bold.affine.copy(), lesion[20:34, 27:41, 20:32]  # some programs write only what is there
    corner[:3, 3] = (bold.affine @ [20, 27, 20, 1])[:3]
    nib.save(nib.Nifti1Image(box, corner), tmp_path / "cut out.nii.gz")
    masks = [("Tumor", "tumor", "#33cc77", lesion)]
    [(_, content)] = export_masks(masks, bold.affine, bold, bold.source_files, "dicom-seg", True)
    (tmp_path / "tumor.dcm").write_bytes(content)

    def notes(
        chosen: GridReference,
        *others: GridReference,
        files: Sequence[Path] = (),
        drawn: str = "tumor.nii.gz",
    ) -> list[str]:
        """What the import says about the choice, which has to be on the mask as well."""
        options = {"kind": "mask", "preferred_reference": 0}
        found = ingest([*files, tmp_path / drawn], tmp_path / "work", [chosen, *others], **options)
        [item] = found.masks
        said = [warning.message for warning in found.warnings if warning.code == "mask_grid"]
        assert item.reference_index == 0
        assert said == [note for note in item.mask.limitations if "the voxels of another one" in note]
        return said

    t1, other = _stored(head, name="T1"), _stored(bold, name="Functional MRI")
    [note] = notes(t1, other)
    assert "the series that was chosen for it (T1)" in note and "another one (Functional MRI)" in note
    assert notes(t1, other, drawn="tumor.dcm") == [note]  # a file that names the frame of the other one
    unframed = [GridReference(item.dims, item.affine, name=item.name) for item in (t1, other)]
    assert notes(*unframed) == [note]  # as with NIfTI files, which do not say how they belong together
    [note] = notes(t1, files=Series(tmp_path / "bold", spacing=(3.0, 3.0)).write())
    assert "another one (uploaded with it)" in note
    assert notes(t1, _stored(bold, name="T2", copied=True), other)[0].count("another one (Functional MRI)")
    assert notes(other, t1) == notes(t1) == []
    assert notes(t1, other, _stored(same_day, name="T2")) == []  # it may have been drawn on that one
    assert notes(t1, _stored(bold, name="Other or unknown", only_masks=True)) == []  # it came here before
    assert notes(t1, other, drawn="cut out.nii.gz") == [note.replace("uploaded with it", "Functional MRI")]
    assert notes(other, t1, drawn="cut out.nii.gz") == []
    # A scanner can use the same voxels on another day and begin a few slices higher or lower
    longer, shorter = bold.affine.copy(), bold.affine.copy()
    longer[2, 3] -= 5 * 3
    shorter[2, 3] += 22 * 3
    next_day = GridReference((48, 64, 45), longer, "1.2.3", name="CT")
    assert "another one (Functional MRI)" in notes(next_day, other)[0]  # exactly the grid of that one
    assert notes(next_day, other, drawn="cut out.nii.gz") == []  # it can be from both
    small = GridReference((48, 64, 11), shorter, "1.2.3", name="CT")
    assert notes(small, other, drawn="cut out.nii.gz") == []  # a program can have left some room around it
    # Of one examination, but the patient has moved in between, and a registration has corrected that
    here, moved = np.eye(4), np.eye(4)
    moved[0, 3] = 25
    first, second = (
        {name: _stored(scan, name=name, to_world=place) for name, place in (("T1", here), ("T2", at))}
        for scan, at in ((head, here), (same_day, moved))
    )
    assert notes(first["T1"], second["T1"]) == []
    assert "another one (T2)" in notes(first["T1"], second["T2"])[0]


@pytest.mark.parametrize("whole", [True, False], ids=["whole", "cut out"])
def test_a_mask_without_a_position_is_not_placed_by_one_that_was_made_up(tmp_path: Path, whole: bool) -> None:
    grid = np.array([[2.0, 0, 0, -95], [0, 2, 0, -125], [0, 0, 2, -70], [0, 0, 0, 1]])
    scan = GridReference((96, 112, 80), grid)
    lesion = ball(scan.dims, grid, (30, 20, 10), 10)[::-1, ::-1]  # LPS counts from the other side
    data = lesion if whole else lesion[20:50, 30:60, 20:60]
    mask = _without_position(tmp_path / "Tumor.nrrd", data)
    named = ingest([mask], tmp_path / "named", [scan], preferred_reference=0, kind="mask")
    assert named.masks == []
    assert "does not say where the mask lies" in named.rejected[0][1] and "guess" in named.rejected[0][1]
    [item] = ingest([mask], tmp_path / "work", [scan], kind="mask").masks
    assert item.reference_index is None and item.volume is not None
    assert any("does not say where the mask lies" in note for note in item.mask.limitations)
    # Only an image with exactly this grid can have the same voxels
    picture = np.random.default_rng(0).integers(0, 900, data.shape, dtype=np.int16)
    image = _without_position(tmp_path / "scan.nrrd", picture)
    [item] = ingest([image, mask], tmp_path / "with its image").masks
    assert item.upload_volume_index == 0 and np.count_nonzero(item.mask.data) == np.count_nonzero(data)
    assert any("voxel by voxel" in note for note in item.mask.limitations)


def test_a_deformed_copy_knows_no_more_about_its_place_than_the_series_it_lies_on(tmp_path: Path) -> None:
    fixed = only(ingest([_without_orientation(tmp_path / "t1.nii.gz")], tmp_path / "fixed"))
    moving = only(ingest([_without_orientation(tmp_path / "t2.nii.gz", (26, 26, 26))], tmp_path / "moving"))
    progress = ScaledProgress(type("Nobody", (), {"report": lambda *_: None})(), 0, 1)
    copy = registration._apply(fixed, moving, lambda points: points, progress)  # type: ignore[arg-type]
    assert copy.metadata["orientation_source"] == "none"
    assert [(item.code, item.severity) for item in copy.warnings] == [
        ("deformed", "warning"),
        ("no_orientation", "error"),
    ]


def test_an_examination_is_recognized_by_any_form_of_its_frame(tmp_path: Path) -> None:
    """One series was stored with its identity before the frame was always replaced, the other one later."""
    scan = Series(tmp_path / "in")
    volume = only(ingest(scan.write(), tmp_path / "work", deidentify=False))
    known = [GridReference(volume.dims, volume.affine, scan.frame_uid), _stored(volume)]
    nib.save(
        nib.Nifti1Image(ball(volume.dims, volume.affine, (10, 5, 30), 9), volume.affine),
        tmp_path / "tumor_mask.nii.gz",
    )
    found = ingest([tmp_path / "tumor_mask.nii.gz"], tmp_path / "later", known)
    assert found.rejected == [] and [item.reference_index for item in found.masks] == [0]
    old = only(ingest(scan.write(), tmp_path / "again", deidentify=False))
    old.frame_of_reference_uid = old.metadata.pop(ORIGINAL_FRAME)
    evidence = registration._Evidence(1, 1, 1, 1, 1, 1, None)
    verdict = registration._judge_result(evidence, np.eye(4), old, volume, np.zeros(3), "rigid")
    assert "Same examination" in {name for name, _, _ in verdict.checks}


# ------------------------------------------------------------------ what a label map means, and what is cut


@pytest.mark.parametrize("numbers", [range(1, 49), range(1, 46)], ids=["1 to 48", "1 to 45"])
def test_an_atlas_with_consecutive_numbers_is_not_named_by_another_table(
    tmp_path: Path, numbers: range
) -> None:
    labels = np.zeros((48, 24, 20), dtype=np.uint8)
    for number in numbers:
        labels[number % 48, 4:12, 4:12] = number
    nib.save(nib.Nifti1Image(labels, np.diag([2.0, 2, 2, 1])), tmp_path / "labels.nii.gz")
    found = ingest([tmp_path / "labels.nii.gz"], tmp_path / "work", kind="mask")
    assert {item.mask.name for item in found.masks} == {f"Label {number}" for number in numbers}
    assert "unnamed_labels" in codes(found.warnings)


def test_the_label_map_of_a_brain_keeps_its_names_without_a_hint_in_the_file_name(tmp_path: Path) -> None:
    labels = np.zeros((48, 24, 20), dtype=np.uint8)
    for place, number in enumerate((2, 3, 4, 10, 16, 28, 41, 42, 43, 60)):
        labels[4 * place + 1 : 4 * place + 4, 4:12, 4:12] = number
    nib.save(nib.Nifti1Image(labels, np.diag([2.0, 2, 2, 1])), tmp_path / "labels.nii.gz")
    found = ingest([tmp_path / "labels.nii.gz"], tmp_path / "work", kind="mask")
    names = [item.mask.name for item in found.masks]
    assert "Brainstem" in names and "Left lateral ventricle" in names and "Label 28" in names


def test_what_a_mask_loses_beyond_the_series_is_not_called_a_change_of_its_grid(tmp_path: Path) -> None:
    """The series shows the upper half of a ball that was drawn on a finer grid."""
    grid = np.diag([2.0, 2, 2, 1])
    grid[:3, 3] = (-59, -59, 1)
    scan = GridReference((60, 60, 20), grid)
    mask = _cut_out(tmp_path / "Tumor.nii.gz", (0, 0, 0), radius=18, size=1, pixels=48)
    found = ingest([mask], tmp_path / "work", [scan], preferred_reference=0)
    [item] = found.masks
    beyond, moved = item.mask.limitations
    assert beyond.startswith("It reaches beyond this series, and about 50") and "cut off" in beyond
    assert "the volume of the rest changed by" in moved
    assert abs(float(moved.split("changed by ")[1].split(" ")[0])) < 6  # and not the half of it
    assert {"mask_cut_off", "mask_resampled"} <= codes(found.warnings)
    inside = _cut_out(tmp_path / "Small.nii.gz", (0, 0, 20), radius=9, size=1)
    [item] = ingest([inside], tmp_path / "inside", [scan], preferred_reference=0).masks
    assert ["its volume changed by" in note for note in item.mask.limitations] == [True]


# ------------------------------------------------------- compressed images: too many of them, and cut ones


def _parts(dataset: Dataset) -> list[bytes]:
    return [
        get_frame(dataset.PixelData, n, number_of_frames=dataset.NumberOfFrames)
        for n in range(dataset.NumberOfFrames)
    ]


@pytest.mark.parametrize("at", [0, 3, 5], ids=["first", "in between", "last"])
@pytest.mark.parametrize("table", [True, False], ids=["with a table", "without one"])
@pytest.mark.parametrize("syntax", [RLELossless, JPEG2000Lossless, JPEGLSLossless])
def test_a_file_that_holds_more_images_than_it_says_is_refused(
    tmp_path: Path, syntax: str, table: bool, at: int
) -> None:
    """All images behind the one too many would be taken for those of their neighbors."""
    scan = Series(tmp_path / "in", scene=ramp, rows=32, columns=32, offsets=np.arange(0, 18, 3.0))
    files = scan.write()
    _label_map(files, tmp_path / "seg.dcm", syntax)
    volume = pydicom.dcmread(enhanced(scan, tmp_path / "volume.dcm"))
    volume.compress(syntax)
    volume.save_as(tmp_path / "volume.dcm")
    for name in ("seg.dcm", "volume.dcm"):
        dataset = pydicom.dcmread(tmp_path / name)
        parts = _parts(dataset)
        whole = ingest(
            [*files, tmp_path / name] if name == "seg.dcm" else [tmp_path / name], tmp_path / f"{name} whole"
        )
        assert whole.rejected == []
        parts.insert(min(at, len(parts)), parts[0])
        dataset.PixelData = encapsulate(parts, has_bot=table)
        dataset.save_as(tmp_path / name)
        found = ingest(
            [*files, tmp_path / name] if name == "seg.dcm" else [tmp_path / name], tmp_path / f"{name} more"
        )
        assert found.masks == [] and len(found.volumes) == (name == "seg.dcm")
        assert "more images than its header announces" in found.rejected[0][1]


@pytest.mark.parametrize("kind", ["LABELMAP", "BINARY", "FRACTIONAL", "enhanced"])
@pytest.mark.parametrize(("rows", "columns"), [(32, 32), (35, 33)], ids=["whole bytes", "within a byte"])
def test_uncompressed_pixels_for_more_images_than_the_header_says_are_refused(
    tmp_path: Path, kind: str, rows: int, columns: int
) -> None:
    """The header lost one image. All that come after it would be taken for those of their neighbors."""
    scan = Series(tmp_path / "in", scene=ramp, rows=rows, columns=columns, offsets=np.arange(0, 18, 3.0))
    files, path = scan.write(), tmp_path / "x.dcm"
    if kind == "enhanced":
        enhanced(scan, path)
        files = []
    else:
        _label_map(files, path, ExplicitVRLittleEndian, kind)
    dataset = pydicom.dcmread(path)
    whole, pixels = ingest([*files, path], tmp_path / "whole"), dataset.PixelData
    # What only fills the file up does no harm
    dataset.PixelData = pixels + bytes(rows * columns // 8 // 2 * 2 - 2)
    dataset.save_as(path)
    filled = ingest([*files, path], tmp_path / "filled")
    for found in (whole, filled):
        assert found.rejected == [] and len(found.masks or found.volumes) == (1 if kind == "enhanced" else 2)
    assert all(
        np.array_equal(a.mask.data, b.mask.data) for a, b in zip(whole.masks, filled.masks, strict=True)
    )
    dataset.PixelData = pixels
    dataset.PerFrameFunctionalGroupsSequence = dataset.PerFrameFunctionalGroupsSequence[1:]
    dataset.NumberOfFrames -= 1
    dataset.save_as(path)
    found = ingest([*files, path], tmp_path / "more")
    assert found.masks == [] and len(found.volumes) == (kind != "enhanced")
    [(name, reason)] = found.rejected
    assert name == "x.dcm" and "more images than its header announces" in reason


def test_an_image_in_several_parts_counts_once(tmp_path: Path) -> None:
    scan = Series(tmp_path / "in", scene=ramp, rows=32, columns=32, offsets=np.arange(0, 18, 3.0))

    def divided(_: int, image: Dataset) -> Dataset:
        image.compress(JPEG2000Lossless)
        image.PixelData = encapsulate(
            [get_frame(image.PixelData, 0, number_of_frames=1)], fragments_per_frame=3
        )
        return image

    assert errors(only(ingest(scan.write(divided), tmp_path / "work")), ramp).max() <= 1


@pytest.mark.parametrize("share", [0.6, 0.95])
def test_a_jpeg_image_that_ends_early_is_not_completed(tmp_path: Path, share: float) -> None:
    """Its decoder fills up what is missing, in a label map even with segments that nobody drew."""
    scan = Series(tmp_path / "in", scene=ramp, rows=32, columns=32, offsets=np.arange(0, 30, 3.0))

    def cut(index: int, image: Dataset) -> Dataset:
        image.compress(JPEGLSLossless)
        if index == 9:
            data = get_frame(image.PixelData, 0, number_of_frames=1)
            image.PixelData = encapsulate([data[: int(share * len(data)) // 2 * 2]])
        return image

    found = ingest(scan.write(cut), tmp_path / "scan")
    assert [volume.dims for volume in found.volumes] == [(32, 32, 9)]
    assert [reason for _, reason in found.rejected] == [INCOMPLETE]
    files = Series(tmp_path / "other", rows=32, columns=32, offsets=np.arange(0, 18, 3.0)).write()
    _label_map(files, tmp_path / "seg.dcm", JPEGLSLossless)
    dataset = pydicom.dcmread(tmp_path / "seg.dcm")
    parts = _parts(dataset)
    parts[2] = parts[2][: int(share * len(parts[2])) // 2 * 2]
    dataset.PixelData = encapsulate(parts)
    dataset.save_as(tmp_path / "seg.dcm")
    found = ingest([*files, tmp_path / "seg.dcm"], tmp_path / "mask")
    assert found.masks == [] and found.rejected == [("seg.dcm", INCOMPLETE)]


# ------------------------------------------------------------------------ parts of several volumes


Tags = Callable[[int], dict[str, Any]]  # what the header says of a volume, counted from 0


def _part_of_volumes(
    folder: Path,
    kept: Callable[[int], bool],
    tags: Tags,
    *,
    volumes: int = 2,
    slices: int = 20,
    apart: float = 3.0,
    shift: float = 0.0,
    **common: Any,
) -> list[Path]:
    """The images of several volumes in one series, without those that were not uploaded.

    Volume n is 100 * (n + 1) bright and lies ``shift`` mm above the one before. Images are numbered from one
    in the order of the volumes.
    """
    one, files = Series(folder), []
    for n in range(volumes):
        series = Series(
            folder,
            lambda points, n=n: np.where(points[..., 0] > 10, 0.0, 100.0 * (n + 1)),  # type: ignore[misc]
            rows=16,
            columns=12,
            offsets=[apart * k + shift * n for k in range(slices)],
            series_uid=one.series_uid,
            study_uid=one.study_uid,
            frame_uid=one.frame_uid,
            header=common | tags(n),
            prefix=f"v{n}_",
            number_from=n * slices + 1,
        )
        files += series.write(lambda _, image: image if kept(image.InstanceNumber) else None)
    return files


def _sources(volume: Volume) -> list[set[int]]:
    """From which volume of the series the slices of every frame come."""
    data = volume.data if volume.data.ndim == 4 else volume.data[..., None]
    return [set((data[..., t].max(axis=(0, 1)) // 100 - 1).tolist()) for t in range(data.shape[3])]


def _clock(n: int) -> dict[str, Any]:
    return {"AcquisitionDate": "20200101", "AcquisitionTime": f"1012{10 * n:02d}.000000"}


OF_A_VOLUME: dict[str, Tags] = {
    "temporal position": lambda n: {"TemporalPositionIdentifier": n + 1},
    "time": _clock,
    "acquisition": lambda n: {"AcquisitionNumber": n + 1},
    "trigger time": lambda n: {"TriggerTime": 5000.0 * n},
}


def _taken_at(
    files: Sequence[Path], seconds: Callable[[int, int], float], field: str, slices: int = 20
) -> None:
    """Gives every image a time of its own, by its volume and its slice."""
    for path in files:
        image = pydicom.dcmread(path)
        time = seconds(*divmod(image.InstanceNumber - 1, slices))
        if field == "TriggerTime":
            image.TriggerTime = 1000 * time
        else:
            image.AcquisitionDate = "20200101"
            image.AcquisitionTime = f"10{12 + int(time // 60)}{time % 60:09.6f}"
        image.save_as(path)


@pytest.mark.parametrize("told", OF_A_VOLUME)
def test_a_part_of_a_dynamic_series_does_not_mix_points_in_time(tmp_path: Path, told: str) -> None:
    """Of images 11 to 90, every position holds four: some lack the first time and some the last one."""
    files = _part_of_volumes(tmp_path / "in", lambda n: 11 <= n <= 90, OF_A_VOLUME[told], volumes=5)
    volume = only(ingest(files, tmp_path / "work"))
    assert _sources(volume) == [{1}, {2}, {3}] and volume.data.shape[2] == 20
    [text] = [warning.message for warning in volume.warnings if warning.code == "incomplete_frames"]
    assert text == "2 of 5 volumes of this series are incomplete and were left out."


def test_the_numbers_alone_tell_the_volumes_of_a_part_of_a_dynamic_series(tmp_path: Path) -> None:
    """Of images 11 to 110, some positions hold five and the others four. The first image of each was taken,
    which joined the end of the first volume with the beginning of the second one."""
    files = _part_of_volumes(tmp_path / "in", lambda n: 11 <= n <= 110, lambda _: {}, volumes=5, slices=24)
    volume = only(ingest(files, tmp_path / "work"))
    assert _sources(volume) == [{1}, {2}, {3}] and volume.data.shape[2] == 24
    [text] = [warning.message for warning in volume.warnings if warning.code == "incomplete_frames"]
    assert text == "2 of 5 volumes of this series are incomplete and were left out."


@pytest.mark.parametrize("told", [*OF_A_VOLUME, "a time of every image"])
def test_every_second_image_of_a_dynamic_series_does_not_mix_points_in_time_without_a_word(
    tmp_path: Path, told: str
) -> None:
    """Only the number of the point in time tells it. One of two echoes that was sent alone has the same
    numbers and times if every second slice is taken first, and nothing is missing there."""
    tags = OF_A_VOLUME.get(told, lambda _: {})
    files = _part_of_volumes(tmp_path / "in", lambda n: n % 2 == 1, tags, volumes=4, slices=19)
    if told not in OF_A_VOLUME:
        _taken_at(files, lambda n, place: 5 * n + 0.2 * place, "AcquisitionTime", slices=19)
    volume = only(ingest(files, tmp_path / "work"))
    if told == "temporal position":
        assert _sources(volume) == [{0}] and volume.data.shape[2] == 10
        assert "incomplete_frames" in codes(volume.warnings)
    else:
        assert _sources(volume) == [{0, 1}, {2, 3}] and volume.data.shape[2] == 19
        assert "incomplete_frames" not in codes(volume.warnings)
        [note] = [warning for warning in volume.warnings if warning.code == "uncertain_frames"]
        assert "each volume can hold images of two points in time" in note.message


ONE_OF_SEVERAL: dict[str, tuple[int, int, int]] = {  # kinds of images in turn, slices, packages
    "two": (2, 20, 2),
    "two, one package longer": (2, 21, 2),
    "ten": (10, 20, 2),
    "three": (3, 20, 3),
}


@pytest.mark.parametrize("timed", ["every image", "every volume", "its acquisition", "nothing"])
@pytest.mark.parametrize("kinds", ONE_OF_SEVERAL)
def test_one_of_several_kinds_of_images_that_was_sent_alone_loses_no_volume(
    tmp_path: Path, kinds: str, timed: str
) -> None:
    """Like one of two echoes that are numbered in turn. Every second or third slice is taken first."""
    step, slices, packages = ONE_OF_SEVERAL[kinds]
    order = [place for package in range(packages) for place in range(package, slices, packages)]
    files = _part_of_volumes(
        tmp_path / "in",
        lambda _: True,
        OF_A_VOLUME["acquisition"] if timed == "its acquisition" else lambda _: {},
        volumes=4,
        slices=slices,
    )
    for path in files:
        image = pydicom.dcmread(path)
        n, place = divmod(image.InstanceNumber - 1, slices)
        image.InstanceNumber = step * (n * slices + order.index(place)) + 2
        if timed in ("every image", "every volume"):
            image.AcquisitionDate = "20200101"
            image.AcquisitionTime = f"1012{3 * n + 0.1 * order.index(place) * (timed == 'every image'):09.6f}"
        image.save_as(path)
    volume = only(ingest(files, tmp_path / "work"))
    assert _sources(volume) == [{0}, {1}, {2}, {3}] and volume.data.shape[2] == slices
    assert not codes(volume.warnings) & {"incomplete_frames", "extra_images"}
    # These numbers are also those of every second image of a series. Only a time of each volume tells more
    unclear = kinds in ("two, one package longer", "three") and timed in ("every image", "nothing")
    assert ("uncertain_frames" in codes(volume.warnings)) == unclear


@pytest.mark.parametrize("field", ["AcquisitionTime", "TriggerTime"])
@pytest.mark.parametrize(
    ("taken", "numbered"),
    [
        ("one after the other", "by volumes"),
        ("one after the other", "by slices"),
        ("one after the other", "as they were taken"),
        ("every second first", "by volumes"),
        ("every second first", "by slices"),
        ("every second first", "from 31"),
        ("every second first", "as they were taken"),
    ],
)
def test_a_time_of_every_image_does_not_hide_that_points_in_time_are_mixed(
    tmp_path: Path, taken: str, numbered: str, field: str
) -> None:
    """Volume after volume begins every 5 s. The first half of the first one and the last half of the last
    one were not uploaded."""

    def turn(place: int) -> int:
        return place if taken == "one after the other" else place // 2 + 10 * (place % 2)

    def kept(number: int) -> bool:
        n, place = divmod(number - 1, 20)
        return 11 <= 20 * n + (turn(place) if numbered == "as they were taken" else place) + 1 <= 90

    files = _part_of_volumes(tmp_path / "in", kept, lambda _: {}, volumes=5)
    _taken_at(files, lambda n, place: 5 * n + 0.2 * turn(place), field)
    for path in files:
        image = pydicom.dcmread(path)
        n, place = divmod(image.InstanceNumber - 1, 20)
        if numbered == "by slices":
            image.InstanceNumber = 5 * place + n + 1
        elif numbered == "as they were taken":
            image.InstanceNumber = 20 * n + turn(place) + 1
        elif numbered == "from 31":
            image.InstanceNumber += 30
        image.save_as(path)
    volume = only(ingest(files, tmp_path / "work"))
    assert _sources(volume) == [{1}, {2}, {3}] and volume.data.shape[2] == 20
    [text] = [warning.message for warning in volume.warnings if warning.code == "incomplete_frames"]
    assert text == "2 of 5 volumes of this series are incomplete and were left out."


@pytest.mark.parametrize("timed", ["without a time", "without a pause"])
def test_a_part_of_a_series_says_so_where_no_time_tells_its_volumes_apart(tmp_path: Path, timed: str) -> None:
    files = _part_of_volumes(tmp_path / "in", lambda n: 11 <= n <= 90, lambda _: {}, volumes=5)
    if timed == "without a pause":
        _taken_at(files, lambda n, place: 0.2 * (20 * n + place), "AcquisitionTime")
    volume = only(ingest(files, tmp_path / "work"))
    [note] = [warning for warning in volume.warnings if warning.code == "uncertain_frames"]
    assert volume.data.shape[3] == 4 and note.severity == "warning"
    assert "each volume can hold images of two points in time" in note.message


@pytest.mark.parametrize("field", ["AcquisitionTime", "TriggerTime", "no time"])
@pytest.mark.parametrize("pause", [0.0, 5.0])
@pytest.mark.parametrize("first", [0, 1])
def test_a_part_of_a_series_in_two_packages_says_so_where_the_pauses_do_not_tell_its_volumes(
    tmp_path: Path, first: int, pause: float, field: str
) -> None:
    """Images 11 to 90 in the order in which they were taken, every second slice first. The scanner paused
    between the packages of a volume as long as between two volumes, or never."""

    def turn(place: int) -> int:
        return place // 2 + 10 * (place % 2 != first)

    def kept(number: int) -> bool:
        n, place = divmod(number - 1, 20)
        return 10 <= 20 * n + turn(place) < 90

    files = _part_of_volumes(tmp_path / "in", kept, lambda _: {}, volumes=5)
    if field != "no time":
        _taken_at(files, lambda n, k: (2 + 2 * pause) * n + 0.1 * turn(k) + pause * (turn(k) // 10), field)
    for path in files:
        image = pydicom.dcmread(path)
        n, place = divmod(image.InstanceNumber - 1, 20)
        image.InstanceNumber = 20 * n + turn(place) + 1
        image.save_as(path)
    volume = only(ingest(files, tmp_path / "work"))
    [note] = [warning for warning in volume.warnings if warning.code == "uncertain_frames"]
    assert _sources(volume) == [{0, 1}, {1, 2}, {2, 3}, {3, 4}] and note.severity == "warning"
    assert "each volume can hold images of two points in time" in note.message


def _turn(place: int, first: int = 0) -> int:
    """When a slice is taken, if every second one is taken first."""
    return place // 2 + 10 * (place % 2 != first)


@pytest.mark.parametrize(("begin", "first"), [(11, 0), (31, 1)])
def test_halves_of_two_volumes_in_packages_say_so_although_each_was_an_acquisition(
    tmp_path: Path, begin: int, first: int
) -> None:
    """20 images in the order in which they were taken, from the middle of one volume to that of the next."""

    def kept(number: int) -> bool:
        n, place = divmod(number - 1, 20)
        return begin <= 20 * n + _turn(place, first) + 1 < begin + 20

    files = _part_of_volumes(tmp_path / "in", kept, OF_A_VOLUME["acquisition"], volumes=5)
    _taken_at(files, lambda n, place: 2 * n + 0.1 * _turn(place, first), "AcquisitionTime")
    for path in files:
        image = pydicom.dcmread(path)
        n, place = divmod(image.InstanceNumber - 1, 20)
        image.InstanceNumber = 20 * n + _turn(place, first) + 1
        image.save_as(path)
    volume = only(ingest(files, tmp_path / "work"))
    [note] = [warning for warning in volume.warnings if warning.code == "uncertain_frames"]
    assert _sources(volume) == [{begin // 20, begin // 20 + 1}] and note.severity == "warning"


@pytest.mark.parametrize(
    ("echoes", "begin", "end", "told"),
    [
        ("the first", 11, 30, "acquisition"),
        ("the first", 11, 50, "nothing"),
        ("both", 11, 90, "time of every image"),
        ("both", 11, 90, "nothing"),
    ],
)
def test_a_part_of_echoes_that_are_numbered_in_turn_says_that_it_can_mix_points_in_time(
    tmp_path: Path, echoes: str, begin: int, end: int, told: str
) -> None:
    """Every second slice was taken first. Images ``begin`` to ``end`` of an echo were uploaded."""

    def kept(number: int) -> bool:
        n, place = divmod(number - 1, 20)
        return begin <= 20 * n + _turn(place) + 1 <= end

    one, files = None, []
    for echo in (1, 2) if echoes == "both" else (1,):
        tags = OF_A_VOLUME["acquisition"] if told == "acquisition" else lambda _: {}
        folder = tmp_path / f"in{echo}"
        part = _part_of_volumes(folder, kept, tags, volumes=5, EchoTime=15.0 * echo, RepetitionTime=2000.0)
        if told != "nothing":
            _taken_at(part, lambda n, place: 2 * n + 0.1 * _turn(place), "AcquisitionTime")
        for path in part:
            image = pydicom.dcmread(path)
            one = one or image
            n, place = divmod(image.InstanceNumber - 1, 20)
            image.InstanceNumber = 2 * (20 * n + _turn(place)) + echo
            for field in ("StudyInstanceUID", "SeriesInstanceUID", "FrameOfReferenceUID"):
                setattr(image, field, getattr(one, field))
            image.save_as(path)
        files += part
    volumes = ingest(files, tmp_path / "work").volumes
    assert len(volumes) == (2 if echoes == "both" else 1)
    for volume in volumes:
        assert all(len(found) == 2 for found in _sources(volume))
        [note] = [warning for warning in volume.warnings if warning.code == "uncertain_frames"]
        assert note.severity == "warning"


@pytest.mark.parametrize(("end", "whole", "of"), [(90, [{1}, {2}, {3}], 5), (75, [{1}, {2}], 4)])
def test_the_time_of_every_volume_tells_it_where_the_upper_half_was_taken_first(
    tmp_path: Path, end: int, whole: list[set[int]], of: int
) -> None:
    begin = {90: 11, 75: 16}[end]

    def number_of(n: int, place: int) -> int:
        return 20 * n + (place - 10 if place >= 10 else place + 10) + 1

    files = _part_of_volumes(
        tmp_path / "in",
        lambda number: begin <= number_of(*divmod(number - 1, 20)) <= end,
        lambda n: {"AcquisitionDate": "20200101", "AcquisitionTime": f"1012{5 * n:02d}.000000"},
        volumes=5,
    )
    for path in files:
        image = pydicom.dcmread(path)
        image.InstanceNumber = number_of(*divmod(image.InstanceNumber - 1, 20))
        image.save_as(path)
    volume = only(ingest(files, tmp_path / "work"))
    assert _sources(volume) == whole and volume.data.shape[2] == 20
    [text] = [warning.message for warning in volume.warnings if warning.code == "incomplete_frames"]
    assert text == f"2 of {of} volumes of this series are incomplete and were left out."


@pytest.mark.parametrize("told", [*OF_A_VOLUME, "the pauses between the volumes"])
def test_a_complete_series_is_not_called_uncertain_where_something_tells_its_volumes(
    tmp_path: Path, told: str
) -> None:
    """Its numbers look like those of the part above: they begin with 11, the odd slices first."""
    tags = OF_A_VOLUME.get(told, lambda _: {})
    files = _part_of_volumes(tmp_path / "in", lambda _: True, tags, volumes=4)
    if told not in OF_A_VOLUME:
        _taken_at(files, lambda n, k: 5 * n + 0.1 * (k // 2 + 10 * (k % 2 == 0)), "AcquisitionTime")
    for path in files:
        image = pydicom.dcmread(path)
        n, place = divmod(image.InstanceNumber - 1, 20)
        image.InstanceNumber = 11 + 20 * n + place // 2 + 10 * (place % 2 == 0)
        image.save_as(path)
    volume = only(ingest(files, tmp_path / "work"))
    assert _sources(volume) == [{0}, {1}, {2}, {3}]
    assert not codes(volume.warnings) & {"incomplete_frames", "extra_images", "uncertain_frames"}


@pytest.mark.parametrize("numbered", ["by volumes", "by slices"])
@pytest.mark.parametrize("first", [0, 1, 11, 101])
def test_a_complete_series_with_a_time_of_every_image_stays_together(
    tmp_path: Path, first: int, numbered: str
) -> None:
    """Its numbers can go on from another series, and say nothing about missing images then."""
    files = _part_of_volumes(tmp_path / "in", lambda _: True, lambda _: {}, volumes=4)
    _taken_at(files, lambda n, place: 5 * n + 0.2 * place, "AcquisitionTime")
    for path in files:
        image = pydicom.dcmread(path)
        n, place = divmod(image.InstanceNumber - 1, 20)
        image.InstanceNumber = first + (20 * n + place if numbered == "by volumes" else 4 * place + n)
        image.save_as(path)
    volume = only(ingest(files, tmp_path / "work"))
    assert _sources(volume) == [{0}, {1}, {2}, {3}] and volume.data.shape[2] == 20
    assert not codes(volume.warnings) & {"incomplete_frames", "uncertain_frames"}


@pytest.mark.parametrize("timed", ["without a time", "a time of every image"])
@pytest.mark.parametrize("numbered", ["by volumes", "by slices"])
def test_a_complete_series_in_two_slabs_loses_no_volume(tmp_path: Path, numbered: str, timed: str) -> None:
    """Between the slabs there is room for images, but their numbers run on from 101."""
    files = _part_of_volumes(tmp_path / "in", lambda _: True, lambda _: {}, volumes=3)
    if timed == "a time of every image":
        _taken_at(files, lambda n, place: 5 * n + 0.2 * place, "AcquisitionTime")
    for path in files:
        image = pydicom.dcmread(path)
        n, place = divmod(image.InstanceNumber - 1, 20)
        image.InstanceNumber = 101 + (20 * n + place if numbered == "by volumes" else 3 * place + n)
        if place >= 10:
            x, y, z = image.ImagePositionPatient
            image.ImagePositionPatient = [x, y, z + 60]
        image.save_as(path)
    result = ingest(files, tmp_path / "work")
    assert [_sources(volume) for volume in result.volumes] == 2 * [[{0}, {1}, {2}]] and not result.rejected
    for volume in result.volumes:
        assert not codes(volume.warnings) & {"incomplete_frames", "extra_images", "uncertain_frames"}


PACKAGES: dict[str, tuple[int, int, float, float]] = {  # volumes, slices, s for a package, s for a volume
    "short": (3, 14, 2.7, 3.4),
    "long": (4, 20, 30.0, 60.0),
}


@pytest.mark.parametrize("field", ["AcquisitionTime", "TriggerTime"])
@pytest.mark.parametrize("numbered", ["each from 1", "from 101", "from 2", "not at all"])
@pytest.mark.parametrize("packages", PACKAGES)
def test_a_complete_series_in_two_packages_stays_together(
    tmp_path: Path, packages: str, numbered: str, field: str
) -> None:
    """Every second slice is taken first, and the others after a pause. It can be longer than that between
    two volumes."""
    volumes, slices, package, every = PACKAGES[packages]
    files = _part_of_volumes(tmp_path / "in", lambda _: True, lambda _: {}, volumes=volumes, slices=slices)
    _taken_at(files, lambda n, k: every * n + package * (k % 2) + 0.1 * (k // 2), field, slices)
    for path in files:
        image = pydicom.dcmread(path)
        n, place = divmod(image.InstanceNumber - 1, slices)
        turn = place // 2 + slices // 2 * (place % 2)
        image.InstanceNumber = {
            "each from 1": place + 1,
            "from 101": 101 + n * slices + turn,
            "from 2": 2 + n * slices + turn,
            "not at all": None,
        }[numbered]
        image.save_as(path)
    volume = only(ingest(files, tmp_path / "work"))
    assert _sources(volume) == [{n} for n in range(volumes)] and volume.data.shape[2] == slices
    assert not codes(volume.warnings) & {"incomplete_frames", "extra_images", "uncertain_frames"}


def test_a_complete_diffusion_series_in_two_packages_loses_no_image(tmp_path: Path) -> None:
    weights = [0.0, 1000.0, 1000.0]
    files = _part_of_volumes(
        tmp_path / "in", lambda _: True, lambda n: {"DiffusionBValue": weights[n]}, volumes=3, slices=24
    )
    _taken_at(files, lambda n, k: 40 * n + 20 * (k % 2) + 0.1 * (k // 2), "AcquisitionTime", 24)
    for path in files:
        image = pydicom.dcmread(path)
        image.InstanceNumber = (image.InstanceNumber - 1) % 24 + 1
        image.save_as(path)
    volume = only(ingest(files, tmp_path / "work"))
    assert _sources(volume) == [{0}, {1}, {2}] and volume.metadata["b_values"] == weights
    assert not codes(volume.warnings) & {"incomplete_frames", "extra_images", "uncertain_frames"}


@pytest.mark.parametrize("first", [1, 101, 104])
def test_a_pause_between_the_halves_of_every_volume_does_not_take_a_complete_series_apart(
    tmp_path: Path, first: int
) -> None:
    """The upper half is scanned first. The pause before the lower one is longer than that between volumes."""
    files = _part_of_volumes(tmp_path / "in", lambda _: True, lambda _: {}, volumes=3)
    _taken_at(files, lambda n, k: 3 * n + 1.5 * (k < 10) + 0.04 * ((k + 10) % 20), "AcquisitionTime")
    for path in files:
        image = pydicom.dcmread(path)
        n, place = divmod(image.InstanceNumber - 1, 20)
        image.InstanceNumber = first + 20 * n + (place + 10) % 20
        image.save_as(path)
    volume = only(ingest(files, tmp_path / "work"))
    assert _sources(volume) == [{0}, {1}, {2}] and volume.data.shape[2] == 20
    # No volume of 20 images begins with number 104. It could be a part of a longer series
    assert codes(volume.warnings) & {"incomplete_frames", "uncertain_frames"} == (
        {"uncertain_frames"} if first == 104 else set()
    )


@pytest.mark.parametrize("field", ["AcquisitionTime", "TriggerTime"])
@pytest.mark.parametrize("step", [1, 2])
def test_a_pause_within_the_volumes_alone_does_not_take_a_complete_series_apart(
    tmp_path: Path, step: int, field: str
) -> None:
    """The upper half is scanned first. The lower one follows after a pause, and the next volume without one.
    The images are numbered from 101, alone or in turn with those of another weighting that was not sent."""
    files = _part_of_volumes(tmp_path / "in", lambda _: True, lambda _: {}, volumes=4)
    _taken_at(files, lambda n, k: 40 * n + 30 * (k < 10) + 0.5 * ((k + 10) % 20), field)
    for path in files:
        image = pydicom.dcmread(path)
        n, place = divmod(image.InstanceNumber - 1, 20)
        image.InstanceNumber = 100 + step * (20 * n + (place + 10) % 20 + 1)
        image.save_as(path)
    volume = only(ingest(files, tmp_path / "work"))
    assert _sources(volume) == [{0}, {1}, {2}, {3}] and volume.data.shape[2] == 20
    assert not codes(volume.warnings) & {"incomplete_frames", "extra_images"}
    assert "uncertain_frames" in codes(volume.warnings)


def test_times_alone_do_not_decide_where_the_numbers_can_begin_with_a_volume(tmp_path: Path) -> None:
    """Images 41 to 120 of a series that is numbered from 31. They look like the complete series above."""
    files = _part_of_volumes(tmp_path / "in", lambda n: 11 <= n <= 90, lambda _: {}, volumes=5)
    _taken_at(files, lambda n, place: 5 * n + 0.2 * place, "AcquisitionTime")
    for path in files:
        image = pydicom.dcmread(path)
        image.InstanceNumber += 30
        image.save_as(path)
    volume = only(ingest(files, tmp_path / "work"))
    assert volume.data.shape[3] == 4 and "incomplete_frames" not in codes(volume.warnings)
    [note] = [warning for warning in volume.warnings if warning.code == "uncertain_frames"]
    assert "each volume can hold images of two points in time" in note.message


def test_a_number_that_two_images_share_does_not_stop_the_import(tmp_path: Path) -> None:
    """The first number is 5, so that no volume begins with it. Number 9 is there twice, and 10 is missing."""
    files = _part_of_volumes(tmp_path / "in", lambda _: True, lambda _: {}, volumes=3)
    for path in files:
        image = pydicom.dcmread(path)
        image.InstanceNumber += 4 - (image.InstanceNumber == 6)
        image.save_as(path)
    volume = only(ingest(files, tmp_path / "work"))
    assert _sources(volume) == [{0}, {1}, {2}] and "uncertain_frames" not in codes(volume.warnings)


@pytest.mark.parametrize("field", ["AcquisitionTime", "TriggerTime"])
@pytest.mark.parametrize("first", [1, 2])
def test_every_second_image_of_a_series_in_two_packages_loses_no_volume(
    tmp_path: Path, first: int, field: str
) -> None:
    """In the order in which they were taken. Each volume then has the same half of its slices."""
    files = _part_of_volumes(tmp_path / "in", lambda n: (n - 1) % 4 < 2, lambda _: {}, volumes=3)
    _taken_at(files, lambda n, k: 4 * n + 0.1 * (k // 2 + 10 * (k % 2)), field)
    for path in files:
        image = pydicom.dcmread(path)
        n, place = divmod(image.InstanceNumber - 1, 20)
        image.InstanceNumber = first + 20 * n + place // 2 + 10 * (place % 2)
        image.save_as(path)
    volume = only(ingest(files, tmp_path / "work"))
    empty = {-1}  # where a slice was not uploaded
    assert [found - empty for found in _sources(volume)] == [{0}, {1}, {2}]
    assert not codes(volume.warnings) & {"incomplete_frames", "extra_images"}


@pytest.mark.parametrize("timed", ["every image", "every volume", "nothing"])
@pytest.mark.parametrize("first", [1, 101])
@pytest.mark.parametrize("slices", [19, 20])
@pytest.mark.parametrize("what", ["two echoes", "magnitude and phase"])
def test_a_complete_series_with_two_kinds_of_images_in_turn_stays_together(
    tmp_path: Path, what: str, slices: int, first: int, timed: str
) -> None:
    """Every second slice is taken first. The numbers of one kind then look as if images were missing."""
    files = _part_of_volumes(
        tmp_path / "in", lambda _: True, lambda n: DIFFERENT[what][0](n % 2), volumes=8, slices=slices
    )
    for path in files:
        image = pydicom.dcmread(path)
        number, place = divmod(image.InstanceNumber - 1, slices)
        n, kind = divmod(number, 2)
        turn = place // 2 + (slices + 1) // 2 * (place % 2)
        image.InstanceNumber = first + 2 * (n * slices + turn) + kind
        if timed != "nothing":
            image.AcquisitionDate = "20200101"
            image.AcquisitionTime = f"1012{1.5 * n + 0.07 * turn * (timed == 'every image'):09.6f}"
        image.save_as(path)
    found = ingest(files, tmp_path / "work").volumes
    assert sorted(map(_sources, found)) == [[{0}, {2}, {4}, {6}], [{1}, {3}, {5}, {7}]]
    for volume in found:
        assert volume.data.shape[2] == slices
        assert not codes(volume.warnings) & {"incomplete_frames", "extra_images", "uncertain_frames"}


@pytest.mark.parametrize("every", [0.8, 1.0, 1.5])
def test_times_in_whole_seconds_tell_the_volumes_of_a_part_of_a_series(tmp_path: Path, every: float) -> None:
    """With less than 2 s for a volume, two of them can have the same time or times 1 s apart."""
    files = _part_of_volumes(
        tmp_path / "in",
        lambda n: 11 <= n <= 90,
        lambda n: {"AcquisitionDate": "20200101", "AcquisitionTime": f"1012{int(every * n):02d}"},
        volumes=5,
    )
    volume = only(ingest(files, tmp_path / "work"))
    assert _sources(volume) == [{1}, {2}, {3}] and volume.data.shape[2] == 20
    [text] = [warning.message for warning in volume.warnings if warning.code == "incomplete_frames"]
    assert text == "2 of 5 volumes of this series are incomplete and were left out."


@pytest.mark.parametrize("told", ["trigger time", "time", "acquisition", "a time of every image"])
@pytest.mark.parametrize("last", [30, 35])
def test_a_volume_of_two_halves_says_that_it_can_hold_two_points_in_time(
    tmp_path: Path, last: int, told: str
) -> None:
    """Of images 11 to 30, no position has two, and of images 11 to 35 only a few."""
    tags = OF_A_VOLUME.get(told, lambda _: {})
    files = _part_of_volumes(tmp_path / "in", lambda n: 11 <= n <= last, tags, volumes=5)
    if told not in OF_A_VOLUME:
        _taken_at(files, lambda n, place: 5 * n + 0.2 * place, "AcquisitionTime")
    volume = only(ingest(files, tmp_path / "work"))
    [note] = [warning for warning in volume.warnings if warning.code == "uncertain_frames"]
    assert _sources(volume) == [{0, 1}] and note.severity == "warning"
    assert "If only a part of the series was uploaded, the volume holds images of two points" in note.message


@pytest.mark.parametrize("taken", ["one after the other", "every second first"])
@pytest.mark.parametrize(("first", "last"), [(11, 30), (31, 50), (11, 35)])
def test_a_time_of_every_image_does_not_hide_that_two_acquisitions_are_joined(
    tmp_path: Path, first: int, last: int, taken: str
) -> None:
    """The usual header of a dynamic series: the scanner did not pause between the volumes."""

    def turn(place: int) -> int:
        return place if taken == "one after the other" else place // 2 + 10 * (place % 2)

    files = _part_of_volumes(
        tmp_path / "in", lambda n: first <= n <= last, OF_A_VOLUME["acquisition"], volumes=5
    )
    _taken_at(files, lambda n, place: 2 * n + 0.1 * turn(place), "AcquisitionTime")
    volume = only(ingest(files, tmp_path / "work"))
    [note] = [warning for warning in volume.warnings if warning.code == "uncertain_frames"]
    assert len(_sources(volume)[0]) == 2 and note.severity == "warning"
    assert "If only a part of the series was uploaded, the volume holds images of two points" in note.message


@pytest.mark.parametrize(("last", "told"), [(116, "acquisition"), (132, "nothing")])
def test_a_part_of_a_series_that_begins_with_a_round_number_says_so(
    tmp_path: Path, last: int, told: str
) -> None:
    """Image 101 is the fifth of its volume. A series can be uploaded in parts of 100 files."""
    tags = OF_A_VOLUME.get(told, lambda _: {})
    files = _part_of_volumes(tmp_path / "in", lambda n: 101 <= n <= last, tags, volumes=9, slices=16)
    volume = only(ingest(files, tmp_path / "work"))
    assert volume.data.shape[2] == 16 and "uncertain_frames" in codes(volume.warnings)


def test_halves_with_and_without_contrast_agent_are_not_joined_without_a_word(tmp_path: Path) -> None:
    """Nothing but the agent tells them apart, and some headers of one scan can lack it."""
    files = _part_of_volumes(
        tmp_path / "in",
        lambda n: 11 <= n <= 30,
        lambda n: {"AcquisitionNumber": 1} | ({"ContrastBolusAgent": "GADAVIST"} if n else {}),
    )
    volume = only(ingest(files, tmp_path / "work"))
    assert volume.data.shape[2] == 20 and "uncertain_frames" in codes(volume.warnings)


@pytest.mark.parametrize(
    "scan", ["upper half first", "lower half first", "every second first", "from above", "without a pause"]
)
def test_one_scan_in_two_halves_is_not_called_uncertain(tmp_path: Path, scan: str) -> None:
    """Each half is an acquisition of its own, 30 s after the other."""

    def change(place: int, image: Dataset) -> Dataset:
        if scan == "every second first":
            turn = place // 2 + 10 * (place % 2)
        elif scan == "from above":
            turn = 19 - place
        else:
            turn = (place + 10) % 20 if scan in ("upper half first", "without a pause") else place
        half = 0 if scan == "without a pause" else turn // 10
        image.InstanceNumber = turn + (1 if scan == "upper half first" else 101)
        image.AcquisitionNumber, image.AcquisitionDate = half + 1, "20200101"
        image.AcquisitionTime = f"1012{30 * half + 0.5 * turn:09.6f}"
        return image

    series = Series(tmp_path / "in", rows=16, columns=12, offsets=[3.0 * n for n in range(20)])
    volume = only(ingest(series.write(change), tmp_path / "work"))
    assert volume.data.shape[2] == 20 and "uncertain_frames" not in codes(volume.warnings)


@pytest.mark.parametrize("first", [1, 2])
def test_one_echo_of_a_scan_in_two_packages_is_not_called_uncertain(tmp_path: Path, first: int) -> None:
    """The second slice is taken first, and two echoes were numbered in turn. Only one of them was sent."""

    def change(place: int, image: Dataset) -> Dataset:
        package = 1 - place % 2
        turn = place // 2 + 10 * package
        image.InstanceNumber = 2 * turn + first
        image.AcquisitionNumber, image.AcquisitionDate = package + 1, "20200101"
        image.AcquisitionTime = f"1012{30 * package + 0.5 * turn:09.6f}"
        return image

    series = Series(tmp_path / "in", rows=16, columns=12, offsets=[3.0 * n for n in range(20)])
    volume = only(ingest(series.write(change), tmp_path / "work"))
    assert volume.data.shape[2] == 20 and "uncertain_frames" not in codes(volume.warnings)


def test_two_echoes_of_one_scan_in_two_halves_are_not_called_uncertain(tmp_path: Path) -> None:
    """The upper half is scanned first. The echoes are numbered in turn, from 1 on."""
    files = _part_of_volumes(tmp_path / "in", lambda _: True, lambda n: {"EchoTime": 30.0 + 60 * n})
    for path in files:
        image = pydicom.dcmread(path)
        echo, place = divmod(image.InstanceNumber - 1, 20)
        turn = (place + 10) % 20
        image.InstanceNumber = 2 * turn + echo + 1
        image.AcquisitionNumber, image.AcquisitionDate = turn // 10 + 1, "20200101"
        image.AcquisitionTime = f"1012{30 * (turn // 10) + 0.5 * turn:09.6f}"
        image.save_as(path)
    volumes = ingest(files, tmp_path / "work").volumes
    assert [volume.data.shape[2] for volume in volumes] == [20, 20]
    assert all("uncertain_frames" not in codes(volume.warnings) for volume in volumes)


@pytest.mark.parametrize(
    "told", ["TemporalPositionIndex", "FrameAcquisitionDateTime", "DimensionIndexValues"]
)
def test_a_part_of_an_enhanced_series_does_not_mix_points_in_time(tmp_path: Path, told: str) -> None:
    places = [3.0 * k for _ in range(5) for k in range(20)][10:90]
    series = Series(tmp_path / "in", lambda points: points[..., 0] * 0, rows=16, columns=12, offsets=places)
    path = enhanced(series, tmp_path / "in" / "e.dcm")
    image = pydicom.dcmread(path)
    order = np.random.default_rng(3).permutation(80)  # as the factory puts them
    for frame, number in zip(image.PerFrameFunctionalGroupsSequence, order + 10, strict=True):
        content, time = Dataset(), int(number) // 20
        if told == "TemporalPositionIndex":
            content.TemporalPositionIndex = time + 1
        elif told == "FrameAcquisitionDateTime":
            content.FrameAcquisitionDateTime = f"202001011012{10 * time:02d}"
        else:
            content.DimensionIndexValues = [time + 1, int(number) % 20 + 1]
        frame.FrameContentSequence = [content]
    dimensions = [Dataset(), Dataset()]
    dimensions[0].DimensionIndexPointer, dimensions[1].DimensionIndexPointer = 0x00209128, 0x00209057
    image.DimensionIndexSequence = dimensions
    image.PixelData = np.repeat(100 * ((order + 10) // 20 + 1), 16 * 12).astype("<i2").tobytes()
    image.save_as(path)
    volume = only(ingest([path], tmp_path / "work"))
    assert _sources(volume) == [{1}, {2}, {3}] and "incomplete_frames" in codes(volume.warnings)


@pytest.mark.parametrize("first", [0, 1, 11, 101])
def test_times_in_whole_seconds_do_not_take_a_complete_series_apart(tmp_path: Path, first: int) -> None:
    """The second half of a volume has the time of the first half of the next one."""
    series = [
        {"AcquisitionDate": "20200101", "AcquisitionTime": f"1012{n + half:02d}"}
        for n in range(4)
        for half in range(2)
    ]
    files = _part_of_volumes(tmp_path / "in", lambda _: True, lambda _: {}, volumes=4)
    for path in files:
        image = pydicom.dcmread(path)
        image.update(Dataset())
        for field, value in series[(image.InstanceNumber - 1) // 10].items():
            setattr(image, field, value)
        image.InstanceNumber += first - 1
        image.save_as(path)
    volume = only(ingest(files, tmp_path / "work"))
    assert _sources(volume) == [{0}, {1}, {2}, {3}]


@pytest.mark.parametrize("alternating", [False, True])
def test_parts_of_the_head_with_acquisitions_of_their_own_stay_together(
    tmp_path: Path, alternating: bool
) -> None:
    """A volume of a CT perfusion can have two positions of the table, or an MR series two packages."""
    files = _part_of_volumes(tmp_path / "in", lambda _: True, lambda _: {}, volumes=3)
    for path in files:
        image = pydicom.dcmread(path)
        volume, slice_ = divmod(image.InstanceNumber - 1, 20)
        image.AcquisitionNumber = 2 * volume + 1 + (slice_ % 2 if alternating else slice_ // 10)
        image.save_as(path)
    assert _sources(only(ingest(files, tmp_path / "work"))) == [{0}, {1}, {2}]


DIFFERENT: dict[str, tuple[Tags, list[str]]] = {
    "two echoes": (lambda n: {"EchoTime": [15, 100][n]}, ["echo time 15 ms", "echo time 100 ms"]),
    "magnitude and phase": (
        lambda n: {"ImageType": ["ORIGINAL", "PRIMARY", "MP"[n]]},
        ["magnitude", "phase"],
    ),
    "two points in time": (
        lambda n: {"TemporalPositionIdentifier": n + 1},
        ["time point 1", "time point 2"],
    ),
    "a contrast agent": (
        lambda n: {"AcquisitionNumber": n + 1, "ContrastBolusAgent": ["NONE", "GADAVIST"][n]},
        ["", "with contrast agent"],
    ),
}


@pytest.mark.parametrize("what", DIFFERENT)
def test_halves_of_two_volumes_are_not_joined(tmp_path: Path, what: str) -> None:
    """Of images 11 to 30, no position has two. One half comes from the first volume, one from the second."""
    tags, names = DIFFERENT[what]
    files = _part_of_volumes(tmp_path / "in", lambda n: 11 <= n <= 30, tags, SeriesDescription="AX SCAN")
    volumes = ingest(files, tmp_path / "work").volumes
    found = sorted((_sources(volume)[0], volume.description) for volume in volumes)
    assert [sources for sources, _ in found] == [{0}, {1}]
    assert all(name.casefold() in text.casefold() for (_, text), name in zip(found, names, strict=True))


@pytest.mark.parametrize("modality", ["CT", "MR"])
@pytest.mark.parametrize("shift", [1.0, 1.5])
def test_slices_with_contrast_agent_are_not_put_between_those_without(
    tmp_path: Path, modality: str, shift: float
) -> None:
    def tags(n: int) -> dict[str, Any]:
        return {"AcquisitionNumber": n + 1} | ({"ContrastBolusAgent": "OMNIPAQUE"} if n else {})

    files = _part_of_volumes(tmp_path / "in", lambda _: True, tags, shift=shift, Modality=modality)
    volumes = ingest(files, tmp_path / "work").volumes
    assert sorted(_sources(volume)[0] for volume in volumes) == [{0}, {1}]
    assert all(volume.data.shape[2] == 20 for volume in volumes)


LACKING: dict[str, Callable[[int], bool]] = {  # of 20 images that are numbered from zero
    "every second": lambda n: n % 2 == 0,
    "the first three": lambda n: n < 3,
    "one": lambda n: n == 10,
    "the first half": lambda n: n < 10,
}


@pytest.mark.parametrize("lacking", LACKING)
@pytest.mark.parametrize("modality", ["CT", "MR"])
@pytest.mark.parametrize("marked", ["one number and time", "nothing", "own times", "own numbers"])
def test_one_scan_stays_whole_where_some_headers_lack_the_contrast_agent(
    tmp_path: Path, marked: str, modality: str, lacking: str
) -> None:
    def change(number: int, image: Dataset) -> Dataset:
        if not LACKING[lacking](number):
            image.ContrastBolusAgent = "GADAVIST"
        if marked != "nothing":
            image.AcquisitionNumber = number + 1 if marked == "own numbers" else 1
            image.AcquisitionDate = "20200101"
            image.AcquisitionTime = f"1012{2.5 * number if marked == 'own times' else 0:09.6f}"
        return image

    series = Series(tmp_path / "in", rows=16, columns=12, offsets=[3.0 * n for n in range(20)])
    series.modality = modality
    series.header["SeriesDescription"] = "AX T1" if modality == "MR" else "HEAD"
    volume = only(ingest(series.write(change), tmp_path / "work"))
    assert volume.data.shape[2] == 20 and "missing_slices" not in codes(volume.warnings)
    assert volume.metadata["contrast_agent"] is True
    assert volume.sequence == ("T1C" if modality == "MR" else "CT")
    # Without a time and a number of the acquisition, they could be of two scans
    assert ("uncertain_frames" in codes(volume.warnings)) == (marked == "nothing")


@pytest.mark.parametrize("numbers", [None, 1])
@pytest.mark.parametrize("every", [0.0, 0.5])
def test_halves_of_two_scans_are_told_apart_by_the_time_that_the_agent_took(
    tmp_path: Path, every: float, numbers: int | None
) -> None:
    """The images of a scan follow each other, and the second scan begins 30 s after the first one."""

    def tags(n: int) -> dict[str, Any]:
        return {"AcquisitionNumber": numbers, "ContrastBolusAgent": ["NONE", "GADAVIST"][n]}

    files = _part_of_volumes(tmp_path / "in", lambda n: 11 <= n <= 30, tags)
    _taken_at(files, lambda n, place: 30 * n + every * place, "AcquisitionTime")
    volumes = ingest(files, tmp_path / "work").volumes
    assert sorted(_sources(volume)[0] for volume in volumes) == [{0}, {1}]


PARTS: dict[str, Callable[[int, int], bool]] = {  # of 5 volumes with 20 slices, by volume and slice
    "halves": lambda n, place: 30 <= 20 * n + place < 50,
    "slices in turn": lambda n, place: n == 1 + place % 2,
}


@pytest.mark.parametrize("numbered", ["through the volumes", "in each volume"])
@pytest.mark.parametrize("kept", PARTS)
@pytest.mark.parametrize("told", ["acquisition", "nothing"])
def test_a_time_of_every_image_does_not_hide_that_the_agent_was_given_between_two_scans(
    tmp_path: Path, told: str, kept: str, numbered: str
) -> None:
    """A dynamic series without a pause. The agent was given before its third volume."""

    def tags(n: int) -> dict[str, Any]:
        agent = {"ContrastBolusAgent": "GADAVIST"} if n >= 2 else {}
        return agent | (OF_A_VOLUME["acquisition"](n) if told == "acquisition" else {})

    files = _part_of_volumes(
        tmp_path / "in",
        lambda number: PARTS[kept](*divmod(number - 1, 20)),
        tags,
        volumes=5,
        SeriesDescription="AX T1",
    )
    _taken_at(files, lambda n, place: 5 * n + 0.25 * place, "AcquisitionTime")
    for path in files if numbered == "in each volume" else []:
        image = pydicom.dcmread(path)
        image.InstanceNumber = (image.InstanceNumber - 1) % 20 + 1
        image.save_as(path)
    volumes = ingest(files, tmp_path / "work").volumes
    if told == "acquisition":
        found = sorted(
            (_sources(volume)[0] - {-1}, volume.description, volume.sequence) for volume in volumes
        )
        assert found == [
            ({1}, "AX T1", "T1"),
            ({2}, "AX T1 (with contrast agent)", "T1C"),
        ]
        assert all("uncertain_frames" not in codes(volume.warnings) for volume in volumes)
    else:
        [volume] = volumes
        [note] = [warning for warning in volume.warnings if warning.code == "uncertain_frames"]
        assert _sources(volume) == [{1, 2}] and note.severity == "warning"
        assert "If only a part of the series was uploaded, the volume" in note.message


@pytest.mark.parametrize("numbered", ["through the volumes", "in each volume"])
@pytest.mark.parametrize("kept", PARTS)
@pytest.mark.parametrize("timed", ["every volume", "every image"])
def test_one_time_of_the_whole_series_does_not_hide_that_the_agent_was_given_between_two_scans(
    tmp_path: Path, timed: str, kept: str, numbered: str
) -> None:
    """Every image has the time at which the series began, and its trigger time is counted from there."""
    files = _part_of_volumes(
        tmp_path / "in",
        lambda number: PARTS[kept](*divmod(number - 1, 20)),
        lambda n: {"ContrastBolusAgent": "GADAVIST"} if n >= 2 else {},
        volumes=5,
        AcquisitionNumber=1,
        AcquisitionDate="20200101",
        AcquisitionTime="101500",
        SeriesDescription="AX T1",
    )
    _taken_at(files, lambda n, place: 12 * n + 0.6 * place * (timed == "every image"), "TriggerTime")
    for path in files if numbered == "in each volume" else []:
        image = pydicom.dcmread(path)
        image.InstanceNumber = (image.InstanceNumber - 1) % 20 + 1
        image.save_as(path)
    volumes = ingest(files, tmp_path / "work").volumes
    if timed == "every image" and kept == "halves":  # the second scan follows the first one without a pause
        [volume] = volumes
        [note] = [warning for warning in volume.warnings if warning.code == "uncertain_frames"]
        assert _sources(volume) == [{1, 2}] and note.severity == "warning"
    else:
        found = sorted((_sources(volume)[0] - {-1}, volume.sequence) for volume in volumes)
        assert found == [({1}, "T1"), ({2}, "T1C")]


def test_an_agent_named_within_a_volume_raises_no_doubt_where_the_scanner_counted_the_scans(
    tmp_path: Path,
) -> None:
    """A complete series. The agent is named from the 8th image of the third volume on."""
    files = _part_of_volumes(tmp_path / "in", lambda _: True, OF_A_VOLUME["acquisition"], volumes=5)
    _taken_at(files, lambda n, place: 5 * n + 0.1 * _turn(place), "AcquisitionTime")
    for path in files:
        image = pydicom.dcmread(path)
        n, place = divmod(image.InstanceNumber - 1, 20)
        if (n, _turn(place)) >= (2, 7):
            image.ContrastBolusAgent = "GADAVIST"
        image.InstanceNumber = place + 1
        image.save_as(path)
    volume = only(ingest(files, tmp_path / "work"))
    assert _sources(volume) == [{0}, {1}, {2}, {3}, {4}]
    assert "uncertain_frames" not in codes(volume.warnings)


def test_two_scans_in_packages_are_told_apart_by_their_acquisitions(tmp_path: Path) -> None:
    """Every second slice is taken first, and the others 180 s later. The second scan begins 10 s after the
    first one, which is no pause beside that. Every third image was uploaded."""
    files = _part_of_volumes(
        tmp_path / "in",
        lambda number: number % 3 == 1,
        lambda n: {"AcquisitionNumber": n + 1} | ({"ContrastBolusAgent": "GADAVIST"} if n else {}),
        slices=25,
    )
    _taken_at(files, lambda n, place: 370 * n + 180 * (place % 2), "AcquisitionTime", slices=25)
    volumes = ingest(files, tmp_path / "work").volumes
    assert sorted(_sources(volume)[0] - {-1} for volume in volumes) == [{0}, {1}]


@pytest.mark.parametrize("first", [1, 2])
def test_an_agent_that_was_given_during_a_series_is_not_said_of_its_first_volume(
    tmp_path: Path, first: int
) -> None:
    files = _part_of_volumes(
        tmp_path / "in",
        lambda _: True,
        lambda n: _clock(n) | ({"ContrastBolusAgent": "GADAVIST"} if n >= first else {}),
        volumes=4,
        SeriesDescription="AX T1",
    )
    volume = only(ingest(files, tmp_path / "work"))
    assert volume.data.shape[3] == 4 and volume.sequence == "T1"
    assert volume.metadata.get("contrast_agent") is None


def test_slices_of_two_acquisitions_between_each_other_are_named(tmp_path: Path) -> None:
    files = _part_of_volumes(tmp_path / "in", lambda _: True, OF_A_VOLUME["acquisition"], shift=1.5)
    volume = only(ingest(files, tmp_path / "work"))
    [note] = [warning for warning in volume.warnings if warning.code == "interleaved_acquisitions"]
    assert volume.data.shape[2] == 40 and note.severity == "info"
    assert note.message.startswith("Its slices were taken in 2 acquisitions and lie between each other.")


Image = tuple[int, int]  # volume and slice, both counted from 0


def _in_order(
    folder: Path,
    order: Sequence[Image | None],
    slices: int,
    *,
    first: int = 1,
    step: int = 1,
    seconds: Callable[[int, int], float] | None = None,
    **common: Any,
) -> list[Path]:
    """The images of a series in the order of their numbers. None stands for one that was not uploaded."""
    volumes = 1 + max(image[0] for image in order if image)
    files = _part_of_volumes(folder, lambda _: True, lambda _: {}, volumes=volumes, slices=slices, **common)
    if seconds is not None:
        _taken_at(files, seconds, "AcquisitionTime", slices)
    found = {}
    for path in files:
        image = pydicom.dcmread(path)
        path.unlink()
        found[divmod(image.InstanceNumber - 1, slices)] = image
    paths = []
    for number, which in enumerate(order):
        if which is not None:
            image = found[which]
            image.InstanceNumber = first + step * number
            image.SOPInstanceUID = image.file_meta.MediaStorageSOPInstanceUID = generate_uid()
            paths.append(folder / f"{number * 37 % 1000:04d}")
            image.save_as(paths[-1])
    return paths


def _notes(volume: Volume) -> list[str]:
    """What is said about images that were left out, or that may not belong together."""
    kinds = ("incomplete_frames", "extra_images", "uncertain_frames")
    return [warning.message for warning in volume.warnings if warning.code in kinds]


CROWDED = (
    "Positions of this series hold different numbers of images, and the header does not say which of them "
    "belong together. One image per position was kept, and these can be of two points in time. Images left "
    "out: {}. Upload the complete series if you have it."
)
EVERY_VOLUME: dict[str, Callable[[int, int], float] | None] = {
    "no time": None,
    "1 s": lambda n, _: 1.0 * n,
    "3 s": lambda n, _: 3.0 * n,
}


@pytest.mark.parametrize(
    ("what", "timed", "kept", "note"),
    [
        ("the scan was stopped", "no time", 1, CROWDED.format(53)),
        ("the scan was stopped", "1 s", 5, "1 of 6 volumes of this series is incomplete and was left out."),
        ("one is there twice", "no time", 1, CROWDED.format(61)),
        ("one is there twice", "3 s", 6, "1 further image of this series was left out. Its position was "),
        ("one of the first slice is missing", "no time", 1, CROWDED.format(59)),
        ("one of the last slice is missing", "no time", 1, CROWDED.format(59)),
    ],
)
def test_images_numbered_slice_by_slice_are_not_mixed_if_one_slice_has_more_of_them(
    tmp_path: Path, what: str, timed: str, kept: int, note: str
) -> None:
    """The numbers run on without a gap, so they do not show which image is missing. Each frame held slices of
    two points in time or more, and nothing said so."""
    order: list[Image | None] = [(n, place) for place in range(12) for n in range(6)]
    if what == "the scan was stopped":
        order = [(n, place) for place in range(12) for n in range(6 if place < 5 else 5)]
    elif what == "one is there twice":
        order.insert(order.index((0, 7)), (0, 7))
    else:
        order.remove((3, 0 if "first" in what else 11))
    files = _in_order(tmp_path / "in", order, 12, seconds=EVERY_VOLUME[timed])
    volume = only(ingest(files, tmp_path / "work"))
    assert _sources(volume) == [{n} for n in range(kept)] and volume.data.shape[2] == 12
    [said] = _notes(volume)
    assert said.startswith(note)


@pytest.mark.parametrize("lost", [[(3, 0)], [(3, 6)], [(3, 6), (5, 11)], [(0, 0), (1, 0)]])
def test_images_numbered_slice_by_slice_keep_their_volumes_if_the_numbers_show_what_is_missing(
    tmp_path: Path, lost: list[Image]
) -> None:
    """Of the series above with its own numbers. The first ones are missing, or some in between."""
    order = [(n, place) if (n, place) not in lost else None for place in range(12) for n in range(6)]
    volume = only(ingest(_in_order(tmp_path / "in", order, 12), tmp_path / "work"))
    gone = {n for n, _ in lost}
    assert _sources(volume) == [{n} for n in range(6) if n not in gone]
    said = "is incomplete and was" if len(gone) == 1 else "are incomplete and were"
    assert _notes(volume) == [f"{len(gone)} of 6 volumes of this series {said} left out."]


@pytest.mark.parametrize("lost", [(2, 0), (1, 11)], ids=["the first of a volume", "the last of a volume"])
def test_the_pause_that_a_lost_image_leaves_is_not_taken_for_the_end_of_a_volume(
    tmp_path: Path, lost: Image
) -> None:
    """A slice every 98 ms without a pause. The images were numbered without the lost one, so that each slice
    behind it seemed to belong to the volume before."""
    order = [(n, place) for n in range(5) for place in range(12) if (n, place) != lost]
    files = _in_order(tmp_path / "in", order, 12, seconds=lambda n, place: 1.2 * n + 0.098 * place)
    volume = only(ingest(files, tmp_path / "work"))
    assert _sources(volume) == [{0}] and volume.data.shape[2] == 12
    assert _notes(volume) == [CROWDED.format(47)]


def test_pauses_at_every_end_of_a_volume_tell_the_volumes_of_a_part_of_a_series(tmp_path: Path) -> None:
    """Images 13 to 66. Every second slice is taken first, so that the numbers alone do not tell it."""
    order = [(n, place) for n in range(6) for place in (*range(0, 12, 2), *range(1, 12, 2))]
    files = _in_order(
        tmp_path / "in",
        [None] * 12 + order[12:66],
        12,
        seconds=lambda n, place: 3 * n + 0.1 * (place // 2 + 6 * (place % 2)),
    )
    volume = only(ingest(files, tmp_path / "work"))
    assert _sources(volume) == [{1}, {2}, {3}, {4}]
    assert _notes(volume) == ["1 of 5 volumes of this series is incomplete and was left out."]


@pytest.mark.parametrize("timed", ["nothing", "every image"])
def test_the_lower_half_of_a_volume_is_not_joined_with_the_upper_half_of_the_next_one(
    tmp_path: Path, timed: str
) -> None:
    """The upper half is taken first, and the numbers begin with 37: then those of a lower half and of the
    next upper half run through the stack like those of one volume. An image is missing."""
    order = [(n, (turn + 6) % 12) if (n, turn) != (2, 4) else None for n in range(4) for turn in range(12)]
    seconds = None if timed == "nothing" else lambda n, place: 1.2 * n + 0.1 * ((place + 6) % 12)
    files = _in_order(tmp_path / "in", order, 12, first=37, seconds=seconds)
    volume = only(ingest(files, tmp_path / "work"))
    assert _sources(volume) == [{0}] and _notes(volume) == [CROWDED.format(35)]


@pytest.mark.parametrize("kept", [range(13, 36), range(18, 39)])
def test_a_volume_of_two_points_in_time_says_so_also_when_images_were_left_out(
    tmp_path: Path, kept: range
) -> None:
    """The end of one volume and the beginning of the next one cover some positions twice. Without times,
    the notes said only that images of these positions were left out."""
    for name, tags in (("without", lambda _: {}), ("with", _clock)):
        files = _part_of_volumes(tmp_path / name, lambda n: n in kept, tags, volumes=4)
        volume = only(ingest(files, tmp_path / f"{name} times"))
        assert _sources(volume) == [{0, 1}], name
        left_out, uncertain = _notes(volume)
        assert left_out.startswith(f"{len(kept) - 20} further image"), name
        assert "the volume holds images of two points in time" in uncertain, name


def test_a_part_of_a_series_keeps_its_volumes_if_it_begins_with_one(tmp_path: Path) -> None:
    """Images 139 to 191: the first volume lacks two slices, and the last one five."""
    order = [(n, place) for n in range(5) for place in range(12)][2:55]
    volume = only(ingest(_in_order(tmp_path / "in", order, 12, first=139), tmp_path / "work"))
    assert _sources(volume) == [{1}, {2}, {3}]
    assert _notes(volume) == ["2 of 5 volumes of this series are incomplete and were left out."]


@pytest.mark.parametrize("seconds", [None, lambda n, place: 2.0 * n + 0.07 * place], ids=["no time", "times"])
@pytest.mark.parametrize(("first", "begun", "end"), [(101, 9, 144), (101, 9, 130), (51, 12, 144)])
def test_a_part_of_a_series_that_begins_within_a_volume_keeps_an_unmixed_one(
    tmp_path: Path, first: int, begun: int, end: int, seconds: Callable[[int, int], float] | None
) -> None:
    """Six volumes of 24 slices whose numbers do not begin with 1. The first image of every position was
    kept: the end of one volume, and the beginning of the next one."""
    order = [(n, place) if begun <= 24 * n + place < end else None for n in range(6) for place in range(24)]
    files = _in_order(tmp_path / "in", order, 24, first=first, seconds=seconds)
    volume = only(ingest(files, tmp_path / "work"))
    assert all(len(frame) == 1 for frame in _sources(volume)) and volume.data.shape[2] == 24
    [note] = _notes(volume)
    assert note == CROWDED.format(len(files) - 24) or "incomplete" in note


@pytest.mark.parametrize("what", ["one is missing", "one is there twice"])
def test_every_second_slice_of_one_of_two_echoes_is_not_taken_for_a_volume(tmp_path: Path, what: str) -> None:
    """Every second slice of 13 is taken first. The other echo was numbered in turn and is not there."""
    taken = (*range(0, 13, 2), *range(1, 13, 2))
    order: list[Image | None] = [(n, place) for n in range(4) for place in taken]
    if what == "one is missing":
        order[order.index((2, 7))] = None
    else:
        order += [None, (2, 7)]
    files = _in_order(tmp_path / "in", order, 13, first=2, step=2, EchoTime=30.0)
    volume = only(ingest(files, tmp_path / "work"))
    assert volume.data.shape[2] == 13 and abs(volume.affine[2, 2]) == pytest.approx(3)
    assert _sources(volume) == [{0}] and _notes(volume) == [CROWDED.format(len(files) - 13)]


@pytest.mark.parametrize("numbered", ["each from 1", "every second image"])
def test_volumes_are_not_joined_because_they_share_a_whole_second(tmp_path: Path, numbered: str) -> None:
    """The time of every image in whole seconds: one holds the end of a volume and the start of the next."""
    if numbered == "each from 1":
        slices, every, order = 10, 1.0, [(n, place) for n in range(5) for place in range(10)]
        order.remove((3, 2))
    else:
        slices, every, order = 9, 0.8, [(n, place) for n in range(3) for place in range(9)][::2]
    files = _in_order(
        tmp_path / "in",
        order,
        slices,
        step=1 if numbered == "each from 1" else 2,
        seconds=lambda n, place: int(every * n + (0.5 + 0.1 * place if every == 1.0 else 0.08 * place)),
    )
    for path in files if numbered == "each from 1" else []:
        image = pydicom.dcmread(path)
        image.InstanceNumber = 1 + round(float(image.ImagePositionPatient[2]) / 3)
        image.save_as(path)
    volume = only(ingest(files, tmp_path / "work"))
    assert _notes(volume) == [CROWDED.format(len(files) - slices)] and volume.data.shape[2] == slices
    assert numbered == "every second image" or _sources(volume) == [{0}]


@pytest.mark.parametrize("what", ["a part of the series", "one is there twice"])
def test_one_time_in_whole_seconds_for_every_volume_tells_them_apart(tmp_path: Path, what: str) -> None:
    """One second apart, so that a time could be that of two volumes. But each holds every position once."""
    order: list[Image | None] = [(n, place) for n in range(8) for place in range(12)]
    if what == "one is there twice":
        order = [(n, place) for place in range(12) for n in range(8)] + [None, (3, 5)]
    else:
        order = [image if 5 <= index < 89 else None for index, image in enumerate(order)]
    files = _in_order(tmp_path / "in", order, 12, seconds=EVERY_VOLUME["1 s"])
    for path in files if what == "a part of the series" else []:
        image = pydicom.dcmread(path)
        image.InstanceNumber = 1 + (image.InstanceNumber - 1) % 12
        image.save_as(path)
    volume = only(ingest(files, tmp_path / "work"))
    if what == "one is there twice":
        assert _sources(volume) == [{n} for n in range(8)]
        assert _notes(volume) == [
            "1 further image of this series was left out. Its position was already taken."
        ]
    else:
        assert _sources(volume) == [{n} for n in range(1, 7)]
        assert _notes(volume) == ["2 of 8 volumes of this series are incomplete and were left out."]


@pytest.mark.parametrize("kept", ["halves", "slices in turn"])
@pytest.mark.parametrize("trigger", ["0 in every image", "counted anew in every scan"])
def test_a_trigger_time_does_not_say_that_two_scans_are_one(tmp_path: Path, trigger: str, kept: str) -> None:
    """The agent was given between them. There is no other time in the header."""
    agents = ({}, {"ContrastBolusAgent": "GADAVIST"})
    files = _part_of_volumes(
        tmp_path / "in",
        lambda number: (
            (number - 1) // 20 == (number - 1) % 20 % 2
            if kept == "slices in turn"
            else (number - 1) // 20 == (number - 1) % 20 // 10
        ),
        lambda n: agents[n],
        AcquisitionNumber=1,
    )
    counted = trigger == "counted anew in every scan"
    _taken_at(files, lambda _, place: 0.5 * place * counted, "TriggerTime")
    volume = only(ingest(files, tmp_path / "work"))
    assert _sources(volume) == [{0, 1}]
    [note] = _notes(volume)
    assert note.startswith("Only some of the images that form one volume name a contrast agent")


# ------------------------------------------------------------------------------- units of length


def _nrrd(path: Path, *fields: str) -> Path:
    """An image of 8 x 10 x 12 voxels whose header says of its place only what ``fields`` say."""
    head = ["NRRD0005", "type: short", "dimension: 3", "sizes: 8 10 12", "encoding: raw", "endian: little"]
    voxels = np.arange(960, dtype="<i2").tobytes()
    path.write_bytes("\n".join([*head, *fields, "", ""]).encode() + voxels)
    return path


def _placed_in(unit: str, size: float) -> tuple[str, ...]:
    """Voxels of 2, 2 and 3 mm from 10, 20 and 30 mm on, in another unit."""
    a, c, (x, y, z) = 2 / size, 3 / size, (value / size for value in (10, 20, 30))
    return (
        "space: right-anterior-superior",
        f"space directions: ({a},0,0) (0,{a},0) (0,0,{c})",
        f"space origin: ({x},{y},{z})",
        f'space units: "{unit}" "{unit}" "{unit}"',
    )


@pytest.mark.parametrize(
    ("unit", "size", "named"),
    [
        ("cm", 10.0, "centimeters"),
        ("m", 1000.0, "meters"),
        ("um", 0.001, "micrometers"),
        ("in", 25.4, "inches"),
        ("mm", 1.0, None),
        ("millimetres", 1.0, None),
        ("Centimetre", 10.0, "centimeters"),
        ("metre", 1000.0, "meters"),
        ("micrometre", 0.001, "micrometers"),
        ("\u00b5m", 0.001, "micrometers"),
        ("\u03bcm", 0.001, "micrometers"),
    ],
)
def test_the_unit_of_an_nrrd_file_counts(tmp_path: Path, unit: str, size: float, named: str | None) -> None:
    path = _nrrd(tmp_path / "scan.nrrd", *_placed_in(unit, size))
    cleaned = tmp_path / "cleaned.nrrd"
    nrrdfile.scrub_nrrd(path, [], cleaned)
    for file in (path, cleaned):  # a copy without free text lies at the same place
        volume = only(ingest([file], tmp_path / "work"))
        assert np.allclose(volume.affine, [[2, 0, 0, 10], [0, 2, 0, 20], [0, 0, 3, 30], [0, 0, 0, 1]])
        notes = [warning.message for warning in volume.warnings if warning.code == "unit_converted"]
        assert notes == ([f"Coordinates were converted from {named} to mm."] if named else [])


@pytest.mark.parametrize(
    "units", ["cm cm cm", "cm cm cm Miller", '"cm" "cm" "cm" "Miller"', '"cm" "cm" "cm" "s"']
)
def test_the_stored_copy_of_an_nrrd_file_keeps_its_unit(tmp_path: Path, units: str) -> None:
    """Without it, 2 mm would be read as 0.2 mm. What is no unit can be anything, so it is not kept."""
    *fields, _ = _placed_in("cm", 10.0)
    path, cleaned = _nrrd(tmp_path / "scan.nrrd", *fields, f"space units: {units}"), tmp_path / "cleaned.nrrd"
    nrrdfile.scrub_nrrd(path, [], cleaned)
    for file in (path, cleaned):
        assert np.allclose(only(ingest([file], tmp_path / "work")).spacing, [2, 2, 3])
    header = cleaned.read_bytes().partition(b"\n\n")[0]
    assert b'space units: "cm" "cm" "cm"' in header and b"Miller" not in header


@pytest.mark.parametrize(
    ("fields", "line"),
    [
        (("space units: mm",), None),
        (("space units: mm mm Miller",), None),
        (('space units: "mm" "mm" "mm"', 'units: "mm" "mm" "mm"'), 'space units: "mm" "mm" "mm"'),
        (("space units: cm cm",), 'space units: "cm" "cm" ""'),
        (("space units: cm cm cm Miller",), 'space units: "cm" "cm" "cm"'),
        (("space units: cm cm cm", "units: cm cm cm"), 'space units: "cm" "cm" "cm"'),
    ],
)
def test_the_stored_copy_of_an_nrrd_file_has_one_unit_for_each_axis(
    tmp_path: Path, fields: tuple[str, ...], line: str | None
) -> None:
    """Other programs refuse one with more or fewer, and one with units of spacings that it does not have."""
    *places, _ = _placed_in("cm", 10.0)
    cleaned = tmp_path / "cleaned.nrrd"
    nrrdfile.scrub_nrrd(_nrrd(tmp_path / "scan.nrrd", *places, *fields), [], cleaned)
    header = cleaned.read_bytes().partition(b"\n\n")[0].decode()
    assert [text for text in header.splitlines() if "units" in text] == ([line] if line else [])
    assert np.allclose(sitk.ReadImage(str(cleaned)).GetSpacing(), [0.2, 0.2, 0.3])


def test_the_unit_of_spacings_counts(tmp_path: Path) -> None:
    path = _nrrd(tmp_path / "scan.nrrd", "spacings: 0.2 0.2 3", 'units: "cm" "cm" "mm"')
    volume = only(ingest([path], tmp_path / "work"))
    assert np.allclose(np.abs(np.diag(volume.affine)[:3]), [2, 2, 3])
    assert {"unit_converted", "no_orientation"} <= codes(volume.warnings)


def test_a_unit_that_some_axes_lack_is_not_made_up_for_them(tmp_path: Path) -> None:
    """With 2 mm for one axis and 0.2 mm for the others, every volume would be wrong."""
    *places, _ = _placed_in("cm", 10.0)
    for number, fields in enumerate(
        (
            [*places, "space units: cm"],
            [*places, 'space units: "cm" "cm" ""'],
            [*places, "space units: cm cm ???"],
            ["spacings: 0.2 0.2 0.3", 'units: "cm" "cm" "???"'],
        )
    ):
        found = ingest([_nrrd(tmp_path / f"{number}.nrrd", *fields)], tmp_path / "work")
        assert found.volumes == []
        [(_, why)] = found.rejected
        assert "gives the unit of some axes only" in why
    # If it says nothing but millimeters, there is no doubt
    path = _nrrd(tmp_path / "mm.nrrd", *places, "space units: mm")
    assert np.allclose(only(ingest([path], tmp_path / "work")).spacing, [0.2, 0.2, 0.3])


def test_a_unit_that_is_not_known_is_not_taken_for_millimeters(tmp_path: Path) -> None:
    found = ingest([_nrrd(tmp_path / "scan.nrrd", *_placed_in("furlong", 1.0))], tmp_path / "work")
    assert found.volumes == [] and [why for _, why in found.rejected] == [
        "The NRRD header gives its lengths in a unit that is not known here. Export the file in millimeters."
    ]


@pytest.mark.parametrize(
    "fields",
    [
        (),
        ("spacings: nan nan nan",),
        ("spacings: 2 2 nan",),
        ("spacings: 2 2 0",),
        ("spacings: 2 2",),
        ("thicknesses: 2 2 5",),
        ("space: left-posterior-superior",),
    ],
)
def test_a_voxel_size_that_an_nrrd_file_does_not_state_is_not_made_up(
    tmp_path: Path, fields: tuple[str, ...]
) -> None:
    found = ingest([_nrrd(tmp_path / "scan.nrrd", *fields)], tmp_path / "work")
    assert found.volumes == [] and [why for _, why in found.rejected] == [UNKNOWN_SIZE]


NAN, INF = float("nan"), float("inf")


def _nifti(path: Path, sizes: Sequence[float], *forms: str) -> Path:
    """An image with voxels of 2 mm. Of their size, its header has ``sizes``, and what is in the forms."""
    image = nib.Nifti1Image(np.arange(960, dtype=np.int16).reshape(8, 10, 12), np.diag([2.0, 2, 2, 1]))
    image.set_sform(np.diag([2.0, 2, 2, 1]), int("sform" in forms))
    image.set_qform(np.diag([2.0, 2, 2, 1]), int("qform" in forms))
    content = bytearray(image.to_bytes())
    struct.pack_into("<3f", content, 80, *sizes)
    path.write_bytes(content)
    return path


@pytest.mark.parametrize("sizes", [(0, 0, 0), (2, 2, 0), (NAN, NAN, NAN), (2, INF, 2)], ids=str)
@pytest.mark.parametrize("forms", [("qform",), ()], ids=["qform", "neither form"])
def test_a_voxel_size_that_a_nifti_file_does_not_state_is_not_made_up(
    tmp_path: Path, sizes: tuple[float, ...], forms: tuple[str, ...]
) -> None:
    """The library that reads these files takes 1 mm for a size of 0."""
    path = _nifti(tmp_path / "scan.nii", sizes, *forms)
    found = ingest([path], tmp_path / "work")
    assert found.volumes == [] and [why for _, why in found.rejected] == [UNKNOWN_SIZE]
    pair, content = [tmp_path / "pair.hdr", tmp_path / "pair.img"], path.read_bytes()
    pair[0].write_bytes(content[:108] + bytes(4) + content[112:344] + b"ni1\0")  # its voxels begin at 0
    pair[1].write_bytes(content[352:])
    found = ingest(pair, tmp_path / "work of a pair")
    assert found.volumes == [] and {why for _, why in found.rejected} == {UNKNOWN_SIZE}


@pytest.mark.parametrize(
    ("sizes", "forms", "told"),
    [
        ((0, 0, 0), ("sform",), set()),  # which holds the size itself
        ((2, 2, 0), ("sform", "qform"), {"bad_affine"}),
        ((2, 2, 2), ("sform", "qform"), set()),
        ((2, 2, 2), ("qform",), set()),
        ((-2, 2, 2), (), {"no_orientation"}),
    ],
)
def test_a_nifti_file_that_states_its_voxel_size_somewhere_is_read(
    tmp_path: Path, sizes: tuple[float, ...], forms: tuple[str, ...], told: set[str]
) -> None:
    volume = only(ingest([_nifti(tmp_path / "scan.nii", sizes, *forms)], tmp_path / "work"))
    assert np.allclose(volume.spacing, 2)
    assert codes(volume.warnings) - {"unknown_sequence"} == told


@pytest.mark.parametrize("mm", [0.9, 2.0])
def test_a_matrix_in_meters_is_not_called_unusable(tmp_path: Path, mm: float) -> None:
    affine = np.diag([mm / 1000, mm / 1000, mm / 1000, 1.0])
    image = nib.Nifti1Image(np.arange(960, dtype=np.int16).reshape(8, 10, 12), affine)
    image.header.set_xyzt_units("meter", "sec")
    image.set_sform(affine, 1)
    image.set_qform(affine, 1)
    nib.save(image, tmp_path / "scan.nii.gz")
    volume = only(ingest([tmp_path / "scan.nii.gz"], tmp_path / "work"))
    assert np.allclose(np.diag(volume.affine)[:3], mm) and volume.metadata["orientation_source"] == "sform"
    assert codes(volume.warnings) & {"bad_affine", "no_orientation"} == set()


# --------------------------------------------------------------- exported masks that are uploaded again


UNSEEN = ", and that nobody has reviewed it."
BY_ESTIMATE = "Its file says that it was estimated, not found in the images"
BY_PROGRAM = "Its file says that it was made automatically"


def _exported(folder: Path, masks: Sequence[tuple[Any, ...]], fmt: Any, combined: bool) -> list[Path]:
    """The files of an export of masks that lie on the images of a DICOM series."""
    source = only(ingest(Series(folder / "in").write(), folder / "images"))
    found = []
    for name, content in export_masks(masks, source.affine, source, source.source_files, fmt, combined):
        (folder / name).write_bytes(content)
        found.append(folder / name)
    return found


def _told(result: IngestResult) -> list[tuple[str, list[str], bool]]:
    return [
        (item.mask.name, [note for note in item.mask.limitations if "file" in note], item.simulated)
        for item in result.masks
    ]


@pytest.mark.parametrize("combined", [True, False], ids=["one file", "a file each"])
@pytest.mark.parametrize("fmt", ["nifti", "nrrd", "dicom-seg"])
def test_an_exported_mask_says_after_its_return_how_it_was_made(
    tmp_path: Path, fmt: str, combined: bool
) -> None:
    ways = {
        "Drawn": (MaskOrigin("manual", review_status="approved"), "Drawn", [], False),
        "Found": (MaskOrigin("automated"), "Found", [BY_PROGRAM + UNSEEN], False),
        "Checked": (MaskOrigin("automated", review_status="approved"), "Checked", [BY_PROGRAM + "."], False),
        "Skull": (MaskOrigin("estimated"), "Skull, estimated", [BY_ESTIMATE + UNSEEN], False),
        "Opened": (MaskOrigin("manual", simulated=True), "Opened, simulated", [], True),
    }
    masks = []
    for number, (name, (origin, *_)) in enumerate(ways.items()):
        mask = np.zeros((48, 64, 33), dtype=np.uint8)
        mask[5 * number + 1 : 5 * number + 5, 20:30, 10:20] = 1
        masks.append((name, "tumor" if name != "Skull" else "skull", "#33cc77", mask, origin))
    files = _exported(tmp_path, masks, fmt, combined)
    found = _told(ingest(files, tmp_path / "work", deidentify=False))
    if not combined and fmt == "nifti":  # named by the file, which says it already
        ways["Skull"] = (ways["Skull"][0], "Skull estimated", *ways["Skull"][2:])
        ways["Opened"] = (ways["Opened"][0], "Opened simulated", *ways["Opened"][2:])
    assert sorted(found) == sorted((name, notes, simulated) for _, name, notes, simulated in ways.values())


BY_NAME = {
    "estimated": "Its file name says that it was estimated, not found in the images.",
    "simulated": "Its file name says that it was simulated, so it may not show the anatomy in the images.",
}


@pytest.mark.parametrize(
    ("name", "shown", "word"),
    [
        ("SAMPLE Skull_estimated_2.nii.gz", "Skull", "estimated"),
        ("SAMPLE brain_simulated.nii.gz", "Brain", "simulated"),
        ("SAMPLE craniotomy_simulated_v2.nii.gz", "craniotomy", "simulated"),
        ("SAMPLE plate-simulated.nii", "plate", "simulated"),
        ("Estimated brain.nii", "Brain", "estimated"),
        ("brain_not_simulated.nii", "brain", None),
    ],
)
def test_what_only_the_name_of_a_file_says_of_a_mask_is_not_taken_for_its_own_statement(
    tmp_path: Path, name: str, shown: str, word: str | None
) -> None:
    """Any program or person can have given it. Without identifying texts nothing else of it is kept."""
    mask = np.zeros((20, 20, 20), dtype=np.uint8)
    mask[5:10, 5:10, 5:10] = 1
    nib.save(nib.Nifti1Image(mask, np.diag([2, 2, 2, 1.0])), tmp_path / name)
    notes = [BY_NAME[word]] if word else []
    found = _told(ingest([tmp_path / name], tmp_path / "work"))
    assert found == [(f"{shown}, {word}" if word else shown, notes, False)]
    [(whole, again, simulated)] = _told(ingest([tmp_path / name], tmp_path / "whole", deidentify=False))
    assert again == notes and not simulated and (word or "not simulated") in whole.lower()


def test_the_name_of_a_file_tells_which_of_its_masks_was_estimated(tmp_path: Path) -> None:
    """Its header only says that one of them was. Somebody has taken it out of the file with all of them."""
    mask = np.zeros((20, 20, 20), dtype=np.uint8)
    mask[5:10, 5:10, 5:10] = 1
    image = nib.Nifti1Image(mask, np.diag([2, 2, 2, 1.0]))
    image.header["descrip"] = b"NeurOptra, not for clinical use: partly estimated"
    nib.save(image, tmp_path / "tumor_estimated.nii")
    note = "Its file says that some of its masks were estimated, but not which."
    assert _told(ingest([tmp_path / "tumor_estimated.nii"], tmp_path / "work")) == [
        ("Tumor, estimated", [note, BY_NAME["estimated"]], False)
    ]


@pytest.mark.parametrize("combined", [True, False], ids=["one file", "a file each"])
@pytest.mark.parametrize("fmt", ["nifti", "nrrd"])
def test_a_name_in_a_file_of_neuroptra_is_no_statement_of_the_file_either(
    tmp_path: Path, fmt: str, combined: bool
) -> None:
    """The word stays in the name. That of a single mask has become the name of its file."""
    mask = np.zeros((48, 64, 33), dtype=np.uint8)
    mask[5:10, 20:30, 10:20] = 1
    masks = [("Brain, simulated", "brain", "#33cc77", mask, MaskOrigin("imported"))]
    found = _told(ingest(_exported(tmp_path, masks, fmt, combined), tmp_path / "work"))
    assert found == [("Brain, simulated", [] if combined else [BY_NAME["simulated"]], False)]


def test_a_dicom_segmentation_of_another_program_says_that_it_was_made_automatically(tmp_path: Path) -> None:
    mask = np.zeros((48, 64, 33), dtype=np.uint8)
    mask[10:20, 20:30, 10:20] = 1
    [path] = _exported(tmp_path, [("Skull", "skull", "#33cc77", mask)], "dicom-seg", True)
    image = pydicom.dcmread(path)
    image.Manufacturer, image.SegmentSequence[0].SegmentAlgorithmType = "Maker", "AUTOMATIC"
    image.save_as(path)
    assert _told(ingest([path], tmp_path / "work")) == [("Skull", [BY_PROGRAM + "."], False)]


def test_masks_in_one_file_without_its_list_say_that_some_were_estimated(tmp_path: Path) -> None:
    masks = []
    for number, method in enumerate(("manual", "estimated")):
        mask = np.zeros((48, 64, 33), dtype=np.uint8)
        mask[10 * number + 1 : 10 * number + 6, 20:30, 10:20] = 1
        masks.append((f"Part {number}", "custom", "#33cc77", mask, MaskOrigin(method)))  # type: ignore[arg-type]
    image, _ = _exported(tmp_path, masks, "nifti", True)
    note = "Its file says that some of its masks were estimated, but not which."
    assert _told(ingest([image], tmp_path / "work")) == [
        ("Label 1", [note], False),
        ("Label 2", [note], False),
    ]


def test_a_mask_that_lost_voxels_to_a_later_one_in_its_file_says_so(tmp_path: Path) -> None:
    brain, tumor = np.zeros((2, 48, 64, 33), dtype=np.uint8)
    brain[5:40, 10:50, 5:25], tumor[10:20, 20:30, 10:20] = 1, 1
    masks = [("Brain", "brain", "#33cc77", brain), ("Tumor", "tumor", "#cc3377", tumor)]
    found = ingest(_exported(tmp_path, masks, "nifti", True), tmp_path / "work").masks
    assert [item.mask.data.sum() for item in found] == [35 * 40 * 20 - 1000, 1000]
    note = (
        "Its file holds only one mask at every voxel. Masks that come after this one took over 1,000 voxels "
        "of earlier ones, so this one can be smaller than it was."
    )
    assert [note in item.mask.limitations for item in found] == [True, False]


@pytest.mark.parametrize("fmt", ["nifti", "nrrd", "layers", "dicom-seg"])
def test_an_empty_mask_of_a_file_is_named(tmp_path: Path, fmt: str) -> None:
    empty, full = np.zeros((2, 48, 64, 33), dtype=np.uint8)
    full[10:20, 20:30, 10:20] = 1
    masks = [("Tumor", "tumor", "#33cc77", full), ("Edema", "edema", "#cc3377", empty)]
    if fmt == "layers":  # a third one that overlaps with the first
        masks.append(("Brain", "brain", "#3377cc", full))
    files = _exported(tmp_path, masks, "nrrd" if fmt == "layers" else fmt, True)
    found = ingest(files, tmp_path / "work")
    assert [item.mask.name for item in found.masks] == (["Tumor", "Brain"] if fmt == "layers" else ["Tumor"])
    [text] = [warning.message for warning in found.warnings if warning.code == "empty_mask"]
    assert text == "'Peritumoral edema' holds no voxel and was left out."


@pytest.mark.parametrize("deidentify", [True, False])
@pytest.mark.parametrize("name", ["Background", "Clear Label", "Hintergrund"])
def test_the_background_of_a_label_map_is_not_called_an_empty_mask(
    tmp_path: Path, name: str, deidentify: bool
) -> None:
    files = Series(tmp_path / "in", rows=32, columns=32, offsets=np.arange(0, 18, 3.0)).write()
    _label_map(files, tmp_path / "seg.dcm", ExplicitVRLittleEndian)
    image = pydicom.dcmread(tmp_path / "seg.dcm")
    first = image.SegmentSequence[0]
    assert (first.SegmentNumber, first.SegmentLabel, image.PixelPaddingValue) == (0, "Background", 0)
    first.SegmentLabel = first.SegmentedPropertyTypeCodeSequence[0].CodeMeaning = name
    image.save_as(tmp_path / "seg.dcm")
    found = ingest([*files, tmp_path / "seg.dcm"], tmp_path / "work", deidentify=deidentify)
    assert len(found.masks) == 2 and "empty_mask" not in codes(found.warnings)


def test_labels_beyond_the_largest_ones_are_not_called_empty(tmp_path: Path) -> None:
    masks = np.zeros((71, 20, 20, 20), dtype=np.uint8)
    for number in range(70):
        masks[number].reshape(-1)[10 * number : 10 * number + (9 if number < 64 else 3)] = 1
    items = [(f"Part {number}", "custom", "#33cc77", mask) for number, mask in enumerate(masks)]
    for name, content in export_masks(items, np.eye(4), None, [], "nifti", True):
        (tmp_path / name).write_bytes(content)
    found = ingest(
        [tmp_path / "segmentation.nii.gz", tmp_path / "segmentation_labels.json"],
        tmp_path / "work",
        deidentify=False,
    )
    assert [item.mask.name for item in found.masks] == [f"Part {number}" for number in range(64)]
    told = {warning.code: warning.message for warning in found.warnings}
    assert told["empty_mask"] == "'Part 70' holds no voxel and was left out."
    assert told["labels_left_out"].startswith("The label map has more than 64 labels.")


def test_a_segment_with_the_number_zero_is_named_unless_it_is_the_background(tmp_path: Path) -> None:
    """Voxels with the value 0 are never read. Without the padding value, they can stand for a structure."""
    files = Series(tmp_path / "in", rows=32, columns=32, offsets=np.arange(0, 18, 3.0)).write()
    _label_map(files, tmp_path / "seg.dcm", ExplicitVRLittleEndian)
    image = pydicom.dcmread(tmp_path / "seg.dcm")
    del image.PixelPaddingValue
    first = image.SegmentSequence[0]
    first.SegmentLabel = first.SegmentedPropertyTypeCodeSequence[0].CodeMeaning = "Brain"
    image.save_as(tmp_path / "seg.dcm")
    found = ingest([*files, tmp_path / "seg.dcm"], tmp_path / "work")
    [note] = [warning.message for warning in found.warnings if warning.code == "empty_mask"]
    assert len(found.masks) == 2 and "Brain" in note


@pytest.mark.parametrize("described", [False, True])
def test_a_label_map_can_have_another_value_than_zero_outside_of_its_segments(
    tmp_path: Path, described: bool
) -> None:
    files = Series(tmp_path / "in", rows=32, columns=32, offsets=np.arange(0, 18, 3.0)).write()
    labels = _label_map(files, tmp_path / "seg.dcm", ExplicitVRLittleEndian)
    image = pydicom.dcmread(tmp_path / "seg.dcm")
    image.PixelData = np.where(image.pixel_array == 0, 255, image.pixel_array - 1).astype(np.uint8).tobytes()
    image.PixelPaddingValue = 255
    for segment, number in zip(image.SegmentSequence, (255, 0, 1), strict=True):
        segment.SegmentNumber = number
    if described:
        image.SegmentSequence[0].SegmentLabel = "Exterior"
    else:
        del image.SegmentSequence[0]
    image.save_as(tmp_path / "seg.dcm")
    found = ingest([*files, tmp_path / "seg.dcm"], tmp_path / "work", deidentify=False)
    sizes = {item.mask.name: np.count_nonzero(item.mask.data) for item in found.masks}
    assert sizes == {"Tumor": np.count_nonzero(labels == 1), "Edema": np.count_nonzero(labels == 2)}
    assert "empty_mask" not in codes(found.warnings)


def test_a_label_map_whose_segment_has_the_number_of_what_lies_outside_keeps_it(tmp_path: Path) -> None:
    """The header contradicts itself: 1 is the value outside of the segments and that of the tumor."""
    files = Series(tmp_path / "in", rows=32, columns=32, offsets=np.arange(0, 18, 3.0)).write()
    labels = _label_map(files, tmp_path / "seg.dcm", ExplicitVRLittleEndian)
    image = pydicom.dcmread(tmp_path / "seg.dcm")
    image.PixelPaddingValue = 1
    image.save_as(tmp_path / "seg.dcm")
    found = ingest([*files, tmp_path / "seg.dcm"], tmp_path / "work", deidentify=False)
    sizes = {item.mask.name: np.count_nonzero(item.mask.data) for item in found.masks}
    assert sizes == {"Tumor": np.count_nonzero(labels == 1), "Edema": np.count_nonzero(labels == 2)}


# ------------------------------------------------------------------ what is no fault of the files


NO_SPACE = OSError(28, "No space left on device")
NO_MEMORY = OSError(12, "Cannot allocate memory")


@pytest.mark.parametrize("problem", [MemoryError(), NO_SPACE, OSError(5, "Input/output error")])
@pytest.mark.parametrize(
    "where",
    [
        "an archive",
        "reading an image",
        "its pixels",
        "the cleaned copy",
        "building a volume",
        "a NIfTI file",
        "a segmentation",
    ],
)
def test_a_lack_of_memory_or_space_is_not_called_a_damaged_file(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, where: str, problem: Exception
) -> None:
    """The job then says what it was and keeps the files, so that somebody can try again."""
    module, name = {
        "an archive": (archive._Budget, "add"),
        "reading an image": (dicom_read, "with_pixels"),
        "its pixels": (dicom_read, "decoded"),
        "the cleaned copy": (dicom_read, "write_deidentified"),
        "building a volume": (dicom_read, "_assemble"),
        "a NIfTI file": (ingest_module, "read_nifti"),
        "a segmentation": (dicom_seg, "with_pixels"),
    }[where]

    def fails(*_: object, **__: object) -> None:
        raise problem

    monkeypatch.setattr(module, name, fails)
    if where == "a NIfTI file":
        files = [tmp_path / "scan.nii.gz"]
        nib.save(nib.Nifti1Image(np.ones((8, 8, 8), dtype=np.int16), np.eye(4)), files[0])
    else:
        files = Series(tmp_path / "in", offsets=np.arange(0, 21, 3.0)).write()
    if where == "an archive":
        with zipfile.ZipFile(tmp_path / "images.zip", "w") as packed:
            packed.write(files[0], "image")
        files = [tmp_path / "images.zip"]
    elif where == "a segmentation":  # also if there is another copy, which could be read
        files += [tmp_path / "seg.dcm", tmp_path / "copy.dcm"]
        _label_map(files[:-2], files[-2], ExplicitVRLittleEndian)
        shutil.copy(files[-2], files[-1])
    with pytest.raises(type(problem)):
        ingest(files, tmp_path / "work")


@pytest.mark.parametrize("problem", [MemoryError(), NO_SPACE, NO_MEMORY])
@pytest.mark.parametrize("name", ["scan.nii", "scan.hdr", "tract.tck", "tract.trk"])
def test_a_reader_without_memory_or_space_does_not_call_its_file_damaged(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, name: str, problem: Exception
) -> None:
    """The same inside the readers, which explain by themselves what is wrong with a file."""
    step = {
        "scan.nii": "nibabel.arrayproxy.ArrayProxy.get_unscaled",
        "scan.hdr": "neuroptra.imaging.nifti.voxel_bytes",
        "tract.tck": "neuroptra.imaging.tract_read._read_tck",
        "tract.trk": "neuroptra.imaging.tract_read._read_trk",
    }[name]
    files = [tmp_path / name]
    if name.startswith("scan"):
        kind = nib.Nifti1Pair if name.endswith("hdr") else nib.Nifti1Image
        nib.save(kind(np.ones((8, 8, 8), dtype=np.int16), np.eye(4)), files[0])
        files += [tmp_path / "scan.img"] if kind is nib.Nifti1Pair else []
    else:
        line = np.arange(30, dtype=np.float32).reshape(-1, 3)
        nib.streamlines.save(nib.streamlines.Tractogram([line], affine_to_rasmm=np.eye(4)), str(files[0]))

    def fails(*_: object, **__: object) -> None:
        raise problem

    with monkeypatch.context() as patch:
        patch.setattr(step, fails)
        with pytest.raises(type(problem)):
            ingest(files, tmp_path / "work")
        problem = ValueError("damaged")  # of any other kind, it is one of the file
        [(_, reason)] = ingest(files, tmp_path / "again").rejected
        assert "damaged" in reason or "ends before all voxels were read" in reason


@pytest.mark.parametrize("name", ["scan.nii", "scan.hdr"])
def test_a_file_that_was_cut_off_is_damaged_however_little_memory_there_is(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, name: str
) -> None:
    """It is refused before memory is taken for what its header announces, which can be far more."""
    image = nib.Nifti1Pair if name.endswith("hdr") else nib.Nifti1Image
    nib.save(image(np.ones((8, 8, 8), dtype=np.int16), np.eye(4)), tmp_path / name)
    files = [tmp_path / name, *([tmp_path / "scan.img"] if name.endswith("hdr") else [])]
    files[-1].write_bytes(files[-1].read_bytes()[:-200])

    def fails(*_: object) -> None:
        raise MemoryError

    monkeypatch.setattr("nibabel.arrayproxy.ArrayProxy.get_unscaled", fails)
    [(_, reason)] = ingest(files, tmp_path / "work").rejected
    assert reason == "The file ends before all voxels were read. Copy or export it again."


@pytest.mark.parametrize("problem", [NO_SPACE, OSError(5, "Input/output error")])
@pytest.mark.parametrize("read", [0, 3])
def test_a_disk_that_fails_while_a_header_is_read_is_no_fault_of_the_file(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, read: int, problem: Exception
) -> None:
    files, real, done = Series(tmp_path / "in", offsets=np.arange(0, 21, 3.0)).write(), pydicom.dcmread, []

    def fails(*arguments: Any, **options: Any) -> Dataset:
        done.append(1)
        if len(done) > read:
            raise problem
        return real(*arguments, **options)

    monkeypatch.setattr(dicom_headers.pydicom, "dcmread", fails)
    with pytest.raises(OSError, match=str(problem.args[1])):
        ingest(files, tmp_path / "work")


def test_an_error_of_a_decoder_without_a_number_is_one_of_the_file(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    def fails(*_: object, **__: object) -> None:
        raise OSError("broken data stream when reading image file")

    monkeypatch.setattr(dicom_read, "decoded", fails)
    found = ingest(Series(tmp_path / "in", offsets=np.arange(0, 21, 3.0)).write(), tmp_path / "work")
    assert found.volumes == [] and len(found.rejected) == 1


# --------------------------------------------------------------- images that are there more than once


def _numbered(uid: Callable[[int], str]) -> Callable[[int, Dataset], Dataset]:
    def change(number: int, image: Dataset) -> Dataset:
        image.SOPInstanceUID = image.file_meta.MediaStorageSOPInstanceUID = uid(number)
        return image

    return change


def test_two_series_with_the_same_identifiers_of_their_images_are_both_read(tmp_path: Path) -> None:
    """Some programs that remove names derive the identifier of an image from its number."""
    change = _numbered(lambda number: f"1.2.3.4.{number + 1}")
    files = Series(tmp_path / "a", header={"SeriesDescription": "AX T1"}).write(change)
    files += Series(tmp_path / "b", ramp, header={"SeriesDescription": "AX T2"}).write(change)
    found = ingest(files, tmp_path / "work")
    assert [volume.data.shape for volume in found.volumes] == [(48, 64, 33)] * 2
    assert "duplicate_files" not in codes(found.warnings)


def test_a_series_whose_images_share_one_identifier_is_read(tmp_path: Path) -> None:
    files = Series(tmp_path / "in").write(_numbered(lambda _: "1.2.3.4"))
    found = ingest(files, tmp_path / "work")
    assert only(found).data.shape == (48, 64, 33) and "duplicate_files" not in codes(found.warnings)


@pytest.mark.parametrize("first", ["damaged", "sound"])
@pytest.mark.parametrize("deidentify", [True, False])
def test_the_sound_copy_of_a_damaged_image_is_used(tmp_path: Path, first: str, deidentify: bool) -> None:
    files = Series(tmp_path / "a").write()
    (tmp_path / "b").mkdir()
    copies = [Path(shutil.copy(path, tmp_path / "b" / path.name)) for path in files]
    files[10].write_bytes(files[10].read_bytes()[:-3000])
    found = ingest(
        files + copies if first == "damaged" else copies + files, tmp_path / "work", deidentify=deidentify
    )
    volume = only(found)
    assert volume.data.max(axis=(0, 1)).all() and not codes(volume.warnings) & {
        "missing_slices",
        "lost_images",
    }
    assert found.rejected == [] and len(volume.source_files) == 33
    assert all(not path.exists() or path.stat().st_size > 6000 for path in volume.source_files)
    [note] = [warning.message for warning in found.warnings if warning.code == "duplicate_files"]
    assert note == "33 images were contained twice in the upload and were imported once."


@pytest.mark.parametrize("first", ["sound", "cut", "an image less in its header"])
def test_the_sound_copy_of_a_damaged_segmentation_is_used(tmp_path: Path, first: str) -> None:
    files = Series(tmp_path / "in", rows=32, columns=32, offsets=np.arange(0, 18, 3.0)).write()
    paths = [tmp_path / "a.dcm", tmp_path / "b.dcm"]
    _label_map(files, paths[0], ExplicitVRLittleEndian)
    whole = ingest([*files, paths[0]], tmp_path / "whole")
    shutil.copy(*paths)
    if first == "cut":
        paths[0].write_bytes(paths[0].read_bytes()[:-400])
    elif first != "sound":
        image = pydicom.dcmread(paths[0])
        image.PerFrameFunctionalGroupsSequence = image.PerFrameFunctionalGroupsSequence[1:]
        image.NumberOfFrames -= 1
        image.save_as(paths[0])
    found = ingest([*files, *paths], tmp_path / "work")
    assert found.rejected == [] and len(found.masks) == 2
    for a, b in zip(whole.masks, found.masks, strict=True):
        assert a.mask.name == b.mask.name and np.array_equal(a.mask.data, b.mask.data)
    [note] = [warning.message for warning in found.warnings if warning.code == "duplicate_files"]
    assert note == "A segmentation was contained more than once in the upload and was imported once."


def test_a_segmentation_that_is_damaged_in_every_copy_is_not_called_imported(tmp_path: Path) -> None:
    files = Series(tmp_path / "in", rows=32, columns=32, offsets=np.arange(0, 18, 3.0)).write()
    _label_map(files, tmp_path / "a.dcm", ExplicitVRLittleEndian)
    shutil.copy(tmp_path / "a.dcm", tmp_path / "b.dcm")
    for name, lost in (("a.dcm", 400), ("b.dcm", 2000)):
        (tmp_path / name).write_bytes((tmp_path / name).read_bytes()[:-lost])
    found = ingest([*files, tmp_path / "a.dcm", tmp_path / "b.dcm"], tmp_path / "work")
    assert [*map(tuple, found.rejected)] == [("a.dcm", "The segmentation object is damaged or incomplete.")]
    assert found.masks == [] and "duplicate_files" not in codes(found.warnings)


@pytest.mark.parametrize("order", ["upward", "downward", "every second first"])
def test_a_series_that_lost_its_middle_says_so_on_both_parts(tmp_path: Path, order: str) -> None:
    """A gap this wide is not left empty. Without a word, nobody would know that two series are one."""
    offsets = [3.0 * n for n in range(100)][:: -1 if order == "downward" else 1]

    def cut(number: int, image: Dataset) -> Dataset | None:
        if order == "every second first":
            image.InstanceNumber = number // 2 + 1 + 50 * (number % 2)
        return None if 40 <= number < 60 else image

    series = Series(tmp_path / "in", ramp, rows=16, columns=12, offsets=offsets)
    series.header["SeriesDescription"] = "AX T1"
    volumes = ingest(series.write(cut), tmp_path / "work").volumes
    assert [volume.data.shape[2] for volume in volumes] == [40, 40]
    assert [volume.description for volume in volumes] == ["AX T1 (part 1 of 2)", "AX T1 (part 2 of 2)"]
    for volume in volumes:
        [note] = [warning for warning in volume.warnings if warning.code == "series_in_parts"]
        assert note.severity == "warning" and note.message == (
            "The series has a gap of 63 mm in which 20 images are missing, so its parts were imported one by "
            "one. Upload the complete series."
        )


def test_a_series_with_two_wide_gaps_names_both(tmp_path: Path) -> None:
    series = Series(tmp_path / "in", ramp, rows=16, columns=12, offsets=[3.0 * n for n in range(120)])
    files = series.write(lambda number, image: None if 20 <= number < 45 or 70 <= number < 95 else image)
    notes = [note.message for volume in ingest(files, tmp_path / "work").volumes for note in volume.warnings]
    told = "The series has 2 gaps of up to 78 mm in which 50 images are missing"
    assert sum(note.startswith(told) for note in notes) == 3


def test_a_dynamic_series_that_lost_its_middle_counts_the_images_of_all_points_in_time(
    tmp_path: Path,
) -> None:
    told = OF_A_VOLUME["temporal position"]
    files = _part_of_volumes(tmp_path / "in", lambda n: (n - 1) % 60 // 20 != 1, told, volumes=3, slices=60)
    volumes = ingest(files, tmp_path / "work").volumes
    assert [volume.data.shape[2:] for volume in volumes] == [(20, 3), (20, 3)]
    notes = [warning.message for volume in volumes for warning in volume.warnings]
    assert sum("in which 60 images are missing" in note for note in notes) == 2


@pytest.mark.parametrize("numbered", ["one after the other", "in turn", "each from one"])
@pytest.mark.parametrize("what", ["two echoes", "magnitude and phase", "two kernels"])
def test_every_part_of_a_series_with_two_kinds_of_images_says_that_its_middle_is_missing(
    tmp_path: Path, what: str, numbered: str
) -> None:
    tags = DIFFERENT[what][0] if what in DIFFERENT else lambda n: {"ConvolutionKernel": ["H30", "H60"][n]}
    more = {} if what in DIFFERENT else {"Modality": "CT"}
    files = _part_of_volumes(
        tmp_path / "in",
        lambda n: not 20 <= (n - 1) % 60 < 40,
        tags,
        slices=60,
        SeriesDescription="AX",
        **more,
    )
    for path in files:
        image = pydicom.dcmread(path)
        kind, place = divmod(image.InstanceNumber - 1, 60)
        if numbered != "one after the other":
            image.InstanceNumber = place + 1 if numbered == "each from one" else 2 * place + kind + 1
        image.save_as(path)
    volumes = ingest(files, tmp_path / "work").volumes
    assert [volume.data.shape[2] for volume in volumes] == [20] * 4
    for number, volume in enumerate(volumes):
        assert volume.description.endswith(f"part {number % 2 + 1} of 2)")
        [note] = [warning.message for warning in volume.warnings if warning.code == "series_in_parts"]
        assert "has a gap of 63 mm in which 20 images are missing" in note


@pytest.mark.parametrize("numbered", ["one after the other", "in turn", "each from one"])
@pytest.mark.parametrize("cut", [0, 1])
def test_a_kind_of_images_that_lost_its_middle_says_so_beside_a_complete_one(
    tmp_path: Path, cut: int, numbered: str
) -> None:
    files = _part_of_volumes(
        tmp_path / "in",
        lambda n: (n - 1) // 60 != cut or not 20 <= (n - 1) % 60 < 40,
        DIFFERENT["two echoes"][0],
        slices=60,
    )
    for path in files:
        image = pydicom.dcmread(path)
        kind, place = divmod(image.InstanceNumber - 1, 60)
        if numbered != "one after the other":
            image.InstanceNumber = place + 1 if numbered == "each from one" else 2 * place + kind + 1
        image.save_as(path)
    volumes = ingest(files, tmp_path / "work").volumes
    told = {volume.data.shape[2]: [] for volume in volumes}
    for volume in volumes:
        told[volume.data.shape[2]] += [note.message for note in volume.warnings if "missing" in note.message]
    assert len(volumes) == 3 and told[60] == [] and len(told[20]) == 2
    assert all("has a gap of 63 mm in which 20 images are missing" in message for message in told[20])


@pytest.mark.parametrize(
    ("thin", "gap", "above", "thick"),
    [((12, 1.25), 5.0, 12, (26, 5.0)), ((20, 1.0), 4.0, 10, (35, 4.0)), ((10, 2.0), 10.0, 10, (25, 10.0))],
)
def test_a_gap_as_wide_as_the_distance_of_most_slices_costs_nothing(
    tmp_path: Path, thin: tuple[int, float], gap: float, above: int, thick: tuple[int, float]
) -> None:
    """Two blocks of thin slices and a stretch of thick ones, numbered without a gap: no image is missing."""
    (count, step), (more, apart) = thin, thick
    steps = [0.0, *[step] * (count - 1), gap, *[step] * (above - 1), *[apart] * more]
    series = Series(tmp_path / "in", ramp, rows=16, columns=12, modality="CT", offsets=np.cumsum(steps))
    found = ingest(series.write(), tmp_path / "work")
    assert found.rejected == [] and len(found.volumes) == 2
    assert not any("series_in_parts" in codes(volume.warnings) for volume in found.volumes)


def test_images_that_are_missing_among_thick_slices_are_not_measured_by_thin_ones(tmp_path: Path) -> None:
    offsets = [2.0 * n for n in range(28)] + [54 + 5.0 * n for n in range(1, 31)]
    series = Series(tmp_path / "in", ramp, rows=16, columns=12, offsets=offsets)
    files = series.write(lambda number, image: None if 36 <= number < 48 else image)
    volumes = ingest(files, tmp_path / "work").volumes
    notes = [note.message for volume in volumes for note in volume.warnings if note.code == "series_in_parts"]
    assert len(volumes) == len(notes) == 2
    assert all("has a gap of 65 mm in which 12 images are missing" in note for note in notes)


def test_a_gap_across_which_the_numbers_run_on_is_not_said_to_lack_images(tmp_path: Path) -> None:
    """Images are missing within the upper block, and its volume says so."""
    offsets = [3.0 * n for n in range(20)] + [117 + 3.0 * n for n in range(40)]
    series = Series(tmp_path / "in", ramp, rows=16, columns=12, offsets=offsets)
    files = series.write(lambda number, image: None if 40 <= number < 50 else image)
    lower, upper = ingest(files, tmp_path / "work").volumes
    assert lower.data.shape[2] == 20 and not codes(lower.warnings) & {"series_in_parts", "missing_slices"}
    assert "missing_slices" in codes(upper.warnings) and "series_in_parts" not in codes(upper.warnings)


@pytest.mark.parametrize("numbers", ["run on", "start at another thousand"])
def test_parts_that_were_scanned_one_by_one_are_not_called_incomplete(tmp_path: Path, numbers: str) -> None:
    offsets = [3.0 * n for n in range(20)] + [200 + 3.0 * n for n in range(20)]

    def renumber(number: int, image: Dataset) -> Dataset:
        if number >= 20 and numbers != "run on":
            image.InstanceNumber += 1000
        return image

    series = Series(tmp_path / "in", ramp, rows=16, columns=12, offsets=offsets)
    volumes = ingest(series.write(renumber), tmp_path / "work").volumes
    assert len(volumes) == 2 and not any("series_in_parts" in codes(volume.warnings) for volume in volumes)


# --------------------------------------------------------------------- words that turn a name around


@pytest.mark.parametrize(
    ("name", "enhanced", "shown"),
    [
        ("T1 C-", False, "T1 noncontrast"),
        ("T1 -C", False, "T1 noncontrast"),
        ("T1 (C-)", False, "T1 noncontrast"),
        ("T1-C", None, "T1"),  # a minus or a hyphen: nobody can tell
        ("T1 - C", None, "T1"),
        ("T1 C+", True, "T1 C+"),
        ("T1 C-/C+", None, "T1 noncontrast C+"),
        ("T1 NOT ENHANCED", False, "T1 NOT ENHANCED"),
        ("ax t1 before gad", False, "ax t1 before gad"),
        ("T1 POST RADIATION", None, "T1 POST RADIATION"),
        ("AX T1 POST RADIAL VIBE", True, "AX T1 POST VIBE"),
        ("AX T1 POST SURGERY", None, "AX T1 POST SURGERY"),
        ("AX T1 POST OP", None, "AX T1 POSTOP"),
        ("T1 W/O FS +C", True, "T1 without FS +C"),
        ("T1 +C W/O FS", True, "T1 +C without FS"),
        ("T1 W/O FAT SAT POST GAD", True, "T1 without FAT SAT POST GAD"),
        ("T1 POST GAD W/O FAT SAT", True, "T1 POST GAD without FAT SAT"),
        ("T1 W/O", False, "T1 without"),
        ("AX T2 NOT FAT SAT", None, "AX T2 NOT FAT SAT"),
        ("AX T1 after Miller, not good", None, "AX T1"),
        ("SAG T1 C-SPINE", None, "SAG T1 SPINE"),
        # The same with the other names of contrast agent
        *(
            (f"T1 {name}", False, "T1 noncontrast")
            for name in ("GD-", "-GD", "CE(-)", "CE-", "KM-", "KM (-)")
        ),
        *((f"T1 {name}", False, "T1 noncontrast") for name in ("C -", "C minus", "minus Gd", "GAD: NO")),
        *((f"T1 Contrast: {word}", False, "T1 noncontrast") for word in ("none", "NO", "negative")),
        ("T1 CONTRAST NOT GIVEN", False, "T1 noncontrast"),
        ("T1_GD-_AX", False, "T1 noncontrast AX"),
        ("T1GD-", False, "T1 noncontrast"),
        ("T1 no Dotarem", False, "T1 no contrast"),
        ("T1 W/O KM", False, "T1 without contrast"),
        ("T1 ohne Gd", False, "T1 noncontrast"),
        ("T1 mit und ohne Gd", None, "T1 Gd"),
        ("T1 mit+ohne KM", None, "T1"),
        ("T1_ohne_KM / mit KM", None, "T1"),
        ("T1 GD", True, "T1 GD"),
        ("T1 +GD", True, "T1"),
        ("T1-GD", True, "T1 GD"),
        ("T1 GD - AX", True, "T1 GD AX"),
        ("T1 POST GAD -", True, "T1 POST GAD"),
        ("T1 KM", True, "T1"),
        ("T1 CE-MPRAGE", True, "T1 MPRAGE"),
        ("T1 GD NO FS", True, "T1 GD NO FS"),
        ("T1 C- C+", None, "T1 noncontrast C+"),
        ("T1 GD-/GD+", None, "T1 noncontrast GD+"),
        ("T1 GD +/-", None, "T1 GD with without"),
        ("T1 pre/post", None, "T1 pre post"),
        # Images that were subtracted are not those without the agent
        ("AX T1 GAD minus T1", True, "AX T1 GAD minus T1"),
        ("T1 FS GAD MINUS T1 FS", True, "T1 FS GAD MINUS T1 FS"),
        ("T1 CE minus T1", True, "T1 minus T1"),
        ("SUB T1 CONTRAST MINUS PRECONTRAST", True, "T1 CONTRAST MINUS PRECONTRAST"),
        ("T1 GD MINUS PRE", None, "T1 GD MINUS PRE"),
        ("T1 pre minus Gd", None, "T1 pre minus Gd"),
        ("T1 KM minus nativ", None, "T1 minus"),
        ("T1 C minus AX", False, "T1 noncontrast AX"),
        ("AX T1 GAD minus AX T1", True, "AX T1 GAD minus AX T1"),
        ("3D T1 CE minus 3D T1", True, "3D T1 minus 3D T1"),
        (
            "AX T1 POST CONTRAST MINUS AX T1 PRE CONTRAST",
            None,
            "AX T1 POST CONTRAST MINUS AX T1 PRE CONTRAST",
        ),
        # A hyphen that only separates: the word before the agent tells
        ("T1 WITH CONTRAST- AXIAL", True, "T1 WITH CONTRAST AXIAL"),
        ("T1 W/ CONTRAST- SAG", True, "T1 with CONTRAST SAG"),
        ("T1 WITH IV CONTRAST- AX", True, "T1 WITH CONTRAST AX"),
        ("T1 MIT KM- TRA", True, "T1 TRA"),
        ("AX T1 POST GAD- BRAIN", True, "AX T1 POST GAD BRAIN"),
        ("T1 WITHOUT CONTRAST- AX", False, "T1 WITHOUT CONTRAST AX"),
        ("T1 PRE CONTRAST- FS", False, "T1 PRE CONTRAST FS"),
        ("T1 CE- AX", False, "T1 noncontrast AX"),
        ("T1 GD- DTPA", True, "T1 GD"),
        # What is given, and how
        ("AX T1 NO IV CONTRAST", False, "AX T1 NO CONTRAST"),
        ("AX T1 Magnevist", True, "AX T1"),
        ("AX T1 no Magnevist", False, "AX T1 no contrast"),
        ("T1 W/O I.V. CONTRAST", False, "T1 without CONTRAST"),
        ("T1 NO INTRAVENOUS KM", False, "T1 NO contrast"),
        ("T1 ohne i.v. KM", False, "T1 noncontrast"),
        ("T1 kein KM", False, "T1 noncontrast"),
        ("T1 WITH IV CONTRAST", True, "T1 WITH CONTRAST"),
        ("AX T1 CONTRAST AGENT: NONE", False, "AX T1 noncontrast"),
        ("T1 contrast medium none", False, "T1 noncontrast"),
        ("T1 contrast agent not given", False, "T1 noncontrast"),
        ("T1 contrast agent", True, "T1 contrast"),
    ],
)
def test_a_name_says_whether_contrast_agent_was_given(name: str, enhanced: bool | None, shown: str) -> None:
    assert naming.mentions_contrast(name) is enhanced
    assert naming.sequence_from_text(name) == ("T2" if "T2" in name else "T1C" if enhanced else "T1")
    assert naming.clean_description(name) == shown


@pytest.mark.parametrize(
    ("name", "shown"),
    [
        ("CT no Miller brain", "CT no brain"),
        ("Tumor: no", "Tumor no"),
        ("Tumor no hemorrhage", "Tumor no hemorrhage"),
        ("Tumor no Miller", "Tumor"),
    ],
)
def test_a_no_stays_before_the_word_that_it_can_belong_to(name: str, shown: str) -> None:
    """Without it the name would say the opposite. Where nothing of that is shown, it goes as well."""
    assert naming.clean_description(name) == shown


@pytest.mark.parametrize(
    ("text", "given"),
    [("none given", False), ("not given", False), ("GADAVIST", True), ("Non-ionic iodine", True)],
)
def test_the_field_for_the_contrast_agent_can_say_that_there_was_none(text: str, given: bool) -> None:
    assert agent_given(text) is given


@pytest.mark.parametrize(
    ("name", "shown", "structure"),
    [
        ("Not tumor", "Not tumor", "custom"),
        ("No tumor", "No tumor", "custom"),
        ("Tumor", "Tumor", "tumor"),
        ("No. 3 tumor", "Tumor", "tumor"),
        # Nor is a mask called after what it leaves out
        ("Tumor no edema", "Tumor no edema", "custom"),
        ("Tumor wo edema", "Tumor wo edema", "custom"),
        ("Tumor w/o edema", "Tumor without edema", "custom"),
        ("w/o tumor", "without tumor", "custom"),
        ("Tumor (edema excluded)", "Tumor edema excluded", "custom"),
        ("Tumor excluding edema", "Tumor excluding edema", "custom"),
        ("Brain excl. tumor", "Brain excl tumor", "custom"),
        ("Brain minus tumor", "Brain minus tumor", "custom"),
        ("Brain no tumor", "Brain no tumor", "custom"),
        ("Healthy tissue no tumor", "tissue no tumor", "custom"),
        ("Tumor no. 2", "Tumor", "tumor"),
        ("Patient no 3 tumor", "Tumor", "tumor"),
        ("Patient no. K17 tumor", "Tumor", "tumor"),
        ("Pat no XY12 tumor", "Tumor", "tumor"),
        ("Case No Smith Tumor", "Tumor", "tumor"),
        ("Patient no tumor", "no tumor", "custom"),
        ("Study no. Brain", "Brain", "brain"),
        ("Brain.no.tumor", "Brain no tumor", "custom"),
        ("Tumor No II", "Tumor (II)", "tumor"),
        ("Lesion No B", "Tumor (lesion)", "tumor"),
        ("cranial nerve no. VII", "Cranial nerves (VII)", "cranial_nerves"),
        ("vertebra no L5", "L5 vertebra", "vertebra_l5"),
        ("vertebrae_no_L5", "vertebrae", "custom"),  # all but that one
        ("spine no L5", "spine", "custom"),
        # How the images were taken leaves nothing of the structure out
        ("T1_wo_contrast_tumor", "Tumor", "tumor"),
        ("t1 wo gad tumor mask", "Tumor", "tumor"),
        ("CT without contrast skull", "Skull", "skull"),
        ("T2_wo_fs_edema", "Peritumoral edema", "edema"),
        ("Tumor no enhancement", "Tumor", "tumor"),
        ("Tumor, no enhancing core", "Tumor", "tumor"),
        ("Tumor without contrast, cystic", "Tumor (cystic)", "tumor"),
        ("Patient no. K17 hippocampus", "hippocampus", "custom"),
        ("Tumor exclude edema", "Tumor exclude edema", "custom"),
        ("Tumor w.o. edema", "Tumor without edema", "custom"),
        ("Tumor and edema", "Peritumoral edema (tumor)", "edema"),
    ],
)
def test_what_is_no_tumor_is_not_shown_as_one(tmp_path: Path, name: str, shown: str, structure: str) -> None:
    mask = np.zeros((48, 64, 33), dtype=np.uint8)
    mask[10:20, 20:30, 10:20] = 1
    [path] = _exported(tmp_path, [(name, "custom", "#33cc77", mask)], "nrrd", True)
    [found] = ingest([path], tmp_path / "work").masks
    assert (found.mask.name, found.mask.structure) == (shown, structure)
    assert structure_from_name(name.lower().replace(" ", "_")) == structure


def test_a_tumor_without_contrast_enhancement_is_still_one() -> None:
    assert structure_from_name("Non-enhancing tumor") == structure_from_name("nonenhancing_tumor") != "custom"


# ------------------------------------------------------------------- pixels that were filled up


def _padding(value: int, limit: int | None, outside: int) -> Callable[[int, Dataset], Dataset]:
    """A head of 35 HU with a ventricle of 0 HU in it, in air, and a number outside of the scan circle."""

    def change(number: int, image: Dataset) -> Dataset:
        columns, rows = image.Columns, image.Rows
        y, x = np.mgrid[:rows, :columns]
        distance = np.hypot((y - rows / 2) / (rows / 2), (x - columns / 2) / (columns / 2))
        pixels = np.select([distance < 0.2, distance < 0.6, distance < 1], [0, 35, -1000], outside)
        image.PixelData = pixels.astype("<i2").tobytes()
        image.add_new(0x00280120, "SS", value)
        if limit is not None:
            image.add_new(0x00280121, "SS", limit)
        return image

    return change


@pytest.mark.parametrize(
    ("value", "limit", "outside", "corner"),
    [
        (0, None, 0, -1024),
        (0, -2000, 0, -1024),  # a range with all soft tissue in it
        (0, None, -2000, -2000),
        (-2000, None, -2000, -1024),
        (-3000, -1500, -2000, -1024),
    ],
)
def test_only_what_lies_around_the_scan_is_taken_for_filled_up(
    tmp_path: Path, value: int, limit: int | None, outside: int, corner: int
) -> None:
    """Also water has 0 HU. Inside the head it must not become air."""
    series = Series(tmp_path / "in", modality="CT", intercept=0.0)
    data = only(ingest(series.write(_padding(value, limit, outside)), tmp_path / "work")).data
    assert np.all(data[24, 32] == 0) and np.all(data[24, 32 + 15] == 35)
    assert np.all(data[24, 32 + 25] == -1000) and np.all(data[0, 0] == corner)
    assert set(np.unique(data)) == {0, 35, -1000, corner}


# ------------------------------------------------------------- reasons that are true of the file they name


@pytest.mark.parametrize("short", ["bval", "bvec"])
def test_a_sound_table_beside_a_short_one_gets_the_true_reason(tmp_path: Path, short: str) -> None:
    image = tmp_path / "in" / "dwi.nii.gz"
    image.parent.mkdir()
    data = np.random.default_rng(1).integers(0, 900, (12, 14, 10, 4), dtype=np.int16)
    nib.save(nib.Nifti1Image(data, np.diag([2.0, 2.0, 3.0, 1.0])), image)
    count = {"bval": 4, "bvec": 4} | {short: 3}
    tables = {kind: tmp_path / "in" / f"dwi.{kind}" for kind in count}
    tables["bval"].write_text(" ".join(["0", "1000", "1000", "1000"][: count["bval"]]))
    rows = np.eye(4)[:3, : count["bvec"]]
    tables["bvec"].write_text("\n".join(" ".join(f"{value:g}" for value in row) for row in rows))
    found = ingest([image, *tables.values()], tmp_path / "work")
    [volume] = found.volumes
    assert "diffusion_table_mismatch" in codes(volume.warnings)
    reasons = dict(found.rejected)
    what = {"bval": "weightings", "bvec": "directions"}[short]
    told = f"The file with the diffusion {what} lists 3 values for 4 volumes, so "
    sound = {"bval": "bvec", "bvec": "bval"}[short]
    assert reasons == {
        f"dwi.{short}": told + "it was not used.",
        f"dwi.{sound}": told + "this file was not used either.",
    }


@pytest.mark.parametrize("fields", ["date and time", "one field"])
def test_a_dynamic_series_can_go_on_after_midnight(tmp_path: Path, fields: str) -> None:
    def at(number: int, image: Dataset) -> Dataset:
        moment = datetime(2026, 3, 1, 23, 59, 50) + timedelta(seconds=5 * (number // 33))
        if fields == "one field":
            image.AcquisitionDateTime = f"{moment:%Y%m%d%H%M%S}"
        else:
            image.AcquisitionDate, image.AcquisitionTime = f"{moment:%Y%m%d}", f"{moment:%H%M%S}"
        image.InstanceNumber = number + 1
        return image

    offsets = list(Series(tmp_path / "x").offsets) * 5
    volume = only(ingest(Series(tmp_path / "in", offsets=offsets).write(at), tmp_path / "work"))
    assert volume.data.shape[2:] == (33, 5) and volume.metadata.get("frame_spacing_s") == 5.0
    assert "unexplained_images" not in codes(volume.warnings)


@pytest.mark.parametrize("cosines", [[1, 0, 0, 0.5, 1, 0], [1.5, 0, 0, 0, 1, 0], [0, 0, 0, 0, 1, 0]])
def test_an_orientation_that_contradicts_itself_is_named_as_the_reason(
    tmp_path: Path, cosines: list[float]
) -> None:
    def change(_: int, image: Dataset) -> Dataset:
        image.ImageOrientationPatient = cosines
        return image

    found = ingest(Series(tmp_path / "in").write(change), tmp_path / "work")
    reason = "The orientation of the images in the header contradicts itself, so they cannot be placed."
    assert not found.volumes and [told for _, told in found.rejected] == [reason]


@pytest.mark.parametrize("name", ["scan.nii.gz", "scan.nrrd"])
def test_an_image_that_is_too_large_only_for_its_kind_of_numbers_says_so(tmp_path: Path, name: str) -> None:
    """A mask with 32 bits for each voxel takes twice the room of the image on which it was drawn."""
    picture = np.random.default_rng(0).integers(0, 900, (80, 80, 80), dtype=np.int32)
    if name.endswith("nrrd"):
        nrrd.write(str(tmp_path / name), picture, {"space": "RAS", "space directions": np.eye(3)})
    else:
        nib.save(nib.Nifti1Image(picture, np.eye(4)), tmp_path / name)
    found = ingest([tmp_path / name], tmp_path / "work", max_volume_mb=1)
    assert found.volumes == [] and found.rejected[0][1] == (
        "The image needs 2 MB of memory; this server accepts up to 1 MB. If it holds only whole numbers, "
        "save it with 8 or 16 bits for each voxel. Otherwise crop it."
    )


@pytest.mark.parametrize("part", [0.5, 0.99])
def test_a_surface_file_that_was_cut_is_called_incomplete(tmp_path: Path, part: float) -> None:
    whole = trimesh.creation.icosphere(subdivisions=3, radius=10).export(file_type="stl")
    path = tmp_path / "tumor.stl"
    path.write_bytes(whole[: int(part * len(whole))])
    found = ingest([path], tmp_path / "work")
    reason = "The STL file is incomplete or damaged: its length does not fit the number of its triangles."
    assert found.meshes == [] and [told for _, told in found.rejected] == [reason]


@pytest.mark.parametrize(
    ("name", "shown"),
    [
        ("Optic nerve L", "Cranial nerves (optic), L"),
        ("Motor cortex L", "Motor cortex, L"),
        ("R hippocampus", "hippocampus, R"),
        ("Tumor_L", "Tumor, L"),
        ("lh-tumor", "Tumor, lh"),
        ("ICA (R)", "ICA, R"),
        ("Left ICA", "Left ICA"),
        ("Tumor left L", "Tumor, left"),
        ("Tumor L. Miller", "Tumor"),
        ("Miller L", "Imported mask"),
        ("R. Miller tumor", "Tumor"),
        ("L", "Imported mask"),
        # Something that is said of the file can stand behind the side, or before it
        ("Optic_nerve_L_mask", "Cranial nerves (optic), L"),
        ("ICA_L_seg", "ICA seg, L"),
        ("Tumor_L_v2", "Tumor, L"),
        ("tumor_L_1", "Tumor, L"),
        ("Hippocampus_L_final", "Hippocampus, L"),
        ("mask_R_ICA", "mask ICA, R"),
        ("Frontal_lobe_L_mask", "Left frontal lobe"),
        ("Miller_L_2", "Imported mask"),
        ("Tumor_L_Miller_mask", "Tumor"),
        ("vertebra L 5", "Vertebrae"),
        ("Spinal tumor L 5", "Spinal tumor"),
        ("Intradural_tumor_L_2_mask", "Spinal tumor"),
        ("pedicle screw L 5", "screw"),
        ("Metastasis_L_4", "Tumor (metastasis)"),
        ("Dura L 4", "Dura mater"),
        ("Tumor L-5", "Tumor"),
        ("Tumor L 4-5", "Tumor"),
        ("Meningioma L 3", "Tumor (meningioma)"),
        ("Schwannoma L 3", "Schwannoma"),
        ("implant L 4", "implant"),
        ("Spinal tumor L", "Spinal tumor, L"),
        ("Spinal_tumor_R_2", "Spinal tumor, R"),
        ("Tumor_links", "Tumor, links"),
        ("Tumor_rechts_2", "Tumor, rechts"),
        ("ICA links", "ICA links"),
        # Nothing else is left of the name
        ("mask_L", "Imported mask, L"),
        ("ROI_rh", "Imported mask, rh"),
        ("lt_mask", "Imported mask, lt"),
        ("R seg", "Imported mask, R"),
        ("mask_left", "Imported mask, left"),
        # The side stands beside two words that are only known together, or is a part of them
        ("CN_V_L", "CN V, L"),
        ("CN_XII_R", "CN XII, R"),
        ("nerve_V_lh", "nerve V, lh"),
        ("SLF_I_L", "SLF I, L"),
        ("M1_hand_R", "M1 hand, R"),
        ("hand_knob_rt", "hand knob, rt"),
        ("temporal_horn_L", "temporal horn, L"),
        ("L CN V", "CN V, L"),
        ("AF_L", "AF, L"),
        ("Kern_R_AF_L", "AF, L"),
        ("UF_rechts", "UF rechts"),
        # It stands between two words that are known, or is told apart only by a capital letter
        ("aneurysm L MCA", "aneurysm MCA, L"),
        ("STN_rt_motor", "STN motor, rt"),
        ("GTV_L", "Tumor, L"),
        ("GTV_lh_frontal", "Tumor (frontal), lh"),
        ("CTV_R", "CTV, R"),
        ("tumor L hemisphere", "Tumor, L"),
        ("Tumor_v2_L", "Tumor, L"),
        ("Tumor_L_2024_01_05", "Tumor, L"),
        ("Tumor_L-2024", "Tumor, L"),
        ("MRI_R_frontal_tumor", "Tumor (frontal), R"),
        ("sub-01_hemi-L_label-tumor_mask", "Tumor, L"),
        ("TumorLeft", "Tumor, left"),
        ("HippocampusR", "Imported mask, R"),
        ("Tumor_L_Miller_final", "Tumor"),
        ("rTumor", "Tumor"),  # a program puts this letter before the name when it resamples the file
        ("L spine tumor", "Spinal tumor"),
        ("L 2 tumor", "Tumor"),
        ("tumor_L_spine", "Tumor"),
        # It stands beside a number or a word about the file
        ("ROI_1_L", "Imported mask, L"),
        ("mask_1_R", "Imported mask, R"),
        ("mask_L_v2", "Imported mask, L"),
        ("seg_L_final", "Imported mask, L"),
        ("final_L_mask", "Imported mask, L"),
        ("mask_L_20240105", "Imported mask, L"),
        ("sub-01_L_mask", "Imported mask, L"),
        ("lh.pial", "Imported mask, lh"),
        ("rh.pial", "Imported mask, rh"),
        ("lh.precuneus", "Imported mask, lh"),
        ("ctx-rh-fusiform", "Imported mask, rh"),
        ("lh", "Imported mask, lh"),
        ("L_2_mask", "Imported mask"),  # a vertebra
        ("L_Miller_mask", "Imported mask"),
        ("Miller_L_v2", "Imported mask"),
        ("v2_L_Miller", "Imported mask"),
        ("final_R_Meyer", "Imported mask"),
        # Radiotherapy is no side
        ("Tumor_left_post_RT", "Tumor, left"),
        ("Tumor_L_post_RT", "Tumor, L"),
        ("GTV_left_preRT", "Tumor, left"),
        ("Tumor_left_RT", "Tumor, left"),
        ("RT_Tumor_left", "Tumor, left"),
        ("tumor_postRT", "Tumor"),
        ("post RT edema", "Peritumoral edema"),
        ("Left hippocampus RT", "Left hippocampus"),
        ("Tumor_RT", "Tumor, RT"),
        # Nor is the way in which something was moved
        ("right frontal tumor left midline shift", "Tumor (frontal), right"),
        ("left tumor right shift", "Tumor, left"),
        ("left tumor, shift to the right", "Tumor, left"),
        # Both sides
        ("Tumor right and left", "Tumor, right and left"),
        ("Tumor R and L", "Tumor, R and L"),
        ("Tumor R + cyst L", "Tumor cyst, R and L"),
        ("Tumor_R+Tumor_L", "Tumor, R and L"),
        ("GTV+C_L", "Tumor, L"),
        ("Tumor_R+C", "Tumor, R"),
        # The other letter belongs to a person, and a mask is of one side
        ("Miller_L_tumor_R", "Tumor, R"),
        ("left hippocampus lh", "left hippocampus"),
    ],
)
def test_the_side_of_a_structure_outlives_the_removal_of_names(name: str, shown: str) -> None:
    structure = structure_from_name(name)
    assert display_name(name, structure, True, "Imported mask") == shown


@pytest.mark.parametrize(
    ("name", "shown"),
    [
        *(
            (name, "Tumor")
            for name in (
                "GTV-necrosis",
                "tumor -necrosis",
                "tumor \u2212 necrosis",
                "tumor necrosis (-)",
                "tumor except necrosis",
                "tumor w/out necrosis",
                "tumor free of necrosis",
                "Tumor ohne necrosis",
                "tumor necrosis absent",
                "tumor necrosis=0",
                "enhancing tumor, necrosis no",
                "Tumor, nicht enhancing",
                "tumor never enhancing",
                "tumor poorly enhancing",
                "tumor, non-enhancing",
                "tumor without contrast enhancing core",
                "tumor outside sinus",
                "tumor, sparing optic nerve",
                "tumor_necrosis_Miller",
            )
        ),
        ("tumor ohne edema", "Peritumoral edema"),
        # Nothing beside the part says so
        ("tumor necrosis", "Tumor (necrosis)"),
        ("tumor_necrosis", "Tumor (necrosis)"),
        ("tumor_necrosis_seg_v2", "Tumor (necrosis)"),
        ("GTV_necrosis", "Tumor (necrosis)"),
        ("necrotic tumor core", "Tumor (necrotic core)"),
        ("enhancing tumor", "Tumor (enhancing)"),
        ("contrast-enhancing tumor", "Tumor (enhancing)"),
        ("tumor, cystic and necrotic", "Tumor (cystic necrotic)"),
        ("tumor + necrosis", "Tumor (necrosis)"),
        ("tumor & necrosis", "Tumor (necrosis)"),
        ("enhancing tumor + necrosis", "Tumor (enhancing necrosis)"),
        ("Miller_tumor_L_frontal", "Tumor (frontal), L"),
        ("optic-nerve", "Cranial nerves (optic)"),
        ("Cranial nerve-VII_L", "Cranial nerves (VII), L"),
        ("superior_sagittal_sinus", "Dural venous sinuses (superior sagittal)"),
    ],
)
def test_a_part_is_only_named_if_nothing_beside_it_can_leave_it_out(name: str, shown: str) -> None:
    """A word that is not known was dropped, and a hyphen as well. So a mask without the necrosis was called
    "Tumor (necrosis)"."""
    assert display_name(name, structure_from_name(name), True, "Imported mask") == shown


@pytest.mark.parametrize(
    ("name", "shown"),
    [
        ("Ba_L_hippocampus", "hippocampus"),
        ("BA_L_HIPPOCAMPUS", "HIPPOCAMPUS"),
        ("L. Or hippocampus", "hippocampus"),
        ("Ba_left_hippocampus", "left hippocampus"),
        ("Ba_L_T1", "T1"),
        ("R. VA T1", "T1"),
        # The optic radiation and the arteries are not shown either, but their side is
        ("OR_L", "Imported mask, L"),
        ("OR_rh_seg", "Imported mask, rh"),
        ("VA_R", "Imported mask, R"),
        ("BA_left", "Imported mask, left"),
        ("AF_R", "AF, R"),
    ],
)
def test_a_short_surname_beside_a_side_does_not_outlive_the_removal_of_names(name: str, shown: str) -> None:
    assert display_name(name, structure_from_name(name), True, "Imported mask") == shown


def test_sides_and_surnames_in_the_names_of_an_upload(tmp_path: Path) -> None:
    image = np.random.default_rng(3).integers(1, 900, SHAPE).astype(np.int16)
    label = np.zeros(SHAPE, dtype=np.uint8)
    label[5:9, 5:9, 5:9] = 1
    paths = [tmp_path / f"{name}.nii.gz" for name in ("Ba_L_T1", "mask_L", "mask_R", "L_mask_2")]
    for path, data in zip(paths, (image, label, label, label), strict=True):
        nib.save(nib.Nifti1Image(data, GRID), path)
    found = ingest(paths, tmp_path / "work")
    assert [volume.description for volume in found.volumes] == ["T1"]
    names = ["Imported mask, L", "Imported mask, L (2)", "Imported mask, R"]  # "L 2" is a vertebra
    assert sorted(item.mask.name for item in found.masks) == names


@pytest.mark.parametrize("sources", [0, 2])
def test_images_of_an_uncertain_source_do_not_say_that_it_was_missing(tmp_path: Path, sources: int) -> None:
    """Several series of an upload can be the source. Then it was found, but nobody can tell which it is."""
    first = Series(tmp_path / "in", header={"AcquisitionNumber": 1, "SeriesDescription": "AX T1"})
    series = [first, _more(first, SeriesDescription="AX T1 POST")][:sources]
    series.append(_more(first, 2, SeriesDescription="COR T1 MPR", ImageType=["DERIVED", "SECONDARY", "MPR"]))
    found = ingest([path for one in series for path in one.write()], tmp_path / "work")
    notes = [n.message for volume in found.volumes for n in volume.warnings if n.code == "contrast_unknown"]
    assert notes == [
        "The header does not say for certain from which series these images were calculated, nor whether "
        "contrast agent was given. Check it before you compare them."
    ]


def test_the_names_of_objects_in_a_surface_file_outlive_their_groups(tmp_path: Path) -> None:
    lines, count = [], 0
    for name, place in (("Tumor", 0), ("Artery", 40)):
        part = trimesh.creation.icosphere(subdivisions=2, radius=10)
        lines += [f"o {name}"] + [f"v {x + place:.4f} {y:.4f} {z:.4f}" for x, y, z in part.vertices]
        lines += ["g default"] + ["f " + " ".join(str(n + 1 + count) for n in face) for face in part.faces]
        count += len(part.vertices)
    path = tmp_path / "model.obj"
    path.write_text("\n".join(lines))
    found = ingest([path], tmp_path / "work", mesh_space="RAS").meshes
    assert [(mesh.name, mesh.structure) for mesh in found] == [("Tumor", "tumor"), ("Arteries", "arteries")]


@pytest.mark.parametrize(
    ("file", "inside", "shown"),
    [
        ("model.glb", "Tumor", "Tumor"),
        ("model.glb", "mesh_0", "Imported model"),
        ("edema.glb", "Tumor", "Peritumoral edema"),
    ],
)
def test_the_only_surface_in_a_file_is_named_by_what_says_more(
    tmp_path: Path, file: str, inside: str, shown: str
) -> None:
    ball = trimesh.creation.icosphere(subdivisions=2, radius=10)
    path = tmp_path / file
    path.write_bytes(trimesh.Scene({inside: ball}).export(file_type="glb"))
    [mesh] = ingest([path], tmp_path / "work", mesh_space="RAS").meshes
    assert mesh.name == shown
