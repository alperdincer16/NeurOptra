"""Meshes and their versions (docs/API.md section 9).

Geometry is never changed. A mesh has one original version, any number of corrections
(``edited``), one of which may be current, and surgical steps (``simulated``), which belong to
plans and never become current. Only a mesh that was built from the mask of a simulated surface
is itself nothing but simulated. All numbers are measured here, not taken from the client.
"""

from __future__ import annotations

import hashlib
from collections.abc import Callable, Iterable, Sequence
from dataclasses import dataclass
from typing import Any

from sqlalchemy import func, select, tuple_

from neuroptra import clock, engine
from neuroptra.db import Session, new_id
from neuroptra.errors import forbidden
from neuroptra.imaging.types import Deviation, ImagingError, MeshGeometry, MeshMetrics
from neuroptra.models import Blob, Case, Mesh, MeshVersion, Segmentation, SegmentationVersion, Series
from neuroptra.schemas.imaging import MeshOut, MeshVersionOut
from neuroptra.services import builds, tissue
from neuroptra.services.builds import Source
from neuroptra.services.masks import person
from neuroptra.services.tissue import Tissue
from neuroptra.services.values import finite, one_line, plain_json, same_matrix
from neuroptra.storage.vault import CaseVault

PREVIEW_TRIANGLES = 20_000
CORRECTION_TOLERANCE_MM = 1.0
NOT_COMPARED = (
    "How far this surface is from the original could not be measured. Check it against the images before "
    "you use it."
)
OVERLAP_UNKNOWN = (
    "Parts of this surface can overlap. How much they share could not be measured, so its volume may count "
    "that more than once."
)
# How services/masks.py begins what it says about a series whose size an affine registration changed
RESIZED = "An affine registration changed the size of this series."
FALLBACK_GROUP = "Other"


@dataclass(slots=True)
class StoredGeometry:
    """An encrypted mesh whose version row still has to be written."""

    sha256: str
    blob: Blob
    preview: Blob | None
    metrics: MeshMetrics
    deviation: Deviation | None = None
    notes: tuple[str, ...] = ()
    built_from: dict[str, Any] | None = None  # see services/builds.py. None if not made from voxels
    placed_with: Series | None = None  # the series that was named for a surface from a file
    tissue: Tissue | None = None  # see services/tissue.py. None if no plan has made it, or if nobody said it
    cut_from: dict[str, Any] | None = None  # see services/builds.py. None if it is no piece of a surface

    @property
    def blobs(self) -> list[Blob]:
        return [self.blob, self.preview] if self.preview else [self.blob]


def store(
    vault: CaseVault,
    geometry: MeshGeometry,
    *,
    raw: bytes | bytearray | None = None,
    preview: MeshGeometry | None = None,
    metrics: MeshMetrics | None = None,
    deviation: Deviation | None = None,
    notes: Iterable[str] = (),
) -> StoredGeometry:
    """``raw`` is the encoded form when it already exists; its hash identifies the geometry."""
    encoded = engine.encode_npmg(geometry) if raw is None else raw
    small = None
    if len(geometry.faces) > PREVIEW_TRIANGLES:
        lighter = preview if preview is not None else engine.preview_mesh(geometry)
        small = vault.write("preview", engine.encode_npmg(lighter), compress=True)
    stored = StoredGeometry(
        sha256=hashlib.sha256(encoded).hexdigest(),
        blob=vault.write("geometry", [encoded], compress=True),
        preview=small,
        metrics=metrics or engine.mesh_metrics(geometry),
        deviation=deviation,
        notes=tuple(notes),
    )
    if stored.metrics.extra.get("overlap_mm3", 0.0) is None:
        stored.notes = (*stored.notes, OVERLAP_UNKNOWN)
    return stored


def read_geometry(vault: CaseVault, blob: Blob) -> MeshGeometry:
    return engine.decode_npmg(bytes(vault.read(blob)))


def compare(stored: StoredGeometry, geometry: MeshGeometry, original: MeshGeometry) -> None:
    """Measures how far a correction is from the original surface, unless that takes too long."""
    try:
        stored.deviation = engine.mesh_deviation(geometry, original, CORRECTION_TOLERANCE_MM)
    except ImagingError as exc:
        if exc.code != "comparison_too_long":
            raise
        not_compared(stored)


