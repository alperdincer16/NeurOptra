"""Series and registrations (docs/API.md section 6)."""

from __future__ import annotations

from typing import Annotated, Literal

from fastapi import APIRouter, Query, Request, Response
from sqlalchemy import select

from neuroptra.api import bodies
from neuroptra.api.responses import download, immutable
from neuroptra.db import Session
from neuroptra.deps import CaseContext, CaseView, ItemContext, RegistrationEdit, SeriesEdit, SeriesView
from neuroptra.errors import conflict, invalid, not_found
from neuroptra.models import Blob, Registration, Series, SeriesFrame
from neuroptra.schemas.cases import JobOut
from neuroptra.schemas.imaging import (
    CapabilityOut,
    RegisterSeriesIn,
    RegistrationOut,
    RegistrationPatch,
    SeriesOut,
    SeriesPatch,
)
from neuroptra.services import builds, exports, images, removal
from neuroptra.services.companions import Companions
from neuroptra.services.placement import WORLD, Placement
from neuroptra.services.wording import plural

router = APIRouter(tags=["Imaging"])


def series_of_case(ctx: CaseContext, series_id: str, field: str = "series_id") -> Series:
    """A series named in a request body."""
    series = ctx.db.get(Series, series_id)
    if series is None or series.case_id != ctx.case.id:
        raise invalid("This case has no such series.", field=field)
    return series


def _present(ctx: ItemContext[Series]) -> SeriesOut:
    return Placement(ctx.db, ctx.case).present([ctx.item])[0]


@router.get("/cases/{case_id}/series")
def list_series(ctx: CaseView) -> list[SeriesOut]:
    return Placement(ctx.db, ctx.case).present()


@router.get("/series/{series_id}")
def read_series(ctx: SeriesView) -> SeriesOut:
    return _present(ctx)


@router.patch("/series/{series_id}")
def update_series(body: SeriesPatch, ctx: SeriesEdit) -> SeriesOut:
    values = bodies.sent(body, required=("sequence", "description", "window"))
    series = ctx.lock()
    if "sequence" in values:
        images.correct_sequence(series, values["sequence"])
    if "description" in values:
        series.description = values["description"]
    if "window" in values:
        series.window = values["window"].model_dump()
    # A window is how somebody likes to look at the images, not something to look up later
    if fields := sorted(values.keys() - {"window"}):
        ctx.audit("series.updated", "series", series.id, {"fields": fields})
        ctx.touch()
    ctx.db.flush()
    return _present(ctx)


@router.delete("/series/{series_id}", status_code=204)
def delete_series(ctx: SeriesEdit, cascade: bool = False) -> None:
    db, series = ctx.db, ctx.lock()
    segmentations = removal.segmentations_of(db, series.id)
    meshes = removal.meshes_from(db, [item.id for item in segmentations])
    if segmentations and not cascade:
        many = len(segmentations) > 1
        raise conflict(
            "in_use",
            f"{plural(len(segmentations), 'segmentation')} {'were' if many else 'was'} drawn on this series. "
            f"{'They' if many else 'It'} and the models made from {'them' if many else 'it'} would be "
            "deleted with the series.",
            segmentation_ids=[item.id for item in segmentations],
        )
    if meshes:
        ctx.require("owner")  # like deleting such a model by itself
        removal.meshes(db, meshes)
    builds.name_series(db, segmentations)
    world = Placement(db, ctx.case).remove(series)
    removal.series(db, ctx.vault, series)
    detail = {"segmentations": len(segmentations), "meshes": len(meshes)}
    ctx.audit("series.deleted", "series", series.id, detail | ({WORLD: world} if world else {}))
    ctx.touch()


# ----------------------------------------------------------------------------------- files


@router.get("/series/{series_id}/volume")
def read_volume(
    ctx: SeriesView, request: Request, frame: Annotated[int, Query(ge=0, le=1_000_000)] = 0
) -> Response:
    """The voxels of one time point, exactly as described in docs/API.md section 2."""
    entry = ctx.db.get(SeriesFrame, (ctx.item.id, frame))
    blob = ctx.db.get(Blob, entry.blob_id) if entry else None
    ctx.db.commit()
    if blob is None:
        raise not_found("time point")
    return immutable(request, ctx.vault, blob)


