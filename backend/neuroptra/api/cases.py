"""Cases (docs/API.md section 4)."""

from __future__ import annotations

import io
import warnings
from typing import Annotated, Any, Literal

from fastapi import APIRouter, Depends, Query, Request, Response
from PIL import Image
from sqlalchemy import select

from neuroptra import clock
from neuroptra.access import refuse_archived, refuse_read_only_role
from neuroptra.api import bodies
from neuroptra.api.responses import immutable
from neuroptra.deps import (
    CaseContext,
    CaseContribute,
    CaseEdit,
    CaseFields,
    CaseListed,
    CaseOwner,
    CaseView,
    DbSession,
    RuntimeDep,
    SignedIn,
    is_background,
    lock_user_state,
)
from neuroptra.errors import invalid, not_found
from neuroptra.models import AuditEntry, Blob, CaseUserState, Job, Series
from neuroptra.schemas.accounts import AuditEntryOut
from neuroptra.schemas.cases import (
    CaseDuplicateIn,
    CaseFacets,
    CaseIn,
    CaseOut,
    CasePatch,
    JobOut,
    SampleIn,
    SampleOut,
)
from neuroptra.schemas.common import Page, checked_json
from neuroptra.services import cases, journal
from neuroptra.services.cases import CaseFilter
from neuroptra.services.duplicates import Duplicate
from neuroptra.services.placement import Placement
from neuroptra.services.quota import check_quota, require_room

router = APIRouter(prefix="/cases", tags=["Cases"])

Text = Annotated[str | None, Query(max_length=200)]
_WORKSPACE_BYTES = 256 * 1024
_PICTURE_PIXELS = 4096 * 4096


def _present(ctx: CaseContext) -> CaseOut:
    return cases.present(ctx.db, ctx.user, [(ctx.case, ctx.permission)])[0]


@router.get("")
def list_cases(
    db: DbSession,
    principal: SignedIn,
    q: Annotated[str, Query(max_length=200)] = "",
    status: Literal["active", "archived", "all"] = "active",
    region: Text = None,
    pathology: Text = None,
    procedure: Text = None,
    modality: Text = None,
    shared: Literal["all", "mine", "shared"] = "all",
    sort: Literal["updated", "created", "name", "opened"] = "updated",
    limit: Annotated[int, Query(ge=1, le=200)] = 50,
    offset: Annotated[int, Query(ge=0, le=1_000_000)] = 0,
) -> Page[CaseOut]:
    wanted = CaseFilter(q, status, region, pathology, procedure, modality, shared, sort, limit, offset)
    items, total = cases.search(db, principal.user, wanted)
    return Page(items=items, total=total)


@router.get("/facets")
def list_facets(
    db: DbSession, principal: SignedIn, status: Literal["active", "archived", "all"] = "active"
) -> CaseFacets:
    return cases.facets(db, principal.user, status)


@router.post("", status_code=201)
def create_case(body: CaseIn, rt: RuntimeDep, db: DbSession, principal: SignedIn) -> CaseOut:
    refuse_read_only_role(principal.user)
    case = cases.create(db, rt, principal.user, body)
    ctx = CaseContext(rt, db, principal, case, "owner")
    ctx.audit("case.created", "case", case.id)
    return _present(ctx)


@router.post("/sample", status_code=202)
def create_sample(body: SampleIn, rt: RuntimeDep, db: DbSession, principal: SignedIn) -> SampleOut:
    refuse_read_only_role(principal.user)
    check_quota(rt.settings, cases.used_bytes(db, principal.user.id), 0, own=True)
    # Both texts are replaced by those of the sample once it is ready
    texts = CaseIn(case_identifier="SAMPLE", name=f"Sample case ({body.sample})")
    case = cases.create(db, rt, principal.user, texts, is_sample=True)
    ctx = CaseContext(rt, db, principal, case, "owner")
    ctx.audit("case.created", "case", case.id, {"sample": body.sample})
    job = rt.runner.submit(
        db,
        case_id=case.id,
        user_id=principal.user.id,
        kind="sample",
        params={"sample": body.sample, "name": case.name, "case_identifier": case.case_identifier},
    )
    return SampleOut(case=_present(ctx), job=JobOut.model_validate(job))


