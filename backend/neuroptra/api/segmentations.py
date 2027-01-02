"""Segmentations (docs/API.md section 8)."""

from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass, field
from typing import Annotated, Any
from urllib.parse import unquote

import numpy as np
from fastapi import APIRouter, Depends, Header, Query, Request, Response
from sqlalchemy import select

from neuroptra import clock, engine
from neuroptra.api import bodies
from neuroptra.api.responses import immutable
from neuroptra.api.series import series_of_case
from neuroptra.db import Session, new_id
from neuroptra.deps import CaseEdit, CaseView, ItemContext, SegmentationEdit, SegmentationView
from neuroptra.errors import conflict, invalid
from neuroptra.models import AuditEntry, Blob, Segmentation, SegmentationVersion, Series
from neuroptra.schemas.cases import JobOut
from neuroptra.schemas.imaging import (
    AutoSegmentIn,
    MeshOptions,
    RevertIn,
    SegmentationIn,
    SegmentationOut,
    SegmentationPatch,
    SegmentationVersionOut,
)
from neuroptra.services import builds, masks, removal, surfaces
from neuroptra.services.masks import StoredMask
from neuroptra.services.placement import Placement
from neuroptra.services.plans import clone
from neuroptra.services.quota import require_room
from neuroptra.services.values import one_line
from neuroptra.storage.backends import BlobMissingError
from neuroptra.storage.vault import CaseVault

router = APIRouter(tags=["Segmentations"])


def _present(ctx: ItemContext[Segmentation]) -> SegmentationOut:
    return masks.present(ctx.db, [ctx.item])[0]


@router.get("/cases/{case_id}/segmentations")
def list_segmentations(ctx: CaseView) -> list[SegmentationOut]:
    return masks.present(ctx.db, masks.list_of(ctx.db, ctx.case.id))


@router.post("/cases/{case_id}/segmentations/auto", status_code=202)
def segment_automatically(body: AutoSegmentIn, ctx: CaseEdit) -> JobOut:
    series = series_of_case(ctx, body.series_id)
    Placement(ctx.db, ctx.case).require_reviewed(series)
    wanted = list(dict.fromkeys(body.structures))
    known = {item.key for item in engine.structures()}
    if unknown := [key for key in wanted if key not in known]:
        raise invalid(f"These structures are not known: {', '.join(unknown[:5])}.", field="structures")
    job = ctx.rt.runner.submit(
        ctx.db,
        case_id=ctx.case.id,
        user_id=ctx.user.id,
        kind="segment",
        params={"series_id": series.id, "structures": wanted, "build_meshes": body.build_meshes},
    )
    return JobOut.model_validate(job)


@dataclass(slots=True)
class _Origin:
    """What a new segmentation begins as."""

    method: str = "manual"
    edited_fraction: float | None = None
    made: dict[str, Any] = field(default_factory=dict)  # see ``_made``
    baseline: SegmentationVersion | None = None  # what its edits will be compared with


def _made(segmentation: Segmentation) -> dict[str, Any]:
    """What a segmentation says about how it was made."""
    values = {name: getattr(segmentation, name) for name in ("algorithm", "confidence", "limitations")}
    return {name: value for name, value in values.items() if value}


def _origin(ctx: CaseEdit, origin_id: str, series: Series) -> _Origin:
    """What holds for the edits of another segmentation. The audit trail knows one that was deleted."""
    source = ctx.db.get(Segmentation, origin_id)
    if source is not None and source.case_id == ctx.case.id:
        if source.series_id != series.id:
            raise invalid("That segmentation belongs to another series.", field="origin_id")
        baseline = _baseline(ctx.db, source)
        version = baseline or masks.version_of(ctx.db, source)
        return _Origin(version.method, version.edited_fraction, _made(source), baseline)
    query = select(AuditEntry.detail).where(
        AuditEntry.case_id == ctx.case.id,
        AuditEntry.action == "segmentation.deleted",
        AuditEntry.resource_id == origin_id,
    )
    if (entry := ctx.db.scalars(query.limit(1)).first()) is None:
        raise invalid("This case has no such segmentation.", field="origin_id")
    detail = json.loads(entry)
    if detail.get("series_id", series.id) != series.id:  # older entries do not name it
        raise invalid("That segmentation belongs to another series.", field="origin_id")
    # Older entries do not say how it was made. Then it counts as the least that it can have been
    method, made = detail.get("method", "estimated"), detail.get("made", {})
    if (said := masks.CONTINUED.get(method)) is not None:
        made["limitations"] = list(dict.fromkeys([*made.get("limitations", []), said]))
        method = "estimated" if method == "estimated" else "edited"
    return _Origin(method, None, made)


