"""Tractograms: streamlines in case world, stored and served in the NPST format."""

from __future__ import annotations

import struct
from collections.abc import Iterable
from dataclasses import dataclass
from typing import Any

import numpy as np
import numpy.typing as npt
from sqlalchemy import select

from neuroptra import engine
from neuroptra.db import Session, new_id
from neuroptra.imaging.types import ImportedTractogram
from neuroptra.models import Blob, Series, Tractogram
from neuroptra.schemas.imaging import TractogramOut
from neuroptra.services.values import one_line, same_matrix
from neuroptra.storage.crypto import CorruptBlobError
from neuroptra.storage.vault import CaseVault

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


def left_behind(db: Session, case_id: str) -> set[str]:
    """The tracts whose series was placed anew since they were imported. They lie where it lay before."""
    query = select(Series.details, Series.to_world).where(Series.case_id == case_id)
    return {
        item["tractogram_id"]
        for details, now in db.execute(query)
        for item in details.get(PLACED, ())
        if not same_matrix(item["to_world"], now)
    }


def present(db: Session, case_id: str, tractograms: Iterable[Tractogram]) -> list[TractogramOut]:
    behind = left_behind(db, case_id)
    columns = [name for name in TractogramOut.model_fields if name != "outdated"]
    result = []
    for row in tractograms:
        values: dict[str, Any] = {name: getattr(row, name) for name in columns}
        result.append(TractogramOut(**values, outdated=row.id in behind))
    return result