@router.get("/{case_id}")
def read_case(ctx: CaseView, request: Request) -> CaseOut:
    """Remembers the visit, unless the request says that nobody asked for it."""
    if not is_background(request):
        with ctx.rt.db.write() as db:
            lock_user_state(db, ctx.case.id, ctx.user.id).last_opened_at = clock.utcnow()
    return _present(ctx)


@router.patch("/{case_id}")
def update_case(body: CasePatch, ctx: CaseFields) -> CaseOut:
    """The status is the only thing that can be changed while the case is archived."""
    never_empty = ("case_identifier", "name", "contains_phi", "tags", "status", "reference_series_id")
    values = cases.cleaned(bodies.sent(body, required=never_empty))
    if "status" in values:
        ctx.require("owner")
    case = ctx.lock_case()
    if values.keys() != {"status"}:
        refuse_archived(case)
    status, reference_id = values.pop("status", case.status), values.pop("reference_series_id", None)
    fields = sorted(name for name, value in values.items() if getattr(case, name) != value)
    for name in fields:
        setattr(case, name, values[name])
    if reference_id is not None and reference_id != case.reference_series_id:
        placement = Placement(ctx.db, case)
        if (series := placement.series.get(reference_id)) is None:
            raise invalid("This case has no such series.", field="reference_series_id")
        placement.set_reference(series)
        fields.append("reference_series_id")
    if fields:
        ctx.audit("case.updated", "case", case.id, {"fields": fields})
        ctx.touch()
    if status != case.status:
        if status == "archived":
            cases.refuse_unfinished_jobs(ctx.db, case.id)
        case.status = status
        case.archived_at = clock.utcnow() if status == "archived" else None
        ctx.audit("case.archived" if status == "archived" else "case.reactivated", "case", case.id)
        ctx.touch()
    ctx.db.flush()
    return _present(ctx)


@router.delete("/{case_id}", status_code=204)
def delete_case(ctx: CaseOwner, confirm: Text = None) -> None:
    cases.confirm_identifier(ctx.case, confirm)
    if not cases.destroy(ctx.rt, ctx.case.id, user=ctx.user, ip=ctx.ip, reason="deleted by the owner"):
        raise not_found("case")


@router.post("/{case_id}/duplicate", status_code=201)
def duplicate_case(body: CaseDuplicateIn, ctx: CaseContribute) -> CaseOut:
    """Whoever may open a case may take its files along, so no permission to edit is needed."""
    with ctx.rt.db.read() as db:
        size = cases.storage_by_case(db, [ctx.case.id]).get(ctx.case.id, 0)
        check_quota(ctx.rt.settings, cases.used_bytes(db, ctx.user.id), size, own=True)
    copy = Duplicate(
        ctx.rt,
        ctx.case,
        ctx.user,
        name=body.name or f"{ctx.case.name[:193]} (copy)",
        case_identifier=body.case_identifier or f"{ctx.case.case_identifier[:95]}-copy",
        include_plans=body.include_plans,
    )
    ctx.db.after_rollback(copy.discard)
    ctx.db.after_commit(copy.keep)
    case = copy.insert(ctx.db)
    # Another copy may have been made meanwhile
    require_room(ctx.db, ctx.rt.settings, ctx.user.id, own=True)
    ctx.audit("case.duplicated", "case", ctx.case.id, {"copy": case.id, "with_plans": body.include_plans})
    created = CaseContext(ctx.rt, ctx.db, ctx.principal, case, "owner")
    created.audit("case.created", "case", case.id, {"copy_of": ctx.case.id})
    return _present(created)


# --------------------------------------------------------------------------------- picture


