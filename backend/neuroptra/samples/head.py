"""The bundled head model of the cranial demonstration case."""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
from typing import Any

import numpy as np
import numpy.typing as npt

from neuroptra.imaging.types import Affine

ASSETS = Path(__file__).resolve().parents[1] / "assets"

# Values in assets/cranial/head.npz. Every voxel belongs to at most one structure.
HEAD_LABELS = {
    "soft_tissue": 1,  # deep tissue of face and neck
    "scalp": 2,
    "temporalis": 3,
    "skull": 4,
    "air": 5,  # paranasal sinuses
    "globe": 6,
    "dura": 7,
    "fluid": 8,  # everything else inside the skull
    "brain": 9,
    "edema": 10,
    "tumor": 11,  # enhancing rim
    "necrosis": 12,
    "cerebellum": 13,
    "brainstem": 14,
    "ventricles": 15,
    "arteries": 16,
    "sinuses": 17,
    "nerves": 18,
}


@dataclass(frozen=True, slots=True)
class Head:
    labels: npt.NDArray[np.uint8]
    t1: npt.NDArray[np.float32]  # multiples of the median of the brain
    t2: npt.NDArray[np.float32]
    affine: Affine

    def part(self, *names: str) -> npt.NDArray[np.bool_]:
        found: npt.NDArray[np.bool_] = np.isin(self.labels, [HEAD_LABELS[name] for name in names])
        return found

    def positions(self) -> npt.NDArray[np.float32]:
        """RAS position of every voxel center."""
        axes = [
            np.arange(count, dtype=np.float32) + np.float32(start)
            for count, start in zip(self.labels.shape, self.affine[:3, 3], strict=True)
        ]
        return np.stack(np.meshgrid(*axes, indexing="ij"), axis=-1)


def _read(path: Path) -> dict[str, npt.NDArray[Any]]:
    with np.load(path, allow_pickle=False) as file:
        return {key: file[key] for key in file.files}


def load_head() -> Head:
    template = _read(ASSETS / "icbm152" / "template.npz")
    model = _read(ASSETS / "cranial" / "head.npz")
    affine = np.eye(4)
    affine[:3, 3] = model["origin"]
    return Head(
        labels=model["labels"],
        t1=template["t1"].astype(np.float32) * np.float32(1.6 / 255),
        t2=template["t2"].astype(np.float32) * np.float32(3.2 / 255),
        affine=affine,
    )
