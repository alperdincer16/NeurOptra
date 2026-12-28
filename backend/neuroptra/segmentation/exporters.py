"""Writes masks as NIfTI, as 3D Slicer segmentations (NRRD) and as DICOM Segmentation objects."""

from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any, Literal

import numpy as np
import numpy.typing as npt

from neuroptra.imaging.geometry import LPS_TO_RAS, apply_affine
from neuroptra.imaging.types import Affine, ImagingError, MaskArray, Volume
from neuroptra.imaging.volume import nifti_bytes, nrrd_bytes

Format = Literal["nifti", "nrrd", "dicom-seg"]
Item = tuple[str, str, str, MaskArray]  # name, structure key, #rrggbb, mask

VERSION = "1.0"
_ANATOMY, _TISSUE, _LESION = "AnatomicalStructure", "Tissue", "MorphologicallyAbnormalStructure"
# Names in DICOM's own code dictionary: category, type
_CODES: dict[str, tuple[str, str]] = {
    "scalp": (_ANATOMY, "Scalp"),
    "subcutaneous_tissue": (_TISSUE, "SubcutaneousTissue"),
    "temporalis_muscle": (_TISSUE, "Muscle"),
    "skull": (_ANATOMY, "Skull"),
    "skull_base": (_ANATOMY, "Skull"),
    "dura": (_ANATOMY, "DuraMater"),
    "brain": (_ANATOMY, "Brain"),
    "cerebellum": (_ANATOMY, "Cerebellum"),
    "ventricles": (_ANATOMY, "BrainVentricle"),
    "tumor": (_LESION, "Neoplasm"),
    "spinal_tumor": (_LESION, "Neoplasm"),
    "edema": (_LESION, "Edema"),
    "arteries": (_ANATOMY, "Artery"),
    "veins": (_ANATOMY, "Vein"),
    "venous_sinuses": (_ANATOMY, "Vein"),
    "cranial_nerves": (_ANATOMY, "CranialNerve"),
    "white_matter_tracts": (_TISSUE, "WhiteMatter"),
    "sacrum": (_ANATOMY, "Sacrum"),
    "spinal_cord": (_ANATOMY, "SpinalCord"),
    "spinal_vessels": (_ANATOMY, "BloodVessel"),
    "nerve_roots": (_ANATOMY, "Nerve"),
}


def export_masks(
    masks: list[Item],
    affine: Affine,
    source: Volume | None,
    source_dicom: list[Path],
    fmt: Format,
    combined: bool,
) -> list[tuple[str, bytes]]:
    """File names and contents. ``combined`` puts all masks into one file."""
    if not masks:
        raise ImagingError("nothing_to_export", "No segmentation was selected.")
    shape = masks[0][3].shape
    if any(mask.shape != shape for _, _, _, mask in masks):
        raise ImagingError(
            "grid_mismatch", "The segmentations belong to different series. Export them separately."
        )
    if fmt == "nifti":
        return _nifti(masks, affine, combined)
    groups = [masks] if combined else [[item] for item in masks]
    names = ["segmentation"] if combined else _file_names(masks)
    if fmt == "nrrd":
        return [
            (f"{name}.seg.nrrd", _slicer(group, affine)) for name, group in zip(names, groups, strict=True)
        ]
    if fmt == "dicom-seg":
        if not source_dicom or (source is not None and source.source_format != "dicom"):
            raise ImagingError(
                "no_dicom_source",
                "A DICOM segmentation refers to the DICOM images it was drawn on, and this series was not "
                "imported from DICOM. Choose NIfTI or NRRD.",
            )
        return [
            (f"{name}.dcm", _dicom(group, affine, source_dicom, number))
            for number, (name, group) in enumerate(zip(names, groups, strict=True), start=1)
        ]
    raise ImagingError("bad_option", f"Segmentations cannot be written as '{fmt}'.")


