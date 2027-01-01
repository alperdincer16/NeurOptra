"""Segmentations and their versions (docs/API.md section 8).

A version is written once. Everything that changes voxels, going back to an older version
included, adds a new one and takes back the review.
"""

from __future__ import annotations

import hashlib
from collections.abc import Collection, Sequence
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
from neuroptra.services import builds
from neuroptra.services.images import voxel_volume_mm3
from neuroptra.services.values import matrix, one_line, plain_json, same_matrix
from neuroptra.services.wording import amount
from neuroptra.storage.vault import CaseVault

# What an algorithm or a file delivered, as opposed to what a person changed
UNEDITED = ("automated", "estimated", "imported")
FALLBACK_COLOR = "#8fb8de"
# Volumes of a series may differ by this share between the case and the scan before a note says so
RESIZED = 0.005
# In the limitations of a mask that holds the edits of one that was deleted, by how that one was made. Such a
# mask is recognized by it: there is nothing left to compare it with
_BEGAN = {"automated": "an automatic result", "estimated": "an estimate", "imported": "an imported mask"}
CONTINUED = {
    method: f"It began as {what} that was deleted. A person has changed it, and nothing tells how much."
    for method, what in _BEGAN.items()
}


@dataclass(slots=True)
class StoredMask:
    """An encrypted mask whose version row still has to be written."""

    blob: Blob
    sha256: str
    voxel_count: int
    volume_ml: float  # on the grid of the scan itself; :func:`world_volume_ml` is what people read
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
    """Zeros and ones in wire order, where the first index runs fastest. The one copy that is made."""
    wire = np.empty(mask.shape, dtype=np.uint8, order="F")
    for k in range(mask.shape[2]):  # one plane after the other, as they follow each other on the wire
        np.not_equal(mask[:, :, k], 0, out=wire[:, :, k])
    return memoryview(wire.ravel(order="K")).cast("B")


def store_array(vault: CaseVault, mask: MaskArray, series: Series) -> StoredMask:
    if mask.shape != series.dims:
        raise ValueError("The mask does not have the dimensions of its series")
    return store(vault, _wire(mask), series)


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


def began(db: Session, segmentation_ids: Collection[str], before: int | None = None) -> dict[str, str]:
    """How the last mask of each segmentation was made that no person had touched, up to this version."""
    of = SegmentationVersion
    untouched = of.method.in_(UNEDITED) & of.edited_fraction.is_(None)
    query = select(of.segmentation_id, of.method).where(of.segmentation_id.in_(segmentation_ids), untouched)
    if before is not None:
        query = query.where(of.version <= before)
    return {row[0]: row[1] for row in db.execute(query.order_by(of.version))}


@dataclass(frozen=True, slots=True)
class Account:
    """How a version of a segmentation was made, in the words of whatever has made it."""

    algorithm: dict[str, Any] | None
    confidence: dict[str, Any] | None
    limitations: list[str]


def account(segmentation: Segmentation, share: float | None, started: str | None) -> Account:
    """What holds for a version of which a person has changed this share of the voxels. ``started`` is how
    the mask was made that it is compared with (``began``): one that was made from a surface has no algorithm.

    What an algorithm says about its result describes nothing any more once every voxel is another one.
    """
    if share != 1.0:
        return Account(segmentation.algorithm, segmentation.confidence, segmentation.limitations)
    what = _BEGAN[started or ("automated" if segmentation.algorithm else "imported")]
    kept = [text for text in segmentation.limitations if text == builds.SIMULATED]
    return Account(None, None, [*kept, f"It began as {what}. Nothing of that is left."])


def is_continued(segmentation: Segmentation) -> bool:
    """Whether a mask holds the edits of one that was deleted before they were stored."""
    return not set(segmentation.limitations).isdisjoint(CONTINUED.values())


def reset_review(segmentation: Segmentation) -> None:
    segmentation.review_status = "unreviewed"
    segmentation.reviewer = segmentation.reviewed_at = None


def version_of(db: Session, segmentation: Segmentation, number: int | None = None) -> SegmentationVersion:
    key = (segmentation.id, segmentation.version if number is None else number)
    version = db.get(SegmentationVersion, key)
    if version is None:
        raise not_found("version")
    return version


def changed_share(before: MaskArray, after: MaskArray) -> float:
    """Voxels that differ, relative to all voxels in either mask."""
    union = int(np.count_nonzero(before | after))
    return int(np.count_nonzero(before != after)) / union if union else 0.0


# --------------------------------------------------------------------------------- response


def _resize(series: Series) -> float:
    """By what factor the volumes of a series are larger in case world than in the scan itself."""
    factor = float(abs(np.linalg.det(matrix(series.to_world)[:3, :3])))
    return 1.0 if abs(factor - 1.0) < 1e-9 else factor  # a rigid placement changes no size


def world_volume_ml(voxel_count: int, series: Series) -> float:
    """What that many voxels of a series measure in case world (docs/API.md section 1).

    Models and all other measurements are taken in case world, where an affine registration can
    have changed the size of a series. A version keeps the volume on the grid of its scan, which
    never changes. This one is worked out when it is shown, because a series can be placed anew.
    """
    return voxel_count * voxel_volume_mm3(series) * _resize(series) / 1000.0


def size_note(voxel_count: int, series: Series) -> str | None:
    """Says that the volumes of a series differ between the case and the scan, and by how much."""
    factor = _resize(series)
    if abs(factor - 1.0) <= RESIZED:
        return None
    note = (
        "An affine registration changed the size of this series. Volumes are measured in the coordinates "
        f"of the case, where they are {100.0 * abs(factor - 1.0):.1f}% "
        f"{'larger' if factor > 1.0 else 'smaller'} than in the scan itself."
    )
    if voxel_count:
        in_scan = voxel_count * voxel_volume_mm3(series) / 1000.0
        size = amount(in_scan, "mL") if in_scan >= 0.005 else f"less than {amount(0.01, 'mL')}"
        note += f" In the scan this segmentation measures {size}."
    return note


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
    started = began(db, [key for key, version in versions.items() if version.edited_fraction == 1.0])
    result = []
    for item in segmentations:
        version, surface, series = versions[item.id], meshes.get(item.id), places[item.series_id]
        note = size_note(version.voxel_count, series)
        said = account(item, version.edited_fraction, started.get(item.id))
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
                volume_ml=world_volume_ml(version.voxel_count, series),
                algorithm=said.algorithm,  # type: ignore[arg-type]
                confidence=said.confidence,  # type: ignore[arg-type]
                limitations=[*said.limitations, note] if note else said.limitations,
                quality=version.quality,  # type: ignore[arg-type]
                edited_fraction=version.edited_fraction,
                reviewed_by=person(item.reviewer),
                reviewed_at=item.reviewed_at,
                mesh_id=surface.id if surface else None,
                mesh_outdated=bool(surface and is_outdated(surface, version, series)),
                created_at=item.created_at,
                updated_at=item.updated_at,
            )
        )
    return result


def list_of(db: Session, case_id: str) -> list[Segmentation]:
    query = select(Segmentation).where(Segmentation.case_id == case_id)
    return list(db.scalars(query.order_by(Segmentation.created_at, Segmentation.id)))
