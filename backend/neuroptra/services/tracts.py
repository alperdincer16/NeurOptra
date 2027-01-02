"""Tractograms: streamlines in case world, stored and served in the NPST format."""

from __future__ import annotations

import struct
from collections.abc import Iterable, Sequence
from dataclasses import asdict, dataclass
from datetime import datetime
from typing import TYPE_CHECKING, Any

import numpy as np
import numpy.typing as npt
from sqlalchemy import select

from neuroptra import engine
from neuroptra.db import Session, new_id
from neuroptra.imaging.types import ImportedTractogram
from neuroptra.models import Blob, Series, Tractogram
from neuroptra.schemas.imaging import TractogramOut
from neuroptra.services import builds
from neuroptra.services.values import one_line, same_matrix
from neuroptra.storage.crypto import CorruptBlobError
from neuroptra.storage.vault import CaseVault

if TYPE_CHECKING:
    from neuroptra.services.placement import Placement

COLORS = ("#4f9ddb", "#d9774f", "#5fb87a", "#b57edc", "#d9b44a", "#4fc3c7")
# Series.details holds under this key the tracts that were imported in the space of a series, with the place
# that it had then. It is not shown to anybody
PLACED = "tracts"
_HEADER = struct.Struct("<4sIII")


@dataclass(slots=True)
class NewTractogram:
    row: Tractogram
    blob: Blob

    def insert(self, db: Session) -> Tractogram:
        db.add(self.blob)
        db.flush()
        db.add(self.row)
        db.flush()
        return self.row


def lengths(offsets: npt.NDArray[np.uint32], points: npt.NDArray[np.float32]) -> dict[str, float]:
    """Shortest, mean and longest streamline in millimetres."""
    if len(offsets) < 2 or not len(points):
        return {"min": 0.0, "mean": 0.0, "max": 0.0}
    steps = np.zeros(len(points) + 1, dtype=np.float64)
    steps[1:-1] = np.linalg.norm(np.diff(points.astype(np.float64), axis=0), axis=1)
    inner = offsets[1:-1].astype(np.int64)
    steps[inner[inner < len(points)]] = 0.0  # the jump from one streamline to the next
    travelled = np.cumsum(steps)
    starts, ends = offsets[:-1].astype(np.int64), offsets[1:].astype(np.int64)
    each = np.where(ends > starts, travelled[np.maximum(ends - 1, 0)] - travelled[starts], 0.0)
    return {"min": float(each.min()), "mean": float(each.mean()), "max": float(each.max())}


def create(
    vault: CaseVault,
    source: ImportedTractogram,
    points: npt.NDArray[np.float32],
    *,
    author: str | None,
    number: int = 0,
) -> NewTractogram:
    """Stores streamlines whose points are in case world."""
    blob = vault.write("streamlines", engine.encode_npst(source.offsets, points), compress=True)
    row = Tractogram(
        id=new_id(),
        case_id=vault.case_id,
        name=one_line(source.name, 200) or "Tractogram",
        source_format=source.source_format,
        color=COLORS[number % len(COLORS)],
        streamline_count=len(source.offsets) - 1,
        point_count=len(points),
        length_mm=lengths(source.offsets, points),
        blob_id=blob.id,
        created_by=author,
    )
    return NewTractogram(row, blob)


def read(vault: CaseVault, blob: Blob) -> tuple[npt.NDArray[np.uint32], npt.NDArray[np.float32]]:
    raw = memoryview(vault.read(blob))
    if len(raw) < _HEADER.size:
        raise CorruptBlobError("Stored streamlines are incomplete.")
    magic, version, count, total = _HEADER.unpack_from(raw)
    middle = _HEADER.size + 4 * (count + 1)
    if magic != b"NPST" or version != 1 or len(raw) != middle + 12 * total:
        raise CorruptBlobError("Stored streamlines are damaged.")
    offsets = np.frombuffer(raw[_HEADER.size : middle], dtype="<u4")
    return offsets, np.frombuffer(raw[middle:], dtype="<f4").reshape(-1, 3)