def not_compared(stored: StoredGeometry) -> None:
    """For a correction whose distance from the original is unknown.

    No other number takes its place, such as the distance of a rebuilt surface from its voxels: that
    one can be far smaller.
    """
    stored.deviation = None
    stored.notes = (*stored.notes, NOT_COMPARED)


def size_notes(version: Any, find: Callable[[str], Any]) -> tuple[str, ...]:
    """What is said about the size of the series behind a surface, for a correction of that surface.

    Both are measured in the same coordinates. A surgical step does not say it, so what counts is the
    surface it was made from. ``find`` has the versions by their ids.
    """
    while version is not None and not builds.may_be_current(version):
        version = find(version.parent_version_id) if version.parent_version_id else None
    notes = version.quality.get("notes", ()) if version is not None else ()
    return tuple(note for note in notes if note.startswith(RESIZED))


def by_hand(mesh: Mesh, version: MeshVersion) -> bool:
    """Whether a version is a correction made by a person, not a surface that was built from voxels again."""
    return version.kind == "edited" and not builds.is_build(mesh, version)


def version_row(
    mesh: Mesh,
    number: int,
    stored: StoredGeometry,
    *,
    kind: str,
    label: str,
    author: str | None,
    plan_id: str | None = None,
    parent_version_id: str | None = None,
) -> MeshVersion:
    metrics = stored.metrics
    quality = {
        "components": metrics.components,
        "boundary_edges": metrics.boundary_edges,
        "non_manifold_edges": metrics.non_manifold_edges,
        "degenerate_triangles": metrics.degenerate_triangles,
        **metrics.extra,
    }
    if stored.notes:
        quality["notes"] = list(stored.notes)
    if stored.built_from:
        quality[builds.BUILT_FROM] = stored.built_from
    if (named := stored.placed_with) is not None:
        quality[builds.PLACED_WITH] = {"series_id": named.id, "to_world": named.to_world}
    if stored.cut_from is not None:
        quality[builds.CUT_FROM] = stored.cut_from
    if stored.tissue is not None:
        quality[tissue.RECORD] = tissue.write(stored.tissue)
    return MeshVersion(
        id=new_id(),
        case_id=mesh.case_id,
        mesh_id=mesh.id,
        number=number,
        kind=kind,
        label=one_line(label, 200),
        plan_id=plan_id,
        parent_version_id=parent_version_id,
        sha256=stored.sha256,
        vertex_count=metrics.vertex_count,
        triangle_count=metrics.triangle_count,
        volume_ml=None if metrics.volume_mm3 is None else finite(metrics.volume_mm3) / 1000.0,
        area_cm2=finite(metrics.area_mm2) / 100.0,
        watertight=bool(metrics.watertight),
        manifold=bool(metrics.manifold),
        bounds=[[finite(value) for value in corner] for corner in metrics.bounds],
        quality=plain_json(quality),
        deviation=deviation_json(stored.deviation),
        geometry_blob_id=stored.blob.id,
        preview_blob_id=stored.preview.id if stored.preview else None,
        created_by=author,
    )


def deviation_json(deviation: Deviation | None) -> dict[str, float] | None:
    if deviation is None:
        return None
    return {
        "max_mm": finite(deviation.max_mm),
        "mean_mm": finite(deviation.mean_mm),
        "tolerance_mm": finite(deviation.tolerance_mm),
    }


@dataclass(slots=True)
class NewMesh:
    row: Mesh
    version: MeshVersion
    blobs: list[Blob]

    def insert(self, db: Session) -> Mesh:
        db.add_all(self.blobs)
        db.flush()
        db.add(self.row)
        db.flush()
        db.add(self.version)
        db.flush()
        return self.row