@router.get("/{case_id}/thumbnail")
def read_thumbnail(ctx: CaseListed, request: Request) -> Response:
    """The picture somebody saved from the workstation, or a slice of the reference series."""
    blob_id, media_type = ctx.case.thumbnail_blob_id, ctx.case.thumbnail_type or "image/png"
    if blob_id is None and ctx.case.reference_series_id:
        series = ctx.db.get(Series, ctx.case.reference_series_id)
        blob_id, media_type = series.thumbnail_blob_id if series else None, "image/png"
    blob = ctx.db.get(Blob, blob_id) if blob_id else None
    if blob is None:
        raise not_found("picture")
    ctx.db.commit()
    return immutable(request, ctx.vault, blob, media_type=media_type)


async def _picture(request: Request, ctx: CaseEdit) -> bytes:
    return await bodies.read(request, bodies.MIB)


def _picture_type(content: bytes) -> str:
    refusal = invalid("Send a PNG or WebP image of at most 4096 × 4096 pixels.", code="bad_picture")
    try:
        with warnings.catch_warnings():
            warnings.simplefilter("error", Image.DecompressionBombWarning)
            with Image.open(io.BytesIO(content), formats=("PNG", "WEBP")) as image:
                if image.width * image.height > _PICTURE_PIXELS:
                    raise refusal
                image.verify()
                return "image/png" if image.format == "PNG" else "image/webp"
    except (OSError, SyntaxError, ValueError, Image.DecompressionBombError, Image.DecompressionBombWarning):
        raise refusal from None


@router.put("/{case_id}/thumbnail", status_code=204, openapi_extra=bodies.binary("PNG or WebP", "image/png"))
def save_thumbnail(ctx: CaseEdit, content: Annotated[bytes, Depends(_picture)]) -> None:
    media_type = _picture_type(content)
    blob = ctx.write_blob("thumbnail", content)
    case = ctx.lock_case()
    ctx.db.flush()
    previous = case.thumbnail_blob_id
    # No touch(): the workstation takes this picture by itself, also for those who only look
    case.thumbnail_blob_id, case.thumbnail_type = blob.id, media_type
    ctx.vault.remove(ctx.db, [previous])
    require_room(ctx.db, ctx.rt.settings, case.owner_id)


# ------------------------------------------------------------------------------- workspace


@router.get("/{case_id}/workspace")
def read_workspace(ctx: CaseView) -> dict[str, Any]:
    state = ctx.db.get(CaseUserState, (ctx.case.id, ctx.user.id))
    return (state.workspace if state else None) or {}


@router.put("/{case_id}/workspace", status_code=204)
def save_workspace(body: dict[str, Any], ctx: CaseView) -> None:
    """Belongs to the person, not to the case, so viewing is enough."""
    workspace = checked_json(body, limit=_WORKSPACE_BYTES, what="workspace")
    lock_user_state(ctx.db, ctx.case.id, ctx.user.id).workspace = workspace


# -------------------------------------------------------------------------- jobs and trail


@router.get("/{case_id}/jobs")
def list_jobs(ctx: CaseView, active: bool = False) -> list[JobOut]:
    query = select(Job).where(Job.case_id == ctx.case.id)
    if active:
        query = query.where(Job.status.in_(cases.ACTIVE_JOBS))
    jobs = ctx.db.scalars(query.order_by(Job.created_at.desc(), Job.id).limit(200))
    return [JobOut.model_validate(job) for job in jobs]


@router.get("/{case_id}/audit")
def read_audit(
    ctx: CaseOwner,
    action: Annotated[str | None, Query(max_length=60)] = None,
    before: Annotated[str | None, Query(max_length=64)] = None,
    limit: Annotated[int, Query(ge=1, le=500)] = 100,
) -> Page[AuditEntryOut]:
    return journal.page(ctx.db, AuditEntry.case_id == ctx.case.id, action=action, before=before, limit=limit)
