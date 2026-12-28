"""Imported masks and label maps: recognizing them, splitting them, and fitting them to a series."""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from typing import Any

import numpy as np
import numpy.typing as npt

from neuroptra.imaging.geometry import (
    apply_affine,
    canonicalize,
    corners,
    grid_distance_mm,
    resample,
    same_grid,
    spacing_of,
)
from neuroptra.imaging.naming import clean_description
from neuroptra.imaging.nifti import RawImage
from neuroptra.imaging.types import (
    Affine,
    DataWarning,
    GridReference,
    ImagingError,
    ImportedMask,
    IngestOptions,
    Mask,
    MaskArray,
    Volume,
)
from neuroptra.imaging.values import label_values
from neuroptra.segmentation.catalogue import BY_KEY, structure_from_name

_MASK_WORDS = re.compile(
    r"mask|(?<![a-z])d?seg(?![a-z])|segment|label|(?<![a-z])roi(?![a-z])|lesion|aseg|aparc|parcellation|contour|"
    r"delineation|annotation|(?<![a-z])truth(?![a-z])|(?<![a-z])gt(?![a-z])|atlas",
    re.IGNORECASE,
)
MOST_LABELS = 64
MOST_BYTES = 3 << 30

# Main structures of FreeSurfer's color table. The numbers are fixed by that software.
_FREESURFER: dict[int, tuple[str, str]] = {
    2: ("Left cerebral white matter", "custom"),
    3: ("Left cerebral cortex", "custom"),
    4: ("Left lateral ventricle", "ventricles"),
    5: ("Left inferior lateral ventricle", "ventricles"),
    7: ("Left cerebellar white matter", "cerebellum"),
    8: ("Left cerebellar cortex", "cerebellum"),
    10: ("Left thalamus", "custom"),
    11: ("Left caudate", "custom"),
    12: ("Left putamen", "custom"),
    13: ("Left pallidum", "custom"),
    14: ("Third ventricle", "ventricles"),
    15: ("Fourth ventricle", "ventricles"),
    16: ("Brainstem", "brainstem"),
    17: ("Left hippocampus", "custom"),
    18: ("Left amygdala", "custom"),
    24: ("Cerebrospinal fluid", "custom"),
    41: ("Right cerebral white matter", "custom"),
    42: ("Right cerebral cortex", "custom"),
    43: ("Right lateral ventricle", "ventricles"),
    44: ("Right inferior lateral ventricle", "ventricles"),
    46: ("Right cerebellar white matter", "cerebellum"),
    47: ("Right cerebellar cortex", "cerebellum"),
    49: ("Right thalamus", "custom"),
    50: ("Right caudate", "custom"),
    51: ("Right putamen", "custom"),
    52: ("Right pallidum", "custom"),
    53: ("Right hippocampus", "custom"),
    54: ("Right amygdala", "custom"),
    77: ("White matter hypointensities", "custom"),
    85: ("Optic chiasm", "cranial_nerves"),
    251: ("Corpus callosum, posterior", "custom"),
    252: ("Corpus callosum, mid posterior", "custom"),
    253: ("Corpus callosum, central", "custom"),
    254: ("Corpus callosum, mid anterior", "custom"),
    255: ("Corpus callosum, anterior", "custom"),
}


@dataclass(slots=True)
class Piece:
    """One label on the grid of its file, in canonical axis order."""

    name: str
    structure: str
    data: MaskArray


@dataclass(slots=True)
class LabelMap:
    raw: RawImage
    affine: Affine
    dims: tuple[int, int, int]
    pieces: list[Piece]
    warnings: list[DataWarning] = field(default_factory=list)
    series_uid: str | None = None  # the series it was drawn on, if the file names it


_EXTENSIONS = re.compile(
    r"\.(?:seg\.nrrd|nii\.gz|nii|nrrd|nhdr|(?:hdr|img)(?:\.gz)?|stl|obj|ply|gltf|glb|trk|tck|dcm|bval|bvec|json)$",
    re.IGNORECASE,
)