def _file_names(masks: list[Item]) -> list[str]:
    seen: dict[str, int] = {}
    names = []
    for name, _, _, _ in masks:
        base = re.sub(r"[^A-Za-z0-9+-]+", "_", name).strip("_")[:80] or "mask"
        seen[base.lower()] = seen.get(base.lower(), 0) + 1
        count = seen[base.lower()]
        names.append(base if count == 1 else f"{base}_{count}")
    return names


def _binary(mask: MaskArray) -> MaskArray:
    return (np.asarray(mask) > 0).astype(np.uint8)


# ------------------------------------------------------------------------------------- NIfTI


def _nifti(masks: list[Item], affine: Affine, combined: bool) -> list[tuple[str, bytes]]:
    if not combined:
        names = _file_names(masks)
        return [
            (f"{name}.nii.gz", nifti_bytes(_binary(mask), affine, label=True))
            for name, (_, _, _, mask) in zip(names, masks, strict=True)
        ]
    dtype = np.uint8 if len(masks) < 256 else np.int16
    labels = np.zeros(masks[0][3].shape, dtype=dtype)
    legend = []
    for value, (name, structure, color, mask) in enumerate(masks, start=1):
        inside = np.asarray(mask) > 0
        hidden = int(np.count_nonzero(labels[inside]))
        labels[inside] = value
        legend.append({"label": value, "name": name, "structure": structure, "color": color})
        if hidden:
            legend[-1]["replaces_voxels_of_earlier_labels"] = hidden
    note = "A voxel can carry only one label here. Where structures overlap, the later one is kept."
    text = json.dumps({"labels": legend, "note": note}, indent=2, ensure_ascii=False)
    return [
        ("segmentation.nii.gz", nifti_bytes(labels, affine, label=True)),
        ("segmentation_labels.json", text.encode("utf-8")),
    ]


# ---------------------------------------------------------------------------------- 3D Slicer


def _slicer(masks: list[Item], affine: Affine) -> bytes:
    """A segmentation as 3D Slicer stores it. Overlapping segments go to separate layers."""
    layers: list[npt.NDArray[np.uint8]] = []
    counts: list[int] = []
    extra: dict[str, Any] = {
        "Segmentation_ContainedRepresentationNames": "Binary labelmap|",
        "Segmentation_MasterRepresentation": "Binary labelmap",
        "Segmentation_ReferenceImageExtentOffset": "0 0 0",
    }
    for number, (name, structure, color, mask) in enumerate(masks):
        data = _binary(mask)
        inside = data > 0
        for layer, image in enumerate(layers):
            if counts[layer] < 255 and not image[inside].any():
                break
        else:
            layer = len(layers)
            layers.append(np.zeros(data.shape, dtype=np.uint8))
            counts.append(0)
        counts[layer] += 1
        layers[layer][inside] = counts[layer]
        used = [np.flatnonzero(inside.any(axis=tuple(a for a in range(3) if a != axis))) for axis in range(3)]
        extent = " ".join(f"{int(u[0])} {int(u[-1])}" for u in used) if inside.any() else "0 -1 0 -1 0 -1"
        prefix = f"Segment{number}_"
        rgb = " ".join(f"{int(color[i : i + 2], 16) / 255:.6f}" for i in (1, 3, 5))
        extra |= {
            f"{prefix}ID": f"Segment_{number + 1}",
            f"{prefix}Name": re.sub(r"[\r\n]+", " ", name),
            f"{prefix}NameAutoGenerated": "0",
            f"{prefix}Color": rgb,
            f"{prefix}ColorAutoGenerated": "0",
            f"{prefix}Extent": extent,
            f"{prefix}LabelValue": str(counts[layer]),
            f"{prefix}Layer": str(layer),
            f"{prefix}Tags": f"NeurOptra.Structure:{structure}|",
        }
    if len(layers) == 1:
        return nrrd_bytes(layers[0], affine, extra)
    return nrrd_bytes(np.stack(layers), affine, extra, vector_axis=True)


