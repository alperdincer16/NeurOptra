"""Surgical plans: validation, revisions, branches (docs/API.md section 11).

The document of a plan belongs to the workstation. The server checks what the workstation relies
on and every reference to geometry, and keeps each saved state as a revision.
"""

from __future__ import annotations

import json
import sys
import zlib
from collections.abc import Callable, Iterable, Mapping
from datetime import datetime, timedelta
from typing import Any, cast

from sqlalchemy import delete, func, or_, select, update

from neuroptra import clock
from neuroptra.db import Session, lock_row, new_id
from neuroptra.errors import ApiError, invalid, not_found
from neuroptra.models import (
    Mesh,
    MeshVersion,
    Plan,
    PlanGeometry,
    PlanVersion,
    User,
)
from neuroptra.schemas.common import PersonRef
from neuroptra.schemas.plans import PlanOut
from neuroptra.storage.vault import CaseVault

MAX_BYTES = 10 * 1024 * 1024
_IN_LIST = 500

Data = dict[str, Any]
Check = Callable[[Any], bool]


# ------------------------------------------------------------------ what the workstation relies on


def _is(kind: type) -> Check:
    return lambda value: isinstance(value, kind)


def _number(value: Any) -> bool:
    """A finite one. From JSON, Python also reads NaN, Infinity and integers beyond any float."""
    known = isinstance(value, int | float) and not isinstance(value, bool)
    return known and abs(value) <= sys.float_info.max


def _moment(value: Any) -> bool:
    try:
        datetime.fromisoformat(value)
    except (TypeError, ValueError):
        return False
    return True


def _list(check: Check, least: int = 0, most: int = sys.maxsize) -> Check:
    return lambda value: isinstance(value, list) and least <= len(value) <= most and all(map(check, value))


def _with(**needed: Check) -> Check:
    """An object that has these. What else it has does not matter."""
    return lambda value: isinstance(value, dict) and all(needed[key](value.get(key)) for key in needed)


def _or_none(*checks: Check) -> Check:
    return lambda value: value is None or any(check(value) for check in checks)


_text = _is(str)
_label = _or_none(_text)
_point = _list(_number, 3, 3)
# A pane without a size has a camera that is not finite. JSON writes null there, which does no harm
_vector = _list(_or_none(_number), 3, 3)
_camera = _or_none(_with(position=_vector, target=_vector, up=_vector))
_screw = _with(kind=lambda value: value == "screw", diameter_mm=_number, length_mm=_number)
_electrode = _with(
    kind=lambda value: value == "electrode",
    diameter_mm=_number,
    contacts=_number,
    contact_length_mm=_number,
    contact_spacing_mm=_number,
)

# The workstation reads these without looking whether they are there. It stops at a plan without one of
# them, and as it opens the last plan of a case by itself, nobody could open the case any more.
ENTRIES: dict[str, dict[str, Check]] = {
    "objects": {
        "mesh_id": _text,
        "version_id": _text,
        "visible": _is(bool),
        "opacity": lambda value: _number(value) and 0 <= value <= 1,
        "color": _text,
        "transform": _list(_number, 16, 16),
    },
    "operations": {
        "label": _label,
        "params": _with(),
        "changes": _list(_with(before_version_id=_or_none(_text), after_version_id=_or_none(_text))),
        "metrics": _list(_with(label=_label)),
    },
    "measurements": {
        "label": _label,
        "points": _list(_point),
        "value": _number,
        "mesh_version_ids": _list(_text),
        "created_at": _moment,
    },
    "annotations": {"text": _text, "point": _point},
    "trajectories": {
        "name": _text,
        "color": _text,
        "points": _list(_point, 2),
        "corridor": _with(),
        "implant": _or_none(_screw, _electrode),
    },
    "clips": {"name": _label, "normal": _vector, "scope": _or_none(_list(_text))},
}
STAGE_LISTS = tuple(ENTRIES)
_STAGE: dict[str, Check] = {
    "id": lambda value: isinstance(value, str) and 0 < len(value) <= 100,
    "name": _label,
    "camera": _camera,
    **{name: _list(_with()) for name in STAGE_LISTS},
}
_PLAN: dict[str, Check] = {
    "stages": _list(_with()),
    "viewpoints": _list(_with()),
    "critical_mesh_ids": _list(_text),
    "acpc": _or_none(_with(ac=_point, pc=_point, midline=_point)),
}
_VIEWPOINT: dict[str, Check] = {"name": _label, "camera": _camera}