def stem_of(name: str) -> str:
    """File name without folders and without the extension of an imaging format."""
    return _EXTENSIONS.sub("", re.split(r"[\\/]", name)[-1])


def display_name(name: str, structure: str, deidentify: bool, fallback: str) -> str:
    """A name to show. When de-identifying, nothing of a free file name survives but known words."""
    if not deidentify:
        return re.sub(r"[_\s]+", " ", name).strip()[:120] or fallback
    if structure == "custom":
        return clean_description(name) or fallback
    label = BY_KEY[structure].label
    side = re.search(r"(?<![a-z])(left|right)(?![a-z])", name, re.IGNORECASE)
    if side and side.group(1).lower() not in label.lower():
        return f"{label}, {side.group(1).lower()}"
    return label


def is_mask(raw: RawImage, kind: str) -> bool:
    """Whether an image is a mask or label map rather than a picture of the patient."""
    if kind == "mask" or raw.intent == "label":
        return True
    if kind == "activation" or raw.intent == "statistic" or raw.data.ndim != 3:
        return False
    labels = label_values(raw.data)
    if labels is None:
        return False
    background = 1.0 - np.count_nonzero(raw.data) / raw.data.size
    if labels.size == 1:
        return 0.0 < background < 1.0
    if labels.size <= 12 and background > 0.5:
        return True
    return bool(_MASK_WORDS.search(stem_of(raw.item.name))) and background > 0.05


def _named(
    raw: RawImage, values: npt.NDArray[np.int64], options: IngestOptions
) -> dict[int, tuple[str, str]]:
    """Name and structure of every label, as far as the file or its name tells."""
    stem = stem_of(raw.item.name)
    from_file = structure_from_name(stem)
    freesurfer = bool(re.search(r"aseg|aparc", stem, re.I)) or {2, 3, 41, 42} <= set(values.tolist())
    found: dict[int, tuple[str, str]] = {}
    for value in values.tolist():
        if value in raw.segments:
            name = raw.segments[value]
            structure = structure_from_name(name)
            found[value] = display_name(name, structure, options.deidentify, f"Segment {value}"), structure
        elif freesurfer and value in _FREESURFER:
            found[value] = _FREESURFER[value]
        elif values.size == 1:
            found[value] = display_name(stem, from_file, options.deidentify, "Imported mask"), from_file
        else:
            found[value] = f"Label {value}", "custom"
    return found