@router.post("/cases/{case_id}/segmentations", status_code=201)
def create_segmentation(body: SegmentationIn, ctx: CaseEdit) -> SegmentationOut:
    """An empty mask to draw in. If it takes the edits of another segmentation, it says what that one says,
    and starts with the version of it that nobody has edited."""
    series = series_of_case(ctx, body.series_id)
    Placement(ctx.db, ctx.case).require_reviewed(series)
    origin = _origin(ctx, body.origin_id, series) if body.origin_id else _Origin()
    first = origin.baseline
    untouched = ctx.db.get_one(Blob, first.blob_id) if first else None
    ctx.db.commit()
    vault = ctx.storing()
    stored = None
    if first is not None and untouched is not None:
        try:
            blob = _copied(vault, untouched)
            stored = StoredMask(blob, first.sha256, first.voxel_count, first.volume_ml, first.quality)
        except BlobMissingError:
            # Somebody has just deleted the other one. Then the audit trail knows it. If not, the file is lost
            ctx.lock_case()  # which can have been deleted with it
            ctx.db.expire_all()
            if ctx.db.get(Segmentation, body.origin_id) is not None:
                raise
            origin = _origin(ctx, str(body.origin_id), series)
            ctx.db.commit()
    stored = stored or masks.store_empty(vault, series)
    made = masks.create(
        stored,
        series,
        name=body.name,
        structure=body.structure,
        method=origin.method,
        author=ctx.user.id,
        color=body.color,
    )
    made.version.edited_fraction = origin.edited_fraction
    for name, value in origin.made.items():
        setattr(made.row, name, value)
    ctx.lock_case()
    segmentation = made.insert(ctx.db)
    require_room(ctx.db, ctx.rt.settings, ctx.case.owner_id)
    ctx.audit("segmentation.created", "segmentation", segmentation.id, {"structure": body.structure})
    ctx.touch()
    return masks.present(ctx.db, [segmentation])[0]


@router.get("/segmentations/{segmentation_id}")
def read_segmentation(ctx: SegmentationView) -> SegmentationOut:
    return _present(ctx)


@router.patch("/segmentations/{segmentation_id}")
def update_segmentation(body: SegmentationPatch, ctx: SegmentationEdit) -> SegmentationOut:
    values = bodies.sent(body, required=("name", "structure", "color", "review_status", "reviewed_version"))
    segmentation = ctx.lock()
    seen = values.pop("reviewed_version", None), values.pop("reviewed_structure", None)
    now = segmentation.version, segmentation.structure
    if any(was is not None and was != is_ for was, is_ in zip(seen, now, strict=True)):
        # A review says that these voxels are this structure. It must not land on voxels that the
        # reviewer has not seen, nor on another structure
        raise conflict(
            "version_conflict",
            "This segmentation was changed in the meantime. Look at it again before you review it.",
            current_version=segmentation.version,
        )
    changed = {name: value for name, value in values.items() if getattr(segmentation, name) != value}
    review = changed.pop("review_status", None)
    for name, value in changed.items():
        setattr(segmentation, name, value)
    if "structure" in changed:
        masks.reset_review(segmentation)  # an approval was for another structure
        review = values.get("review_status")
    if changed:
        ctx.audit("segmentation.updated", "segmentation", segmentation.id, {"fields": sorted(changed)})
    if review is not None and review != segmentation.review_status:
        masks.reset_review(segmentation)
        if review != "unreviewed":
            segmentation.review_status = review
            segmentation.reviewer = ctx.user
            segmentation.reviewed_at = clock.utcnow()
        detail = {"version": segmentation.version}
        action = {"approved": "approved", "rejected": "rejected"}.get(review, "review_withdrawn")
        ctx.audit(f"segmentation.{action}", "segmentation", segmentation.id, detail)
    elif not changed:
        return _present(ctx)
    segmentation.updated_at = clock.utcnow()
    ctx.touch()
    ctx.db.flush()
    return _present(ctx)


