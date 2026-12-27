"""Surfaces built from masks."""

from __future__ import annotations

from neuroptra import engine
from neuroptra.imaging.types import MaskArray, Progress
from neuroptra.models import Segmentation, SegmentationVersion, Series
from neuroptra.services import images, surfaces
from neuroptra.services.surfaces import NewMesh, StoredGeometry
from neuroptra.storage.vault import CaseVault

FIRST_LABEL = "Reconstruction"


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
    return surfaces.store(
        vault,
        result.geometry,
        preview=result.preview,
        metrics=result.metrics,
        deviation=result.deviation,
        notes=result.notes,
    )


def mesh_of(
    stored: StoredGeometry,
    segmentation: Segmentation,
    version: SegmentationVersion,
    series: Series,
    author: str | None,
) -> NewMesh:
    """The first mesh of a segmentation. ``series`` as it was when the surface was built."""
    mesh = surfaces.create(
        stored,
        case_id=segmentation.case_id,
        name=segmentation.name,
        structure=segmentation.structure,
        origin="imaging",
        label=FIRST_LABEL,
        author=author,
        color=segmentation.color,
    )
    surfaces.link_to_mask(mesh.row, segmentation.id, version, series)
    return mesh
