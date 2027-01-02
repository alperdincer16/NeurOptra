"""Meshes, their geometry and tractograms (docs/API.md sections 9 and 10)."""

from __future__ import annotations

import hashlib
from functools import partial
from typing import Annotated, Any

from fastapi import APIRouter, Depends, Query, Request, Response
from sqlalchemy import select

from neuroptra import clock, engine
from neuroptra.api import bodies
from neuroptra.api.responses import compressed, immutable, unchanged
from neuroptra.api.series import series_of_case
from neuroptra.deps import (
    CaseContext,
    CaseEdit,
    CaseView,
    ItemContext,
    MeshEdit,
    MeshVersionView,
    MeshView,
    TractogramEdit,
    TractogramView,
)
from neuroptra.errors import conflict, invalid, not_found
from neuroptra.imaging.types import MeshGeometry
from neuroptra.models import Blob, Mesh, MeshVersion, Plan, Segmentation, Tractogram
from neuroptra.schemas.imaging import (
    MeshMeta,
    MeshOut,
    MeshPatch,
    MeshVersionMeta,
    MeshVersionOut,
    RestoreMeshIn,
    SegmentationOut,
    TissueRecord,
    TractogramOut,
    TractogramPatch,
    VoxelizeIn,
)
from neuroptra.services import builds, masking, masks, removal, surfaces, tracts
from neuroptra.services.placement import Placement
from neuroptra.services.quota import require_room
from neuroptra.services.tissue import Tissue

router = APIRouter()


def _present(ctx: ItemContext[Mesh]) -> MeshOut:
    return surfaces.present(ctx.db, [ctx.item])[0]


def _plan_of_case(ctx: CaseContext, plan_id: str) -> Plan:
    plan = ctx.db.get(Plan, plan_id)
    if plan is None or plan.case_id != ctx.case.id:
        raise invalid("This case has no such plan.", field="plan_id")
    return plan


def _tissue_of_case(ctx: CaseContext, given: TissueRecord | None, simulated: bool) -> Tissue | None:
    """What the workstation says that a surface has of the tumors of this case."""
    if given is None:
        return None
    if not simulated:
        raise invalid("Only a surface that a plan makes says what it has of a tumor.", field="tissue")
    tumors = tuple(dict.fromkeys(given.tumors))
    pieces = tuple(dict.fromkeys(map(tuple, given.pieces)))
    known = set(ctx.db.scalars(select(Mesh.id).where(Mesh.case_id == ctx.case.id)))
    for field, named in (("tumors", tumors), ("pieces", [piece[0] for piece in pieces])):
        if not known.issuperset(named):
            raise invalid("This case has no such mesh.", field=f"tissue.{field}")
    return Tissue(given.scale, tumors, given.other, pieces)


def _require_piece(version_id: str | None, piece: bool) -> None:
    if version_id is not None and not piece:
        raise invalid("Only an object that a plan makes is cut from a surface.", field="made_from_version_id")


def _cut_from(ctx: CaseContext, version_id: str | None, parent: Mesh | None = None) -> dict[str, Any] | None:
    """What a piece keeps of where it comes from: a version, or the ``parent`` if nobody has named one. Also
    if the case does not have that version any more: that is no reason to lose the piece."""
    version = ctx.db.get(MeshVersion, version_id) if version_id else None
    if version is None or version.case_id != ctx.case.id:
        return builds.cut_from(ctx.db, parent, None) if parent else None
    return builds.cut_from(ctx.db, ctx.db.get_one(Mesh, version.mesh_id), version)


def _geometry_form(form: tuple[str, bytes], ctx: CaseContext) -> tuple[bytes, MeshGeometry]:
    raw = bodies.unpacked(form[1], ctx.rt.settings.max_geometry_bytes, "geometry")
    geometry = engine.decode_npmg(raw)
    if not len(geometry.faces):
        raise invalid("The surface has no triangles.", code="empty_mesh")
    return raw, geometry


# ---------------------------------------------------------------------------------- meshes


