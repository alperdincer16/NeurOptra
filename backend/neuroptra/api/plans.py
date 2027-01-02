"""Plans and the documents made from them (docs/API.md section 11)."""

from __future__ import annotations

from datetime import timedelta
from typing import Annotated

from fastapi import APIRouter, Depends, Query, Request, Response
from sqlalchemy import select
from sqlalchemy.orm import load_only

from neuroptra import clock
from neuroptra.api import bodies
from neuroptra.api.responses import download, json_document
from neuroptra.deps import CaseEdit, CaseView, ItemContext, PlanEdit, PlanView
from neuroptra.errors import conflict
from neuroptra.models import Case, Plan, PlanVersion, Series
from neuroptra.schemas.common import MAX_INT
from neuroptra.schemas.plans import (
    PlanBranchIn,
    PlanDuplicateIn,
    PlanIn,
    PlanOut,
    PlanRestoreIn,
    PlanUpdate,
    PlanVersionOut,
    PlanWithTissue,
    ReportRequest,
)
from neuroptra.services import masks, plans, tissue
from neuroptra.services.placement import Placement, is_older, note_copy
from neuroptra.services.quota import require_room_for_plans

router = APIRouter(tags=["Plans"])

_PLAN_BYTES = plans.MAX_BYTES + bodies.MIB
_REPORT_BYTES = 60 * bodies.MIB  # 40 MB of pictures grow by a third in base64
# The workstation saves by itself every few seconds; one entry stands for a stretch of work
_AUDIT_PAUSE = timedelta(minutes=10)


def _reference(ctx: CaseEdit | ItemContext[Plan]) -> Series | None:
    return ctx.db.get(Series, ctx.case.reference_series_id) if ctx.case.reference_series_id else None


def _fitting(plan: Plan, reference: Series | None) -> str | None:
    """The reference series of the case, if the positions in the plan belong to it."""
    return None if reference is None or is_older(plan.id, reference) else reference.id


def _with_data(
    ctx: ItemContext[Plan] | CaseEdit, plan: Plan, request: Request, status: int = 200
) -> Response:
    data = plans.unpack(plans.current(ctx.db, plan).data)
    document = plans.present(plan, _fitting(plan, _reference(ctx)), data)
    return json_document(request, document, status_code=status)


def _require_world_of(ctx: CaseEdit | ItemContext[Plan], series_id: str | None, words: str) -> None:
    """Refuses a plan to somebody who still has the case open with an earlier reference series, if the
    positions in one do not hold for the other. Nobody can choose such a series while the case has a plan,
    but before it had this one."""
    if series_id in (None, ctx.case.reference_series_id):
        return
    if not Placement(ctx.db, ctx.case).has_world_of(series_id):
        raise conflict(
            "reference_changed", f"Another reference series was chosen for this case after {words}"
        )


def _require_room(ctx: CaseEdit | ItemContext[Plan]) -> None:
    """After a revision was added."""
    require_room_for_plans(ctx.db, ctx.rt.settings, ctx.case.owner_id)


@router.get("/cases/{case_id}/plans")
def list_plans(ctx: CaseView) -> list[PlanOut]:
    # In one query, because both can change between two
    query = select(Plan, Series).join(Case, Case.id == Plan.case_id)
    query = query.outerjoin(Series, Series.id == Case.reference_series_id)
    found = ctx.db.execute(query.where(Case.id == ctx.case.id).order_by(Plan.created_at, Plan.id))
    return [plans.present(plan, _fitting(plan, reference)) for plan, reference in found]


async def _new_plan(request: Request, ctx: CaseEdit) -> bytes:
    return await bodies.read(request, _PLAN_BYTES)


@router.post(
    "/cases/{case_id}/plans",
    status_code=201,
    response_model=PlanOut,
    openapi_extra=bodies.described(PlanIn),
)
def create_plan(ctx: CaseEdit, raw: Annotated[bytes, Depends(_new_plan)], request: Request) -> Response:
    body = bodies.parse(PlanIn, raw)
    ctx.lock_case()
    _require_world_of(
        ctx,
        body.reference_series_id,
        "this plan was opened. It would displace what the plan has positioned. Choose the earlier reference "
        "series again, or open the case again and start a new plan.",
    )
    plan = plans.create(
        ctx.db,
        case_id=ctx.case.id,
        name=body.name,
        description=body.description or None,
        approach=body.approach or None,
        data=body.data,
        author=ctx.user,
    )
    _require_room(ctx)
    ctx.audit("plan.created", "plan", plan.id)
    ctx.touch()
    return _with_data(ctx, plan, request, 201)


