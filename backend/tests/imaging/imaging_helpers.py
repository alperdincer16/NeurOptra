"""Small tools shared by the imaging tests."""

from __future__ import annotations

from collections.abc import Callable, Sequence
from pathlib import Path
from typing import Any

import numpy as np

from neuroptra.imaging.geometry import apply_affine
from neuroptra.imaging.ingest import ingest_files
from neuroptra.imaging.types import (
    GridReference,
    IngestOptions,
    IngestResult,
    MeshGeometry,
    NullProgress,
    Volume,
)

SALT = b"salt of this case"


def ingest(
    files: Sequence[Path], workdir: Path, references: Sequence[GridReference] = (), **options: Any
) -> IngestResult:
    options.setdefault("uid_salt", SALT)
    return ingest_files(list(files), IngestOptions(**options), list(references), workdir, NullProgress())


def only(result: IngestResult) -> Volume:
    """The single volume of an import that must have gone through without a rejection."""
    assert not result.rejected, result.rejected
    assert len(result.volumes) == 1
    return result.volumes[0]


def codes(warnings: Sequence[Any]) -> set[str]:
    return {warning.code for warning in warnings}


def world(dims: Sequence[int], affine: np.ndarray) -> np.ndarray:
    """RAS position of every voxel center, [i, j, k, 3]."""
    index = np.stack(np.meshgrid(*[np.arange(n) for n in dims[:3]], indexing="ij"), axis=-1)
    return apply_affine(affine, index)


def errors(volume: Volume, scene: Callable[[np.ndarray], np.ndarray]) -> np.ndarray:
    """Difference between an imported volume and the analytic scene it was made from."""
    data = volume.data if volume.data.ndim == 3 else volume.data[..., 0]
    return np.abs(data.astype(float) - scene(world(volume.dims, volume.affine)))


def ball(dims: Sequence[int], affine: np.ndarray, center: Sequence[float], radius: float) -> np.ndarray:
    distance = np.linalg.norm(world(dims, affine) - np.asarray(center, dtype=float), axis=-1)
    return (distance <= radius).astype(np.uint8)


def dice(a: np.ndarray, b: np.ndarray) -> float:
    both = np.count_nonzero((a > 0) & (b > 0))
    return 2 * both / (np.count_nonzero(a) + np.count_nonzero(b))


def centroid(geometry: MeshGeometry) -> np.ndarray:
    """Center of the enclosed volume of a closed surface."""
    a, b, c = (geometry.vertices[geometry.faces[:, n]].astype(float) for n in range(3))
    volumes = np.einsum("ij,ij->i", a, np.cross(b, c)) / 6
    return ((a + b + c) / 4 * volumes[:, None]).sum(axis=0) / volumes.sum()