@router.get("/cases/{case_id}/meshes", tags=["Meshes"])
def list_meshes(ctx: CaseView, plan_id: Annotated[str | None, Query(max_length=64)] = None) -> list[MeshOut]:
    """The meshes of the case, and with ``plan_id`` also the simulated ones of that plan."""
    if plan_id is not None:
        plan = ctx.db.get(Plan, plan_id)
        if plan is None or plan.case_id != ctx.case.id:
            raise not_found("plan")
    return surfaces.present(ctx.db, surfaces.list_of(ctx.db, ctx.case.id, plan_id))


async def _new_mesh(request: Request, ctx: CaseEdit) -> tuple[str, bytes]:
    return await bodies.read_form(request, file="geometry", limit=ctx.rt.settings.max_geometry_bytes)


@router.post("/cases/{case_id}/meshes", status_code=201, tags=["Meshes"], openapi_extra=bodies.form(MeshMeta))
def create_mesh(ctx: CaseEdit, form: Annotated[tuple[str, bytes], Depends(_new_mesh)]) -> MeshOut:
    meta = bodies.parse(MeshMeta, form[0])
    if meta.plan_id is not None:
        _plan_of_case(ctx, meta.plan_id)
    elif meta.origin == "simulation":
        raise invalid("A simulated object belongs to a plan.", field="plan_id", code="plan_required")
    if meta.parent_mesh_id is not None:
        parent = ctx.db.get(Mesh, meta.parent_mesh_id)
        if parent is None or parent.case_id != ctx.case.id:
            raise invalid("This case has no such mesh.", field="parent_mesh_id")
    simulated = meta.origin == "simulation"
    _require_piece(meta.made_from_version_id, simulated)
    tissue = _tissue_of_case(ctx, meta.tissue, simulated)
    ctx.db.commit()
    raw, geometry = _geometry_form(form, ctx)
    stored = surfaces.store(ctx.storing(), geometry, raw=raw)
    stored.tissue = tissue
    ctx.lock_case()
    if simulated:
        parent = ctx.db.get(Mesh, meta.parent_mesh_id) if meta.parent_mesh_id else None
        stored.cut_from = _cut_from(ctx, meta.made_from_version_id, parent)
    made = surfaces.create(
        stored,
        case_id=ctx.case.id,
        name=meta.name,
        structure=meta.structure,
        origin=meta.origin,
        label=meta.label or ("Imported" if meta.origin == "imported" else "Created"),
        author=ctx.user.id,
        color=meta.color,
        opacity=meta.opacity,
        group=meta.group,
        plan_id=meta.plan_id,
        parent_mesh_id=meta.parent_mesh_id,
    )
    mesh = made.insert(ctx.db)
    require_room(ctx.db, ctx.rt.settings, ctx.case.owner_id)
    if meta.origin == "imported":  # simulated objects appear in the trail with their plan
        ctx.audit("mesh.created", "mesh", mesh.id, {"origin": "imported"})
    ctx.touch()
    return surfaces.present(ctx.db, [mesh])[0]


@router.get("/meshes/{mesh_id}", tags=["Meshes"])
def read_mesh(ctx: MeshView) -> MeshOut:
    return _present(ctx)


@router.patch("/meshes/{mesh_id}", tags=["Meshes"])
def update_mesh(body: MeshPatch, ctx: MeshEdit) -> MeshOut:
    fields = ("name", "structure", "group", "color", "opacity", "owner_only")
    values = bodies.sent(body, required=(*fields, "review_status", "reviewed_version_id"))
    review, seen = values.pop("review_status", None), values.pop("reviewed_version_id", None)
    if review is not None and seen is None:
        raise invalid("Say which version was looked at.", field="reviewed_version_id")
    mesh = ctx.lock()
    changed = sorted(name for name, value in values.items() if getattr(mesh, name) != value)
    if "owner_only" in changed:
        ctx.require("owner")
    elif changed:
        surfaces.require_right(mesh, ctx.case, ctx.user.id)
    if review is not None:
        _refuse_review(ctx, review, seen)
    for name in changed:
        setattr(mesh, name, values[name])
    if "structure" in changed:
        surfaces.withdraw_approval(mesh)  # it was for another structure
    if changed:
        ctx.audit("mesh.updated", "mesh", mesh.id, {"fields": changed})
    approved = mesh.reviewed_version_id == mesh.current_version_id
    if review is not None and approved != (review == "approved"):
        surfaces.withdraw_approval(mesh)
        if not approved:
            mesh.reviewed_version_id = mesh.current_version_id
            mesh.reviewer, mesh.reviewed_at = ctx.user, clock.utcnow()
        version = ctx.db.get_one(MeshVersion, mesh.current_version_id)
        action = "mesh.review_withdrawn" if approved else "mesh.approved"
        ctx.audit(action, "mesh", mesh.id, {"version": version.number})
    elif not changed:
        return _present(ctx)
    mesh.updated_at = clock.utcnow()
    ctx.touch()
    ctx.db.flush()
    return _present(ctx)