@router.delete("/segmentations/{segmentation_id}", status_code=204)
def delete_segmentation(
    ctx: SegmentationEdit, version: Annotated[int | None, Query(ge=1, le=2**31 - 1)] = None
) -> None:
    """``version`` is what the person who deletes it has seen. Nothing stored since then goes with it."""
    segmentation = ctx.lock()
    if version is not None:
        _refuse_stale(segmentation.version, version, "Look at their version before you delete it.")
    # Its surface would lose the review of its voxels, and nobody could build it again
    surfaces.require_right_to_build(ctx.db, ctx.case, segmentation.id, ctx.user.id)
    # Somebody can have edits of it that are not stored yet. What is made of them has to say where they began
    last = masks.version_of(ctx.db, segmentation)
    began, made = _baseline(ctx.db, segmentation) or last, _made(segmentation)
    if last.edited_fraction == 1.0:  # the edits can rest on a version of which something is left, so
        made = {"limitations": made.get("limitations", [])}  # what is said about that one stays
    detail = {"structure": segmentation.structure, "versions": segmentation.version, "method": began.method}
    detail |= {"made": made, "series_id": segmentation.series_id}
    builds.name_series(ctx.db, [segmentation])
    removal.segmentation(ctx.db, ctx.vault, segmentation)
    removal.picture(ctx.db, ctx.vault, ctx.case)
    ctx.audit("segmentation.deleted", "segmentation", segmentation.id, detail)
    ctx.touch()


# ----------------------------------------------------------------------------------- voxels


@router.get("/segmentations/{segmentation_id}/mask")
def read_mask(
    ctx: SegmentationView, request: Request, version: Annotated[int | None, Query(ge=1, le=2**31 - 1)] = None
) -> Response:
    chosen = masks.version_of(ctx.db, ctx.item, version)
    blob = ctx.db.get_one(Blob, chosen.blob_id)
    ctx.db.commit()
    return immutable(request, ctx.vault, blob, headers={"X-Mask-Version": str(chosen.version)})


@dataclass(slots=True)
class _Canvas:
    """What a new mask will be compared with."""

    series: Series
    current: SegmentationVersion
    baseline: SegmentationVersion | None
    baseline_blob: Blob | None


def _refuse_stale(
    current: int,
    base: int,
    advice: str = "Load their version before you save yours, or keep yours as a new segmentation.",
) -> None:
    if current != base:
        raise conflict(
            "version_conflict",
            f"Somebody else changed this segmentation in the meantime. {advice}",
            current_version=current,
        )


def _baseline(db: Session, segmentation: Segmentation) -> SegmentationVersion | None:
    """The last version no person has touched. Edits are measured against it.

    The method alone does not tell which one that is: an estimate that a person corrects is still
    called an estimate (see :func:`_provenance`). Only an untouched version has no edited share.
    """
    if masks.is_continued(segmentation):
        return None  # that one was deleted
    query = select(SegmentationVersion).where(
        SegmentationVersion.segmentation_id == segmentation.id,
        SegmentationVersion.method.in_(masks.UNEDITED),
        SegmentationVersion.edited_fraction.is_(None),
    )
    return db.scalars(query.order_by(SegmentationVersion.version.desc()).limit(1)).first()


