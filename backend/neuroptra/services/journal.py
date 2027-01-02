"""Reading the audit trail."""

from __future__ import annotations

import json
from collections.abc import Iterator, Sequence
from datetime import datetime
from typing import Any

from sqlalchemy import ColumnElement, func, select

from neuroptra.db import Database, Session
from neuroptra.errors import invalid
from neuroptra.models import AuditEntry, User
from neuroptra.schemas.accounts import AuditEntryOut
from neuroptra.schemas.common import Page, PersonWithEmail
from neuroptra.services.tables import csv_stream

COLUMNS = (
    "Time (UTC)",
    "Email",
    "Name",
    "Action",
    "Resource type",
    "Resource ID",
    "Case ID",
    "Address",
    "Details",
)


# Details that name a person by identifier
_PERSONS = ("user_id", "from_user_id", "to_user_id", "author_id")


def _people(db: Session, entries: Sequence[AuditEntry]) -> dict[str, User]:
    """Those who did something, and those to whom it was done."""
    ids = {entry.user_id for entry in entries if entry.user_id}
    ids |= {person for entry in entries for person in _mentioned(json.loads(entry.detail))}
    return {user.id: user for user in db.scalars(select(User).where(User.id.in_(ids)))} if ids else {}


def _mentioned(detail: dict[str, Any]) -> list[str]:
    return [detail[key] for key in _PERSONS if isinstance(detail.get(key), str)]


def _before(db: Session, value: str) -> ColumnElement[bool]:
    """Entries older than a point in time or than another entry."""
    if (entry := db.get(AuditEntry, value)) is not None:
        return AuditEntry.created_at < entry.created_at
    try:
        moment = datetime.fromisoformat(value.replace(" ", "+"))  # "+" may arrive decoded
    except ValueError:
        moment = None
    if moment is None or moment.tzinfo is None:
        raise invalid(
            "'before' must be a time with its time zone, such as 2026-01-31T12:00:00Z, or the id of an "
            "entry.",
            field="before",
        )
    return AuditEntry.created_at < moment


def page(
    db: Session,
    where: ColumnElement[bool],
    *,
    action: str | None = None,
    user_id: str | None = None,
    before: str | None = None,
    limit: int = 100,
) -> Page[AuditEntryOut]:
    """Newest first. An action without a dot, such as "case", stands for all of its kind."""
    conditions = [where]
    if action:
        exact = AuditEntry.action == action
        conditions.append(
            exact if "." in action else AuditEntry.action.startswith(f"{action}.", autoescape=True)
        )
    if user_id:
        conditions.append(AuditEntry.user_id == user_id)
    if before:
        conditions.append(_before(db, before))
    total = db.scalar(select(func.count()).select_from(AuditEntry).where(*conditions)) or 0
    query = select(AuditEntry).where(*conditions)
    order = (AuditEntry.created_at.desc(), AuditEntry.chain, AuditEntry.seq.desc())
    entries = db.scalars(query.order_by(*order).limit(limit)).all()
    people = _people(db, entries)
    return Page(items=[_present(entry, people) for entry in entries], total=total)


def _present(entry: AuditEntry, people: dict[str, User]) -> AuditEntryOut:
    user, detail = people.get(entry.user_id or ""), json.loads(entry.detail)
    person = PersonWithEmail(id=user.id, email=user.email, full_name=user.full_name) if user else None
    return AuditEntryOut(
        id=entry.id,
        created_at=entry.created_at,
        user=person,
        action=entry.action,
        resource_type=entry.resource_type,
        resource_id=entry.resource_id,
        case_id=entry.case_id,
        ip=entry.ip,
        detail=detail,
        people={key: people[key].full_name for key in _mentioned(detail) if key in people},
    )


def as_csv(database: Database, chain: str) -> Iterator[bytes]:
    """The whole chain, oldest first."""

    def rows() -> Iterator[tuple[Any, ...]]:
        position = 0
        while True:
            # In pieces, so that no transaction stays open while a slow client downloads
            with database.read() as db:
                query = select(AuditEntry).where(AuditEntry.chain == chain, AuditEntry.seq > position)
                entries = db.scalars(query.order_by(AuditEntry.seq).limit(1000)).all()
                people = _people(db, entries)
            if not entries:
                return
            for entry in entries:
                user = people.get(entry.user_id or "")
                yield (
                    entry.created_at,
                    user.email if user else entry.user_id,
                    user.full_name if user else None,
                    entry.action,
                    entry.resource_type,
                    entry.resource_id,
                    entry.case_id,
                    entry.ip,
                    entry.detail if entry.detail != "{}" else None,
                )
            position = entries[-1].seq

    return csv_stream(COLUMNS, rows())
