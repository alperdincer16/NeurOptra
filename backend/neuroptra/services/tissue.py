"""What a surface that a plan has made can have of the reconstructed tumors (docs/API.md section 9).

The workstation says it of every such version when it stores it, and it is kept as unchanged as the geometry.
So no figure of a resection depends on which steps the plan still has, or in which order.
"""

from __future__ import annotations

from collections.abc import Collection, Mapping
from dataclasses import dataclass
from typing import Any

from sqlalchemy import select

from neuroptra.db import Session
from neuroptra.models import Case, MeshVersion
from neuroptra.services import builds

RECORD = "tissue"  # in MeshVersion.quality


@dataclass(frozen=True, slots=True)
class Tissue:
    """What is not said stands for a structure that is no tumor, in the size that was reconstructed."""

    scale: float | None = 1.0  # how much larger its volume is than reconstructed. None: in parts differently
    tumors: tuple[str, ...] = ()  # mesh ids
    other: bool = False  # whether something that is no tumor was joined with it

    def same_as(self, known: Tissue) -> bool:
        if (self.scale is None) != (known.scale is None) or self.other != known.other:
            return False
        alike = self.scale is None or known.scale is None or abs(self.scale / known.scale - 1) < 1e-6
        return alike and set(self.tumors) == set(known.tumors)


def write(tissue: Tissue) -> dict[str, Any]:
    return {"scale": tissue.scale, "tumors": list(tissue.tumors), "other": tissue.other}


def read(quality: Mapping[str, Any]) -> Tissue | None:
    """None for a version from before this was recorded."""
    kept = quality.get(RECORD)
    return None if kept is None else Tissue(kept["scale"], tuple(kept["tumors"]), kept["other"])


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
    query = select(of.id, of.kind, of.quality).where(of.case_id == case.id, of.kind == "simulated")
    rows = [row for row in db.execute(query) if row.id in ids]
    return {row.id: read(row.quality) for row in rows if not builds.may_be_current(row)}  # type: ignore[arg-type]