# -------------------------------------------------------------------------------------- DICOM


def _code_names(structure: str) -> tuple[str, str]:
    if structure in _CODES:
        return _CODES[structure]
    if structure.startswith("hemisphere"):
        return _ANATOMY, "CerebralHemisphere"
    if "_lobe_" in structure:
        lobe = structure.split("_")[0]
        return _ANATOMY, "Insula" if lobe == "insular" else f"{lobe.capitalize()}Lobe"
    if structure.startswith("vertebra"):
        return _ANATOMY, "Vertebra"
    return _TISSUE if structure == "custom" else _ANATOMY, "Tissue" if structure == "custom" else _ANATOMY


def _dicom(masks: list[Item], affine: Affine, source_dicom: list[Path], number: int) -> bytes:
    """One Segmentation object. Uses the slices of the source images when the grids agree, so
    that viewers can lay the segments over them, and the grid of the mask otherwise."""
    import io

    import highdicom as hd
    import pydicom
    from pydicom.sr.codedict import codes
    from pydicom.uid import generate_uid

    try:
        images = [pydicom.dcmread(path, stop_before_pixels=True) for path in source_dicom]
    except Exception as problem:
        raise ImagingError("no_dicom_source", "The stored DICOM images could not be read.") from problem
    data = [_binary(mask) for _, _, _, mask in masks]
    if not any(mask.any() for mask in data):
        raise ImagingError("empty_mask", "The segmentation is empty; there is nothing to export.")
    segments = []
    for index, (name, structure, color, _) in enumerate(masks, start=1):
        category, kind = _code_names(structure)
        segments.append(
            hd.seg.SegmentDescription(
                segment_number=index,
                segment_label=re.sub(r"[\\\r\n]+", " ", name)[:64] or f"Segment {index}",
                segmented_property_category=getattr(codes.SCT, category),
                segmented_property_type=getattr(codes.SCT, kind),
                # Masks may have been computed, drawn or corrected; the object cannot express which
                algorithm_type="SEMIAUTOMATIC",
                algorithm_identification=hd.AlgorithmIdentificationSequence(
                    name="NeurOptra", version=VERSION, family=codes.DCM.ArtificialIntelligence
                )
                if hasattr(codes.DCM, "ArtificialIntelligence")
                else None,
                tracking_uid=generate_uid(),
                tracking_id=f"{structure}-{index}",
                display_color=hd.color.CIELabColor.from_rgb(*(int(color[i : i + 2], 16) for i in (1, 3, 5))),
            )
        )
    common: dict[str, Any] = {
        "segmentation_type": "BINARY",
        "segment_descriptions": segments,
        "series_instance_uid": generate_uid(),
        "series_number": 900 + number,
        "sop_instance_uid": generate_uid(),
        "instance_number": 1,
        "manufacturer": "NeurOptra",
        "manufacturer_model_name": "NeurOptra",
        "software_versions": VERSION,
        "device_serial_number": "0",
        "content_label": "SEGMENTATION",
        "omit_empty_frames": True,
        # UTF-8. The character set of the source images would be taken otherwise, and every character
        # of a segment name that it lacks would be written as a question mark
        "specific_character_set": "ISO_IR 192",
    }
    aligned = _on_source_slices(images, data, affine)
    if aligned is not None:
        chosen, pixels = aligned
        result = hd.seg.Segmentation(source_images=chosen, pixel_array=pixels, **common)
    else:
        result = hd.seg.Segmentation(
            source_images=images[:1] if "NumberOfFrames" in images[0] else images,
            pixel_array=np.stack([mask.transpose(2, 1, 0) for mask in data], axis=-1),
            **_own_grid(hd, affine, data[0].shape),
            **common,
        )
    buffer = io.BytesIO()
    result.save_as(buffer)
    return buffer.getvalue()


