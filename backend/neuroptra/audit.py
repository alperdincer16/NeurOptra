"""Append-only audit trail with one hash chain per institution.

Every entry carries an HMAC over its content and the hash of the entry before it, so changed,
removed or inserted entries break the chain. The end of each chain is sealed separately,
which also reveals entries cut off at the end. Entries hold identifiers and counts, never
patient names, file names or file contents.

:func:`record` only collects entries. They are written as the last statements before COMMIT,
in the same transaction as the change they describe: no change without its entry, no entry
without its change, and the chain stays locked for as short as possible.
"""

from __future__ import annotations

import json
import re
from collections.abc import Iterator
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from threading import Lock
from typing import Any

from sqlalchemy import insert, select

from neuroptra import clock
from neuroptra.db import Database, Session, insert_if_absent, new_id
from neuroptra.models import AuditChain, AuditEntry, Institution, User
from neuroptra.security.keys import SigningKeys

GENESIS = "0" * 64
PLATFORM = "platform"  # events that belong to no account, such as sign-ins of unknown addresses
_PENDING = "neuroptra.audit"
_ACTION = re.compile(r"[a-z_]+\.[a-z_]+")


_last = datetime.min.replace(tzinfo=UTC)
_last_lock = Lock()


def _distinct_time() -> datetime:
    """The current time, but never the same twice, because lists are read on from a point in time."""
    global _last
    with _last_lock:
        now = clock.utcnow()
        if now <= _last < now + timedelta(milliseconds=1):
            now = _last + timedelta(microseconds=1)
        _last = now
        return now


def chain_of(user: User | None) -> str:
    """Institutions have a chain of their own; so has every individual account."""
    if user is None:
        return PLATFORM
    return user.institution_id or f"user:{user.id}"


@dataclass(slots=True)
class _Pending:
    chain: str
    values: dict[str, Any]


def record(
    db: Session,
    keys: SigningKeys,
    action: str,
    *,
    chain: str,
    user_id: str | None = None,
    resource_type: str,
    resource_id: str | None = None,
    case_id: str | None = None,
    ip: str | None = None,
    detail: dict[str, Any] | None = None,
) -> None:
    """Adds an entry to the current transaction."""
    assert _ACTION.fullmatch(action), action
    pending: list[_Pending] = db.info.setdefault(_PENDING, [])
    if not pending:
        db.before_commit(lambda: _write(db, keys))
        db.after_rollback(pending.clear)
    pending.append(
        _Pending(
            chain,
            {
                "created_at": _distinct_time(),
                "user_id": user_id,
                "action": action,
                "resource_type": resource_type,
                "resource_id": resource_id,
                "case_id": case_id,
                "ip": ip,
                "detail": _canonical(detail or {}),
            },
        )
    )


def _canonical(value: Any) -> str:
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False, allow_nan=False)


def _entry_hash(keys: SigningKeys, key_id: str, chain: str, seq: int, previous: str, entry: Any) -> str:
    """``entry`` provides the columns as mapping (when writing) or as row (when verifying)."""
    get = entry.__getitem__ if isinstance(entry, dict) else lambda name: getattr(entry, name)
    created_at: datetime = get("created_at")
    content = _canonical(
        [
            chain,
            seq,
            get("id"),
            created_at.astimezone(UTC).isoformat(timespec="microseconds"),
            get("user_id"),
            get("action"),
            get("resource_type"),
            get("resource_id"),
            get("case_id"),
            get("ip"),
            get("detail"),
        ]
    )
    return keys.mac("audit-entry", f"{previous}\n{content}".encode(), key_id)


def _seal(keys: SigningKeys, key_id: str, chain: str, length: int, last_hash: str) -> str:
    return keys.mac("audit-chain", _canonical([chain, length, last_hash]).encode(), key_id)


def _lock_chain(db: Session, keys: SigningKeys, chain: str) -> AuditChain:
    """Creates the chain when needed and holds its row until the transaction ends."""
    query = (
        select(AuditChain)
        .where(AuditChain.chain == chain)
        .with_for_update()
        .execution_options(populate_existing=True)
    )
    head = db.scalars(query).first()
    if head is None:
        insert_if_absent(
            db,
            AuditChain,
            chain=chain,
            length=0,
            last_hash=GENESIS,
            key_id=keys.current_id,
            seal=_seal(keys, keys.current_id, chain, 0, GENESIS),
        )
        head = db.scalars(query).one()
    return head


def _write(db: Session, keys: SigningKeys) -> None:
    pending: list[_Pending] = db.info.get(_PENDING, [])
    db.flush()
    by_chain: dict[str, list[dict[str, Any]]] = {}
    for item in pending:
        by_chain.setdefault(item.chain, []).append(item.values)
    # A fixed order keeps two transactions from waiting for each other
    for chain in sorted(by_chain):
        head = _lock_chain(db, keys, chain)
        rows = []
        for values in by_chain[chain]:
            head.length += 1
            row = {"id": new_id(), **values}
            digest = _entry_hash(keys, keys.current_id, chain, head.length, head.last_hash, row)
            rows.append(
                row
                | {
                    "chain": chain,
                    "seq": head.length,
                    "key_id": keys.current_id,
                    "previous_hash": head.last_hash,
                    "hash": digest,
                }
            )
            head.last_hash = digest
        head.key_id = keys.current_id
        head.seal = _seal(keys, keys.current_id, chain, head.length, head.last_hash)
        db.execute(insert(AuditEntry), rows)
    pending.clear()


# ------------------------------------------------------------------------------ verification


@dataclass(frozen=True, slots=True)
class Verification:
    ok: bool
    checked: int
    first_broken_id: str | None
    problem: str | None = None


def verify(database: Database, keys: SigningKeys, chain: str) -> Verification:
    """Recomputes a whole chain. ``first_broken_id`` is the first entry that does not fit."""
    # Entries that are added while this runs must not look like a break
    with database.snapshot() as db:
        return _verify(db, keys, chain)


def _verify(db: Session, keys: SigningKeys, chain: str) -> Verification:
    head = db.get(AuditChain, chain)
    checked, previous, last_id = 0, GENESIS, None
    entries: Iterator[AuditEntry] = db.scalars(
        select(AuditEntry)
        .where(AuditEntry.chain == chain)
        .order_by(AuditEntry.seq)
        .execution_options(yield_per=1000)
    )
    for entry in entries:
        checked += 1
        last_id = entry.id
        if not keys.knows(entry.key_id):
            return Verification(False, checked, entry.id, "The entry was signed with an unknown key.")
        expected = _entry_hash(keys, entry.key_id, chain, checked, previous, entry)
        if entry.seq != checked or entry.previous_hash != previous or entry.hash != expected:
            return Verification(False, checked, entry.id, "This entry or the one before it was changed.")
        previous = entry.hash
    if head is None:
        intact = checked == 0
        return Verification(intact, checked, last_id if not intact else None, None if intact else "No seal.")
    sealed = keys.knows(head.key_id) and head.seal == _seal(
        keys, head.key_id, chain, head.length, head.last_hash
    )
    if not sealed or head.length != checked or head.last_hash != previous:
        return Verification(False, checked, last_id, "Entries at the end of the chain are missing.")
    return Verification(True, checked, None)


def all_chains(db: Session) -> list[tuple[str, str]]:
    """Every chain with a readable name, for the command line."""
    names = {row.id: row.name for row in db.scalars(select(Institution))}
    in_use = set(db.scalars(select(AuditChain.chain))) | set(db.scalars(select(AuditEntry.chain).distinct()))
    return [(chain, names.get(chain, chain)) for chain in sorted(in_use)]
