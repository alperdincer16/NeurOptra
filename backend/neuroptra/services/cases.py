"""Cases: finding, presenting, creating, duplicating and destroying them."""

from __future__ import annotations

import logging
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import datetime, timedelta
from typing import Any, Literal

from sqlalchemy import ColumnElement, Select, Text, and_, cast, delete, func, or_, select, update

from neuroptra import clock
from neuroptra.access import permission_of, visible_cases
from neuroptra.db import Base, Session, lock_row, new_id
from neuroptra.errors import conflict, invalid
from neuroptra.models import (
    Blob,
    Case,
    CaseKey,
    CaseUserState,
    Comment,
    Institution,
    Job,
    Mesh,
    Plan,
    Segmentation,
    Series,
    Tractogram,
    User,
)
from neuroptra.runtime import Runtime
from neuroptra.schemas.cases import CaseCounts, CaseFacets, CaseIn, CaseOut, Facet
from neuroptra.schemas.common import PersonRef
from neuroptra.storage.vault import case_prefix, new_case_key

log = logging.getLogger(__name__)

ACTIVE_JOBS = ("queued", "running")
_FILLING = ("ingest", "sample")  # jobs that bring the first content into a case


# ----------------------------------------------------------------------------------- queries


@dataclass(frozen=True, slots=True)
class CaseFilter:
    q: str = ""
    status: Literal["active", "archived", "all"] = "active"
    region: str | None = None
    pathology: str | None = None
    procedure: str | None = None
    modality: str | None = None
    shared: Literal["all", "mine", "shared"] = "all"
    sort: Literal["updated", "created", "name", "opened"] = "updated"
    limit: int = 50
    offset: int = 0


def _contains(column: Any, word: str) -> ColumnElement[bool]:
    pattern = word.lower().replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
    return func.lower(column).like(f"%{pattern}%", escape="\\")


def _filtered(user: User, wanted: CaseFilter) -> Select[Any]:
    query = visible_cases(user)
    if wanted.status != "all":
        query = query.where(Case.status == wanted.status)
    if wanted.shared == "mine":
        query = query.where(Case.owner_id == user.id)
    elif wanted.shared == "shared":
        query = query.where(Case.owner_id != user.id)
    for column, value in (
        (Case.region, wanted.region),
        (Case.pathology, wanted.pathology),
        (Case.procedure, wanted.procedure),
    ):
        if value:
            query = query.where(column == value)
    if wanted.modality:
        query = query.where(
            select(Series.id).where(Series.case_id == Case.id, Series.modality == wanted.modality).exists()
        )
    texts = (
        Case.name,
        Case.case_identifier,
        Case.pathology,
        Case.procedure,
        Case.notes,
        cast(Case.tags, Text),
    )
    for word in wanted.q.split()[:10]:
        query = query.where(or_(*(_contains(column, word) for column in texts)))
    return query


def search(db: Session, user: User, wanted: CaseFilter) -> tuple[list[CaseOut], int]:
    query = _filtered(user, wanted)
    total = db.scalar(select(func.count()).select_from(query.with_only_columns(Case.id).subquery())) or 0
    if wanted.sort == "opened":
        state = and_(CaseUserState.case_id == Case.id, CaseUserState.user_id == user.id)
        query = query.outerjoin(CaseUserState, state).order_by(
            CaseUserState.last_opened_at.is_(None), CaseUserState.last_opened_at.desc()
        )
    elif wanted.sort == "name":
        query = query.order_by(func.lower(Case.name))
    else:
        query = query.order_by((Case.created_at if wanted.sort == "created" else Case.updated_at).desc())
    rows = db.execute(query.order_by(Case.id).limit(wanted.limit).offset(wanted.offset)).all()
    return present(db, user, [(row[0], row[1]) for row in rows]), total


def facets(db: Session, user: User, status: Literal["active", "archived", "all"] = "active") -> CaseFacets:
    """The values that occur in the cases a person sees, for the filters of the list."""
    visible = _filtered(user, CaseFilter(status=status)).with_only_columns(Case.id).subquery()
    ids = select(visible.c.id)

    def count(column: Any) -> list[Facet]:
        query = (
            select(column, func.count())
            .where(Case.id.in_(ids), column.is_not(None), column != "")
            .group_by(column)
            .order_by(func.count().desc(), column)
            .limit(200)
        )
        return [Facet(value=row[0], count=row[1]) for row in db.execute(query)]

    modalities = (
        select(Series.modality, func.count(func.distinct(Series.case_id)))
        .where(Series.case_id.in_(ids))
        .group_by(Series.modality)
        .order_by(func.count(func.distinct(Series.case_id)).desc(), Series.modality)
    )
    return CaseFacets(
        regions=count(Case.region),
        pathologies=count(Case.pathology),
        procedures=count(Case.procedure),
        modalities=[Facet(value=row[0], count=row[1]) for row in db.execute(modalities)],
    )


