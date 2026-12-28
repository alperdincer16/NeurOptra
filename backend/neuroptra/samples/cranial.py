"""The cranial demonstration case: a synthetic patient with a right frontal glioma.

The anatomy is the bundled head model, made by ``scripts/build_assets.py``. The images are computed
from it, so that images and masks agree. Nothing here belongs to a real person.
"""

from __future__ import annotations

import uuid
from collections.abc import Sequence
from pathlib import Path
from typing import Any

import numpy as np
import numpy.typing as npt
from scipy import ndimage
from scipy.interpolate import PchipInterpolator
from scipy.spatial.transform import Rotation

from neuroptra.imaging.types import (
    Affine,
    DataWarning,
    ImportedTractogram,
    Mask,
    Method,
    Modality,
    Progress,
    SampleCase,
    Sequence_,
    Volume,
)
from neuroptra.samples.head import HEAD_LABELS, Head, load_head

Image = npt.NDArray[np.float32]

MODEL = {"name": "Demonstration head model", "version": "1.0", "kind": "atlas", "params": {}}

NOTES = (
    "Demonstration data, not a real patient. Do not use it for clinical decisions.\n\n"
    "From the ICBM 152 average head (McConnell Brain Imaging Centre, McGill University): brain, "
    "cerebellum, brainstem, ventricles and the outline of the head. The average brain is larger than "
    "that of most people.\n\n"
    "Derived from it and simplified: scalp, temporalis muscles, skull and dura. Jaw, cervical spine, "
    "falx and tentorium are missing.\n\n"
    "Invented: the tumor and its edema, arteries, venous sinuses, optic nerves and the corticospinal "
    "tracts. The tumor does not displace the tissue around it, as a real one would.\n\n"
    "All images were computed from this model. The T2 images stand for an examination on another day: "
    "the head is turned by about 5 degrees and shifted by about 7 mm. Register them with the T1 images "
    "to try the registration."
)

# Brightness as a multiple of the median of the brain: T1, T1 with contrast agent, T2, FLAIR
_MR: dict[str, tuple[float, float, float, float]] = {
    "temporalis": (0.62, 0.74, 0.30, 0.42),
    "air": (0.03, 0.03, 0.03, 0.03),
    "globe": (0.32, 0.35, 1.75, 0.30),
    "dura": (0.55, 0.95, 0.35, 0.55),
    "tumor": (0.76, 1.75, 1.25, 1.45),
    "necrosis": (0.46, 0.50, 1.72, 0.75),
    "ventricles": (0.31, 0.32, 1.70, 0.13),
    "arteries": (0.30, 1.95, 0.12, 0.20),
    "sinuses": (0.58, 2.00, 0.25, 0.35),
    "nerves": (0.92, 1.00, 0.80, 0.95),
}
_FLUID = (0.33, 0.35, 1.62, 0.15)
_HOUNSFIELD = {
    "temporalis": 62.0,
    "air": -990.0,
    "globe": 12.0,
    "dura": 60.0,
    "fluid": 8.0,
    "edema": 21.0,
    "tumor": 39.0,
    "necrosis": 17.0,
    "ventricles": 5.0,
    "arteries": 44.0,
    "sinuses": 55.0,
    "nerves": 33.0,
}
_SCALE = 500.0  # brightness of the median of the brain in the stored images


def _uid(name: str) -> str:
    """A DICOM UID that is the same every time."""
    return f"2.25.{uuid.uuid5(uuid.NAMESPACE_URL, f'neuroptra/samples/cranial/{name}').int}"


def _texture(shape: tuple[int, ...], scale: float, seed: int) -> Image:
    """Smooth random pattern with a standard deviation of one."""
    values = np.random.default_rng(seed).standard_normal(shape, dtype=np.float32)
    values = ndimage.gaussian_filter(values, scale, mode="wrap")
    return values / values.std()