def _canvas(ctx: SegmentationEdit) -> _Canvas:
    db = ctx.db
    series = db.get_one(Series, ctx.item.series_id)
    current = masks.version_of(db, ctx.item)
    baseline = _baseline(db, ctx.item)
    blob = db.get(Blob, baseline.blob_id) if baseline else None
    db.commit()
    return _Canvas(series, current, baseline, blob)


async def _voxels(request: Request, canvas: Annotated[_Canvas, Depends(_canvas)]) -> bytearray:
    return await bodies.read_exactly(request, canvas.series.voxels, "mask")


def _provenance(
    ctx: ItemContext[Segmentation], canvas: _Canvas, raw: bytearray, stored: StoredMask
) -> tuple[str, float | None]:
    """The method of the new version and how much of it a person changed.

    What was estimated from an average anatomy stays ``estimated`` when a person corrects it: the
    rest of it was still not seen in the images, and the models and reports made from it must go
    on saying so. The changed share tells that a person worked on it, and how much. Only when no
    voxel of the estimate is left does nothing in the mask come from it any more.
    """
    baseline = canvas.baseline
    if baseline is None or canvas.baseline_blob is None:
        return canvas.current.method, canvas.current.edited_fraction
    if baseline.sha256 == stored.sha256:
        return baseline.method, None  # every change was taken back
    before = masks.to_array(ctx.vault.read(canvas.baseline_blob, size=canvas.series.voxels), canvas.series)
    after = masks.to_array(raw, canvas.series)
    estimated = baseline.method == "estimated" and bool(np.any(before & after))
    return ("estimated" if estimated else "edited"), masks.changed_share(before, after)


@router.put(
    "/segmentations/{segmentation_id}/mask", openapi_extra=bodies.binary("The mask, one byte a voxel")
)
def save_mask(
    ctx: SegmentationEdit,
    canvas: Annotated[_Canvas, Depends(_canvas)],
    raw: Annotated[bytearray, Depends(_voxels)],
    x_base_version: Annotated[int, Header(ge=1, le=2**31 - 1)],
    x_edit_note: Annotated[str | None, Header(max_length=4000)] = None,
) -> SegmentationOut:
    if len(raw) and int(np.frombuffer(raw, dtype=np.uint8).max()) > 1:
        raise invalid("A mask may only contain the values 0 and 1.")
    if hashlib.sha256(raw).hexdigest() == canvas.current.sha256:
        # Nothing was changed, or the same mask comes once more because the first answer got lost. It is
        # the current version then, although the client cannot know that
        _refuse_stale(ctx.lock().version, canvas.current.version)
        return _present(ctx)
    _refuse_stale(canvas.current.version, x_base_version)
    stored = masks.store(ctx.storing(), raw, canvas.series)
    method, share = _provenance(ctx, canvas, raw, stored)
    segmentation = ctx.lock()
    _refuse_stale(segmentation.version, x_base_version)
    version = masks.add_version(
        ctx.db,
        segmentation,
        stored,
        method=method,
        author=ctx.user.id,
        note=one_line(unquote(x_edit_note), 500) or None if x_edit_note else None,
        edited_fraction=share,
    )
    require_room(ctx.db, ctx.rt.settings, ctx.case.owner_id)
    ctx.audit("segmentation.edited", "segmentation", segmentation.id, {"version": version.version})
    ctx.touch()
    return _present(ctx)


# --------------------------------------------------------------------------------- versions


@router.get("/segmentations/{segmentation_id}/versions")
def list_versions(ctx: SegmentationView) -> list[SegmentationVersionOut]:
    series = ctx.db.get_one(Series, ctx.item.series_id)
    query = select(SegmentationVersion).where(SegmentationVersion.segmentation_id == ctx.item.id)
    return [
        SegmentationVersionOut(
            version=item.version,
            method=item.method,  # type: ignore[arg-type]
            voxel_count=item.voxel_count,
            volume_ml=masks.world_volume_ml(item.voxel_count, series),
            note=item.note,
            created_at=item.created_at,
            created_by=masks.person(item.author),
        )
        for item in ctx.db.scalars(query.order_by(SegmentationVersion.version.desc()))
    ]