# ---------------------------------------------------------------------------------- response


def _count_by_case(db: Session, model: Any, ids: Sequence[str], *conditions: Any) -> dict[str, int]:
    query = select(model.case_id, func.count()).where(model.case_id.in_(ids), *conditions)
    return {row[0]: row[1] for row in db.execute(query.group_by(model.case_id))}


def storage_by_case(db: Session, ids: Any) -> dict[str, int]:
    query = select(Blob.case_id, func.sum(Blob.stored_size)).where(Blob.case_id.in_(ids))
    return {row[0]: int(row[1]) for row in db.execute(query.group_by(Blob.case_id))}


def _failed_last(db: Session, ids: Sequence[str]) -> set[str]:
    """Of cases without content: those whose last attempt to get some has failed."""
    if not ids:
        return set()
    query = select(Job.case_id, Job.status).where(Job.case_id.in_(ids), Job.kind.in_(_FILLING))
    last = {row[0]: row[1] for row in db.execute(query.order_by(Job.created_at))}
    return {case_id for case_id, status in last.items() if status == "failed"}


def present(db: Session, user: User, rows: Sequence[tuple[Case, str | None]]) -> list[CaseOut]:
    """Cases as the given person sees them. ``rows`` pairs each with the permission of a share."""
    if not rows:
        return []
    ids = [case.id for case, _ in rows]
    series = _count_by_case(db, Series, ids)
    segmentations = _count_by_case(db, Segmentation, ids)
    meshes = _count_by_case(db, Mesh, ids, Mesh.deleted_at.is_(None), Mesh.plan_id.is_(None))
    plans = _count_by_case(db, Plan, ids)
    comments = _count_by_case(db, Comment, ids)
    tractograms = _count_by_case(db, Tractogram, ids)
    storage = storage_by_case(db, ids)
    modalities: dict[str, list[str]] = {}
    kinds = select(Series.case_id, Series.modality).where(Series.case_id.in_(ids)).distinct()
    for case_id, modality in db.execute(kinds.order_by(Series.modality)):
        modalities.setdefault(case_id, []).append(modality)
    working = set(db.scalars(select(Job.case_id).where(Job.case_id.in_(ids), Job.status.in_(ACTIVE_JOBS))))
    filled = series.keys() | segmentations.keys() | meshes.keys() | tractograms.keys()
    failed = _failed_last(db, [case_id for case_id in ids if case_id not in filled])
    states = select(CaseUserState.case_id, CaseUserState.last_opened_at).where(
        CaseUserState.case_id.in_(ids), CaseUserState.user_id == user.id
    )
    opened: dict[str, datetime | None] = {row[0]: row[1] for row in db.execute(states)}

    def processing(case_id: str) -> str:
        if case_id in working:
            return "processing"
        if case_id in filled:
            return "ready"
        return "error" if case_id in failed else "empty"

    return [
        CaseOut(
            id=case.id,
            case_identifier=case.case_identifier,
            name=case.name,
            contains_phi=case.contains_phi,
            pathology=case.pathology,
            region=case.region,  # type: ignore[arg-type]
            procedure=case.procedure,
            notes=case.notes,
            tags=case.tags,
            status=case.status,  # type: ignore[arg-type]
            processing_status=processing(case.id),  # type: ignore[arg-type]
            modalities=modalities.get(case.id, []),
            reference_series_id=case.reference_series_id,
            is_sample=case.is_sample,
            owner=PersonRef(id=case.owner.id, full_name=case.owner.full_name),
            permission=permission_of(user, case, shared),
            has_thumbnail=bool(case.thumbnail_blob_id or case.reference_series_id),
            counts=CaseCounts(
                series=series.get(case.id, 0),
                segmentations=segmentations.get(case.id, 0),
                meshes=meshes.get(case.id, 0),
                plans=plans.get(case.id, 0),
                comments=comments.get(case.id, 0),
            ),
            storage_bytes=storage.get(case.id, 0),
            created_at=case.created_at,
            updated_at=case.updated_at,
            last_opened_at=opened.get(case.id),
        )
        for case, shared in rows
    ]


# ----------------------------------------------------------------------------------- changes


def create(db: Session, rt: Runtime, owner: User, values: CaseIn, *, is_sample: bool = False) -> Case:
    """A new case with its own encryption key."""
    now = clock.utcnow()
    case = Case(
        id=new_id(),
        owner_id=owner.id,
        owner=owner,
        is_sample=is_sample,
        created_at=now,
        updated_at=now,
        **cleaned(values.model_dump()),
    )
    db.add(case)
    db.flush()
    db.add(new_case_key(rt.store, rt.master_keys, case.id)[0])
    db.flush()
    return case