def _ramp(values: Image, start: float, end: float) -> Image:
    """0 below ``start``, 1 above ``end``."""
    return np.clip((values - np.float32(start)) / np.float32(end - start), 0, 1)


class _Tissue:
    """What all images have in common."""

    def __init__(self, head: Head) -> None:
        self.head = head
        shape = head.labels.shape
        soft = head.part("soft_tissue")
        x, y, z = (
            np.abs(part) if axis == 0 else part
            for axis, part in enumerate(np.moveaxis(head.positions(), -1, 0))
        )
        passage = ((x < 12) & (y > 6) & (y < 75) & (z > -90) & (z < -48)) | (
            (x < 11) & (y > -12) & (y < 8) & (z < -55)
        )
        self.airway = soft & passage & (head.t1 < 0.55) & (head.t2 < 0.75)
        self.outside = head.labels == 0
        self.parenchyma = head.part("brain", "edema", "cerebellum", "brainstem")
        # Compact bone on the surface, marrow inside where the bone is thick enough
        skull = head.part("skull")
        depth = ndimage.distance_transform_edt(skull).astype(np.float32)
        self.marrow = np.where(skull, _ramp(depth, 1.4, 2.4), 0).astype(np.float32)
        self.marrow *= np.clip(0.75 + 0.2 * _texture(shape, 1.2, 11), 0, 1)
        self.skull = skull
        # Skin is darker than the fat below it
        surface = ndimage.distance_transform_edt(~self.outside).astype(np.float32)
        self.skin = head.part("scalp", "soft_tissue") & (surface < 2.2)
        self.white = np.where(self.parenchyma, _ramp(head.t1, 0.88, 1.12), 0).astype(np.float32)
        self.pattern = _texture(shape, 2.0, 12)


def _mr(tissue: _Tissue, contrast: int) -> Image:
    """A magnetic resonance image on the grid of the model, in multiples of the median of the brain."""
    head = tissue.head
    template = head.t2 if contrast == 2 else head.t1
    image = template + 0.6 * (template - ndimage.gaussian_filter(template, 1.0))
    if contrast == 3:
        image = np.where(tissue.parenchyma, 1.10 - 0.25 * tissue.white, 0.9 * image)
    elif contrast == 2:
        image = np.where(tissue.parenchyma, np.minimum(image, 1.12), image)
    else:
        image = np.where(tissue.parenchyma, np.maximum(image, 0.72), image)
    fluid = head.part("fluid")
    image[fluid] = 0.75 * _FLUID[contrast] + 0.25 * image[fluid]
    image[tissue.skin] = 0.55 * image[tissue.skin] + 0.12
    compact, marrow = ((0.13, 0.62), (0.13, 0.70), (0.08, 0.48), (0.08, 0.40))[contrast]
    image[tissue.skull] = (compact + (marrow - compact) * tissue.marrow)[tissue.skull]
    for name, values in _MR.items():
        image[head.labels == HEAD_LABELS[name]] = values[contrast]
    edema = head.part("edema")
    image[edema] = (0.86 * image[edema], 0.86 * image[edema], 1.5, 1.8)[contrast]
    lesion = head.part("tumor", "necrosis", "edema")
    image[lesion] *= (1 + 0.07 * tissue.pattern)[lesion]
    image[tissue.airway | tissue.outside] = 0.03
    if contrast == 1:  # the mucosa of the nose takes up contrast agent
        near = (
            ndimage.binary_dilation(tissue.airway, iterations=2) & head.part("soft_tissue") & ~tissue.airway
        )
        image[near] = np.maximum(image[near], 1.35)
    image = ndimage.gaussian_filter(image.astype(np.float32), 0.5)
    # Uneven sensitivity of the coil, then noise that is always positive in the air
    axes = [np.linspace(-1, 1, count, dtype=np.float32) for count in image.shape]
    x, y, z = np.meshgrid(*axes, indexing="ij", sparse=True)
    image *= 1 + 0.05 * y - 0.03 * x + 0.05 * z - 0.05 * (x * x + y * y)
    return image