@router.post("/segmentations/{segmentation_id}/revert")
def revert(body: RevertIn, ctx: SegmentationEdit) -> SegmentationOut:
    """Makes the voxels of an earlier version current again, as a new version."""
    segmentation = ctx.lock()
    wanted = masks.version_of(ctx.db, segmentation, body.version)
    current = masks.version_of(ctx.db, segmentation)
    if wanted.sha256 == current.sha256:
        return _present(ctx)
    same = StoredMask(
        blob=ctx.db.get_one(Blob, wanted.blob_id),  # versions are immutable, so they can share a file
        sha256=wanted.sha256,
        voxel_count=wanted.voxel_count,
        volume_ml=wanted.volume_ml,
        quality=wanted.quality,
    )
    version = masks.add_version(
        ctx.db,
        segmentation,
        same,
        method=wanted.method,
        author=ctx.user.id,
        note=f"Restored version {wanted.version}",
        edited_fraction=wanted.edited_fraction,
    )
    detail = {"version": version.version, "restored_version": wanted.version}
    ctx.audit("segmentation.reverted", "segmentation", segmentation.id, detail)
    ctx.touch()
    return _present(ctx)


def _copied(vault: CaseVault, blob: Blob) -> Blob:
    copy = vault.write(blob.kind, vault.open(blob.id))
    copy.encoding = blob.encoding
    return copy


@router.post("/segmentations/{segmentation_id}/duplicate", status_code=201)
def duplicate(ctx: SegmentationEdit) -> SegmentationOut:
    """An independent copy of the current state. When a person has edited it, the copy starts with
    the unedited version, so that it still says how much of it was changed."""
    db, source = ctx.db, ctx.item
    current, baseline = masks.version_of(db, source), _baseline(db, source)
    kept = [current] if baseline is None or baseline.version == current.version else [baseline, current]
    originals = [db.get_one(Blob, version.blob_id) for version in kept]
    db.commit()
    vault = ctx.storing()
    try:
        copies = [_copied(vault, blob) for blob in originals]
    except BlobMissingError:
        ctx.lock()  # which says so if somebody has just deleted it, or its case. If not, the file is lost
        raise
    ctx.lock()
    now = clock.utcnow()
    segmentation = clone(
        source,
        id=new_id(),
        name=f"{source.name[:193]} (copy)",
        version=len(kept),
        review_status="unreviewed",
        reviewed_by=None,
        reviewed_at=None,
        created_by=ctx.user.id,
        created_at=now,
        updated_at=now,
    )
    db.add_all(copies)
    db.flush()
    db.add(segmentation)
    db.flush()
    for number, (version, blob) in enumerate(zip(kept, copies, strict=True), 1):
        db.add(clone(version, segmentation_id=segmentation.id, version=number, blob_id=blob.id))
    require_room(db, ctx.rt.settings, ctx.case.owner_id)
    ctx.audit("segmentation.duplicated", "segmentation", source.id, {"copy": segmentation.id})
    ctx.touch()
    return masks.present(db, [segmentation])[0]


@router.post("/segmentations/{segmentation_id}/mesh", status_code=202)
def build_mesh(body: MeshOptions, ctx: SegmentationEdit) -> JobOut:
    if masks.version_of(ctx.db, ctx.item).voxel_count == 0:
        raise invalid(
            "This segmentation is empty. Draw something before you build a model.", code="empty_mask"
        )
    Placement(ctx.db, ctx.case).require_reviewed(ctx.db.get_one(Series, ctx.item.series_id))
    surfaces.require_right_to_build(ctx.db, ctx.case, ctx.item.id, ctx.user.id)
    job = ctx.rt.runner.submit(
        ctx.db,
        case_id=ctx.case.id,
        user_id=ctx.user.id,
        kind="mesh",
        params={"segmentation_id": ctx.item.id, **body.model_dump()},
    )
    return JobOut.model_validate(job)
