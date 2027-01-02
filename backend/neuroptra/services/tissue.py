"""What a surface that a plan has made can have of the reconstructed tumors (docs/API.md section 9).

The workstation says it of every such version when it stores it, and it is kept as unchanged as the geometry.
So no figure of a resection depends on which steps the plan still has, or in which order.
"""

from __future__ import annotations

from collections.abc import Collection, Mapping, Sequence
from dataclasses import dataclass
from itertools import combinations, product
from math import inf
from typing import Any

from sqlalchemy import select

from neuroptra.db import Session
from neuroptra.models import Case, Mesh, MeshVersion
from neuroptra.services import builds

RECORD = "tissue"  # in MeshVersion.quality

Piece = tuple[str, ...]  # a mesh, and the sides of the cuts that a part of it lies on, one after the other


@dataclass(frozen=True, slots=True)
class Tissue:
    """What is not said stands for a structure that is no tumor, in the size that was reconstructed."""

    scale: float | None = 1.0  # how much larger its volume is than reconstructed. None: in parts differently
    tumors: tuple[str, ...] = ()  # mesh ids
    other: bool = False  # whether something that is no tumor was joined with it
    # Once something was divided, which parts it has: the mesh of each, and the sides of the cuts it lies on
    pieces: tuple[Piece, ...] = ()

    def same_as(self, known: Tissue) -> bool:
        if (self.scale is None) != (known.scale is None) or self.other != known.other:
            return False
        alike = self.scale is None or known.scale is None or abs(self.scale / known.scale - 1) < 1e-6
        return alike and set(self.tumors) == set(known.tumors) and set(self.pieces) == set(known.pieces)


def write(tissue: Tissue) -> dict[str, Any]:
    kept = {"scale": tissue.scale, "tumors": list(tissue.tumors), "other": tissue.other}
    return kept | ({"pieces": [list(piece) for piece in tissue.pieces]} if tissue.pieces else {})


def read(quality: Mapping[str, Any]) -> Tissue | None:
    """None for a version from before this was recorded."""
    if (kept := quality.get(RECORD)) is None:
        return None
    pieces = tuple(tuple(piece) for piece in kept.get("pieces", ()))
    return Tissue(kept["scale"], tuple(kept["tumors"]), kept["other"], pieces)


def _differ(one: Sequence[str], other: Sequence[str]) -> bool:
    """Whether two pieces are of two structures, or lie on different sides of one cut (``<cut>.<side>``)."""
    sides = product(one[1:], other[1:])
    return one[0] != other[0] or any(a != b and a.split(".")[0] == b.split(".")[0] for a, b in sides)


def are_apart(surfaces: Sequence[Sequence[Sequence[str]]]) -> bool:
    """Whether no two of these surfaces, given by their pieces, have the same tissue."""
    pairs = combinations(surfaces, 2)
    return all(_differ(one, other) for first, second in pairs for one in first for other in second)


def side_of(cut: str, side: int, sides: int) -> str:
    """The name of a side that something lies on once it was divided. With more than two it says how many."""
    return f"{cut}.{side}" + (f"/{sides}" if sides > 2 else "")


def is_there(piece: Piece, held: Collection[Piece], known: Collection[Piece]) -> bool:
    """Whether all of a part of a structure is among what some surfaces have: one of them has all of it, or it
    was divided further and every side of that cut is there, one after the other. ``known`` are the parts that
    the plan knows. Of a cut that has more sides than these, one is missing.

    The workstation does the same (``isThere`` in ``frontend/src/workstation/state/tissue.ts``).
    """
    if any(set(piece).issuperset(other) for other in held):
        return True
    further = [other for other in known if len(other) > len(piece) and other[: len(piece)] == piece]
    cuts: dict[str, set[str]] = {}
    for other in further:
        side = other[len(piece)]
        cuts.setdefault(side.split(".")[0], set()).add(side)
    return any(
        len(sides) >= _sides_of(next(iter(sides)))
        and all(is_there((*piece, side), held, further) for side in sides)
        for sides in cuts.values()
    )


def _sides_of(side: str) -> float:
    """How many sides the cut has that this is one of."""
    count = side.partition("/")[2] or "2"
    return max(2, int(count)) if count.isdecimal() else inf


def fits(version: MeshVersion, tissue: Tissue | None) -> bool:
    """Whether a version with the same geometry is the same in this, too. What was reconstructed needs no
    record: it has its own size, and nothing in it but its own tissue."""
    if builds.may_be_current(version):
        return tissue is None or any(tissue.same_as(Tissue(1.0, own)) for own in ((), (version.mesh_id,)))
    known = read(version.quality)
    return known is tissue if known is None or tissue is None else known.same_as(tissue)


def recorded(db: Session, case: Case, ids: Collection[str]) -> dict[str, Tissue | None]:
    """The records of those of these versions that a plan has made. The others need none."""
    of = MeshVersion
    query = select(of.id, of.kind, of.quality).where(of.case_id == case.id, of.id.in_(ids))
    rows = db.execute(query).all()
    return {row.id: read(row.quality) for row in rows if not builds.may_be_current(row)}  # type: ignore[arg-type]


def told(db: Session, case: Case, ids: Collection[str]) -> dict[str, dict[str, Any] | None]:
    """The same for the workstation, which shows a plan with these versions. None stands for those without a
    record, and for what the case no longer has. Nothing is said of its reconstructions."""
    of = MeshVersion
    query = select(of.id, of.kind, of.quality, Mesh.deleted_at).join(Mesh, Mesh.id == of.mesh_id)
    rows = {row.id: row for row in db.execute(query.where(of.case_id == case.id, of.id.in_(ids)))}
    real = {name for name, row in rows.items() if builds.may_be_current(row)}  # type: ignore[arg-type]
    return {
        name: None if name in real or name not in rows else rows[name].quality.get(RECORD)
        for name in sorted(ids)
        if name not in real or rows[name].deleted_at is not None
    }