def _on_source_slices(
    images: list[Any], data: list[MaskArray], affine: Affine
) -> tuple[list[Any], npt.NDArray[np.uint8]] | None:
    """Masks sampled exactly at the pixels of the source images, or None if the grids differ."""
    if "NumberOfFrames" in images[0]:
        return None
    to_voxel = np.linalg.inv(affine)
    shape = np.asarray(data[0].shape)
    found: dict[int, tuple[Any, npt.NDArray[np.int64]]] = {}
    covered = 0
    for image in images:
        try:
            x, y = (
                np.array(image.ImageOrientationPatient[:3], float),
                np.array(image.ImageOrientationPatient[3:], float),
            )
            origin = np.array(image.ImagePositionPatient, float)
            rows, columns = int(image.Rows), int(image.Columns)
            between_rows, between_columns = (float(v) for v in image.PixelSpacing)
        except (AttributeError, TypeError, ValueError):
            return None
        lps = np.array(
            [origin, origin + x * between_columns * (columns - 1), origin + y * between_rows * (rows - 1)]
        )
        corner = apply_affine(to_voxel @ LPS_TO_RAS, lps)
        whole = np.rint(corner)
        if np.abs(corner - whole).max() > 0.1 or (whole < 0).any() or (whole >= shape).any():
            return None
        along_columns = (whole[1] - whole[0]) / max(columns - 1, 1)
        along_rows = (whole[2] - whole[0]) / max(rows - 1, 1)
        if sorted(np.abs(along_columns).tolist()) != [0, 0, 1] or sorted(np.abs(along_rows).tolist()) != [
            0,
            0,
            1,
        ]:
            return None
        steps = np.stack([whole[0], along_columns, along_rows]).astype(np.int64)
        axis = int(np.argmin(np.abs(steps[1]) + np.abs(steps[2])))
        level = int(steps[0][axis])
        if level not in found:  # further time frames show the same place
            found[level] = image, steps
            covered = axis
    total = sum(int(mask.sum()) for mask in data)
    chosen, planes, seen = [], [], 0
    for level in sorted(found):
        image, steps = found[level]
        r, c = np.meshgrid(np.arange(int(image.Rows)), np.arange(int(image.Columns)), indexing="ij")
        index = steps[0] + c[..., None] * steps[1] + r[..., None] * steps[2]
        plane = np.stack([mask[index[..., 0], index[..., 1], index[..., 2]] for mask in data], axis=-1)
        seen += int(plane.sum())
        chosen.append(image)
        planes.append(plane)
    if seen != total or covered not in (0, 1, 2):
        return None  # part of the mask lies where no source image exists
    return chosen, np.stack(planes)


def _own_grid(hd: Any, affine: Affine, shape: tuple[int, ...]) -> dict[str, Any]:
    """Geometry of the mask's grid: slices along +k, rows along +i, columns along +j."""
    lps = LPS_TO_RAS @ affine
    spacing = np.linalg.norm(lps[:3, :3], axis=0)
    axes = lps[:3, :3] / spacing
    if np.abs(axes.T @ axes - np.eye(3)).max() > 1e-3:
        raise ImagingError("sheared_grid", "DICOM cannot store a grid whose axes are not at right angles.")
    return {
        "pixel_measures": hd.PixelMeasuresSequence(
            pixel_spacing=(float(spacing[1]), float(spacing[0])),
            slice_thickness=float(spacing[2]),
            spacing_between_slices=float(spacing[2]),
        ),
        "plane_orientation": hd.PlaneOrientationSequence(
            coordinate_system="PATIENT", image_orientation=[*axes[:, 0].tolist(), *axes[:, 1].tolist()]
        ),
        "plane_positions": [
            hd.PlanePositionSequence(
                coordinate_system="PATIENT",
                image_position=(lps[:3, 3] + lps[:3, 2] * k).tolist(),
            )
            for k in range(shape[2])
        ],
    }
