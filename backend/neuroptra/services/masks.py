"""Segmentations and their versions (docs/API.md section 8).

A version is written once. Everything that changes voxels, going back to an older version
included, adds a new one and takes back the review.
"""

from __future__ import annotations

import hashlib
from collections.abc import Sequence
from dataclasses import dataclass
from typing import Any

import numpy as np
from sqlalchemy import select, tuple_

from neuroptra import clock, engine
from neuroptra.db import Session, new_id
from neuroptra.errors import not_found
from neuroptra.imaging.types import Mask, MaskArray, from_wire
from neuroptra.models import Blob, Mesh, Segmentation, SegmentationVersion, Series, User
from neuroptra.schemas.common import PersonRef
from neuroptra.schemas.imaging import SegmentationOut
from neuroptra.services.images import voxel_volume_mm3
from neuroptra.services.values import one_line, plain_json, same_matrix
from neuroptra.storage.vault import CaseVault

# What an algorithm or a file delivered, as opposed to what a person changed
UNEDITED = ("automated", "estimated", "imported")
FALLBACK_COLOR = "#8fb8de"


@dataclass(slots=True)
class StoredMask:
    """An encrypted mask whose version row still has to be written."""

    blob: Blob
    sha256: str
    voxel_count: int
    volume_ml: float
    quality: dict[str, Any] | None


def to_array(raw: bytes | bytearray, series: Series) -> MaskArray:
    return from_wire(raw, series.dims, "uint8")  # type: ignore[arg-type]


def store(vault: CaseVault, raw: bytes | bytearray | memoryview, series: Series) -> StoredMask:
    """Encrypts a mask given in wire order and measures it."""
    mask = from_wire(raw, series.dims, "uint8")  # type: ignore[arg-type]
    count = int(np.count_nonzero(mask))
    return StoredMask(
        blob=vault.write("mask", [raw], compress=True),
        sha256=hashlib.sha256(raw).hexdigest(),
        voxel_count=count,
        volume_ml=count * voxel_volume_mm3(series) / 1000.0,
        quality=_quality(mask, count),
    )


def _quality(mask: MaskArray, count: int) -> dict[str, Any] | None:
    if count == 0:
        return None
    # One voxel of space around the structure where the image has it. Where it does not, the
    # structure touches the border of the cutout exactly because it touches that of the image.
    box = []
    for axis in range(3):
        used = np.flatnonzero(mask.any(axis=tuple(other for other in range(3) if other != axis)))
        box.append(slice(max(int(used[0]) - 1, 0), min(int(used[-1]) + 2, mask.shape[axis])))
    try:
        quality: dict[str, Any] = plain_json(engine.mask_quality(mask[tuple(box)]))
    except engine.EngineUnavailableError:
        return None
    return quality


def _wire(mask: MaskArray) -> memoryview:
    return memoryview(np.asfortranarray(mask).ravel(order="K")).cast("B")


def store_array(vault: CaseVault, mask: MaskArray, series: Series) -> StoredMask:
    if mask.shape != series.dims:
        raise ValueError("The mask does not have the dimensions of its series")
    return store(vault, _wire((mask != 0).astype(np.uint8)), series)


def store_empty(vault: CaseVault, series: Series) -> StoredMask:
    return store(vault, bytes(series.voxels), series)


# ------------------------------------------------------------------------------------- rows


def color_of(structure: str) -> str:
    info = engine.structure(structure)
    return info.color if info else FALLBACK_COLOR


@dataclass(slots=True)
class NewSegmentation:
    row: Segmentation
    version: SegmentationVersion
    blob: Blob

    def insert(self, db: Session) -> Segmentation:
        db.add(self.blob)
        db.flush()
        db.add(self.row)
        db.flush()
        db.add(self.version)
        db.flush()
        return self.row


def create(
    stored: StoredMask,
    series: Series,
    *,
    name: str,
    structure: str,
    method: str,
    author: str | None,
    color: str | None = None,
    note: str | None = None,
    source: Mask | None = None,
) -> NewSegmentation:
    """A new segmentation with its first version. ``source`` adds what an algorithm says about it."""
    confidence = None
    if source and source.confidence:
        confidence = {"score": min(max(float(source.confidence[0]), 0.0), 1.0), "basis": source.confidence[1]}
    row = Segmentation(
        id=new_id(),
        case_id=series.case_id,
        series_id=series.id,
        name=one_line(name, 200) or "Segmentation",
        structure=structure,
        color=color or color_of(structure),
        algorithm=plain_json(source.algorithm) if source else None,
        confidence=confidence,
        limitations=plain_json(source.limitations) if source else [],
        version=1,
        created_by=author,
    )
    version = _version_row(row.id, 1, stored, method=method, author=author, note=note, edited_fraction=None)
    return NewSegmentation(row, version, stored.blob)


