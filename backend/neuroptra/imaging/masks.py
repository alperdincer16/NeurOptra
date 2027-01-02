"""Imported masks and label maps: recognizing them, splitting them, and fitting them to a series."""

from __future__ import annotations

import json
import math
import re
from collections.abc import Sequence
from dataclasses import dataclass, field
from itertools import pairwise
from pathlib import Path
from typing import Any

import numpy as np
import numpy.typing as npt

from neuroptra.imaging.geometry import (
    apply_affine,
    canonicalize,
    grid_distance_mm,
    resample,
    same_grid,
    spacing_of,
)
from neuroptra.imaging.naming import clean_description, parts_in, sides_in, with_sides_only
from neuroptra.imaging.nifti import Label, RawImage
from neuroptra.imaging.types import (
    ANATOMICAL,
    CALLED_SIMULATED,
    ORIGINAL_FRAME,
    TOLD,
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
from neuroptra.segmentation.catalogue import BY_KEY, structure_from_name, without_number_sign

_MASK_WORDS = re.compile(
    r"mask|(?<![a-z])d?seg(?![a-z])|segment|label|(?<![a-z])roi(?![a-z])|lesion|aseg|aparc|parcellation|contour|"
    r"delineation|annotation|(?<![a-z])truth(?![a-z])|(?<![a-z])gt(?![a-z])|atlas",
    re.IGNORECASE,
)
MOST_LABELS = 64  # of a label map; the rest is left out
MOST_SEGMENTS = 1000  # of a file that lists them; one with more is refused
MOST_BYTES = 3 << 30  # for all masks of one file
_LONGEST_LEGEND = 1 << 20  # bytes of a file that names the labels of another one
_LISTED = 4  # masks with the same fault that are named

Grid = tuple[tuple[int, int, int], Affine]  # matrix size, voxel index to RAS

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
# Other numbers that its label maps of the whole brain use. They are imported without a name
_FREESURFER_OTHERS = {26, 28, 30, 31, 58, 60, 62, 63, 72, 78, 79, 80, 81, 82}


@dataclass(slots=True)
class Piece:
    """One label on the grid of its file, in canonical axis order."""

    name: str
    structure: str
    data: MaskArray
    notes: list[str] = field(default_factory=list)  # what its file says of how it was made
    simulated: bool = False  # whether its file says that it shows the result of a surgical step

    def made(self, text: str, file: str, label: str = "") -> Piece:
        """The piece with what its file says of how it was made, in the words that NeurOptra writes.

        Nobody must take a mask for something that was found in the images because it was exported once. The
        name of the ``file`` can tell it as well, and the ``label`` of the piece in it. But whoever has given
        those may have meant something else, so they are not taken for what the file says.
        """
        said = {word: some for some, word in _MADE.findall(text.lower())}
        whole = {word for word, some in said.items() if not some}
        named = set(_UNSEEN.findall(stem_of(file).lower())) - whole
        for word in ("estimated", "simulated"):
            if word in whole | named | set(_UNSEEN.findall(label.lower())) and word not in self.name.lower():
                self.name += f", {word}"
            if said.get(word):
                self.notes.append(f"Its file says that some of its masks were {word}, but not which.")
        unseen = ", and that nobody has reviewed it" if {"not reviewed", "unreviewed"} & whole else ""
        for word, told in TOLD.items():
            if word in whole:
                self.notes.append(f"Its file {told}{unseen}.")
            elif word in named:
                self.notes.append(f"Its file name {told}.")
        self.simulated = "simulated" in whole
        if "simulated" in named:
            self.notes.append(CALLED_SIMULATED)
        return self


# What a name says of masks that were not seen in the images
_UNSEEN = re.compile(r"(?<![a-z])(?<!no[nt][ _-])(estimated|simulated)(?![a-z])")
_MADE = re.compile(r"(?<![a-z])(partly )?(estimated|simulated|automated|not reviewed|unreviewed)(?![a-z])")


@dataclass(frozen=True, slots=True)
class Guess:
    """Onto which of several images that fit it a mask was put, when its file does not name the right one."""

    reference: int | None  # the series of the case, or the image of the upload
    upload: int | None
    title: str  # what the image is called, if it is known
    why: str  # with {} where the mask or the masks are meant
    apart: bool  # whether the images lie in different places of the case, so that the choice matters


def about_guess(guess: Guess, names: Sequence[str] = ()) -> DataWarning:
    """The note on the masks that were put onto one image by such a guess."""
    called = f" '{names[0]}'" if names else ""
    if len(names) > 1:
        text = (
            f"Several images fit {len(names):,} masks ({listed(names)}), and the files do not say on which "
            f"of them they were drawn. They were put onto {guess.title}{guess.why.format('them')}. If that "
            "is not the right one, upload the masks again as segmentation masks and choose the series."
        )
    else:
        text = (
            f"Several images fit the mask{called}, and the file does not say on which of them it was drawn. "
            f"It was put onto {guess.title}{guess.why.format('it')}. If that is not the right one, upload "
            "the mask again as a segmentation mask and choose the series."
        )
    return DataWarning("several_series_fit", "warning" if guess.apart else "info", text)


@dataclass(slots=True)
class LabelMap:
    raw: RawImage
    affine: Affine
    dims: tuple[int, int, int]
    pieces: list[Piece]
    warnings: list[DataWarning] = field(default_factory=list)
    # The series it was drawn on and the frame of reference, in every form in which a series of the case
    # can carry them: first the replaced one, then the one in the file. Empty if the file names none
    series: tuple[str, ...] = ()
    frames: tuple[str, ...] = ()
    deidentified: bool = False
    # Slices that are displaced sideways lie on a slanted grid. This is one at right angles for them
    upright: Grid | None = None
    # Of a file that holds single slices: the axis from one to the next, and how far slices are apart, in
    # mm, if some between them were left out. None if the file says that none were, or does not tell it
    slices: int | None = None
    least: float | None = None
    guess: Guess | None = None  # about the image it was drawn on


_EXTENSIONS = re.compile(
    r"\.(?:seg\.nrrd|nii\.gz|nii|nrrd|nhdr|(?:hdr|img)(?:\.gz)?|stl|obj|ply|gltf|glb|trk|tck|dcm|bval|bvec|json)$",
    re.IGNORECASE,
)


def stem_of(name: str) -> str:
    """File name without folders and without the extension of an imaging format."""
    return _EXTENSIONS.sub("", re.split(r"[\\/]", name)[-1])


_SIDES = frozenset({"left", "right", "links", "rechts"})
# The optic radiation and two arteries, or somebody. They are not shown, but the side beside them is
_ALSO_NAMES = frozenset({"or", "ba", "va"})
_SAYS_NOTHING = frozenset(
    {"mask", "seg", "segmentation", "label", "labels", "roi", "rois", "region", "regions", "volume", "vol"}
)


def display_name(name: str, structure: str, deidentify: bool, fallback: str) -> str:
    """A name to show. When de-identifying, nothing of a free file name survives but known words."""
    if not deidentify:
        return re.sub(r"[_\s]+", " ", name).strip()[:120] or fallback
    sides = sides_in(name, _tells_a_structure)
    if structure == "custom":
        shown = with_sides_only(clean_description(without_number_sign(name)), sides)
        words = shown.lower().split()
        if set(words) <= _SAYS_NOTHING | _SIDES:  # "left" alone does not tell what lies there
            shown, words = fallback, []
            sides = sides or sides_in(name, lambda word: word.lower() in _ALSO_NAMES)
        sides = [side for side in sides if side.lower() not in words]
    else:
        label = BY_KEY[structure].label
        shown = label + _more_precisely(name, label)
        sides = [] if label.startswith(("Left ", "Right ")) else sides
    return f"{shown}, {' and '.join(sides)}" if sides else shown


def _tells_a_structure(word: str) -> bool:
    return structure_from_name(word) != "custom"


def _more_precisely(name: str, label: str) -> str:
    """What a name says beyond the structure that it was taken for: " (lesion)", " (optic)"."""
    more = parts_in(without_number_sign(name), label, _tells_a_structure)
    words = [word.lower() if len(word) > 4 else word for word in more if word.lower() != "oedema"]
    return f" ({' '.join(words)})" if words else ""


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


def check_size(count: int, dims: Sequence[int]) -> None:
    """Refuses masks that need too much memory. Called with their number before the first one is made."""
    if count > MOST_SEGMENTS:
        raise ImagingError(
            "too_large",
            f"The segmentation has more than {MOST_SEGMENTS:,} segments. Split it into several files.",
        )
    if count * math.prod(dims) > MOST_BYTES:
        raise ImagingError("too_large", "The segmentation has too many segments at this resolution.")


def structure_of(name: str, noted: str | None) -> str:
    """The structure that the name of a segment tells, or else the one that NeurOptra noted in its own file.

    The name comes first: it may have been changed in another program, which leaves the note as it was.
    """
    structure = structure_from_name(name)
    return noted if structure == "custom" and noted in BY_KEY else structure


def read_legend(path: Path) -> dict[int, Label]:
    """What the file that is exported beside a label map says of every label."""
    if path.stat().st_size > _LONGEST_LEGEND:
        return {}
    try:
        content = json.loads(path.read_text(encoding="utf-8-sig"))
    except (ValueError, RecursionError):
        return {}
    labels = content.get("labels") if isinstance(content, dict) else None
    found: dict[int, Label] = {}
    for entry in labels if isinstance(labels, list) else []:
        if not isinstance(entry, dict):
            continue
        value, name, noted = entry.get("label"), entry.get("name"), entry.get("structure")
        if type(value) is not int or not isinstance(name, str):
            continue
        if type(taken := entry.get("replaces_voxels_of_earlier_labels")) is int:
            found = {before: label._replace(taken=label.taken + taken) for before, label in found.items()}
        marks = [
            entry.get("method"),
            entry.get("review_status"),
            "simulated" if entry.get("simulated") else "",
        ]
        made = ", ".join(mark for mark in marks if isinstance(mark, str))
        found[value] = Label(name, noted if isinstance(noted, str) else None, made)
    return found


def _named(
    raw: RawImage, values: npt.NDArray[np.int64], options: IngestOptions
) -> dict[int, tuple[str, str]]:
    """Name and structure of every label, as far as the file or its name tells."""
    stem = stem_of(raw.item.name)
    from_file = structure_from_name(stem)
    # An atlas with consecutive numbers has 2, 3, 41 and 42 as well, and others that are none of FreeSurfer
    known = set(values.tolist()) <= _FREESURFER.keys() | _FREESURFER_OTHERS
    freesurfer = bool(re.search(r"aseg|aparc", stem, re.I)) or (
        {2, 3, 41, 42} <= set(values.tolist()) and known
    )
    found: dict[int, tuple[str, str]] = {}
    for value in values.tolist():
        if value in raw.segments:
            name, noted = raw.segments[value].name, raw.segments[value].structure
            structure = structure_of(name, noted)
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
        check_size(len(raw.layers), raw.data.shape)
        for number, (layer, value, told) in enumerate(raw.layers, start=1):
            data, affine = canonicalize(layer == value, raw.affine)
            structure = structure_of(told.name, told.structure)
            label = display_name(told.name, structure, options.deidentify, f"Segment {number}")
            piece = Piece(label, structure, np.ascontiguousarray(data, dtype=np.uint8))
            pieces.append(piece.made(told.made or raw.made, raw.item.name, told.name))
        filled = [piece for piece in pieces if piece.data.any()]
        warnings += without_voxels([piece.name for piece in pieces if not piece.data.any()])
    else:
        data = raw.data
        if data.ndim == 4:
            raise ImagingError("not_a_mask", "Masks with several frames are not supported. Split them first.")
        values = label_values(data, most=5000)
        if values is None:
            if not data.any():
                raise ImagingError("empty_mask", "The mask is empty.")
            if data.dtype.kind == "f" and data.min() >= 0 and data.max() <= 1:
                if data.max() < 0.5:
                    raise ImagingError(
                        "empty_mask",
                        "The file holds probabilities, and none of them reaches 50 %. Export it as a mask.",
                    )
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
        present = values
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
        check_size(values.size, data.shape)
        ordered, affine = canonicalize(data, raw.affine)
        for value in values.tolist():
            piece = Piece(*names[value], np.ascontiguousarray(ordered == value, dtype=np.uint8))
            told = raw.segments.get(value, Label(""))
            pieces.append(piece.made(told.made or raw.made, raw.item.name, told.name))
            if told.taken:
                piece.notes.append(
                    "Its file holds only one mask at every voxel. Masks that come after this one took over "
                    f"{told.taken:,} voxels of earlier ones, so this one can be smaller than it was."
                )
        filled = pieces
        lost = {value: told for value, told in raw.segments.items() if value and value not in present}
        warnings += without_voxels(
            [
                display_name(
                    told.name, structure_of(told.name, told.structure), options.deidentify, f"{value}"
                )
                for value, told in lost.items()
            ]
        )
    if not filled:
        raise ImagingError("empty_mask", "The mask is empty.")
    shape = filled[0].data.shape
    dims = shape[0], shape[1], shape[2]
    return LabelMap(raw, affine, dims, filled, warnings, deidentified=options.deidentify)


def listed(names: Sequence[str]) -> str:
    """The first names in quotation marks, and how many more there are."""
    text = ", ".join(f"'{name}'" for name in names[:_LISTED])
    return text + (f" and {len(names) - _LISTED:,} more" if len(names) > _LISTED else "")


def without_voxels(names: Sequence[str]) -> list[DataWarning]:
    """What there is to say about masks of a file that show nothing."""
    if not names:
        return []
    said = "holds no voxel and was" if len(names) == 1 else "hold no voxel and were"
    return [DataWarning("empty_mask", "info", f"{listed(names)} {said} left out.")]


def _offset(affine: Affine, target: Affine) -> npt.NDArray[np.int64] | None:
    """Whole-voxel shift between two grids that are otherwise identical, None if there is none."""
    relative = np.linalg.inv(target) @ affine
    if np.abs(relative[:3, :3] - np.eye(3)).max() > 1e-3:
        return None
    shift = np.rint(relative[:3, 3])
    return shift.astype(np.int64) if np.abs(relative[:3, 3] - shift).max() < 0.1 else None


def coverage(data: MaskArray, affine: Affine, dims: tuple[int, int, int], target: Affine) -> float:
    """Share of the mask that lies inside the field of view of another grid."""
    step = int(np.count_nonzero(data)) // 50_000 + 1  # some of the voxels are enough
    found, start = [], 0
    for i, plane in enumerate(data):  # plane by plane: the list of all voxels takes 24 times the mask
        filled = np.flatnonzero(plane)
        j, k = np.unravel_index(filled[start::step], plane.shape)
        found.append(np.column_stack([np.full(j.size, i), j, k]))
        start = (start - filled.size) % step
    index = np.concatenate(found)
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
    frames: tuple[str, ...]  # of reference, in every form that is known, first as the series carries it
    series: str | None  # its UID, if it is known
    oriented: bool  # whether its file says how the patient lies in it; if not, the affine is made up
    positioned: bool  # the same for where the patient lies in it
    copied: bool  # whether other images were deformed onto this grid
    name: str | None  # what a note calls its images. None if it only carries masks
    to_world: Affine | None = None  # where a series lies in the case
    title: str = ""  # what an image of the upload is called
    rank: int = 0  # the images of the upload in the order in which one of them becomes the reference series

    @property
    def placed(self) -> bool:
        return self.oriented and self.positioned


def fit(
    label_map: LabelMap,
    references: list[GridReference],
    preferred: int | None,
    volumes: list[Volume],
) -> list[ImportedMask]:
    """Attaches every mask to the series it was drawn on, or to its own grid if there is none."""
    probe = label_map.pieces[0].data
    if len(label_map.pieces) > 1:
        probe = probe.copy()
        for piece in label_map.pieces[1:]:
            np.maximum(probe, piece.data, out=probe)

    def covered(grid: _Target) -> float:
        return coverage(probe, label_map.affine, grid.dims, grid.affine)

    order = [n for n in [preferred] if n is not None and 0 <= n < len(references)]
    order += [n for n in range(len(references)) if n not in order]
    grids = []
    for n in order:
        item, series = references[n], references[n].series_uid
        frames = tuple(uid for uid in (item.frame_of_reference_uid, *item.other_frames) if uid)
        grids.append(
            _Target(
                n,
                None,
                item.dims,
                item.affine,
                frames,
                series,
                item.oriented,
                item.positioned,
                item.copied,
                None if item.only_masks else item.name,
                item.to_world,
            )
        )
    for n, volume in enumerate(volumes):
        stored, unstated = volume.frame_of_reference_uid, volume.unstated
        frames = tuple(sorted(volume.known_frames, key=lambda uid, stored=stored: uid != stored))
        oriented, positioned = unstated != "how", unstated != "where"
        grids.append(
            _Target(
                None,
                n,
                volume.dims,
                volume.affine,
                frames,
                volume.series_uid,
                oriented,
                positioned,
                False,
                "uploaded with it",
                title=f"'{title}', " if (title := volume.description) else "",
                rank=1 + _rank(volume),
            )
        )
    # Several volumes can come from one series, also from different places
    drawn_on = [grid for grid in grids if grid.series and grid.series in label_map.series]
    # The coordinates of another examination are no guide: the patient lay differently
    foreign = [
        grid
        for grid in grids
        if label_map.frames
        and grid.frames
        and set(grid.frames).isdisjoint(label_map.frames)
        and grid not in drawn_on
    ]
    unoriented = label_map.raw.metadata.get("orientation_source") == "none"
    unpositioned = any(item.code == "no_position" for item in label_map.raw.warnings)
    # Neither are coordinates that were made up for an image. Another program makes up others, so a mask that
    # has some shares the voxels of the image only if it was written on exactly this grid, as it is done here
    written = label_map.raw.affine  # before its axes were put into another order, which can mirror it
    unplaced = [
        grid
        for grid in grids
        if not (unoriented or grid.placed or same_grid(label_map.dims, written, grid.dims, grid.affine))
    ]
    own = [grid for grid in grids if grid not in foreign and grid not in unplaced]
    exact = [grid for grid in own if same_grid(label_map.dims, label_map.affine, grid.dims, grid.affine)]

    chosen: _Target | None = None
    if unoriented:
        chosen = _sharing_its_voxels(grids, exact, preferred is not None and bool(order), volumes)
    elif preferred is not None and order:
        chosen = grids[0]  # the user named the series
        if unpositioned and chosen not in exact:
            raise ImagingError("no_position", _NO_POSITION)
        if chosen in unplaced:
            if chosen.oriented:
                raise ImagingError("no_position", _NO_POSITION_IN_IT)
            raise ImagingError("no_orientation", _NO_PLACE_IN_IT)
        if chosen not in exact and covered(chosen) == 0.0:
            raise ImagingError(
                "no_overlap", "The mask lies outside the chosen series. It probably belongs to another scan."
            )
        if (drawn := _with_its_voxels(label_map, own, exact, chosen)) is not None:
            names = (f" ({grid.name})" if grid.name else "" for grid in (chosen, drawn))
            text = _AGAINST_ITS_GRID.format(*names)
            label_map.warnings.append(DataWarning("mask_grid", "warning", text))
        elif chosen in foreign:
            label_map.warnings.append(DataWarning("other_frame_of_reference", "warning", _FROM_ELSEWHERE))
    elif unpositioned:
        chosen = _likely_drawn_on(label_map, exact, _SEVERAL_FIT) if exact else None
    elif found := [grid for grid in exact if grid in drawn_on]:
        chosen = found[0]
    elif found := [grid for grid in drawn_on if covered(grid) > 0.98]:
        chosen = max(found, key=covered)
    elif exact:
        chosen = _likely_drawn_on(label_map, exact, _SEVERAL_FIT)
    elif found := [grid for grid in own if covered(grid) > 0.98]:
        chosen = _likely_drawn_on(label_map, found, _SEVERAL_SHOW_IT)
    if chosen is None:
        return _on_its_own_grid(label_map, grids, foreign, unplaced)

    check_size(len(label_map.pieces), chosen.dims)
    volume = volumes[chosen.upload] if chosen.upload is not None else None
    source = chosen in drawn_on if chosen.series and label_map.series else None
    if source is False and not drawn_on and not (chosen.frames and label_map.frames):
        label_map.warnings.append(DataWarning("source_series_missing", "warning", _ON_ANOTHER_SERIES))
    if volume is not None and any(entry.code == "uneven_spacing" for entry in volume.warnings):
        source = False  # its slices are no longer those that somebody could draw on
    same = None if chosen in exact else _same_slices(label_map, probe, chosen, source)
    known = [_SIDES_UNKNOWN] if unoriented else [_PLACE_UNKNOWN] if unpositioned else []
    return _on_a_series(label_map, chosen, volume, same, known)


def _with_its_voxels(
    label_map: LabelMap, own: list[_Target], exact: list[_Target], chosen: _Target
) -> _Target | None:
    """Images with the voxels of a mask of which nothing says that they lie where the chosen ones do.

    None if the chosen ones have these voxels, or others that lie there: then nothing speaks against the
    choice. If no images have exactly the grid of the mask, it can have been cut out of some.
    """

    def holds(grid: _Target) -> bool:
        if (shift := _offset(label_map.affine, grid.affine)) is None:
            return False
        apart = grid_distance_mm(label_map.dims, label_map.affine, _shifted(grid.affine, shift))
        within = (shift >= 0) & (shift + np.asarray(label_map.dims) <= grid.dims)
        return apart < 0.1 * float(spacing_of(grid.affine).min()) and (grid is chosen or bool(within.all()))

    def lies_there(grid: _Target) -> bool:
        placed = grid.to_world is not None and chosen.to_world is not None  # one may have been registered
        if placed and not np.allclose(grid.to_world, chosen.to_world, rtol=0, atol=1e-6):
            return False
        return not set(grid.frames).isdisjoint(chosen.frames)

    if not any(grid.name is not None for grid in exact):
        exact = [grid for grid in own if grid in exact or holds(grid)]
    images = [grid for grid in exact if grid.name is not None]
    if chosen in exact or any(lies_there(grid) for grid in images):
        return None
    return min(images, key=lambda grid: grid.copied, default=None)


def _examinations(grids: list[_Target]) -> int:
    """How many examinations these images are of, as far as their files tell them apart.

    Two images without an orientation or a position share coordinates that were made up, which says nothing
    about the patient. So each of them counts as one. Deformed images belong to the series they lie on.
    """
    groups: list[set[str]] = []  # the forms of the UID of each frame of reference
    for grid in grids:
        if grid.frames and not grid.copied:
            same = [group for group in groups if not group.isdisjoint(grid.frames)]
            groups = [group for group in groups if group not in same] + [set(grid.frames).union(*same)]
    return len(groups) + sum(1 for grid in grids if not (grid.placed or grid.copied))


def _likely_drawn_on(label_map: LabelMap, found: list[_Target], several: str) -> _Target:
    """The one of several images that fit a mask which it was most likely drawn on.

    Refuses if they are of different examinations. The patient lay differently in these, so the mask would
    show another part of the head. Only an image that came with the mask is taken for the one it belongs to.
    Of several with the same voxels, it is the one that everything else is placed relative to.
    """
    found = sorted(found, key=lambda grid: (grid.copied, grid.rank))
    alone = [set(grid.frames) for grid in found if not grid.copied]
    unclear = len(alone) > 1 and not set.intersection(*alone)  # nothing says that they are of one
    if unclear:
        together = [grid for grid in found if grid.upload is not None]
        if _examinations(found) > 1 and (not together or _examinations(together) > 1):
            made_up = any(not grid.placed for grid in found)
            raise ImagingError("ambiguous_series", _SEVERAL_UNPLACED if made_up else several)
        found = together or found
    # The one with the most similar voxels comes first
    size = abs(np.linalg.det(label_map.affine[:3, :3]))
    unlike = [abs(np.log(abs(np.linalg.det(grid.affine[:3, :3])) / size)) for grid in found]
    alike = [grid for grid, by in zip(found, unlike, strict=True) if by < min(unlike) + 1e-3]
    if unclear:
        best = alike[0]
        why = "the first of them" if len(alike) > 1 else "the one with the most similar voxels"
        why += f" ({best.name})" if best.name else ""
        why = why if best.upload is None else "one that came with {}"
        # Where one of them was moved by a registration, the choice decides where the mask lies in the case
        places = [np.eye(4) if grid.to_world is None else np.asarray(grid.to_world) for grid in found]
        apart = not all(np.allclose(place, places[0], rtol=0, atol=1e-6) for place in places)
        label_map.guess = Guess(best.reference, best.upload, best.title, why, apart)
        label_map.warnings.append(about_guess(label_map.guess))
    return alike[0]


def _rank(volume: Volume) -> int:
    """The place of an image among those that can become the reference series, as far as its kind tells it."""
    plain = volume.frames == 1 and not volume.metadata.get("role") and volume.sequence in ANATOMICAL
    return ANATOMICAL.index(volume.sequence) if plain else len(ANATOMICAL)


def _on_its_own_grid(
    label_map: LabelMap, grids: list[_Target], foreign: list[_Target], unplaced: list[_Target]
) -> list[ImportedMask]:
    """The masks as a series of their own, because they belong to none that is here."""
    related = [uid for grid in grids for uid in grid.frames if uid in label_map.frames]
    lost = bool(foreign) and not related
    unoriented = [grid for grid in unplaced if not grid.oriented]
    same_size, unknown, sides = (
        any(tuple(grid.dims) == label_map.dims for grid in some) for some in (grids, unplaced, unoriented)
    )
    text = (
        _SERIES_MISSING
        if lost
        else _SIDES_MISSING
        if sides
        else _PLACE_MISSING
        if unknown
        else _OTHER_POSITION
        if same_size
        else _NO_SERIES
    )
    warning = DataWarning("mask_without_series", "warning", text)
    if lost or unknown:
        label_map.warnings.append(warning)
    gaps = [(piece.name, _undrawn(piece.data, label_map.slices)) for piece in label_map.pieces]
    label_map.warnings += _gap_warning(gaps)
    _straighten(label_map)
    carrier = _carrier(label_map)
    # Its place among the other series is known if one of them has the same frame of reference
    carrier.frame_of_reference_uid = next(iter([*related, *label_map.frames]), None)
    if label_map.frames and not label_map.deidentified:
        carrier.frame_of_reference_uid, carrier.metadata[ORIGINAL_FRAME] = label_map.frames
    carrier.warnings.append(warning)
    unplaced_itself = any(item.code == "no_position" for item in label_map.warnings)
    notes = [_AT_THE_ORIGIN] if unplaced_itself else []
    return [
        _imported(label_map, piece, carrier, None, None, notes + _gap_note(gap))
        for piece, (_, gap) in zip(label_map.pieces, gaps, strict=True)
    ]


def _on_a_series(
    label_map: LabelMap, chosen: _Target, volume: Volume | None, same: _SameSlices | None, known: list[str]
) -> list[ImportedMask]:
    """The masks on the grid of a series. ``known`` is what every one of them is noted with."""
    dims, target = chosen.dims, chosen.affine
    affine = label_map.affine if same is None else same.affine
    warnings = label_map.warnings
    result: list[ImportedMask] = []
    gaps: list[tuple[str, int]] = []
    transferred = False
    for piece in label_map.pieces:
        drawn = piece.data if same is None else same.recounted(piece.data)
        data, resampled = place(drawn, affine, dims, target)
        before, after = np.count_nonzero(piece.data), np.count_nonzero(data)
        if not after:
            missed = coverage(drawn, affine, dims, target) > 0  # by the centers of all voxels
            where = "is smaller than the voxels of" if missed else "lies outside"
            text = f"'{piece.name}' {where} the series and was left out."
            warnings.append(DataWarning("empty_mask", "warning", text))
            continue
        notes = list(known)
        within = coverage(drawn, affine, dims, target) if resampled else after / before
        if within < (0.9995 if resampled else 1):  # of a large mask that is resampled, samples are counted
            share = f"{max(100 * (1 - within), 0.1):.1f} % of its volume"
            share = f"about {share}" if resampled else share
            notes.append(f"It reaches beyond this series, and {share} was cut off.")
            text = f"'{piece.name}' reaches beyond the series, and {share} was cut off."
            warnings.append(DataWarning("mask_cut_off", "warning", text))
        else:
            within = 1.0
        if resampled:
            transferred = True
            size = after * abs(np.linalg.det(target[:3, :3])) / (before * abs(np.linalg.det(affine[:3, :3])))
            change = round(100 * (size / within - 1), 1) + 0.0  # which is no "-0.0"
            notes.append(
                "Drawn on another grid and transferred to this series with nearest-neighbor sampling; "
                f"{'the volume of the rest' if within < 1 else 'its volume'} changed by {change:+.1f} %."
            )
        gap = _undrawn(drawn, label_map.slices)
        gaps.append((piece.name, gap))
        piece.data = data  # frees the one on the grid of the file
        result.append(
            _imported(label_map, piece, volume, chosen.reference, chosen.upload, notes + _gap_note(gap))
        )
    warnings += _gap_warning(gaps)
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


@dataclass(slots=True)
class _SameSlices:
    """Slices of a file that are slices of a series as well."""

    axis: int  # from one slice of the file to the next
    levels: npt.NDArray[np.int64]  # those with an outline
    numbers: npt.NDArray[np.int64]  # the same ones as the series counts them, from the first of them
    affine: Affine  # voxel index to RAS if they are counted like that

    def recounted(self, data: MaskArray) -> MaskArray:
        """A mask whose slices are as far apart as those of the series. The ones in between are empty."""
        dims = list(data.shape)
        dims[self.axis] = int(self.numbers[-1]) + 1
        out = np.zeros(dims, dtype=np.uint8)
        np.moveaxis(out, self.axis, 0)[self.numbers] = np.moveaxis(data, self.axis, 0)[self.levels]
        return out


def _same_slices(
    label_map: LabelMap, probe: MaskArray, grid: _Target, source: bool | None
) -> _SameSlices | None:
    """The slices of a series that a file with single slices shows, if it is certain or likely that they are
    the ones that were drawn on. ``source`` tells whether they are, and is None if that is not known.

    Often a file does not say for certain whether other slices lie between those that it shows. The series
    that it was drawn on answers that: there everybody can see which ones have an outline. If it is not
    known, a series is taken for it when its slices are as close together as those of the file can be, or
    when it has none between them.
    """
    axis = label_map.slices
    if axis is None:
        return None
    beside = [number for number in range(3) if number != axis]
    there = np.linalg.inv(grid.affine) @ label_map.affine  # from index to index
    pixels, whole = there[:3, beside], np.rint(there[:3, beside])
    drift = np.abs(pixels - whole) @ (np.array(label_map.dims)[beside] - 1)
    if sorted(np.abs(whole).sum(axis=1).tolist()) != [0, 1, 1] or drift.max() > 0.2:
        return None  # pixels of another size or direction
    across = int(np.argmin(np.abs(whole).sum(axis=1)))
    levels = np.flatnonzero(probe.any(axis=tuple(beside)))
    places = there[across, axis] * levels + there[across, 3]
    numbers = np.rint(places).astype(np.int64)
    if np.abs(places - numbers).max() > 0.1 or (np.diff(numbers) == 0).any():
        return None  # they lie between the slices of the series
    apart = abs(float(there[across, axis]))  # in slices of the series
    if source is False and abs(apart - 1) > 0.1:
        return None
    if apart > 1.1 and not source:  # the series has others between them
        distance = 1 / float(np.linalg.norm(np.linalg.inv(grid.affine)[across, :3]))  # mm
        if label_map.least is None or not 0.8 * label_map.least < distance < 1.3 * label_map.least:
            return None
    within = (numbers >= 0) & (numbers < grid.dims[across])  # the others would be cut off anyway
    if not within.any():
        return None
    levels, numbers, places = levels[within], numbers[within], places[within]
    affine = label_map.affine.copy()
    affine[:3, 3] += affine[:3, axis] * levels[0] + grid.affine[:3, across] * (numbers[0] - places[0])
    affine[:3, axis] /= apart
    return _SameSlices(axis, levels, np.abs(numbers - numbers[0]), affine)


def _undrawn(data: MaskArray, axis: int | None) -> int:
    """How many slices of a file have no outline although the structure seems to pass through them: those
    between two outlines that lie above each other."""
    if axis is None:
        return 0
    filled = np.flatnonzero(data.any(axis=tuple(number for number in range(3) if number != axis)))
    slices = np.moveaxis(data, axis, 0)
    return sum(
        int(above - below) - 1
        for below, above in pairwise(filled)
        if above - below > 1 and (slices[below] & slices[above]).any()
    )


def _gap_note(count: int) -> list[str]:
    """What stays with a mask that has slices without an outline between others."""
    if not count:
        return []
    what = "lies 1 slice without one. It was" if count == 1 else f"lie {count} slices without one. They were"
    return [
        f"Between its outlines {what} left empty. If the structure continues there, its volume is too small."
    ]


def _gap_warning(masks: list[tuple[str, int]]) -> list[DataWarning]:
    """The same for the report of an import, with the names of the masks."""
    found = [(f"'{name}'", count) for name, count in masks if count]
    if not found:
        return []
    if len(found) == 1:
        [(who, count)] = found
        what = (
            "lies 1 slice without one. It was" if count == 1 else f"lie {count} slices without one. They were"
        )
        advice = "the structure continues there, complete the mask: its volume is too small until then."
    else:
        names = [name for name, _ in found]
        who = ", ".join(names[:-1]) + f" and {names[-1]}" if len(names) <= 4 else f"{len(names)} masks"
        what = "lie slices without one. They were"
        advice = "a structure continues there, complete its mask: the volume is too small until then."
    text = f"Between the outlines of {who} {what} left empty. If {advice}"
    return [DataWarning("undrawn_slices", "warning", text)]


_NO_SERIES = "It does not match any series of this case. The mask was kept on its own grid."
_OTHER_POSITION = (
    "It has the same matrix as a series of this case but a different position, so its orientation data may "
    "have been lost. The mask was kept on its own grid."
)
_SIDES_MISSING = (
    "It has the same matrix as an image whose file does not say how the patient lies in it. So its place in "
    "that image is not known. The mask was kept on its own grid. Export both again with their orientation."
)
_PLACE_MISSING = (
    "It has the same matrix as an image whose file does not say where the patient lies in it. So its place "
    "in that image is not known. The mask was kept on its own grid. Export both again with their position."
)
_SERIES_MISSING = (
    "No series of this case has the frame of reference that the mask was drawn in, so its place among them "
    "is not known. The mask was kept on its own grid. Upload the series that it was drawn on. If that series "
    "is here already, upload the mask again as a segmentation mask and choose the series."
)
_FROM_ELSEWHERE = (
    "The mask was drawn on images with another frame of reference than the chosen series, for example of "
    "another examination. It was placed by its coordinates and may be displaced. Compare it with the images."
)
# What map_grid says of an activation map, see services/placement.py
_AGAINST_ITS_GRID = (
    "The mask was put onto the series that was chosen for it{} by its coordinates, but it has the voxels of "
    "another one{}. Nothing says that the patient lay in the same place in both, so it may be displaced. If "
    "it was drawn on that one, delete it and upload it again with that series."
)
_ON_ANOTHER_SERIES = (
    "The series that the mask was drawn on was not found in this case. The mask was put onto another one by "
    "its coordinates. The files do not say whether the patient lay in the same place in both, so it may be "
    "displaced. Compare it with the images."
)
_SEVERAL_FIT = (
    "Images of several examinations have the voxel grid of this mask, and its file does not say on which of "
    "them it was drawn. Upload it again as a segmentation mask and choose the series."
)
_SEVERAL_SHOW_IT = (
    "Images of several examinations show the place where this mask lies, and its file does not say on which "
    "of them it was drawn. Upload it again as a segmentation mask and choose the series."
)
_SEVERAL_UNPLACED = (
    "Several images have the voxel grid of this mask, and their files do not say where the patient lies in "
    "them. So nothing tells on which of them it was drawn. Upload it again as a segmentation mask and choose "
    "the series."
)
_NO_PLACE_IN_IT = (
    "The file of the chosen series does not say how the patient lies in it, so the mask was not placed: its "
    "position would be a guess. Export the images and the mask again with their orientation."
)
_NO_POSITION_IN_IT = (
    "The file of the chosen series does not say where the patient lies in it, so the mask was not placed: "
    "its position would be a guess. Export the images and the mask again with their position."
)
_NO_POSITION = (
    "The mask file does not say where the mask lies in the patient, and its voxel grid is not that of the "
    "chosen series. So it was not placed: its position would be a guess. Export the mask again with its "
    "position."
)
_PLACE_UNKNOWN = (
    "The mask file does not say where the mask lies in the patient. It was laid voxel by voxel onto this "
    "series, which has the same voxel grid."
)
_AT_THE_ORIGIN = (
    "The mask file does not say where the mask lies in the patient. It was placed at 0, 0, 0, so its "
    "position means nothing."
)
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
        reason = (
            "The chosen series does say it, so the two cannot be matched."
            if grids[0].oriented
            else "Its voxel grid is not that of the chosen series."
        )
        raise ImagingError(
            "no_orientation", f"{_NOT_PLACED}{reason} Export the mask again with its orientation."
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


def displaced_slices() -> DataWarning:
    """What is said when frames are moved within their planes and not onto the images they were drawn on."""
    text = (
        "The slices of the mask are displaced sideways, as with a tilted gantry. They were put onto a "
        "rectangular grid at the nearest pixel, so its outlines moved by up to half a pixel."
    )
    return DataWarning("gantry_tilt", "warning", text)


def _straighten(label_map: LabelMap) -> None:
    """Puts displaced slices onto a grid at right angles, as the images of such a scan are."""
    if label_map.upright is None:
        return
    dims, affine = label_map.upright
    check_size(len(label_map.pieces), dims)
    for piece in label_map.pieces:
        piece.data = place(piece.data, label_map.affine, dims, affine)[0]
    label_map.dims, label_map.affine, label_map.upright = dims, affine, None
    label_map.warnings.append(displaced_slices())


# Warnings about a file that a reader of the mask must know as well
_ABOUT_THE_OUTLINE = (
    "probability_map",
    "shifted_frames",
    "gantry_tilt",
    "other_frame_of_reference",
    "mask_grid",
    "source_series_missing",
)


def _imported(
    label_map: LabelMap,
    piece: Piece,
    volume: Volume | None,
    reference: int | None,
    upload: int | None,
    notes: list[str],
) -> ImportedMask:
    for item in reversed(label_map.warnings):
        if item.code in _ABOUT_THE_OUTLINE or (item.code, item.severity) == ("several_series_fit", "warning"):
            notes = [item.message, *notes]
    notes = piece.notes + notes
    mask = Mask(np.ascontiguousarray(piece.data), piece.name, piece.structure, "imported", limitations=notes)
    return ImportedMask(mask, volume, reference, label_map.raw.item.path, upload, piece.simulated)


def _carrier(label_map: LabelMap) -> Volume:
    """The label map itself as an image, so that masks without a series have a grid to live on."""
    few = len(label_map.pieces) <= np.iinfo(np.uint8).max
    image = np.zeros(label_map.dims, dtype=np.uint8 if few else np.int16)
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
        deidentified=label_map.deidentified,
        metadata=metadata,
        warnings=[
            item
            for item in label_map.warnings
            if item.code in ("no_orientation", "no_position", "gantry_tilt")
        ],
    )
