"""Builds or rebuilds the surface of a segmentation."""

from __future__ import annotations

from dataclasses import replace
from typing import Any

from sqlalchemy import select

from neuroptra import clock
from neuroptra.db import Session, lock_row
from neuroptra.errors import ApiError
from neuroptra.imaging.types import ScaledProgress
from neuroptra.jobs.execution import Finish, JobContext, JobFailed
from neuroptra.jobs.handlers import room
from neuroptra.models import Blob, Case, Mesh, MeshVersion, Segmentation, Series
from neuroptra.services import building, builds, masks, surfaces
from neuroptra.services.placement import Placement

SEGMENTATION_GONE = "The segmentation was deleted in the meantime."
CORRECTION_LEFT_OUT = (
    "This surface was built again from the segmentation and does not contain the corrections of version "
    "{number}. That version is still in the list of versions."
)


def _live_mesh(db: Session, segmentation_id: str) -> Mesh | None:
    query = select(Mesh).where(Mesh.segmentation_id == segmentation_id, Mesh.deleted_at.is_(None))
    return db.scalars(query.with_for_update(of=Mesh)).first()


def _require_right(context: JobContext, db: Session, case: Case) -> None:
    """The request asked for it already, but the owner can have reserved the surface since."""
    try:
        surfaces.require_right_to_build(db, case, context.params["segmentation_id"], context.user_id)
    except ApiError as refusal:
        raise JobFailed(refusal.detail) from None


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
        owned_by = db.get_one(Case, segmentation.case_id)
        known = {
            "aligned": series.id in Placement(db, owned_by).aligned(),
            "began": masks.began(db, [segmentation.id], version.version).get(segmentation.id),
        }
        _require_right(context, db, owned_by)
        room.check(rt, db, owned_by)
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
    # A new model says how far it is from its voxels. A rebuilt one is a correction, and says how far it
    # is from the original.
    correction = replace(stored)
    if original_blob is not None and original is not None and original.sha256 != stored.sha256:
        progress.report(0.87, "Comparing with the original model")
        new, first = (surfaces.read_geometry(vault, item) for item in (stored.blob, original_blob))
        surfaces.compare(correction, new, first)

    def finish(db: Session, case: Case) -> dict[str, Any]:
        current = lock_row(db, Segmentation, segmentation.id)
        if current is None:
            raise JobFailed(SEGMENTATION_GONE)
        mesh = _live_mesh(db, current.id)
        _require_right(context, db, case)
        replaced_correction = None
        if mesh is None:
            made = building.mesh_of(stored, current, version, series, context.user_id, **known)
            made.insert(db)
            mesh_id, version_id, action = made.row.id, made.version.id, "mesh.created"
        else:
            simulated = builds.is_called_simulated(current)
            if simulated:  # for a model from before such a mask made it one of the simulation
                mesh.origin = "simulation"
            existing = surfaces.same_geometry(db, mesh.id, stored.sha256, current=True)
            replaced = db.get_one(MeshVersion, mesh.current_version_id)
            if surfaces.by_hand(mesh, replaced) and replaced is not existing:
                replaced_correction = replaced.number
            if existing is None:
                if original is None or original.id != mesh.original_version_id:
                    surfaces.not_compared(correction)  # another job has made this model in the meantime
                if replaced_correction is not None:
                    left_out = CORRECTION_LEFT_OUT.format(number=replaced_correction)
                    correction.notes = (*correction.notes, left_out)
                building.describe(correction, current, version, series, **known)
                existing = surfaces.add_version(
                    db,
                    mesh,
                    correction,
                    kind="simulated" if simulated else "edited",
                    label=f"Rebuilt from segmentation version {version.version}",
                    author=context.user_id,
                    parent_version_id=mesh.current_version_id,
                )
            else:
                # The files just written are the same as the ones that are there. The voxels are not always
                kept = builds.record(current, version, series, **known)
                existing.quality = {**existing.quality, builds.BUILT_FROM: kept}
                mesh.current_version_id, mesh.updated_at = existing.id, clock.utcnow()
                db.add_all(stored.blobs)
                db.flush()
                vault.remove(db, [item.id for item in stored.blobs])
            surfaces.link_to_mask(mesh, current.id, version, series)
            mesh_id, version_id, action = mesh.id, existing.id, "mesh.rebuilt"
        room.require(rt, db, case)
        context.audit(
            db,
            case,
            action,
            "mesh",
            resource_id=mesh_id,
            detail={"segmentation_id": current.id, "segmentation_version": version.version},
        )
        return {
            "mesh_id": mesh_id,
            "mesh_version_id": version_id,
            "replaced_correction": replaced_correction,  # its number, for a word to whoever asked for this
        }

    return finish
