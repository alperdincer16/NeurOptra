"""What the images of all demonstration cases have in common."""

from __future__ import annotations

import uuid
from collections.abc import Sequence
from typing import Any

import numpy as np
import numpy.typing as npt
from scipy import ndimage

from neuroptra.imaging.types import Affine, DataWarning, Modality, Sequence_, Volume

Image = npt.NDArray[np.float32]


def uid(name: str) -> str:
    """A DICOM UID that is the same every time."""
    return f"2.25.{uuid.uuid5(uuid.NAMESPACE_URL, f'neuroptra/samples/{name}').int}"


def texture(shape: tuple[int, ...], scale: float | Sequence[float], seed: int) -> Image:
    """Smooth random pattern with a standard deviation of one; ``scale`` in voxels."""
    values = np.random.default_rng(seed).standard_normal(shape, dtype=np.float32)
    values = ndimage.gaussian_filter(values, scale, mode="wrap")
    return values / values.std()


def ramp(values: Image, start: float, end: float) -> Image:
    """0 below ``start``, 1 above ``end``."""
    return np.clip((values - np.float32(start)) / np.float32(end - start), 0, 1)


def with_noise(image: Image, level: float, seed: int, scale: float) -> npt.NDArray[np.int16]:
    """MR image as whole numbers. The noise is always positive, as in a magnitude image."""
    rng = np.random.default_rng(seed)
    real = image + level * rng.standard_normal(image.shape, dtype=np.float32)
    other = level * rng.standard_normal(image.shape, dtype=np.float32)
    return np.rint(np.sqrt(real * real + other * other) * scale).astype(np.int16)


def sampled(image: Image, home: Affine, dims: Sequence[int], affine: Affine, fill: float) -> Image:
    """Values of an image at the voxels of another grid."""
    matrix = np.linalg.inv(home) @ affine
    return ndimage.affine_transform(
        image, matrix[:3, :3], matrix[:3, 3], output_shape=tuple(dims), order=1, mode="constant", cval=fill
    )


BODY_PARTS = {"cranial": "HEAD", "spine": "LSPINE"}


def volume(
    case: str, data: npt.NDArray[Any], affine: Affine, name: str, sequence: Sequence_, visit: str, **more: Any
) -> Volume:
    """A series of a demonstration case. Series of the same visit share their coordinates."""
    modality: Modality = "CT" if sequence == "CT" else "MR"
    return Volume(
        data=data,
        affine=affine,
        modality=modality,
        sequence=sequence,
        sequence_source="header",
        description=name,
        source_format="derived",
        frame_of_reference_uid=uid(f"{case}/{visit}"),
        study_uid=uid(f"{case}/study/{visit}"),
        series_uid=uid(f"{case}/series/{name}"),
        metadata={"synthetic": True, "body_part": BODY_PARTS[case]},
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
