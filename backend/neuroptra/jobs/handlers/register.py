"""Aligns one series with another."""

from __future__ import annotations

from typing import Any

from neuroptra import engine
from neuroptra.db import Session, new_id
from neuroptra.imaging.types import ScaledProgress, Volume
from neuroptra.jobs.execution import Finish, JobContext, JobFailed
from neuroptra.jobs.handlers import room
from neuroptra.models import Case, Registration, Series
from neuroptra.services import images
from neuroptra.services.values import finite, plain_json, rows

SERIES_GONE = "One of the two series was deleted in the meantime."


def _first_frame(volume: Volume) -> Volume:
    """The first time point stands for the whole series; the others share its position."""
    if volume.data.ndim == 4:
        volume.data = volume.data[..., 0]
    return volume


def run(context: JobContext) -> Finish:
    rt, vault, progress, params = context.rt, context.vault, context.progress, context.params
    with rt.db.read() as db:
        moving = db.get(Series, params["moving_series_id"])
        fixed = db.get(Series, params["fixed_series_id"])
        if moving is None or fixed is None:
            raise JobFailed(SERIES_GONE)
        if params["mode"] == "deformable":  # the others store no images
            room.check(rt, db, db.get_one(Case, moving.case_id))
    progress.report(0.01, "Loading the images")
    fixed_volume = _first_frame(images.load(rt.db, vault, fixed))
    progress.report(0.05, "Loading the images")
    moving_volume = _first_frame(images.load(rt.db, vault, moving))
    found = engine.register(fixed_volume, moving_volume, params["mode"], ScaledProgress(progress, 0.1, 0.9))
    del fixed_volume, moving_volume

    registration = Registration(
        id=new_id(),
        case_id=context.claim.case_id,
        moving_series_id=moving.id,
        fixed_series_id=fixed.id,
        mode=params["mode"],
        matrix=rows(found.matrix),
        metric={
            "name": found.metric_name,
            "before": finite(found.metric_before),
            "after": finite(found.metric_after),
        },
        inverse_consistency_mm=plain_json(found.inverse_consistency_mm),
        overlap_fraction=finite(found.overlap_fraction),
        quality=found.quality,
        checks=[
            {"name": name, "passed": bool(passed), "detail": plain_json(detail)}
            for name, passed, detail in found.checks
        ],
        status="unreviewed",
        created_by=context.user_id,
    )
    resampled = None
    # A deformation that failed its checks is not kept. Its copy would lie on the grid of the fixed
    # series and so count as aligned with it, although the result cannot be accepted.
    if found.resampled is not None and found.quality != "failed":
        progress.report(0.92, "Saving the deformed images")
        resampled = images.store(vault, found.resampled, created_by=context.user_id)
        resampled.row.derived_from = moving.id
        resampled.row.registration_id = registration.id

    def finish(db: Session, case: Case) -> dict[str, Any]:
        target = db.get(Series, fixed.id)
        if target is None or db.get(Series, moving.id) is None:
            raise JobFailed(SERIES_GONE)
        if resampled is not None:
            resampled.row.to_world = target.to_world  # it lies on the grid of the fixed series
            registration.resampled_series_id = resampled.insert(db).id
        db.add(registration)
        if resampled is not None:
            room.require(rt, db, case)
        db.flush()
        context.audit(
            db,
            case,
            "registration.created",
            "registration",
            resource_id=registration.id,
            detail={"mode": registration.mode, "quality": registration.quality},
        )
        return {"registration_id": registration.id}

    return finish