def read_label_map(raw: RawImage, options: IngestOptions) -> LabelMap:
    """Splits a label map into one mask per label."""
    warnings = list(raw.warnings)
    pieces: list[Piece] = []
    if raw.layers is not None:
        affine = raw.affine
        for layer, value, name in raw.layers:
            data, affine = canonicalize(layer == value, raw.affine)
            structure = structure_from_name(name)
            label = display_name(name, structure, options.deidentify, f"Segment {value}")
            pieces.append(Piece(label, structure, np.asarray(data, dtype=np.uint8)))
        filled = [piece for piece in pieces if piece.data.any()]
    else:
        data = raw.data
        if data.ndim == 4:
            raise ImagingError("not_a_mask", "Masks with several frames are not supported. Split them first.")
        values = label_values(data, most=5000)
        if values is None:
            if not data.any():
                raise ImagingError("empty_mask", "The mask is empty.")
            if data.dtype.kind == "f" and data.min() >= 0 and data.max() <= 1:
                data, values = (data >= 0.5).astype(np.uint8), np.array([1])
                warnings.append(
                    DataWarning(
                        "probability_map",
                        "warning",
                        "The file holds probabilities, not a mask. Voxels of at least 50 % were taken.",
                    )
                )
            else:
                raise ImagingError("not_a_mask", "The file is an image, not a mask with a few labels.")
        if values.size > MOST_LABELS:
            counts = np.bincount(data[data > 0].astype(np.int64).reshape(-1))
            values = np.sort(values[np.argsort(counts[values])[::-1][:MOST_LABELS]])
            warnings.append(
                DataWarning(
                    "labels_left_out",
                    "warning",
                    f"The label map has more than {MOST_LABELS} labels. Only the {MOST_LABELS} largest were "
                    "imported.",
                )
            )
        names = _named(raw, values, options)
        if values.size > 1 and all(names[int(value)][0].startswith("Label ") for value in values):
            hint = (
                " In the BraTS convention 1 is the necrotic core, 2 edema and 3 or 4 enhancing tumor."
                if set(values.tolist()) in ({1, 2, 4}, {1, 2, 3})
                else ""
            )
            warnings.append(
                DataWarning(
                    "unnamed_labels",
                    "info",
                    f"The file does not say what its labels mean. Assign each one a structure.{hint}",
                )
            )
        ordered, affine = canonicalize(data, raw.affine)
        if values.size * ordered.size > MOST_BYTES:
            raise ImagingError("too_large", "The label map has too many labels at this resolution.")
        for value in values.tolist():
            piece = np.asarray(ordered == value, dtype=np.uint8)
            pieces.append(Piece(*names[value], piece))
        filled = pieces
    if not filled:
        raise ImagingError("empty_mask", "The mask is empty.")
    shape = filled[0].data.shape
    return LabelMap(raw, affine, (shape[0], shape[1], shape[2]), filled, warnings)


def _offset(affine: Affine, target: Affine) -> npt.NDArray[np.int64] | None:
    """Whole-voxel shift between two grids that are otherwise identical, None if there is none."""
    relative = np.linalg.inv(target) @ affine
    if np.abs(relative[:3, :3] - np.eye(3)).max() > 1e-3:
        return None
    shift = np.rint(relative[:3, 3])
    return shift.astype(np.int64) if np.abs(relative[:3, 3] - shift).max() < 0.1 else None