def _with_noise(image: Image, level: float, seed: int) -> npt.NDArray[np.int16]:
    rng = np.random.default_rng(seed)
    real = image + level * rng.standard_normal(image.shape, dtype=np.float32)
    other = level * rng.standard_normal(image.shape, dtype=np.float32)
    return np.rint(np.sqrt(real * real + other * other) * _SCALE).astype(np.int16)


def _hounsfield(tissue: _Tissue) -> Image:
    head = tissue.head
    fat = _ramp(head.t1, 0.80, 1.15)
    image = np.where(tissue.outside | tissue.airway, -1000.0, 52.0 - 145.0 * fat).astype(np.float32)
    image[tissue.skin] = 45.0
    for name, value in _HOUNSFIELD.items():
        image[head.labels == HEAD_LABELS[name]] = value
    brain = head.part("brain", "cerebellum", "brainstem")
    image[brain] = (38.0 - 9.0 * tissue.white)[brain]
    image[tissue.skull] = (1250.0 - 750.0 * tissue.marrow)[tissue.skull]
    return ndimage.gaussian_filter(image, 0.4)


def _sampled(image: Image, home: Affine, dims: Sequence[int], affine: Affine, fill: float) -> Image:
    """Values of an image at the voxels of another grid."""
    matrix = np.linalg.inv(home) @ affine
    return ndimage.affine_transform(
        image, matrix[:3, :3], matrix[:3, 3], output_shape=tuple(dims), order=1, mode="constant", cval=fill
    )


def second_visit() -> Affine:
    """Where the patient lay in the T2 examination: leads from its coordinates to those of the T1."""
    movement = np.eye(4)
    movement[:3, :3] = Rotation.from_euler("xyz", [2.5, -1.5, 4.0], degrees=True).as_matrix()
    center = np.array([0.0, -18.0, 8.0])
    movement[:3, 3] = center - movement[:3, :3] @ center + [3.0, -4.0, 5.0]
    return movement


def _volume(
    data: npt.NDArray[Any], affine: Affine, name: str, sequence: Sequence_, frame: str, **more: Any
) -> Volume:
    modality: Modality = "CT" if sequence == "CT" else "MR"
    return Volume(
        data=data,
        affine=affine,
        modality=modality,
        sequence=sequence,
        sequence_source="header",
        description=name,
        source_format="derived",
        frame_of_reference_uid=_uid(frame),
        study_uid=_uid(f"study/{frame}"),
        series_uid=_uid(f"series/{name}"),
        metadata={"synthetic": True},
        warnings=[
            DataWarning(
                "synthetic_image",
                "info",
                "Synthetic image, computed for this demonstration. It does not show a real person.",
            )
        ],
        deidentified=True,
        **more,
    )


def _volumes(head: Head, progress: Progress) -> list[Volume]:
    tissue = _Tissue(head)
    volumes = []
    series: tuple[tuple[int, str, Sequence_], ...] = (
        (0, "T1 (synthetic)", "T1"),
        (1, "T1 with contrast agent (synthetic)", "T1C"),
        (3, "FLAIR (synthetic)", "FLAIR"),
    )
    for number, (contrast, name, sequence) in enumerate(series):
        progress.report(0.15 + 0.15 * number, "Computing the MR images")
        data = _with_noise(_mr(tissue, contrast), 0.022, 20 + number)
        volumes.append(_volume(data, head.affine.copy(), name, sequence, "first visit"))

    progress.report(0.6, "Computing the T2 images")
    grid = np.diag([0.9, 0.9, 3.0, 1.0])
    grid[:3, 3] = [-103.0, -139.0, -84.0]
    dims = (230, 268, 66)
    movement, t2 = second_visit(), _mr(tissue, 2)
    layers = []
    for offset in (-1.0, 0.0, 1.0):  # a slice of 3 mm shows the average of what it covers
        shifted = grid.copy()
        shifted[2, 3] += offset
        layers.append(_sampled(t2, head.affine, dims, movement @ shifted, 0.03))
    data = _with_noise(np.mean(layers, axis=0), 0.018, 23)
    volumes.append(_volume(data, grid, "T2 (synthetic)", "T2", "second visit", acquisition_plane="axial"))

    progress.report(0.75, "Computing the CT")
    grid = np.diag([0.75, 0.75, 1.0, 1.0])
    grid[:3, 3] = [-98.6, -135.4, -77.5]
    dims = (264, 316, 192)
    data = _sampled(_hounsfield(tissue), head.affine, dims, grid, -1000.0)
    data += 5.0 * _texture(dims, 0.55, 24)
    volumes.append(
        _volume(
            np.rint(np.clip(data, -1024, 3071)).astype(np.int16),
            grid,
            "CT (synthetic)",
            "CT",
            "first visit",
            unit="HU",
            acquisition_plane="axial",
            window=(40.0, 160.0),
        )
    )
    return volumes