def thinned(
    offsets: npt.NDArray[np.uint32], points: npt.NDArray[np.float32], limit: int
) -> tuple[npt.NDArray[np.uint32], npt.NDArray[np.float32]]:
    """At most ``limit`` streamlines, taken evenly from the whole file and always the same ones."""
    count = len(offsets) - 1
    if count <= limit:
        return offsets, points
    chosen = np.floor(np.arange(limit) * (count / limit)).astype(np.int64)
    sizes = np.diff(offsets.astype(np.int64))[chosen]
    new_offsets = np.concatenate([[0], np.cumsum(sizes)])
    # Position of every kept point in the original list, without a loop over streamlines
    index = np.repeat(offsets[:-1].astype(np.int64)[chosen] - new_offsets[:-1], sizes)
    index += np.arange(int(new_offsets[-1]))
    return new_offsets.astype(np.uint32), points[index]


def keep_place(rows: Iterable[Tractogram], series: Series) -> None:
    """Notes where a series lies when tracts are imported that a person says were made in its space."""
    lay = [{"tractogram_id": row.id, "to_world": series.to_world} for row in rows]
    if lay:
        series.details = {**series.details, PLACED: [*series.details.get(PLACED, ()), *lay]}


def remember_place(db: Session, series: Series, aligned: bool) -> None:
    """Before a series is deleted: its tracts go on knowing where it lay last, like surfaces, see builds.py.

    They have one column for more than a word, which holds their lengths.
    """
    lay = {item["tractogram_id"]: item["to_world"] for item in series.details.get(PLACED, ())}
    if not lay:
        return
    last = {builds.DELETED: asdict(builds.Place(series.to_world, aligned))}
    for row in db.scalars(select(Tractogram).where(Tractogram.case_id == series.case_id)):
        if row.id in lay:
            kept = {"series_id": series.id, "to_world": lay[row.id], **last}
            row.length_mm = {**row.length_mm, builds.PLACED_WITH: kept}


def forget_places(
    db: Session, case_id: str, deleted_at: datetime | None, remaining: Iterable[Series]
) -> bool:
    """Once other images define the case world, see builds.py. Tracts can belong to a map that remains."""
    placed = {item["tractogram_id"] for series in remaining for item in series.details.get(PLACED, ())}
    found = False
    for row in db.scalars(select(Tractogram).where(Tractogram.case_id == case_id)):
        kept = row.length_mm.get(builds.PLACED_WITH)
        if kept is not None and builds.DELETED in kept:
            lost = builds.forgotten(kept)
        elif kept is None and deleted_at is not None and row.created_at < deleted_at and row.id not in placed:
            lost = {builds.UNNAMED: True}
        else:
            continue
        row.length_mm = {**row.length_mm, builds.PLACED_WITH: lost}
        found = True
    return found


def unnamed(rows: Iterable[Tractogram]) -> set[str]:
    """The tracts that somebody imported without saying to which series they belong, where that matters."""
    return {row.id for row in rows if builds.UNNAMED in row.length_mm.get(builds.PLACED_WITH, {})}


def misplaced(rows: Sequence[Tractogram], placement: Placement) -> tuple[set[str], set[str]]:
    """The tracts that were imported for a series whose place in the case is not known, or for none that
    anybody named, and those that lie where their series lay before it was placed anew."""
    known = placement.aligned()
    lay = {
        item["tractogram_id"]: (item["to_world"], builds.Place(series.to_world, series.id in known))
        for series in placement.series.values()
        for item in series.details.get(PLACED, ())
    }
    for row in rows:
        kept = row.length_mm.get(builds.PLACED_WITH, {})
        # Unless another series of the examination has taken it over, whose place can change
        if row.id not in lay and (last := builds.last_place(kept)) is not None:
            lay[row.id] = kept["to_world"], last
    unaligned = {key for key, (_, place) in lay.items() if not place.aligned} | unnamed(rows)
    return unaligned, {key for key, (then, place) in lay.items() if not same_matrix(then, place.to_world)}


def present(tractograms: Sequence[Tractogram], placement: Placement) -> list[TractogramOut]:
    unaligned, outdated = misplaced(tractograms, placement)
    named = {
        item["tractogram_id"]: series.id
        for series in placement.series.values()
        for item in series.details.get(PLACED, ())
    }
    marks = ("series_id", "unaligned", "outdated")
    columns = [name for name in TractogramOut.model_fields if name not in marks]
    result = []
    for row in tractograms:
        values: dict[str, Any] = {name: getattr(row, name) for name in columns}
        values["series_id"] = named.get(row.id) or row.length_mm.get(builds.PLACED_WITH, {}).get("series_id")
        result.append(TractogramOut(**values, unaligned=row.id in unaligned, outdated=row.id in outdated))
    return result