@router.get("/plans/{plan_id}", response_model=PlanWithTissue)
def read_plan(
    ctx: PlanView, request: Request, reference_series_id: Annotated[str | None, Query(max_length=32)] = None
) -> Response:
    """``reference_series_id`` is the one of the case that the plan is to be shown in, as it is open there."""
    _require_world_of(
        ctx,
        reference_series_id,
        "you opened it, so this plan would be shown in the wrong place. Open the case again to see it.",
    )
    data = plans.unpack(plans.current(ctx.db, ctx.item).data)
    known = tissue.told(ctx.db, ctx.case, plans.version_references(data))
    plan = plans.present(ctx.item, _fitting(ctx.item, _reference(ctx)), data)
    return json_document(request, PlanWithTissue(**dict(plan), tissue=known))


async def _changed_plan(request: Request, ctx: PlanEdit) -> bytes:
    return await bodies.read(request, _PLAN_BYTES)


def _refuse_stale(
    plan: Plan, revision: int, advice: str = "Load their version, or save yours as a branch."
) -> None:
    if plan.revision != revision:
        raise conflict(
            "revision_conflict",
            f"Somebody else saved this plan in the meantime. {advice}",
            current_revision=plan.revision,
        )


def _starts_a_stretch(ctx: ItemContext[Plan], plan: Plan) -> bool:
    """Whether the last revision was somebody else's or some time ago."""
    last = plans.current(ctx.db, plan)
    return last.created_by != ctx.user.id or clock.utcnow() - last.created_at > _AUDIT_PAUSE


@router.put("/plans/{plan_id}", openapi_extra=bodies.described(PlanUpdate))
def save_plan(ctx: PlanEdit, raw: Annotated[bytes, Depends(_changed_plan)]) -> PlanOut:
    """Saves a new revision. The answer leaves ``data`` out, because the client has just sent it."""
    body = bodies.parse(PlanUpdate, raw)
    values = bodies.sent(body, required=("name", "is_preferred", "data"))
    # Checked before the document is looked at: with an outdated one the conflict is what matters
    plan = ctx.lock()
    # A plan that is older than the images of the case was made with the ones that were deleted. Whoever still
    # has it open with those has the right positions
    older = is_older(plan.id, _reference(ctx))
    if body.data is not None and not (older and ctx.db.get(Series, body.reference_series_id or "") is None):
        _require_world_of(
            ctx,
            body.reference_series_id,
            "you opened it. It would displace what you have positioned, so nothing was stored. Open the case "
            "again.",
        )
    _refuse_stale(plan, body.revision)
    logged = _starts_a_stretch(ctx, plan)
    if "name" in values:
        plan.name = values["name"]
    for name in ("description", "approach"):
        if name in values:
            setattr(plan, name, values[name] or None)
    if "is_preferred" in values and values["is_preferred"] != plan.is_preferred:
        plans.prefer(ctx.db, plan, values["is_preferred"])
        logged = True
    plans.revise(ctx.db, plan, body.data, ctx.user)
    _require_room(ctx)
    if logged:
        detail = {"revision": plan.revision, "preferred": plan.is_preferred}
        ctx.audit("plan.updated", "plan", plan.id, detail)
    ctx.touch()
    return plans.present(plan, _fitting(plan, _reference(ctx)))


@router.delete("/plans/{plan_id}", status_code=204)
def delete_plan(ctx: PlanEdit, revision: Annotated[int, Query(ge=1, le=MAX_INT)]) -> None:
    """``revision`` is the one the person has seen: deleting takes all revisions along."""
    plan = ctx.lock()
    _refuse_stale(plan, revision, "Look at their version before you delete it.")
    plans.remove(ctx.db, ctx.vault, plan)
    ctx.audit("plan.deleted", "plan", plan.id, {"revisions": plan.revision})
    ctx.touch()


# ---------------------------------------------------------------------- branches and copies