_FROM_TEMPLATE = "Follows the ICBM 152 average head, not an individual."
_SIMPLIFIED = "Derived from the ICBM 152 average head with simplified shapes."
_INVENTED = "Invented for this demonstration. No algorithm found it in the images."
_MASKS: tuple[tuple[str, str, tuple[str, ...], Method, tuple[str, ...]], ...] = (
    (
        "Scalp",
        "scalp",
        ("scalp",),
        "estimated",
        (_SIMPLIFIED, "Cut off flat at the lower edge of the images."),
    ),
    (
        "Temporalis muscles",
        "temporalis_muscle",
        ("temporalis",),
        "estimated",
        (_SIMPLIFIED, "Both sides are one structure. The lower end is cut off by the edge of the images."),
    ),
    (
        "Skull",
        "skull",
        ("skull",),
        "estimated",
        (
            _SIMPLIFIED,
            "The jaw and the cervical spine are missing. Small canals of the skull base are not modeled.",
        ),
    ),
    (
        "Dura mater",
        "dura",
        ("dura",),
        "estimated",
        ("A shell of 1.5 mm on the inside of the skull. Falx and tentorium are missing.",),
    ),
    (
        "Brain",
        "brain",
        ("brain", "edema"),
        "estimated",
        (_FROM_TEMPLATE, "Contains the edema but not the tumor. The tumor does not displace it."),
    ),
    ("Cerebellum", "cerebellum", ("cerebellum",), "estimated", (_FROM_TEMPLATE,)),
    ("Brainstem", "brainstem", ("brainstem",), "estimated", (_FROM_TEMPLATE,)),
    ("Ventricles", "ventricles", ("ventricles",), "estimated", (_FROM_TEMPLATE,)),
    (
        "Tumor",
        "tumor",
        ("tumor", "necrosis"),
        "imported",
        (_INVENTED, "Includes the necrotic center."),
    ),
    ("Peritumoral edema", "edema", ("edema",), "imported", (_INVENTED,)),
    (
        "Arteries",
        "arteries",
        ("arteries",),
        "imported",
        (_INVENTED, "Typical courses of the large arteries. Small branches are drawn 1.8 mm wide."),
    ),
    ("Dural venous sinuses", "venous_sinuses", ("sinuses",), "imported", (_INVENTED,)),
    ("Optic nerves and chiasm", "cranial_nerves", ("nerves",), "imported", (_INVENTED,)),
)


def _masks(head: Head) -> list[tuple[int, Mask]]:
    masks = []
    for name, structure, parts, method, limitations in _MASKS:
        mask = Mask(
            data=head.part(*parts).astype(np.uint8),
            name=name,
            structure=structure,
            method=method,
            algorithm=dict(MODEL) if method == "estimated" else None,
            limitations=list(limitations),
        )
        masks.append((0, mask))
    return masks