def _refuse_review(ctx: ItemContext[Mesh], review: str, seen: str | None) -> None:
    """A review of its own is for a surface that somebody has corrected. ``seen`` is the one on the screen."""
    mesh = ctx.item
    if seen != mesh.current_version_id:
        raise conflict(
            "version_conflict",
            "This model was changed in the meantime. Look at it again before you review it.",
            current_version_id=mesh.current_version_id,
        )
    reason = None
    if mesh.segmentation_id is None:
        reason = "This surface was not made from a segmentation, so there is nothing to compare it with."
    elif builds.is_build(mesh, ctx.db.get_one(MeshVersion, mesh.current_version_id)):
        reason = "This surface is the one built from its segmentation. Review the segmentation instead."
        if ctx.db.get_one(Segmentation, mesh.segmentation_id).structure != mesh.structure:
            reason += " First give both the same structure."
    elif review == "approved" and _present(ctx).outdated:
        reason = (
            "This surface is out of date: its segmentation was changed, or the images were moved. Build it "
            "again, or correct it, before you approve it."
        )
    if reason is not None:
        raise invalid(reason, field="review_status")


@router.delete("/meshes/{mesh_id}", status_code=204, tags=["Meshes"])
def delete_mesh(ctx: MeshEdit) -> None:
    if ctx.item.origin == "imaging":
        ctx.require("owner")
    mesh = ctx.lock()
    surfaces.require_right(mesh, ctx.case, ctx.user.id)
    removal.meshes(ctx.db, [mesh.id])
    removal.picture(ctx.db, ctx.vault, ctx.case)
    ctx.audit("mesh.deleted", "mesh", mesh.id, {"origin": mesh.origin, "structure": mesh.structure})
    ctx.touch()


# -------------------------------------------------------------------------------- versions


@router.get("/meshes/{mesh_id}/versions", tags=["Meshes"])
def list_versions(ctx: MeshView) -> list[MeshVersionOut]:
    query = select(MeshVersion).where(MeshVersion.mesh_id == ctx.item.id)
    return [
        surfaces.present_version(item) for item in ctx.db.scalars(query.order_by(MeshVersion.number.desc()))
    ]


async def _new_version(request: Request, ctx: MeshEdit) -> tuple[str, bytes]:
    return await bodies.read_form(request, file="geometry", limit=ctx.rt.settings.max_geometry_bytes)


def _lock_to_replace(ctx: ItemContext[Mesh], known: str | None) -> Mesh:
    """For what makes another version current. ``known`` is the one the client wants to replace."""
    mesh = ctx.lock()
    surfaces.require_right(mesh, ctx.case, ctx.user.id)
    if known is not None and known != mesh.current_version_id:
        raise conflict(
            "version_conflict",
            "Somebody else changed this model in the meantime. Look at its current version before you "
            "replace it.",
            current_version_id=mesh.current_version_id,
        )
    return mesh


def _reuse(
    ctx: ItemContext[Mesh], digest: str, kind: str, tissue: Tissue | None, cut_from: dict[str, Any] | None
) -> MeshVersion | None:
    """The version that already has this geometry. A correction makes it the current one."""
    existing = surfaces.same_geometry(
        ctx.db, ctx.item.id, digest, current=kind == "edited", record=tissue, cut_from=cut_from
    )
    if existing is not None and kind == "edited" and ctx.item.current_version_id != existing.id:
        ctx.item.current_version_id = existing.id
        ctx.item.updated_at = clock.utcnow()
        ctx.audit("mesh.restored", "mesh", ctx.item.id, {"version": existing.number})
        ctx.touch()
    return existing


