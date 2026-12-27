"""Builds or rebuilds the surface of a segmentation."""

from __future__ import annotations

from typing import Any

from sqlalchemy import select

from neuroptra import engine
from neuroptra.db import Session, lock_row
from neuroptra.imaging.types import ScaledProgress
from neuroptra.jobs.execution import Finish, JobContext, JobFailed
from neuroptra.models import Blob, Case, Mesh, MeshVersion, Segmentation, Series
from neuroptra.services import building, masks, surfaces

SEGMENTATION_GONE = "The segmentation was deleted in the meantime."


def _live_mesh(db: Session, segmentation_id: str) -> Mesh | None:
    query = select(Mesh).where(Mesh.segmentation_id == segmentation_id, Mesh.deleted_at.is_(None))
    return db.scalars(query.with_for_update(of=Mesh)).first()


def run(context: JobContext) -> Finish:
    rt, vault, progress, params = context.rt, context.vault, context.progress, context.params
    with rt.db.read() as db:
        segmentation = db.get(Segmentation, params["segmentation_id"])
        if segmentation is None:
            raise JobFailed(SEGMENTATION_GONE)
        series = db.get_one(Series, segmentation.series_id)
        version = masks.version_of(db, segmentation)
        blob = db.get_one(Blob, version.blob_id)
        mesh = _live_mesh(db, segmentation.id)
        original = db.get_one(MeshVersion, mesh.original_version_id) if mesh else None
        original_blob = db.get_one(Blob, original.geometry_blob_id) if original else None
    if version.voxel_count == 0:
        raise JobFailed("The segmentation is empty, so there is no surface to build.")
    progress.report(0.02, "Loading the segmentation")
    mask = masks.to_array(vault.read(blob, size=series.voxels), series)
    stored = building.build(
        vault,
        mask,
        series,
        ScaledProgress(progress, 0.05, 0.85 if original_blob else 0.97),
        smoothing=params["smoothing"],
        max_deviation_mm=params["max_deviation_mm"],
    )
    if original_blob is not None and original is not None and original.sha256 != stored.sha256:
        # A rebuilt surface is a correction, and corrections are compared with the original
        progress.report(0.87, "Comparing with the original model")
        new, first = (surfaces.read_geometry(vault, item) for item in (stored.blob, original_blob))
        stored.deviation = engine.mesh_deviation(new, first, surfaces.CORRECTION_TOLERANCE_MM)

    def finish(db: Session, case: Case) -> dict[str, Any]:
        current = lock_row(db, Segmentation, segmentation.id)
        if current is None:
            raise JobFailed(SEGMENTATION_GONE)
        mesh = _live_mesh(db, current.id)
        if mesh is None:
            made = building.mesh_of(stored, current, version, series, context.user_id)
            made.insert(db)
            mesh_id, version_id, action = made.row.id, made.version.id, "mesh.created"
        else:
            existing = surfaces.same_geometry(db, mesh.id, stored.sha256, "edited")
            if existing is None:
                existing = surfaces.add_version(
                    db,
                    mesh,
                    stored,
                    kind="edited",
                    label=f"Rebuilt from segmentation version {version.version}",
                    author=context.user_id,
                    parent_version_id=mesh.current_version_id,
                )
            else:
                # The files just written are the same as the ones that are there
                mesh.current_version_id = existing.id
                db.add_all(stored.blobs)
                db.flush()
                vault.remove(db, [item.id for item in stored.blobs])
            surfaces.link_to_mask(mesh, current.id, version, series)
            mesh_id, version_id, action = mesh.id, existing.id, "mesh.rebuilt"
        db.flush()
        context.audit(
            db,
            case,
            action,
            "mesh",
            resource_id=mesh_id,
            detail={"segmentation_id": current.id, "segmentation_version": version.version},
        )
        return {"mesh_id": mesh_id, "mesh_version_id": version_id}

    return finish