def _require(part: Data, needed: Mapping[str, Check], where: str) -> None:
    for name, check in needed.items():
        if not check(part.get(name)):
            raise invalid(f"{where} needs a valid '{name}'.")


def check_document(data: Data) -> None:
    """Refuses a plan that the workstation could not open. Everything else in it is stored as it is.

    For what comes in. A plan that is stored already is given out and copied as it is.
    """
    if data.get("schema") != 1:
        raise invalid("This plan was made with another version of NeurOptra (schema 1 is expected).")
    _require(data, _PLAN, "The plan")
    for number, stage in enumerate(data["stages"], 1):
        _require(stage, _STAGE, f"Stage {number} of the plan")
        for name, needed in ENTRIES.items():
            for position, entry in enumerate(stage[name], 1):
                _require(entry, needed, f"Entry {position} of '{name}' in stage {number} of the plan")
    for position, viewpoint in enumerate(data["viewpoints"], 1):
        _require(viewpoint, _VIEWPOINT, f"Entry {position} of 'viewpoints' in the plan")
    if len({stage["id"] for stage in data["stages"]}) != len(data["stages"]):
        raise invalid("Two stages of the plan have the same id.")


# ------------------------------------------------------------------------------- the document


def _objects(value: Any) -> list[Data]:
    """The entries of an optional list, ignoring anything that is not an object."""
    return [item for item in value if isinstance(item, dict)] if isinstance(value, list) else []


def stages_of(data: Data) -> list[Data]:
    return _objects(data.get("stages"))


def _holds_position(data: Data) -> bool:
    """Whether anything in the plan lies somewhere in the images. In one that was only begun, nothing does."""
    placed = any(stage.get(name) for stage in stages_of(data) for name in STAGE_LISTS)
    return placed or bool(data.get("viewpoints") or data.get("acpc"))


def hold_positions(db: Session, case_id: str) -> bool:
    """Whether that is so for a plan of the case, or for an earlier revision of one, which can be restored."""
    of = PlanVersion
    query = select(of.plan_id, of.revision).join(Plan, Plan.id == of.plan_id).where(Plan.case_id == case_id)
    for plan_id, revision_ in db.execute(query.order_by(of.revision.desc())).all():
        # One at a time, as each can be large
        document = select(of.data).where(of.plan_id == plan_id, of.revision == revision_)
        try:
            if _holds_position(unpack(db.scalars(document).one())):
                return True
        except (zlib.error, ValueError):  # nobody can tell what a damaged document holds
            return True
    return False


def version_references(data: Data) -> set[str]:
    """Every mesh version the plan refers to, including the steps of its operations."""
    found: set[Any] = set()
    for stage in stages_of(data):
        for item in _objects(stage.get("objects")):
            found.add(item.get("version_id"))
            if isinstance(flap := item.get("flap"), dict):
                found.add(flap.get("rest_version_id"))
        for operation in _objects(stage.get("operations")):
            for change in _objects(operation.get("changes")):
                found.update((change.get("before_version_id"), change.get("after_version_id")))
            # A version that was chosen by hand before the operation; repeating the operation needs it. What
            # was there before tells what the step has had of a tumor
            for state in _objects(operation.get("hand")):
                found.update((state.get("version_id"), state.get("before_version_id")))
        for mark in _objects(stage.get("adjusted")):
            found.add(mark.get("before_version_id"))
        for measurement in _objects(stage.get("measurements")):
            if isinstance(ids := measurement.get("mesh_version_ids"), list):
                found.update(item for item in ids if isinstance(item, str))
    return {item for item in found if isinstance(item, str) and item}


