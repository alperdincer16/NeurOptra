"""Deleting parts of a case together with their files.

Rows go first, because they refer to the files; the files follow when that is committed.
"""

from __future__ import annotations

import logging
from collections.abc import Iterable
from datetime import timedelta

from sqlalchemy import ColumnElement, Select, delete, func, select, update

from neuroptra import clock
from neuroptra.db import Session, lock_row
from neuroptra.models import (
    Case,
    Mesh,
    MeshVersion,
    Plan,
    PlanGeometry,
    PlanVersion,
    Segmentation,
    SegmentationVersion,
    Series,
    SeriesFrame,
)
from neuroptra.runtime import Runtime
from neuroptra.services import plans
from neuroptra.storage.backends import BlobStore
from neuroptra.storage.vault import CaseVault, remove_blobs

log = logging.getLogger(__name__)

# How long a deleted mesh stays in any case: an open workstation can still save a plan that shows it
_KEPT = timedelta(days=1)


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
    """Takes meshes out of use. Their geometry stays until no plan shows it, see leftover_meshes."""
    now = clock.utcnow()
    db.execute(update(Mesh).where(Mesh.id.in_(list(mesh_ids))).values(deleted_at=now, updated_at=now))


def _deleted_a_while_ago() -> ColumnElement[bool]:
    return Mesh.deleted_at <= clock.utcnow() - _KEPT


def _leftover() -> Select[str, str]:
    """Meshes that were deleted a while ago and that no plan refers to in any of its revisions."""
    shown = (
        select(MeshVersion.id)
        .join(PlanGeometry, PlanGeometry.mesh_version_id == MeshVersion.id)
        .where(MeshVersion.mesh_id == Mesh.id)
    )
    return (
        select(Mesh.id, Mesh.case_id)
        .join(Case, Case.id == Mesh.case_id)
        .where(_deleted_a_while_ago(), Case.deleted_at.is_(None), ~shown.exists())
    )


def leftover_meshes(rt: Runtime, *, limit: int = 200) -> int:
    """Removes deleted meshes for good once no plan shows them, with their versions and files.

    Returns how many were removed. The rest of a larger number has to wait for the next call.
    """
    with rt.db.read() as db:
        found = db.execute(_leftover().order_by(Mesh.deleted_at).limit(limit)).all()
    by_case: dict[str, list[str]] = {}
    for mesh_id, case_id in found:
        by_case.setdefault(case_id, []).append(mesh_id)
    removed = 0
    for case_id, mesh_ids in by_case.items():
        with rt.db.write() as db:
            lock_row(db, Case, case_id)
            # Asked again: a plan that shows one of them may have been saved in the meantime
            ids = list(db.scalars(_leftover().where(Mesh.id.in_(mesh_ids))))
            if ids:
                _remove_meshes(db, rt.store, case_id, ids)
        removed += len(ids)
    return removed


def _remove_meshes(db: Session, store: BlobStore, case_id: str, mesh_ids: list[str]) -> None:
    """Needs no key, so a case whose key cannot be opened does not keep the others waiting."""
    versions = MeshVersion.mesh_id.in_(mesh_ids)
    rows = db.execute(select(MeshVersion.geometry_blob_id, MeshVersion.preview_blob_id).where(versions))
    files = {blob_id for row in rows for blob_id in row if blob_id}
    db.execute(delete(MeshVersion).where(versions).execution_options(synchronize_session=False))
    remove_blobs(db, store, case_id, plans.unused_files(db, files))
    db.execute(delete(Mesh).where(Mesh.id.in_(mesh_ids)).execution_options(synchronize_session=False))


def forget_dropped_revisions(rt: Runtime, *, limit: int = 50) -> None:
    """Lets go of deleted meshes that a plan showed only in revisions it does not have any more.

    What a plan refers to is remembered for all its revisions together. After ``plans.thin_history`` has
    dropped some of them, only the documents of the others can tell what is still needed. They are read
    for deleted meshes alone, and for a limited number of plans in one call.
    """
    stored = select(func.count()).where(PlanVersion.plan_id == Plan.id).scalar_subquery()
    affected = (
        select(Plan.id, Plan.case_id)
        .join(PlanGeometry, PlanGeometry.plan_id == Plan.id)
        .join(MeshVersion, MeshVersion.id == PlanGeometry.mesh_version_id)
        .join(Mesh, Mesh.id == MeshVersion.mesh_id)
        .join(Case, Case.id == Plan.case_id)
        .where(_deleted_a_while_ago(), Case.deleted_at.is_(None), Plan.revision > stored)
        .group_by(Plan.id, Plan.case_id)
    )
    with rt.db.read() as db:
        # In another order every time: a plan that still needs a deleted mesh is found again and again
        found = db.execute(affected.order_by(func.random()).limit(limit)).all()
    for plan_id, case_id in found:
        try:
            _forget_dropped_revisions(rt, plan_id, case_id)
        except Exception:
            # Nobody can tell what a damaged document refers to, so this plan keeps everything
            log.exception("The revisions of plan %s could not be looked through", plan_id)


def _forget_dropped_revisions(rt: Runtime, plan_id: str, case_id: str) -> None:
    revisions = select(PlanVersion.revision).where(PlanVersion.plan_id == plan_id)
    deleted = (
        select(PlanGeometry.mesh_version_id)
        .join(MeshVersion, MeshVersion.id == PlanGeometry.mesh_version_id)
        .join(Mesh, Mesh.id == MeshVersion.mesh_id)
        .where(PlanGeometry.plan_id == plan_id, _deleted_a_while_ago())
    )
    with rt.db.read() as db:
        known = db.scalars(revisions.order_by(PlanVersion.revision)).all()
        # The current one and then from the first one on: a mesh that is still needed is mostly found there,
        # and then the others need not be read
        unused = _not_shown(db, plan_id, [*known[-1:], *known[:-1]], set(db.scalars(deleted)))
    if not unused:
        return
    with rt.db.write() as db:
        lock_row(db, Case, case_id)
        # The plan may have been saved in the meantime
        newer = db.scalars(revisions.where(PlanVersion.revision > max(known, default=0))).all()
        unused = _not_shown(db, plan_id, newer, unused)
        db.execute(
            delete(PlanGeometry).where(
                PlanGeometry.plan_id == plan_id, PlanGeometry.mesh_version_id.in_(unused)
            )
        )


def _not_shown(db: Session, plan_id: str, revisions: Iterable[int], versions: set[str]) -> set[str]:
    """Those of the mesh versions that none of these revisions of the plan refers to."""
    for revision in revisions:
        if not versions:
            break
        # One at a time, because a document can have several megabytes
        document = db.scalar(
            select(PlanVersion.data).where(PlanVersion.plan_id == plan_id, PlanVersion.revision == revision)
        )
        if document is not None:
            versions = versions - plans.version_references(plans.unpack(document))
    return versions


def picture(db: Session, vault: CaseVault, case: Case) -> None:
    """Forgets the picture of a case that came from the workstation, as it can show what was deleted.

    The next time somebody works on the case, another one is stored.
    """
    shown, case.thumbnail_blob_id, case.thumbnail_type = case.thumbnail_blob_id, None, None
    if shown is not None:
        db.flush()
        vault.remove(db, [shown])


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