def coverage(data: MaskArray, affine: Affine, dims: tuple[int, int, int], target: Affine) -> float:
    """Share of the mask that lies inside the field of view of another grid."""
    index = np.argwhere(data)
    if index.shape[0] > 50_000:
        index = index[:: index.shape[0] // 50_000 + 1]
    if index.shape[0] == 0:
        return 0.0
    there = apply_affine(np.linalg.inv(target) @ affine, index)
    inside = np.all((there > -0.5) & (there < np.asarray(dims) - 0.5), axis=1)
    return float(np.count_nonzero(inside)) / inside.size


def place(
    data: MaskArray, affine: Affine, dims: tuple[int, int, int], target: Affine
) -> tuple[MaskArray, bool]:
    """The mask on another grid. The flag tells whether it had to be resampled.

    Grids that differ only by a whole-voxel shift (cropped masks) are copied without loss.
    """
    if same_grid(data.shape, affine, dims, target):
        return data, False
    shift = _offset(affine, target)
    if shift is not None and grid_distance_mm(data.shape, affine, _shifted(target, shift)) < 0.1 * float(
        spacing_of(target).min()
    ):
        out = np.zeros(dims, dtype=np.uint8)
        low = np.maximum(shift, 0)
        high = np.minimum(shift + np.asarray(data.shape), dims)
        if (high > low).all():
            to = tuple(slice(int(a), int(b)) for a, b in zip(low, high, strict=True))
            come = tuple(slice(int(a - s), int(b - s)) for a, b, s in zip(low, high, shift, strict=True))
            out[to] = data[come]
        return out, False
    return resample(data, affine, dims, target, order=0), True


def _shifted(affine: Affine, shift: npt.NDArray[np.int64]) -> Affine:
    moved = affine.copy()
    moved[:3, 3] = apply_affine(affine, shift)
    return moved


@dataclass(slots=True, eq=False)
class _Target:
    """A grid that a mask may belong to: a known series or an image of the same upload."""

    reference: int | None
    upload: int | None
    dims: tuple[int, int, int]
    affine: Affine


def fit(
    label_map: LabelMap,
    references: list[GridReference],
    preferred: int | None,
    volumes: list[Volume],
) -> list[ImportedMask]:
    """Attaches every mask to the series it was drawn on, or to its own grid if there is none."""
    probe = label_map.pieces[0].data
    if len(label_map.pieces) > 1:
        probe = np.clip(np.sum([piece.data for piece in label_map.pieces], axis=0), 0, 1).astype(np.uint8)
    order = [n for n in [preferred] if n is not None and 0 <= n < len(references)]
    order += [n for n in range(len(references)) if n not in order]
    grids: list[_Target] = [_Target(n, None, references[n].dims, references[n].affine) for n in order]
    grids += [_Target(None, n, volume.dims, volume.affine) for n, volume in enumerate(volumes)]
    named = [
        grid
        for grid in grids
        if grid.upload is not None
        and label_map.series_uid
        and volumes[grid.upload].series_uid == label_map.series_uid
    ]
    exact = [grid for grid in grids if same_grid(label_map.dims, label_map.affine, grid.dims, grid.affine)]

    chosen: _Target | None = None
    unoriented = label_map.raw.metadata.get("orientation_source") == "none"
    if unoriented:
        chosen = _sharing_its_voxels(grids, exact, preferred is not None and bool(order), volumes)
    elif preferred is not None and order:
        chosen = grids[0]  # the user named the series
        if chosen not in exact and coverage(probe, label_map.affine, chosen.dims, chosen.affine) == 0.0:
            raise ImagingError(
                "no_overlap", "The mask lies outside the chosen series. It probably belongs to another scan."
            )
    elif candidates := [grid for grid in exact if grid in named] or exact or named:
        chosen = candidates[0]
    else:
        inside = [grid for grid in grids if coverage(probe, label_map.affine, grid.dims, grid.affine) > 0.98]
        if inside:
            # The series with the most similar voxels is the one it was most likely drawn on
            size = abs(np.linalg.det(label_map.affine[:3, :3]))
            chosen = min(inside, key=lambda g: abs(np.log(abs(np.linalg.det(g.affine[:3, :3])) / size)))
    warnings = label_map.warnings
    if chosen is None:
        same_size = any(tuple(grid.dims) == label_map.dims for grid in grids)
        reason = (
            "It has the same matrix as a series of this case but a different position, so its orientation "
            "data may have been lost."
            if same_size
            else "It does not match any series of this case."
        )
        carrier = _carrier(label_map)
        carrier.warnings.append(
            DataWarning("mask_without_series", "warning", f"{reason} The mask was kept on its own grid.")
        )
        return [_imported(label_map, item, item.data, carrier, None, None, []) for item in label_map.pieces]

    reference, upload, dims, target = chosen.reference, chosen.upload, chosen.dims, chosen.affine
    result, transferred = [], False
    for piece in label_map.pieces:
        data, resampled = place(piece.data, label_map.affine, dims, target)
        notes = [_SIDES_UNKNOWN] if unoriented else []
        if not data.any():
            text = f"'{piece.name}' lies outside the series and was left out."
            warnings.append(DataWarning("empty_mask", "warning", text))
            continue
        if resampled:
            transferred = True
            before = np.count_nonzero(piece.data) * abs(np.linalg.det(label_map.affine[:3, :3]))
            after = np.count_nonzero(data) * abs(np.linalg.det(target[:3, :3]))
            change = 100 * (after / before - 1)
            notes.append(
                "Drawn on another grid and transferred to this series with nearest-neighbor sampling; "
                f"its volume changed by {change:+.1f} %."
            )
        volume = volumes[upload] if upload is not None else None
        result.append(_imported(label_map, piece, data, volume, reference, upload, notes))
    if transferred:
        warnings.append(
            DataWarning(
                "mask_resampled",
                "warning",
                "The mask was drawn on a different grid than the series and was transferred to it by "
                "nearest-neighbor sampling. Check its borders.",
            )
        )
    return result


_SIDES_UNKNOWN = (
    "The mask file does not say how the patient lies in it. It was laid voxel by voxel onto this series, "
    "which has the same voxel grid. Left and right, front and back may be swapped."
)
_NOT_PLACED = (
    "The mask file does not say how the patient lies in it, so it was not placed: its position would be a "
    "guess. "
)


def _sharing_its_voxels(
    grids: list[_Target], exact: list[_Target], named: bool, volumes: list[Volume]
) -> _Target:
    """The image that a mask without orientation belongs to voxel by voxel. Refuses when there is none.

    Nothing in such a file says where it lies in the patient, so it is never laid onto a series by its
    coordinates: they are made up. It is not laid onto a series with the same matrix either, because
    series are kept in another order of axes than their files, so that the mask could come out mirrored.
    Only an image whose grid is exactly the one made up for the mask shares its voxels: it was read from
    a file without orientation as well. Which image that is has to be certain: the series that the user
    named, or the only image without orientation of the same upload.
    """
    if named:
        if grids[0] in exact:
            return grids[0]
        raise ImagingError(
            "no_orientation",
            _NOT_PLACED + "Its voxel grid is not that of the chosen series. Export the mask again with its "
            "orientation.",
        )
    own = [
        grid
        for grid in exact
        if grid.upload is not None and volumes[grid.upload].metadata.get("orientation_source") == "none"
    ]
    if len(own) == 1:
        return own[0]
    if len(own) > 1:
        advice = (
            "Several images of this upload have its voxel grid, so it is not certain which one it belongs "
            "to. Upload it with that image alone."
        )
    elif any(grid.reference is not None for grid in exact):
        advice = (
            "It has the voxel grid of a series of this case. If it was drawn on that series, upload it again "
            "and choose the series."
        )
    else:
        advice = "Export the mask again with its orientation."
    raise ImagingError("no_orientation", _NOT_PLACED + advice)


# Warnings about a file that a reader of the mask must know as well
_ABOUT_THE_OUTLINE = ("probability_map", "shifted_frames")


def _imported(
    label_map: LabelMap,
    piece: Piece,
    data: MaskArray,
    volume: Volume | None,
    reference: int | None,
    upload: int | None,
    notes: list[str],
) -> ImportedMask:
    notes = [item.message for item in label_map.warnings if item.code in _ABOUT_THE_OUTLINE] + notes
    mask = Mask(np.ascontiguousarray(data), piece.name, piece.structure, "imported", limitations=notes)
    return ImportedMask(mask, volume, reference, label_map.raw.item.path, upload)


def _carrier(label_map: LabelMap) -> Volume:
    """The label map itself as an image, so that masks without a series have a grid to live on."""
    image = np.zeros(label_map.dims, dtype=np.uint8)
    for number, piece in enumerate(label_map.pieces, start=1):
        image[piece.data > 0] = number
    metadata: dict[str, Any] = {"role": "label_map", "labels": [piece.name for piece in label_map.pieces]}
    return Volume(
        image,
        label_map.affine,
        "OTHER",
        "OTHER",
        "inferred",
        description="Label map",
        unit="",
        source_format=label_map.raw.source_format,
        metadata=metadata,
        warnings=[warning for warning in label_map.warnings if warning.code == "no_orientation"],
    )


def field_of_view(dims: tuple[int, int, int], affine: Affine) -> npt.NDArray[np.float64]:
    """Edge lengths of the scanned box in mm."""
    points = apply_affine(affine, corners(dims))
    span: npt.NDArray[np.float64] = points.max(axis=0) - points.min(axis=0)
    return span
