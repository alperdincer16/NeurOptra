"""Deleting parts of a case together with their files.

Rows go first, because they refer to the files; the files follow when that is committed.
"""

from __future__ import annotations

from collections.abc import Iterable

from sqlalchemy import select, update

from neuroptra import clock
from neuroptra.db import Session
from neuroptra.models import Mesh, Segmentation, SegmentationVersion, Series, SeriesFrame
from neuroptra.storage.vault import CaseVault


def _mask_files(db: Session, segmentation_ids: Iterable[str]) -> set[str]:
    query = select(SegmentationVersion.blob_id)
    return set(db.scalars(query.where(SegmentationVersion.segmentation_id.in_(list(segmentation_ids)))))


def segmentation(db: Session, vault: CaseVault, item: Segmentation) -> None:
    """Deletes a segmentation with its history. A mesh that was built from it stays."""
    files = _mask_files(db, [item.id])
    db.delete(item)
    db.flush()
    vault.remove(db, files)


def segmentations_of(db: Session, series_id: str) -> list[Segmentation]:
    return list(db.scalars(select(Segmentation).where(Segmentation.series_id == series_id)))


def meshes_from(db: Session, segmentation_ids: Iterable[str]) -> list[str]:
    """The surfaces in use that were built from these segmentations."""
    query = select(Mesh.id).where(Mesh.segmentation_id.in_(list(segmentation_ids)), Mesh.deleted_at.is_(None))
    return list(db.scalars(query))


def meshes(db: Session, mesh_ids: Iterable[str]) -> None:
    """Takes meshes out of use. Their geometry stays, because earlier plans may show it."""
    now = clock.utcnow()
    db.execute(update(Mesh).where(Mesh.id.in_(list(mesh_ids))).values(deleted_at=now, updated_at=now))


def series(db: Session, vault: CaseVault, item: Series) -> None:
    """Deletes a series with its source files, its registrations and its segmentations.

    Call ``Placement.remove`` first: it decides what takes its place.
    """
    files = _mask_files(db, [entry.id for entry in segmentations_of(db, item.id)])
    files.update(db.scalars(select(SeriesFrame.blob_id).where(SeriesFrame.series_id == item.id)))
    files.update(blob_id for blob_id in (item.originals_blob_id, item.thumbnail_blob_id) if blob_id)
    db.delete(item)
    db.flush()
    vault.remove(db, files)