@router.post(
    "/meshes/{mesh_id}/versions",
    status_code=201,
    responses={200: {"model": MeshVersionOut, "description": "This geometry was stored before"}},
    tags=["Meshes"],
    openapi_extra=bodies.form(MeshVersionMeta),
)
def create_version(
    ctx: MeshEdit, form: Annotated[tuple[str, bytes], Depends(_new_version)], response: Response
) -> MeshVersionOut:
    """Stores a correction or a surgical step. Geometry that is already there is not stored again."""
    db, meta = ctx.db, bodies.parse(MeshVersionMeta, form[0])
    if meta.kind == "edited":
        meta.plan_id = None  # corrections belong to the case
    elif meta.plan_id is None:
        raise invalid("A simulated version belongs to a plan.", field="plan_id", code="plan_required")
    else:
        _plan_of_case(ctx, meta.plan_id)
    parent = db.get(MeshVersion, meta.parent_version_id)
    if parent is None or parent.mesh_id != ctx.item.id:
        raise invalid("This mesh has no such version.", field="parent_version_id")
    tissue = _tissue_of_case(ctx, meta.tissue, meta.kind == "simulated")
    piece = ctx.item.origin == "simulation" and not builds.was_built(ctx.item)
    _require_piece(meta.made_from_version_id, piece)
    original = db.get_one(MeshVersion, ctx.item.original_version_id)
    original_blob = db.get_one(Blob, original.geometry_blob_id)
    notes = surfaces.size_notes(parent, partial(db.get, MeshVersion)) if meta.kind == "edited" else ()
    db.commit()

    raw, geometry = _geometry_form(form, ctx)
    digest = hashlib.sha256(raw).hexdigest()

    def lock() -> Mesh:
        # A surgical step does not become current, so it replaces nothing
        return _lock_to_replace(ctx, meta.base_version_id) if meta.kind == "edited" else ctx.lock()

    def cut_from() -> dict[str, Any] | None:
        """A piece that is only changed lies where it was cut. One that is cut again can lie elsewhere."""
        if not piece:
            return None
        return _cut_from(ctx, meta.made_from_version_id) or builds.cut_of(db, ctx.item, parent)

    lock()
    if (existing := _reuse(ctx, digest, meta.kind, tissue, cut_from())) is not None:
        response.status_code = 200
        return surfaces.present_version(existing)
    db.commit()

    stored = surfaces.store(ctx.storing(), geometry, raw=raw, notes=notes)
    stored.tissue = tissue
    if meta.kind == "edited":
        # Simulated steps are not compared: they are meant to differ, and it can take a minute
        surfaces.compare(stored, geometry, surfaces.read_geometry(ctx.vault, original_blob))
    mesh = lock()  # nothing held the model since it was looked at above
    stored.cut_from = cut_from()
    if (existing := _reuse(ctx, digest, meta.kind, tissue, stored.cut_from)) is not None:
        # A parallel request was faster
        ctx.vault.discard()
        response.status_code = 200
        return surfaces.present_version(existing)
    version = surfaces.add_version(
        db,
        mesh,
        stored,
        kind=meta.kind,
        label=meta.label or ("Correction" if meta.kind == "edited" else "Simulated step"),
        author=ctx.user.id,
        plan_id=meta.plan_id,
        parent_version_id=parent.id,
    )
    require_room(db, ctx.rt.settings, ctx.case.owner_id)
    if meta.kind == "edited":
        ctx.audit("mesh.edited", "mesh", mesh.id, {"version": version.number})
    ctx.touch()
    return surfaces.present_version(version)


@router.post("/meshes/{mesh_id}/restore", tags=["Meshes"])
def restore_version(body: RestoreMeshIn, ctx: MeshEdit) -> MeshOut:
    mesh = _lock_to_replace(ctx, body.base_version_id)
    version = ctx.db.get(MeshVersion, body.version_id)
    if version is None or version.mesh_id != mesh.id:
        raise invalid("This mesh has no such version.", field="version_id")
    if not builds.may_be_current(version):
        raise conflict(
            "simulated_version",
            "This version shows a surgical step. Only the original and its corrections can be made current.",
        )
    if mesh.current_version_id != version.id:
        mesh.current_version_id = version.id
        mesh.updated_at = clock.utcnow()
        ctx.audit("mesh.restored", "mesh", mesh.id, {"version": version.number})
        ctx.touch()
        ctx.db.flush()
    return _present(ctx)