def pack(data: Data) -> bytes:
    """The document as it is stored, compressed."""
    try:
        raw = json.dumps(data, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode()
    except ValueError as exc:
        raise invalid("The plan contains values that are not valid JSON.") from exc
    if len(raw) > MAX_BYTES:
        raise ApiError(
            413,
            "plan_too_large",
            f"The plan is larger than the {MAX_BYTES // 1024 // 1024} MB that can be stored. "
            "Remove stages you no longer need, or continue in a new plan.",
        )
    return zlib.compress(raw, 6)


def unpack(stored: bytes) -> Data:
    data: Data = json.loads(zlib.decompress(stored))
    return data


def remap(value: Any, ids: Mapping[str, str]) -> Any:
    """Replaces ids wherever they occur. They are random, so a string only matches on purpose."""
    if isinstance(value, str):
        return ids.get(value, value)
    if isinstance(value, list):
        return [remap(item, ids) for item in value]
    if isinstance(value, dict):
        return {key: remap(item, ids) for key, item in value.items()}
    return value


def _chunks(ids: Iterable[str]) -> Iterable[list[str]]:
    items = sorted(ids)
    for start in range(0, len(items), _IN_LIST):
        yield items[start : start + _IN_LIST]


def check_references(db: Session, case_id: str, data: Data) -> set[str]:
    """All referenced versions, after making sure that each belongs to the case."""
    wanted = version_references(data)
    known: set[str] = set()
    for part in _chunks(wanted):
        query = select(MeshVersion.id).where(MeshVersion.id.in_(part), MeshVersion.case_id == case_id)
        known.update(db.scalars(query))
    if missing := sorted(wanted - known):
        raise ApiError(
            422,
            "unknown_mesh_version",
            f"The plan refers to {len(missing)} surface{'s' if len(missing) > 1 else ''} that "
            f"{'do' if len(missing) > 1 else 'does'} not exist in this case. Reload the case and try again.",
            missing=missing[:50],
        )
    return wanted


# --------------------------------------------------------------------------------- revisions


def _write_revision(db: Session, plan: Plan, packed: bytes, stage_count: int, author: str) -> None:
    db.add(
        PlanVersion(
            plan_id=plan.id,
            revision=plan.revision,
            stage_count=stage_count,
            data=packed,
            created_by=author,
            created_at=plan.updated_at,
        )
    )


def _remember_geometry(db: Session, plan_id: str, versions: Iterable[str]) -> None:
    known = set(db.scalars(select(PlanGeometry.mesh_version_id).where(PlanGeometry.plan_id == plan_id)))
    db.add_all(PlanGeometry(plan_id=plan_id, mesh_version_id=item) for item in sorted(set(versions) - known))


def _insert(
    db: Session,
    *,
    case_id: str,
    name: str,
    description: str | None,
    approach: str | None,
    author: User,
    parent_plan_id: str | None = None,
    parent_stage_id: str | None = None,
) -> Plan:
    now = clock.utcnow()
    plan = Plan(
        id=new_id(),
        case_id=case_id,
        name=name,
        description=description,
        approach=approach,
        parent_plan_id=parent_plan_id,
        parent_stage_id=parent_stage_id,
        revision=1,
        stage_count=0,
        created_by=author.id,
        author=author,
        created_at=now,
        updated_at=now,
    )
    db.add(plan)
    db.flush()
    return plan


def _first_revision(db: Session, plan: Plan, data: Data, author: User) -> None:
    packed = pack(data)
    versions = check_references(db, plan.case_id, data)
    plan.stage_count = len(data["stages"])
    _write_revision(db, plan, packed, plan.stage_count, author.id)
    _remember_geometry(db, plan.id, versions)
    db.flush()


def create(
    db: Session,
    *,
    case_id: str,
    name: str,
    description: str | None,
    approach: str | None,
    data: Data,
    author: User,
) -> Plan:
    check_document(data)
    plan = _insert(db, case_id=case_id, name=name, description=description, approach=approach, author=author)
    _first_revision(db, plan, data, author)
    return plan


def revise(db: Session, plan: Plan, data: Data | None, author: User) -> None:
    """Adds a revision to a locked plan. Without data the document stays as it is."""
    if data is None:
        packed, stage_count = current(db, plan).data, plan.stage_count
    else:
        check_document(data)
        packed, stage_count = pack(data), len(data["stages"])
        _remember_geometry(db, plan.id, check_references(db, plan.case_id, data))
    plan.revision += 1
    plan.stage_count = stage_count
    plan.updated_at = clock.utcnow()
    _write_revision(db, plan, packed, stage_count, author.id)
    db.flush()


def current(db: Session, plan: Plan) -> PlanVersion:
    version = db.get(PlanVersion, (plan.id, plan.revision))
    assert version is not None  # written in the same transaction as the revision number
    return version


def revision(db: Session, plan: Plan, number: int) -> PlanVersion:
    version = db.get(PlanVersion, (plan.id, number))
    if version is None:
        raise not_found("revision")
    return version


def prefer(db: Session, plan: Plan, preferred: bool) -> None:
    """At most one plan of a case is the preferred one; an index makes sure of it."""
    if preferred:
        others = (Plan.case_id == plan.case_id, Plan.id != plan.id, Plan.is_preferred.is_(True))
        db.execute(update(Plan).where(*others).values(is_preferred=False))
        db.flush()
    plan.is_preferred = preferred


def present(plan: Plan, data: Data | None = None) -> PlanOut:
    return PlanOut(
        id=plan.id,
        case_id=plan.case_id,
        name=plan.name,
        description=plan.description,
        approach=plan.approach,
        parent_plan_id=plan.parent_plan_id,
        parent_stage_id=plan.parent_stage_id,
        revision=plan.revision,
        stage_count=plan.stage_count,
        is_preferred=plan.is_preferred,
        created_by=PersonRef(id=plan.author.id, full_name=plan.author.full_name),
        created_at=plan.created_at,
        updated_at=plan.updated_at,
        data=data,
    )


# ------------------------------------------------------------------------ branches and copies


def up_to_stage(data: Data, stage_id: str) -> Data:
    """The plan until and including a stage."""
    stages = stages_of(data)
    position = next((index for index, stage in enumerate(stages) if stage.get("id") == stage_id), None)
    if position is None:
        raise ApiError(422, "unknown_stage", "The plan has no such stage. Reload it and try again.")
    kept = stages[: position + 1]
    active = data.get("active_stage_id")
    if active not in {stage.get("id") for stage in kept}:
        active = stage_id
    return {**data, "stages": kept, "active_stage_id": active}


def copy_objects(db: Session, source_plan_id: str, plan: Plan, data: Data) -> Data:
    """Gives a copied plan its own simulated objects, so that either plan can be deleted alone.

    Returns the document with the new ids. Geometry is immutable, so the copies share the
    encrypted files of the originals.
    """
    meshes = db.scalars(select(Mesh).where(Mesh.plan_id == source_plan_id)).all()
    of_these = MeshVersion.mesh_id.in_([mesh.id for mesh in meshes])
    versions = db.scalars(select(MeshVersion).where(of_these).order_by(MeshVersion.number)).all()
    used = version_references(data)
    in_use = {version.mesh_id for version in versions if version.id in used}
    kept = [mesh for mesh in meshes if mesh.id in in_use]
    fixed = {mesh.original_version_id for mesh in kept} | {mesh.current_version_id for mesh in kept}
    copied = [item for item in versions if item.mesh_id in in_use and (item.id in used or item.id in fixed)]
    ids = {item.id: new_id() for item in (*kept, *copied)}

    before = {mesh.id: mesh.parent_mesh_id for mesh in meshes}

    def origin(mesh_id: str) -> str | None:
        """What an object was cut from. One that the copy does not have goes with the other plan."""
        parent = before[mesh_id]
        while parent in before and parent not in ids:
            parent = before[parent]
        return ids.get(parent or "", parent)

    parents = {ids[mesh.id]: origin(mesh.id) for mesh in kept}
    new_meshes = [
        clone(
            mesh,
            id=ids[mesh.id],
            plan_id=plan.id,
            parent_mesh_id=None,
            original_version_id=ids[mesh.original_version_id],
            current_version_id=ids[mesh.current_version_id],
        )
        for mesh in kept
    ]
    db.add_all(new_meshes)
    db.flush()
    for mesh in new_meshes:  # only now that all of them exist
        mesh.parent_mesh_id = parents[mesh.id]
    for version in copied:
        db.add(
            clone(
                version,
                id=ids[version.id],
                mesh_id=ids[version.mesh_id],
                plan_id=plan.id,
                # Versions the copy does not need are left out, and with them their descent
                parent_version_id=ids.get(version.parent_version_id or ""),
            )
        )
        db.flush()  # a version can be the parent of the next one
    return cast(Data, remap(data, ids))


def clone(row: Any, **changes: Any) -> Any:
    """A new, unsaved row with the same column values."""
    values = {attribute.key: getattr(row, attribute.key) for attribute in type(row).__mapper__.column_attrs}
    return type(row)(**(values | changes))


def copy(
    db: Session,
    source: Plan,
    *,
    name: str,
    author: User,
    branch: bool,
    from_stage_id: str | None = None,
) -> Plan:
    data = unpack(current(db, source).data)
    if from_stage_id is not None:
        data = up_to_stage(data, from_stage_id)
    plan = _insert(
        db,
        case_id=source.case_id,
        name=name,
        description=source.description,
        approach=source.approach,
        author=author,
        parent_plan_id=source.id if branch else None,
        parent_stage_id=from_stage_id if branch else None,
    )
    _first_revision(db, plan, copy_objects(db, source.id, plan, data), author)
    return plan


# --------------------------------------------------------------------------------- deletion


def remove(db: Session, vault: CaseVault, plan: Plan) -> None:
    """Deletes a locked plan with the simulated geometry nobody else uses."""
    elsewhere = _used_elsewhere(db, plan)
    unused_versions: list[str] = []
    unused_meshes: list[Mesh] = []
    for mesh in db.scalars(select(Mesh).where(Mesh.plan_id == plan.id)).all():
        ids = db.scalars(select(MeshVersion.id).where(MeshVersion.mesh_id == mesh.id)).all()
        heir = next((elsewhere[item] for item in ids if item in elsewhere), None)
        if heir is None:
            unused_versions.extend(ids)
            unused_meshes.append(mesh)
        else:
            mesh.plan_id = heir
            db.execute(update(MeshVersion).where(MeshVersion.id.in_(ids)).values(plan_id=heir))
    # What is left are this plan's steps on meshes of the case
    steps = select(MeshVersion).where(MeshVersion.plan_id == plan.id, MeshVersion.kind == "simulated")
    for version in db.scalars(steps.where(MeshVersion.id.not_in(unused_versions))).all():
        if version.id in elsewhere:
            version.plan_id = elsewhere[version.id]
        else:
            unused_versions.append(version.id)
    remove_versions(db, vault, unused_versions)
    for mesh in unused_meshes:
        db.delete(mesh)
    db.flush()
    db.delete(plan)
    db.flush()


def _used_elsewhere(db: Session, plan: Plan) -> dict[str, str]:
    """Versions of this plan's making that other plans refer to, with one of those plans."""
    owned = select(MeshVersion.id).where(MeshVersion.case_id == plan.case_id, MeshVersion.plan_id == plan.id)
    query = select(PlanGeometry.mesh_version_id, PlanGeometry.plan_id).where(
        PlanGeometry.plan_id != plan.id, PlanGeometry.mesh_version_id.in_(owned)
    )
    return {row[0]: row[1] for row in db.execute(query.order_by(PlanGeometry.plan_id.desc()))}


def remove_versions(db: Session, vault: CaseVault, version_ids: Iterable[str]) -> None:
    """Deletes versions and those of their files that no other version shares."""
    files: set[str] = set()
    for part in _chunks(set(version_ids)):
        columns = select(MeshVersion.geometry_blob_id, MeshVersion.preview_blob_id)
        for geometry, preview in db.execute(columns.where(MeshVersion.id.in_(part))):
            files.update(item for item in (geometry, preview) if item)
        db.execute(delete(MeshVersion).where(MeshVersion.id.in_(part)))
    vault.remove(db, unused_files(db, files))


def unused_files(db: Session, blob_ids: set[str]) -> set[str]:
    """Copied plans share geometry files; only those without any version left may go."""
    used: set[str] = set()
    for part in _chunks(blob_ids):
        query = select(MeshVersion.geometry_blob_id, MeshVersion.preview_blob_id).where(
            or_(MeshVersion.geometry_blob_id.in_(part), MeshVersion.preview_blob_id.in_(part))
        )
        for geometry, preview in db.execute(query):
            used.update(item for item in (geometry, preview) if item)
    return blob_ids - used


# ---------------------------------------------------------------------------------- history


def thin_history(db: Session) -> int:
    """Drops intermediate revisions, which the automatic saving of the workstation creates by
    the hundred. Kept are the first and the current one, everything of the last 24 hours, the
    last one of each hour for 30 days, and after that the last one of each day.
    """
    now = clock.utcnow()
    # A plan nobody changed for longer has been through both steps already
    crowded = (
        select(PlanVersion.plan_id)
        .join(Plan, Plan.id == PlanVersion.plan_id)
        .where(Plan.updated_at > now - timedelta(days=32), PlanVersion.created_at < now - timedelta(days=1))
        .group_by(PlanVersion.plan_id)
        .having(func.count() > 2)
    )
    dropped = 0
    for plan_id in db.scalars(crowded).all():
        plan = lock_row(db, Plan, plan_id)
        if plan is None:
            continue
        columns = select(PlanVersion.revision, PlanVersion.created_at).where(PlanVersion.plan_id == plan_id)
        last_of_period: dict[str, int] = {}
        old: set[int] = set()
        for number, created_at in db.execute(columns.order_by(PlanVersion.revision)):
            age = now - created_at
            if number in (1, plan.revision) or age < timedelta(days=1):
                continue
            old.add(number)
            period = "%Y-%m-%d %H" if age < timedelta(days=30) else "%Y-%m-%d"
            last_of_period[created_at.strftime(period)] = number
        surplus = sorted(old - set(last_of_period.values()))
        for start in range(0, len(surplus), _IN_LIST):
            part = surplus[start : start + _IN_LIST]
            db.execute(
                delete(PlanVersion).where(PlanVersion.plan_id == plan_id, PlanVersion.revision.in_(part))
            )
        dropped += len(surplus)
    return dropped
