"""Fills a new case with one of the demonstration data sets."""

from __future__ import annotations

from typing import Any, get_args

from neuroptra import engine
from neuroptra.db import Session
from neuroptra.imaging.types import ScaledProgress
from neuroptra.jobs.execution import Finish, JobContext
from neuroptra.jobs.handlers import room
from neuroptra.models import Case
from neuroptra.schemas.common import Region
from neuroptra.services import building, images, masks, tracts
from neuroptra.services.masks import NewSegmentation
from neuroptra.services.placement import Placement
from neuroptra.services.surfaces import NewMesh
from neuroptra.services.values import one_line


def run(context: JobContext) -> Finish:
    vault, progress, user_id = context.vault, context.progress, context.user_id
    with context.rt.db.read() as db:
        room.check(context.rt, db, db.get_one(Case, context.claim.case_id))
    sample = engine.build_sample(context.params["sample"], ScaledProgress(progress, 0.0, 0.4))

    series = []
    for number, volume in enumerate(sample.volumes):
        progress.report(0.4 + 0.15 * number / len(sample.volumes), "Saving the images")
        series.append(images.store(vault, volume, created_by=user_id))
    segmentations: list[NewSegmentation] = []
    meshes: list[NewMesh] = []
    share = 0.4 / max(len(sample.masks), 1)
    for number, (index, mask) in enumerate(sample.masks):
        start = 0.55 + number * share
        progress.report(start, "Building the models")
        home = series[index].row
        stored = masks.store_array(vault, mask.data, home)
        segmentation = masks.create(
            stored,
            home,
            name=mask.name,
            structure=mask.structure,
            method=mask.method,
            author=user_id,
            source=mask,
        )
        segmentations.append(segmentation)
        if stored.voxel_count:
            geometry = building.build(vault, mask.data, home, ScaledProgress(progress, start, start + share))
            meshes.append(building.mesh_of(geometry, segmentation.row, segmentation.version, home, user_id))
    tractograms = [
        tracts.create(vault, item, item.points, author=user_id, number=number)
        for number, item in enumerate(sample.tractograms)
    ]

    def finish(db: Session, case: Case) -> dict[str, Any]:
        # Texts the person has changed while waiting are theirs
        if case.name == context.params["name"]:
            case.name = one_line(sample.name, 200)
        if case.case_identifier == context.params["case_identifier"]:
            case.case_identifier = one_line(sample.case_identifier, 100)
        case.pathology = case.pathology or one_line(sample.pathology, 200) or None
        case.procedure = case.procedure or one_line(sample.procedure, 200) or None
        case.region = case.region or (sample.region if sample.region in get_args(Region) else None)
        case.notes = case.notes or sample.notes or None
        placement = Placement(db, case)
        rows = [item.insert(db) for item in series]
        if placement.reference is None and rows:
            case.reference_series_id = rows[0].id
        placement.place_new(rows)
        for item in (*segmentations, *meshes, *tractograms):
            item.insert(db)
        room.require(context.rt, db, case)
        return {
            "series_ids": [row.id for row in rows],
            "segmentation_ids": [item.row.id for item in segmentations],
            "mesh_ids": [item.row.id for item in meshes],
            "tractogram_ids": [item.row.id for item in tractograms],
            "rejected": [],
            "warnings": [],
        }

    return finish