def create(
    stored: StoredGeometry,
    *,
    case_id: str,
    name: str,
    structure: str,
    origin: str,
    label: str,
    author: str | None,
    color: str | None = None,
    opacity: float | None = None,
    group: str | None = None,
    plan_id: str | None = None,
    parent_mesh_id: str | None = None,
) -> NewMesh:
    """A new object. What a simulation adds is simulated from its first version on."""
    info = engine.structure(structure)
    row = Mesh(
        id=new_id(),
        case_id=case_id,
        plan_id=plan_id,
        parent_mesh_id=parent_mesh_id,
        name=one_line(name, 200) or "Mesh",
        structure=structure,
        group=group or (info.group if info else FALLBACK_GROUP),
        color=color or (info.color if info else "#c9ced6"),
        opacity=opacity if opacity is not None else (info.opacity if info else 1.0),
        origin=origin,
        created_by=author,
    )
    version = version_row(
        row,
        1,
        stored,
        kind="simulated" if origin == "simulation" else "original",
        label=label,
        author=author,
        plan_id=plan_id,
    )
    row.original_version_id = row.current_version_id = version.id
    return NewMesh(row, version, stored.blobs)


def link_to_mask(mesh: Mesh, segmentation_id: str, version: SegmentationVersion, series: Series) -> None:
    """Remembers what an imaging-derived surface was built from."""
    mesh.segmentation_id = segmentation_id
    mesh.source_method = version.method
    mesh.source_mask_sha256 = version.sha256
    mesh.source_to_world = series.to_world


def add_version(
    db: Session,
    mesh: Mesh,
    stored: StoredGeometry,
    *,
    kind: str,
    label: str,
    author: str | None,
    plan_id: str | None = None,
    parent_version_id: str | None = None,
) -> MeshVersion:
    """Adds geometry to a mesh, which must be locked. Corrections become current, and what was built."""
    db.add_all(stored.blobs)
    db.flush()
    number = db.scalar(select(func.max(MeshVersion.number)).where(MeshVersion.mesh_id == mesh.id)) or 0
    version = version_row(
        mesh,
        number + 1,
        stored,
        kind=kind,
        label=label,
        author=author,
        plan_id=plan_id,
        parent_version_id=parent_version_id,
    )
    db.add(version)
    # One time for both: a workstation that knows the version takes any older state of the mesh for an
    # answer that was on its way
    mesh.updated_at = version.created_at = clock.utcnow()
    if builds.may_be_current(version):
        mesh.current_version_id = version.id
    db.flush()
    return version


def same_geometry(
    db: Session,
    mesh_id: str,
    sha256: str,
    *,
    current: bool,
    record: Tissue | None = None,
    cut_from: dict[str, Any] | None = None,
) -> MeshVersion | None:
    """An existing version with this geometry that can stand in for a new one.

    A surgical step may reuse anything that says the same of the tumors as its ``record`` and, of a piece,
    the same of what it was ``cut_from``. What becomes ``current`` may not reuse a surgical step.
    """

    def fits(item: MeshVersion) -> bool:
        if current:
            return builds.may_be_current(item)
        return tissue.fits(item, record) and cut_from in (None, item.quality.get(builds.CUT_FROM))

    query = select(MeshVersion).where(MeshVersion.mesh_id == mesh_id, MeshVersion.sha256 == sha256)
    return next(filter(fits, db.scalars(query.order_by(MeshVersion.number))), None)


# ----------------------------------------------------------------------------------- rights


def require_right(mesh: Mesh, case: Case, user_id: str | None) -> None:
    """Refuses to change a surface that its owner has reserved. Both have to be locked for an answer that
    still holds when the change is made. Steps of a plan and masks made from it change nothing in it."""
    if mesh.owner_only and user_id != case.owner_id:
        raise forbidden("Only the owner of the case may change this surface.", "owner_only")


def require_right_to_build(db: Session, case: Case, segmentation_id: str, user_id: str | None) -> None:
    """The same for building the surface of a segmentation again, which replaces its current version."""
    query = select(Mesh).where(Mesh.segmentation_id == segmentation_id, Mesh.deleted_at.is_(None))
    if (mesh := db.scalars(query).first()) is not None:
        require_right(mesh, case, user_id)


# ----------------------------------------------------------------------------------- review


def withdraw_approval(mesh: Mesh) -> None:
    mesh.reviewed_version_id = mesh.reviewer = mesh.reviewed_at = None


# --------------------------------------------------------------------------------- response


