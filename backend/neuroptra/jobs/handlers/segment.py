"""Automatic segmentation of a series."""

from __future__ import annotations

from functools import partial
from typing import Any

from neuroptra import engine
from neuroptra.db import Session
from neuroptra.imaging.types import Companion, ImagingError, ScaledProgress
from neuroptra.jobs.execution import Finish, JobContext, JobFailed
from neuroptra.jobs.handlers import room
from neuroptra.models import Case, Series
from neuroptra.services import building, images, masks
from neuroptra.services.companions import WAITING, Companions
from neuroptra.services.masks import NewSegmentation
from neuroptra.services.placement import Placement
from neuroptra.services.surfaces import NewMesh

SERIES_GONE = "The series was deleted in the meantime."


def run(context: JobContext) -> Finish:
    rt, vault, progress, params = context.rt, context.vault, context.progress, context.params
    with rt.db.read() as db:
        series, case = db.get(Series, params["series_id"]), db.get(Case, context.claim.case_id)
        if series is None or case is None:
            raise JobFailed(SERIES_GONE)
        others = Companions(db, case, series)
        aligned = series.id in Placement(db, case).aligned()
        room.check(rt, db, case)
    companions = []
    for other, affine in others.used:
        header = images.header(other, affine=affine)
        header.metadata["whereabouts"] = others.whereabouts(other)
        # Read when the algorithm asks for it: most need one image, and each may take gigabytes
        companions.append(Companion(header, partial(images.load, rt.db, vault, other, affine=affine)))
    progress.report(0.02, "Loading the images")
    volume = images.load(rt.db, vault, series)
    end = 0.6 if params["build_meshes"] else 0.95
    # A directory of its own, so that plain files are gone before the models are built
    with rt.work.directory("segment") as workdir:
        outcome = engine.segment(
            volume, params["structures"], ScaledProgress(progress, 0.05, end), companions, workdir
        )
    del volume

    kept_back = others.kept_back() if outcome.skipped else set()
    skipped = [
        {"structure": key, "reason": f"{reason} {WAITING}" if key in kept_back else reason}
        for key, reason in outcome.skipped
    ]
    results: list[tuple[NewSegmentation, NewMesh | None]] = []
    share = (0.98 - end) / max(len(outcome.masks), 1)
    for number, mask in enumerate(outcome.masks):
        start = end + number * share
        progress.report(start, "Saving the segmentations")
        stored = masks.store_array(vault, mask.data, series)
        segmentation = masks.create(
            stored,
            series,
            name=mask.name,
            structure=mask.structure,
            method=mask.method,
            author=context.user_id,
            source=mask,
        )
        mesh = None
        if params["build_meshes"] and stored.voxel_count:
            try:
                geometry = building.build(
                    vault, mask.data, series, ScaledProgress(progress, start, start + share)
                )
            except ImagingError as problem:
                reason = f"Segmented, but no model could be built. {problem.message}"
                skipped.append({"structure": mask.structure, "reason": reason})
            else:
                mesh = building.mesh_of(
                    geometry,
                    segmentation.row,
                    segmentation.version,
                    series,
                    context.user_id,
                    aligned=aligned,
                )
        results.append((segmentation, mesh))

    def finish(db: Session, case: Case) -> dict[str, Any]:
        if db.get(Series, series.id) is None:
            raise JobFailed(SERIES_GONE)
        for segmentation, mesh in results:
            segmentation.insert(db)
            if mesh is not None:
                mesh.insert(db)
        if results:
            room.require(rt, db, case)
        context.audit(
            db,
            case,
            "segmentation.automated",
            "series",
            resource_id=series.id,
            detail={
                "structures": [item.row.structure for item, _ in results],
                "skipped": [item["structure"] for item in skipped],
            },
        )
        return {
            "segmentation_ids": [item.row.id for item, _ in results],
            "mesh_ids": [mesh.row.id for _, mesh in results if mesh is not None],
            "skipped": skipped,
        }

    return finish
