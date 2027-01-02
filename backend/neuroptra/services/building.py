"""Surfaces built from masks."""

from __future__ import annotations

from typing import Any

import numpy as np

from neuroptra import engine
from neuroptra.imaging.types import MaskArray, Progress
from neuroptra.models import Segmentation, SegmentationVersion, Series
from neuroptra.services import builds, images, masks, surfaces
from neuroptra.services.surfaces import NewMesh, StoredGeometry
from neuroptra.storage.vault import CaseVault

FIRST_LABEL = "Reconstruction"
SIMULATED_LABEL = "Built from the mask of a simulated surface"


def build(
    vault: CaseVault,
    mask: MaskArray,
    series: Series,
    progress: Progress,
    *,
    smoothing: str = "standard",
    max_deviation_mm: float | None = None,
) -> StoredGeometry:
    """Builds the surface in case world and stores it."""
    result = engine.mesh_from_mask(
        mask,
        images.world_affine(series),
        smoothing=smoothing,
        max_deviation_mm=max_deviation_mm,
        progress=progress,
    )
    notes = list(result.notes)
    if (resized := masks.size_note(int(np.count_nonzero(mask)), series)) is not None:
        notes.append(resized)  # its volume is the one in the case, like that of the segmentation
    return surfaces.store(
        vault,
        result.geometry,
        preview=result.preview,
        metrics=result.metrics,
        deviation=result.deviation,
        notes=notes,
    )


def describe(
    stored: StoredGeometry,
    segmentation: Segmentation,
    version: SegmentationVersion,
    series: Series,
    **known: Any,
) -> None:
    """Keeps what a surface was built from, see ``builds.record``."""
    stored.built_from = builds.record(segmentation, version, series, **known)
    if builds.is_called_simulated(segmentation):  # what is said about the mask goes wherever its surface goes
        stored.notes = (*segmentation.limitations, *stored.notes)


def mesh_of(
    stored: StoredGeometry,
    segmentation: Segmentation,
    version: SegmentationVersion,
    series: Series,
    author: str | None,
    **known: Any,
) -> NewMesh:
    """The first mesh of a segmentation. ``series`` as it was when the surface was built."""
    describe(stored, segmentation, version, series, **known)
    simulated = builds.is_called_simulated(segmentation)
    mesh = surfaces.create(
        stored,
        case_id=segmentation.case_id,
        name=segmentation.name,
        structure=segmentation.structure,
        origin="simulation" if simulated else "imaging",
        label=SIMULATED_LABEL if simulated else FIRST_LABEL,
        author=author,
        color=segmentation.color,
    )
    surfaces.link_to_mask(mesh.row, segmentation.id, version, series)
    return mesh