@router.get("/series/{series_id}/thumbnail")
def read_thumbnail(ctx: SeriesView, request: Request) -> Response:
    blob = ctx.db.get(Blob, ctx.item.thumbnail_blob_id) if ctx.item.thumbnail_blob_id else None
    ctx.db.commit()
    if blob is None:
        raise not_found("picture")
    return immutable(request, ctx.vault, blob, media_type="image/png")


@router.get("/series/{series_id}/download")
def download_series(
    ctx: SeriesView,
    file_format: Annotated[Literal["nifti", "nrrd", "original"], Query(alias="format")] = "nifti",
) -> Response:
    file, length = exports.series_file(ctx, file_format)
    response = download(file, length=length)
    ctx.audit_reading("export.series", "series", ctx.item.id, {"format": file_format})
    return response


# --------------------------------------------------------------------------- registration


@router.post("/series/{series_id}/register", status_code=202)
def register_series(body: RegisterSeriesIn, ctx: SeriesEdit) -> JobOut:
    """Aligns this series with another one of the case."""
    fixed = series_of_case(ctx, body.fixed_series_id, "fixed_series_id")
    if fixed.id == ctx.item.id:
        raise invalid("Choose another series than the one that is to be moved.", field="fixed_series_id")
    if body.mode != "deformable" and ctx.item.id == ctx.case.reference_series_id:
        raise conflict(
            "reference_series",
            "The reference series defines the coordinate system of the case and cannot be moved. Register "
            "the other series to it instead, or choose another reference series first.",
        )
    Placement(ctx.db, ctx.case).require_reviewed(ctx.item, fixed)
    job = ctx.rt.runner.submit(
        ctx.db,
        case_id=ctx.case.id,
        user_id=ctx.user.id,
        kind="register",
        params={"moving_series_id": ctx.item.id, "fixed_series_id": fixed.id, "mode": body.mode},
    )
    return JobOut.model_validate(job)


@router.get("/cases/{case_id}/registrations")
def list_registrations(ctx: CaseView) -> list[RegistrationOut]:
    query = select(Registration).where(Registration.case_id == ctx.case.id)
    found = ctx.db.scalars(query.order_by(Registration.created_at.desc(), Registration.id))
    return [RegistrationOut.model_validate(registration) for registration in found]


def _reject(ctx: ItemContext[Registration], placement: Placement) -> None:
    registration, db = ctx.item, ctx.db
    if registration.mode != "deformable":
        placement.withdraw(registration)
    elif (series := placement.series.get(registration.resampled_series_id or "")) is not None:
        if removal.segmentations_of(db, series.id):
            raise conflict(
                "in_use",
                "Segmentations were drawn on the deformed images. Delete them before you reject this "
                "registration.",
            )
        registration.status = "rejected"  # so nothing confirms the place of the copy any more
        placement.remove(series)
        removal.series(db, ctx.vault, series)
        db.refresh(registration, ["resampled_series_id"])


@router.patch("/registrations/{registration_id}")
def review_registration(body: RegistrationPatch, ctx: RegistrationEdit) -> RegistrationOut:
    registration = ctx.lock()
    if registration.status != body.status:
        placement = Placement(ctx.db, ctx.case)
        # The object the placement knows is the same one: both come from this session
        if body.status == "accepted":
            _check_still_there(ctx.db, registration)
            placement.accept(registration)
        else:
            _reject(ctx, placement)
            registration.status = "rejected"
        ctx.audit(
            f"registration.{body.status}", "registration", registration.id, {"quality": registration.quality}
        )
        ctx.touch()
        ctx.db.flush()
    return RegistrationOut.model_validate(registration)


def _check_still_there(db: Session, registration: Registration) -> None:
    if registration.quality == "failed":
        return  # no deformed images are kept for it; accepting is refused for what the checks found
    if registration.mode == "deformable" and registration.resampled_series_id is None:
        raise conflict(
            "result_deleted",
            "The deformed images of this registration were deleted. Register the series again.",
        )


# --------------------------------------------------------------------------- segmentation


@router.get("/series/{series_id}/segmentation-capabilities")
def list_capabilities(ctx: SeriesView) -> list[CapabilityOut]:
    """What can be segmented automatically here, and why the rest cannot."""
    companions = Companions(ctx.db, ctx.case, ctx.item)
    ctx.db.commit()
    return [CapabilityOut.model_validate(item) for item in companions.capabilities()]