def present_version(version: MeshVersion) -> MeshVersionOut:
    return MeshVersionOut(
        id=version.id,
        mesh_id=version.mesh_id,
        number=version.number,
        kind=version.kind,  # type: ignore[arg-type]
        label=version.label,
        plan_id=version.plan_id,
        parent_version_id=version.parent_version_id,
        sha256=version.sha256,
        vertex_count=version.vertex_count,
        triangle_count=version.triangle_count,
        volume_ml=version.volume_ml,
        area_cm2=version.area_cm2,
        watertight=version.watertight,
        manifold=version.manifold,
        bounds=version.bounds,
        quality=version.quality,
        deviation=version.deviation,  # type: ignore[arg-type]
        created_at=version.created_at,
        created_by=person(version.author),
    )


@dataclass(frozen=True, slots=True)
class _Mask:
    """The segmentation behind a surface, as it is now."""

    review_status: str
    structure: str
    version: SegmentationVersion
    series: Series


def _masks(db: Session, meshes: Sequence[Mesh]) -> dict[str, _Mask]:
    """The segmentations behind the meshes by their ids."""
    ids = {mesh.segmentation_id for mesh in meshes if mesh.segmentation_id}
    if not ids:
        return {}
    query = (
        select(
            Segmentation.id,
            Segmentation.review_status,
            Segmentation.structure,
            SegmentationVersion,
            Series,
        )
        .join(
            SegmentationVersion,
            (SegmentationVersion.segmentation_id == Segmentation.id)
            & (SegmentationVersion.version == Segmentation.version),
        )
        .join(Series, Series.id == Segmentation.series_id)
        .where(Segmentation.id.in_(ids))
    )
    return {row[0]: _Mask(*row[1:]) for row in db.execute(query)}


def _edited_shares(db: Session, wanted: set[tuple[str, str]]) -> dict[tuple[str, str], float | None]:
    """How much of some masks a person has changed, by the segmentation and the hash of the voxels."""
    if not wanted:
        return {}
    of = SegmentationVersion
    query = select(of.segmentation_id, of.sha256, of.edited_fraction)
    found = db.execute(query.where(tuple_(of.segmentation_id, of.sha256).in_(wanted)))
    return {(row[0], row[1]): row[2] for row in found}


@dataclass(frozen=True, slots=True)
class _Lay:
    """The series that a version of a surface without a segmentation was built from or imported for."""

    now: list[list[float]]  # where it lies, or lay when it was deleted
    moved: bool  # whether it lay elsewhere when that was done


def _without_mask(
    db: Session, meshes: Sequence[Mesh], versions: builds.Versions, sources: dict[str, Source | None]
) -> dict[str, _Lay]:
    """Where the series of the surfaces without a segmentation lie, by the versions, as far as these name one.
    An imported surface lies in one place only. Of a piece, what each version was cut from counts. Of a
    surface that was built, this has the current version."""
    lay = {}
    for mesh in meshes:
        placed = versions.rows[mesh.original_version_id].quality.get(builds.PLACED_WITH)
        if (source := sources[mesh.id]) is None:
            for version_id in versions.every(mesh):
                kept = placed or versions.cut(mesh, version_id) or {}
                if "series_id" in kept and ("to_world" in kept or builds.PLACES in kept):
                    lay[version_id] = kept["series_id"], builds.places_in(kept), builds.last_place(kept)
        elif mesh.segmentation_id is None and source.series_id is not None:
            lay[mesh.current_version_id] = source.series_id, [source.to_world], source.last
    if not lay:
        return {}
    query = select(Series.id, Series.to_world)
    wanted = Series.id.in_({series_id for series_id, _, _ in lay.values()})
    now = {row[0]: row[1] for row in db.execute(query.where(wanted))}
    found = {}
    for version_id, (series_id, then, last) in lay.items():
        if place := now.get(series_id) or (last and last.to_world):
            found[version_id] = _Lay(place, not any(same_matrix(one, place) for one in then))
    return found


@dataclass(frozen=True, slots=True)
class _Review:
    status: str | None
    changed: bool = False  # by a person, since the segmentation was reviewed
    own: bool = False  # somebody has approved this very surface, not only the voxels it was built from