def cleaned(values: dict[str, Any]) -> dict[str, Any]:
    """Empty optional texts mean "not set", and tags appear once."""
    for name in ("pathology", "procedure", "notes"):
        if name in values:
            values[name] = values[name] or None
    if values.get("tags") is not None:
        seen: dict[str, str] = {}
        for tag in values["tags"]:
            seen.setdefault(tag.lower(), tag)
        values["tags"] = list(seen.values())
    return values


def refuse_unfinished_jobs(db: Session, case_id: str) -> None:
    """Before a locked case is archived. What a job is still working on would arrive in it later, and in
    an archived case nobody could cancel it. A job that was asked to stop adds nothing any more."""
    query = select(Job.id).where(Job.case_id == case_id, Job.status.in_(ACTIVE_JOBS))
    if db.scalar(query.where(Job.cancel_requested.is_(False)).limit(1)) is not None:
        raise conflict(
            "jobs_running",
            "Something is still being imported or calculated in this case. Wait until it has finished, or "
            "cancel it, and then archive the case.",
        )


def used_bytes(db: Session, owner_id: str) -> int:
    """What the files of all cases of a person occupy, including unfinished uploads."""
    owned = select(Case.id).where(Case.owner_id == owner_id)
    return int(db.scalar(select(func.sum(Blob.stored_size)).where(Blob.case_id.in_(owned))) or 0)


# ---------------------------------------------------------------------------------- deletion


def destroy(
    rt: Runtime,
    case_id: str,
    *,
    user: User | None,
    ip: str | None,
    reason: str,
    only_expired: bool = False,
) -> bool:
    """Deletes a case for good.

    First its key, which makes every file unreadable at once, together with the mark that hides
    the case. Then the files, then the rows. ``finish_deletions`` completes what an interruption
    left undone.
    """
    with rt.db.write() as db:
        case = lock_row(db, Case, case_id)
        if case is None or case.deleted_at is not None:
            return False
        if only_expired and not _is_expired(case):
            return False  # its owner moved it back to active after the list was made
        db.execute(delete(CaseKey).where(CaseKey.case_id == case_id))
        case.deleted_at = clock.utcnow()
        db.execute(
            update(Job)
            .where(Job.case_id == case_id, Job.status.in_(ACTIVE_JOBS))
            .values(cancel_requested=True)
            .execution_options(synchronize_session=False)
        )
        rt.audit(
            db,
            "case.deleted",
            user=user,
            case=case,
            resource_type="case",
            resource_id=case_id,
            ip=ip,
            detail={"reason": reason},
        )
    try:
        _finish_deletion(rt, case_id)
    except Exception:
        log.exception("The files of deleted case %s will be removed by the next cleanup", case_id)
    return True


def _finish_deletion(rt: Runtime, case_id: str) -> None:
    rt.store.delete_prefix(case_prefix(case_id))
    with rt.db.write() as db:
        # What refers to something goes before it. A cascade from the case takes its own order, and
        # PostgreSQL stops it when a file is removed while a frame or a model still refers to it.
        for table in reversed(Base.metadata.sorted_tables):
            for key in table.foreign_keys:
                if key.references(Case.__table__):
                    db.execute(delete(table).where(key.parent == case_id))
        db.execute(delete(Case).where(Case.id == case_id).execution_options(synchronize_session=False))


def finish_deletions(rt: Runtime) -> int:
    """Removes files and rows of cases whose deletion was interrupted."""
    with rt.db.read() as db:
        ids = db.scalars(select(Case.id).where(Case.deleted_at.is_not(None))).all()
    for case_id in ids:
        _finish_deletion(rt, case_id)
    return len(ids)


# --------------------------------------------------------------------------------- retention


def _is_expired(case: Case) -> bool:
    institution = case.owner.institution
    days = institution.archived_retention_days if institution else None
    if case.status != "archived" or case.archived_at is None or days is None:
        return False
    return case.archived_at <= clock.utcnow() - timedelta(days=days)


def expired(db: Session) -> list[tuple[Case, int]]:
    """Archived cases past the retention period of their owner's institution."""
    query = (
        select(Case, Institution.archived_retention_days)
        .join(User, User.id == Case.owner_id)
        .join(Institution, Institution.id == User.institution_id)
        .where(
            Case.deleted_at.is_(None),
            Case.status == "archived",
            Case.archived_at.is_not(None),
            Institution.archived_retention_days.is_not(None),
        )
        .order_by(Case.archived_at)
    )
    return [(row[0], row[1]) for row in db.execute(query) if _is_expired(row[0])]


def confirm_identifier(case: Case, given: str | None) -> None:
    """Deleting cannot be undone, so the request has to name the case."""
    if given is None or given.strip() != case.case_identifier:
        raise invalid(
            "To delete the case for good, repeat its case identifier exactly.",
            field="confirm",
            code="confirmation_required",
        )