@router.post("/plans/{plan_id}/branch", status_code=201, response_model=PlanOut)
def branch_plan(body: PlanBranchIn, ctx: PlanEdit, request: Request) -> Response:
    """A new plan that starts with the stages of this one, up to the one it departs from."""
    source = ctx.lock()
    stage_id = body.from_stage_id
    plan = plans.copy(ctx.db, source, name=body.name, author=ctx.user, branch=True, from_stage_id=stage_id)
    note_copy(source.id, plan.id, _reference(ctx))
    _require_room(ctx)
    ctx.audit("plan.branched", "plan", plan.id, {"from_plan": source.id, "from_stage": stage_id})
    ctx.touch()
    return _with_data(ctx, plan, request, 201)


@router.post("/plans/{plan_id}/duplicate", status_code=201, response_model=PlanOut)
def duplicate_plan(body: PlanDuplicateIn, ctx: PlanEdit, request: Request) -> Response:
    source = ctx.lock()
    plan = plans.copy(ctx.db, source, name=body.name, author=ctx.user, branch=False)
    note_copy(source.id, plan.id, _reference(ctx))
    _require_room(ctx)
    ctx.audit("plan.duplicated", "plan", plan.id, {"from_plan": source.id})
    ctx.touch()
    return _with_data(ctx, plan, request, 201)


# -------------------------------------------------------------------------------- revisions


@router.get("/plans/{plan_id}/versions")
def list_versions(ctx: PlanView) -> list[PlanVersionOut]:
    query = (
        select(PlanVersion)
        .where(PlanVersion.plan_id == ctx.item.id)
        .order_by(PlanVersion.revision.desc())
        .options(
            load_only(
                PlanVersion.revision, PlanVersion.created_at, PlanVersion.created_by, PlanVersion.stage_count
            )
        )
    )
    return [
        PlanVersionOut(
            revision=item.revision,
            created_at=item.created_at,
            created_by=masks.person(item.author),
            stage_count=item.stage_count,
        )
        for item in ctx.db.scalars(query)
    ]


@router.post("/plans/{plan_id}/restore", response_model=PlanOut)
def restore_plan(body: PlanRestoreIn, ctx: PlanEdit, request: Request) -> Response:
    """Saves the document of an earlier revision as a new one."""
    plan = ctx.lock()
    data = plans.unpack(plans.revision(ctx.db, plan, body.revision).data)
    if body.revision != plan.revision:
        plans.revise(ctx.db, plan, data, ctx.user)
        _require_room(ctx)
        detail = {"revision": plan.revision, "restored_revision": body.revision}
        ctx.audit("plan.restored", "plan", plan.id, detail)
        ctx.touch()
    return _with_data(ctx, plan, request)


# -------------------------------------------------------------------------------- documents


async def _report_request(request: Request, ctx: PlanView) -> bytes:
    return await bodies.read(request, _REPORT_BYTES)


def _document(ctx: ItemContext[Plan], raw: bytes, kind: str) -> Response:
    from neuroptra.reports import create  # loads fonts and layout libraries

    body = bodies.parse(ReportRequest, raw)
    if body.revision is not None and body.revision != ctx.item.revision:
        raise conflict(
            "revision_conflict",
            "This plan was saved again while its pictures were being made. Look at the plan as it is now, "
            "then make the document again.",
            current_revision=ctx.item.revision,
        )
    file = create(ctx, body, kind)
    action = "export.report" if kind == "pdf" else "export.presentation"
    detail = {"revision": ctx.item.revision, "images": len(body.images)}
    ctx.audit(action, "plan", ctx.item.id, detail)
    return download(file)


@router.post(
    "/plans/{plan_id}/report",
    response_class=Response,
    responses={200: {"content": {"application/pdf": {}}}},
    openapi_extra=bodies.described(ReportRequest),
)
def create_report(ctx: PlanView, raw: Annotated[bytes, Depends(_report_request)]) -> Response:
    return _document(ctx, raw, "pdf")


@router.post(
    "/plans/{plan_id}/presentation",
    response_class=Response,
    openapi_extra=bodies.described(ReportRequest),
)
def create_presentation(ctx: PlanView, raw: Annotated[bytes, Depends(_report_request)]) -> Response:
    return _document(ctx, raw, "pptx")