def review_of_the_voxels(mesh: Mesh, status: str, structure: str) -> str:
    """What the review of a segmentation says about the surface that was built from it. Somebody has approved
    its voxels as one structure. That says nothing about a surface that is called another one."""
    return "unreviewed" if status == "approved" and structure != mesh.structure else status


def _review_of(mesh: Mesh, current: MeshVersion, mask: _Mask | None, outdated: bool) -> _Review:
    """A review holds for what was looked at: not for a surface of older voxels, nor for one that was
    corrected since."""
    if mask is None:
        return _Review(None)
    if outdated:
        return _Review("unreviewed")
    if builds.is_build(mesh, current):
        return _Review(review_of_the_voxels(mesh, mask.review_status, mask.structure))
    if mesh.reviewed_version_id == current.id:
        return _Review("approved", own=True)
    return _Review("unreviewed", changed=mask.review_status != "unreviewed")


def present(db: Session, meshes: Sequence[Mesh]) -> list[MeshOut]:
    """Everything holds for the current version, which need not be the one that was built last."""
    if not meshes:
        return []
    versions, masks = builds.Versions(db, meshes), _masks(db, meshes)
    sources = {mesh.id: versions.source(mesh, mesh.current_version_id) for mesh in meshes}
    voxels = {
        mesh.id: (mesh.segmentation_id or "", source.mask_sha256 or "")
        for mesh in meshes
        if (source := sources[mesh.id]) is not None
    }
    known_shares = _edited_shares(db, set(voxels.values()))
    without_mask = _without_mask(db, meshes, versions, sources)
    result = []
    for mesh in meshes:
        current, source = versions.rows[mesh.current_version_id], sources[mesh.id]
        mask = masks.get(mesh.segmentation_id or "")
        lay = without_mask.get(mesh.current_version_id)
        outdated = moved = lay is not None and lay.moved
        share, place = None, mask.series.to_world if mask else lay and lay.now
        if source is not None:  # the version knows the share, too, once the segmentation was deleted
            share = known_shares.get(voxels[mesh.id], source.edited_fraction)
            if mask is not None:
                outdated = source.differs_from(mask.version, mask.series)
                moved = bool(source.to_world) and not same_matrix(source.to_world, mask.series.to_world)
            behind = versions.elsewhere(mesh, place) if place else []
        else:
            every = ((version_id, without_mask.get(version_id)) for version_id in versions.every(mesh))
            behind = [version_id for version_id, its in every if its is not None and its.moved]
        review = _review_of(mesh, current, mask, outdated)
        result.append(
            MeshOut(
                id=mesh.id,
                case_id=mesh.case_id,
                plan_id=mesh.plan_id,
                parent_mesh_id=mesh.parent_mesh_id,
                segmentation_id=mesh.segmentation_id,
                name=mesh.name,
                structure=mesh.structure,
                group=mesh.group,
                color=mesh.color,
                opacity=mesh.opacity,
                origin=mesh.origin,  # type: ignore[arg-type]
                source_method=source.method if source else None,  # type: ignore[arg-type]
                source_edited_fraction=share,
                review_status=review.status,  # type: ignore[arg-type]
                changed_since_review=review.changed,
                reviewed_by=person(mesh.reviewer) if review.own else None,
                reviewed_at=mesh.reviewed_at if review.own else None,
                owner_only=mesh.owner_only,
                original_version=present_version(versions.rows[mesh.original_version_id]),
                current_version=present_version(current),
                reconstruction_ids=versions.reconstructions(mesh),
                version_count=len(versions.every(mesh)),
                outdated=outdated,
                left_behind=moved,
                left_behind_ids=behind,
                created_at=mesh.created_at,
                updated_at=mesh.updated_at,
            )
        )
    return result


def list_of(db: Session, case_id: str, plan_id: str | None = None) -> list[Mesh]:
    query = select(Mesh).where(Mesh.case_id == case_id, Mesh.deleted_at.is_(None))
    if plan_id is None:
        query = query.where(Mesh.plan_id.is_(None))
    else:
        query = query.where(Mesh.plan_id.is_(None) | (Mesh.plan_id == plan_id))
    return list(db.scalars(query.order_by(Mesh.created_at, Mesh.id)))