def _version_row(
    segmentation_id: str,
    number: int,
    stored: StoredMask,
    *,
    method: str,
    author: str | None,
    note: str | None,
    edited_fraction: float | None,
) -> SegmentationVersion:
    return SegmentationVersion(
        segmentation_id=segmentation_id,
        version=number,
        method=method,
        voxel_count=stored.voxel_count,
        volume_ml=stored.volume_ml,
        sha256=stored.sha256,
        quality=stored.quality,
        edited_fraction=edited_fraction,
        note=note,
        blob_id=stored.blob.id,
        created_by=author,
    )


def add_version(
    db: Session,
    segmentation: Segmentation,
    stored: StoredMask,
    *,
    method: str,
    author: str | None,
    note: str | None,
    edited_fraction: float | None,
) -> SegmentationVersion:
    """Makes new voxels current. The segmentation must be locked."""
    db.add(stored.blob)
    db.flush()
    number = segmentation.version + 1
    version = _version_row(
        segmentation.id,
        number,
        stored,
        method=method,
        author=author,
        note=note,
        edited_fraction=edited_fraction,
    )
    db.add(version)
    segmentation.version = number
    segmentation.updated_at = clock.utcnow()
    reset_review(segmentation)
    db.flush()
    return version


def reset_review(segmentation: Segmentation) -> None:
    segmentation.review_status = "unreviewed"
    segmentation.reviewed_by = segmentation.reviewed_at = None


def version_of(db: Session, segmentation: Segmentation, number: int | None = None) -> SegmentationVersion:
    key = (segmentation.id, segmentation.version if number is None else number)
    version = db.get(SegmentationVersion, key)
    if version is None:
        raise not_found("version")
    return version


def baseline_of(db: Session, segmentation_id: str) -> SegmentationVersion | None:
    """The last version no person has touched. Edits are measured against it."""
    return db.scalars(
        select(SegmentationVersion)
        .where(
            SegmentationVersion.segmentation_id == segmentation_id,
            SegmentationVersion.method.in_(UNEDITED),
        )
        .order_by(SegmentationVersion.version.desc())
        .limit(1)
    ).first()


def changed_share(before: MaskArray, after: MaskArray) -> float:
    """Voxels that differ, relative to all voxels in either mask."""
    union = int(np.count_nonzero(before | after))
    return int(np.count_nonzero(before != after)) / union if union else 0.0


# --------------------------------------------------------------------------------- response


def is_outdated(mesh: Mesh, version: SegmentationVersion, series: Series) -> bool:
    """Whether a surface no longer shows what its segmentation shows, or not at the same place."""
    return mesh.source_mask_sha256 != version.sha256 or not same_matrix(mesh.source_to_world, series.to_world)


def person(user: User | None) -> PersonRef | None:
    return PersonRef(id=user.id, full_name=user.full_name) if user else None


def present(db: Session, segmentations: Sequence[Segmentation]) -> list[SegmentationOut]:
    if not segmentations:
        return []
    keys = [(item.id, item.version) for item in segmentations]
    versions = {
        version.segmentation_id: version
        for version in db.scalars(
            select(SegmentationVersion).where(
                tuple_(SegmentationVersion.segmentation_id, SegmentationVersion.version).in_(keys)
            )
        )
    }
    ids = [item.id for item in segmentations]
    used = {item.series_id for item in segmentations}
    places = {row.id: row for row in db.scalars(select(Series).where(Series.id.in_(used)))}
    meshes = {
        row.segmentation_id: row
        for row in db.scalars(select(Mesh).where(Mesh.segmentation_id.in_(ids), Mesh.deleted_at.is_(None)))
    }
    result = []
    for item in segmentations:
        version, surface = versions[item.id], meshes.get(item.id)
        result.append(
            SegmentationOut(
                id=item.id,
                case_id=item.case_id,
                series_id=item.series_id,
                name=item.name,
                structure=item.structure,
                color=item.color,
                method=version.method,  # type: ignore[arg-type]
                review_status=item.review_status,  # type: ignore[arg-type]
                version=item.version,
                voxel_count=version.voxel_count,
                volume_ml=version.volume_ml,
                algorithm=item.algorithm,  # type: ignore[arg-type]
                confidence=item.confidence,  # type: ignore[arg-type]
                limitations=item.limitations,
                quality=version.quality,  # type: ignore[arg-type]
                edited_fraction=version.edited_fraction,
                reviewed_by=person(item.reviewer),
                reviewed_at=item.reviewed_at,
                mesh_id=surface.id if surface else None,
                mesh_outdated=bool(surface and is_outdated(surface, version, places[item.series_id])),
                created_at=item.created_at,
                updated_at=item.updated_at,
            )
        )
    return result


def list_of(db: Session, case_id: str) -> list[Segmentation]:
    query = select(Segmentation).where(Segmentation.case_id == case_id)
    return list(db.scalars(query.order_by(Segmentation.created_at, Segmentation.id)))