# Corticospinal tract of the right side: center of the bundle, and its half width to the side and to the
# front. The first point lies on a line along the precentral gyrus instead.
_TRACT = (
    ((27.0, -19.0, 34.0), (7.0, 8.0)),
    ((25.0, -17.0, 20.0), (3.5, 5.5)),
    ((23.0, -14.0, 7.0), (2.4, 4.0)),
    ((18.0, -16.0, -5.0), (2.6, 3.2)),
    ((13.0, -18.0, -14.0), (3.2, 2.6)),
    ((7.5, -20.0, -26.0), (2.6, 2.6)),
    ((5.5, -23.0, -38.0), (2.0, 2.2)),
    ((3.5, -31.0, -52.0), (1.6, 1.6)),
)
_MOTOR_STRIP = (
    (6.0, -27.0, 66.0),
    (18.0, -25.0, 67.0),
    (32.0, -21.0, 58.0),
    (43.0, -13.0, 47.0),
    (52.0, -6.0, 33.0),
)


def _tracts(head: Head, count: int = 320) -> ImportedTractogram:
    """Streamlines of both sides from the motor strip through the internal capsule to the medulla."""
    rng = np.random.default_rng(31)
    strip = PchipInterpolator(np.linspace(0, 1, len(_MOTOR_STRIP)), np.array(_MOTOR_STRIP))
    centers = np.array([center for center, _ in _TRACT])
    widths = np.array([width for _, width in _TRACT])
    white = np.where(head.part("brain", "edema", "brainstem"), head.t1, 0)
    lines = []
    for side in (1.0, -1.0):
        kept = 0
        while kept < count:
            along = rng.uniform(0.02, 0.98)
            # Fibers keep their place in the bundle: from the leg area behind to the face in front
            radius, angle = np.sqrt(rng.uniform()), rng.uniform(0, 2 * np.pi)
            across, front = radius * np.cos(angle), 0.55 * (2 * along - 1) + 0.45 * radius * np.sin(angle)
            start = strip(along) + rng.normal(0, [1.0, 1.8, 1.2])
            through = centers + np.column_stack(
                [across * widths[:, 0], front * widths[:, 1], 0 * widths[:, 0]]
            )
            points = np.vstack([start, through + rng.normal(0, 0.25, through.shape)]) * [side, 1, 1]
            length = np.r_[0, np.cumsum(np.linalg.norm(np.diff(points, axis=0), axis=1))]
            line = PchipInterpolator(length, points)(np.arange(0, length[-1], 2.0))
            index = np.rint(line - head.affine[:3, 3]).astype(int)
            if np.mean(white[tuple(index.T)] > 0.8) > 0.93:
                lines.append(line.astype(np.float32))
                kept += 1
    offsets = np.cumsum([0, *(len(line) for line in lines)]).astype(np.uint32)
    return ImportedTractogram(
        name="Corticospinal tracts (synthetic)",
        source_format="trk",
        offsets=offsets,
        points=np.concatenate(lines),
        source_file=Path("corticospinal-tracts.trk"),
        warnings=[
            DataWarning(
                "synthetic_tracts",
                "info",
                "Drawn along the typical course of the corticospinal tract, without diffusion images.",
            )
        ],
    )


def build(progress: Progress) -> SampleCase:
    progress.report(0.02, "Loading the head model")
    head = load_head()
    volumes = _volumes(head, progress)
    progress.report(0.9, "Preparing the segmentations")
    masks = _masks(head)
    tracts = _tracts(head)
    progress.report(1.0, "The sample case is complete")
    return SampleCase(
        case_identifier="SAMPLE-CRANIAL",
        name="Right frontal glioma (demonstration)",
        pathology="Right frontal high-grade glioma, synthetic",
        region="cranial",
        procedure="Right frontal craniotomy and tumor resection",
        notes=NOTES,
        volumes=volumes,
        masks=masks,
        tractograms=[tracts],
    )