@router.get("/mesh-versions/{mesh_version_id}/geometry", tags=["Meshes"])
def read_geometry(
    ctx: MeshVersionView, request: Request, lod: Annotated[int, Query(ge=0, le=1)] = 0
) -> Response:
    """The surface in the NPMG format. ``lod=1`` is a preview and not meant for measuring."""
    version = ctx.item
    blob_id = version.preview_blob_id if lod == 1 and version.preview_blob_id else version.geometry_blob_id
    blob = ctx.db.get_one(Blob, blob_id)
    ctx.db.commit()
    return immutable(request, ctx.vault, blob)


@router.post("/meshes/{mesh_id}/voxelize", status_code=201, tags=["Meshes"])
def voxelize(body: VoxelizeIn, ctx: MeshEdit) -> SegmentationOut:
    """Turns a closed surface into a mask on the grid of a series, if it lies at the right place there."""
    db, mesh = ctx.db, ctx.item
    series = series_of_case(ctx, body.series_id)
    version = db.get(MeshVersion, body.version_id or mesh.current_version_id)
    if version is None or version.mesh_id != mesh.id:
        raise invalid("This mesh has no such version.", field="version_id")
    shown = masking.describe(db, ctx.case, mesh, version, series)
    db.commit()
    made = masking.make(ctx.storing(), shown, series)
    ctx.lock_case()
    segmentation = made.insert(db, name=body.name, author=ctx.user.id)
    require_room(db, ctx.rt.settings, ctx.case.owner_id)
    detail = {"mesh_id": mesh.id, "mesh_version": version.number, "kind": version.kind}
    ctx.audit("segmentation.created", "segmentation", segmentation.id, detail)
    ctx.touch()
    return masks.present(db, [segmentation])[0]


# ----------------------------------------------------------------------------- tractograms


@router.get("/cases/{case_id}/tractograms", tags=["Tractograms"])
def list_tractograms(ctx: CaseView) -> list[TractogramOut]:
    query = select(Tractogram).where(Tractogram.case_id == ctx.case.id)
    found = ctx.db.scalars(query.order_by(Tractogram.created_at, Tractogram.id)).all()
    return tracts.present(found, Placement(ctx.db, ctx.case))


@router.get("/tractograms/{tractogram_id}/geometry", tags=["Tractograms"])
def read_streamlines(
    ctx: TractogramView,
    request: Request,
    max_streamlines: Annotated[int, Query(ge=1, le=10_000_000)] = 20_000,
) -> Response:
    """Streamlines in the NPST format, evenly thinned out when there are more than wanted."""
    row = ctx.item
    blob = ctx.db.get_one(Blob, row.blob_id)
    ctx.db.commit()
    headers = {"X-Streamlines-Total": str(row.streamline_count)}
    if row.streamline_count <= max_streamlines:
        return immutable(request, ctx.vault, blob, headers=headers)
    etag = f'"{blob.id}-{max_streamlines}"'
    if (answer := unchanged(request, etag, headers)) is not None:
        return answer
    offsets, points = tracts.thinned(*tracts.read(ctx.vault, blob), max_streamlines)
    return compressed(engine.encode_npst(offsets, points), etag=etag, headers=headers)


@router.patch("/tractograms/{tractogram_id}", tags=["Tractograms"])
def update_tractogram(body: TractogramPatch, ctx: TractogramEdit) -> TractogramOut:
    values = bodies.sent(body, required=("name", "color"))
    row = ctx.lock()
    if fields := sorted(name for name, value in values.items() if getattr(row, name) != value):
        for name in fields:
            setattr(row, name, values[name])
        ctx.audit("tractogram.updated", "tractogram", row.id, {"fields": fields})
        ctx.touch()
    return tracts.present([row], Placement(ctx.db, ctx.case))[0]


@router.delete("/tractograms/{tractogram_id}", status_code=204, tags=["Tractograms"])
def delete_tractogram(ctx: TractogramEdit) -> None:
    row = ctx.lock()
    ctx.db.delete(row)
    ctx.db.flush()
    ctx.vault.remove(ctx.db, [row.blob_id])
    removal.picture(ctx.db, ctx.vault, ctx.case)
    ctx.audit("tractogram.deleted", "tractogram", row.id)
    ctx.touch()
