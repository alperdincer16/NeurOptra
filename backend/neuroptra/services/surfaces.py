"""Meshes and their versions (docs/API.md section 9).

Geometry is never changed. A mesh has one original version, any number of corrections
(``edited``), one of which may be current, and surgical steps (``simulated``), which belong to
plans and never become current. All numbers are measured here, not taken from the client.
"""

from __future__ import annotations

import hashlib
from collections.abc import Iterable, Sequence
from dataclasses import dataclass

from sqlalchemy import func, select

from neuroptra import clock, engine
from neuroptra.db import Session, new_id
from neuroptra.imaging.types import Deviation, MeshGeometry, MeshMetrics
from neuroptra.models import Blob, Mesh, MeshVersion, Segmentation, SegmentationVersion, Series
from neuroptra.schemas.imaging import MeshOut, MeshVersionOut
from neuroptra.services.masks import is_outdated, person
from neuroptra.services.values import finite, one_line, plain_json
from neuroptra.storage.vault import CaseVault

PREVIEW_TRIANGLES = 20_000
CORRECTION_TOLERANCE_MM = 1.0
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
    return StoredGeometry(
        sha256=hashlib.sha256(encoded).hexdigest(),
        blob=vault.write("geometry", [encoded], compress=True),
        preview=small,
        metrics=metrics or engine.mesh_metrics(geometry),
        deviation=deviation,
        notes=tuple(notes),
    )


def read_geometry(vault: CaseVault, blob: Blob) -> MeshGeometry:
    return engine.decode_npmg(bytes(vault.read(blob)))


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
    """Adds geometry to a mesh, which must be locked. Corrections become current."""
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
    mesh.updated_at = clock.utcnow()
    if kind != "simulated":
        mesh.current_version_id = version.id
    db.flush()
    return version


def same_geometry(db: Session, mesh_id: str, sha256: str, kind: str) -> MeshVersion | None:
    """An existing version with this geometry that can stand in for a new one of this kind.

    A correction may only reuse the original or another correction, because it becomes current
    and a simulated version must not. A surgical step may reuse anything.
    """
    query = select(MeshVersion).where(MeshVersion.mesh_id == mesh_id, MeshVersion.sha256 == sha256)
    if kind == "edited":
        query = query.where(MeshVersion.kind != "simulated")
    return db.scalars(query.order_by(MeshVersion.number).limit(1)).first()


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
class _Source:
    review_status: str
    outdated: bool


def _sources(db: Session, meshes: Sequence[Mesh]) -> dict[str, _Source]:
    """Review status and freshness of the segmentations behind the meshes, by mesh id."""
    ids = {mesh.segmentation_id for mesh in meshes if mesh.segmentation_id}
    if not ids:
        return {}
    query = (
        select(Segmentation, SegmentationVersion, Series)
        .join(
            SegmentationVersion,
            (SegmentationVersion.segmentation_id == Segmentation.id)
            & (SegmentationVersion.version == Segmentation.version),
        )
        .join(Series, Series.id == Segmentation.series_id)
        .where(Segmentation.id.in_(ids))
    )
    found = {row[0].id: row for row in db.execute(query)}
    sources = {}
    for mesh in meshes:
        if (row := found.get(mesh.segmentation_id or "")) is not None:
            segmentation, version, series = row
            sources[mesh.id] = _Source(segmentation.review_status, is_outdated(mesh, version, series))
    return sources


def present(db: Session, meshes: Sequence[Mesh]) -> list[MeshOut]:
    if not meshes:
        return []
    ids = [mesh.id for mesh in meshes]
    wanted = {mesh.original_version_id for mesh in meshes} | {mesh.current_version_id for mesh in meshes}
    versions = {row.id: row for row in db.scalars(select(MeshVersion).where(MeshVersion.id.in_(wanted)))}
    counting = select(MeshVersion.mesh_id, func.count()).where(MeshVersion.mesh_id.in_(ids))
    counts: dict[str, int] = {row[0]: row[1] for row in db.execute(counting.group_by(MeshVersion.mesh_id))}
    sources = _sources(db, meshes)
    result = []
    for mesh in meshes:
        source = sources.get(mesh.id)
        # An approval holds for the voxels that were looked at, not for a surface of older ones
        review = ("unreviewed" if source.outdated else source.review_status) if source else None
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
                source_method=mesh.source_method,  # type: ignore[arg-type]
                review_status=review,  # type: ignore[arg-type]
                original_version=present_version(versions[mesh.original_version_id]),
                current_version=present_version(versions[mesh.current_version_id]),
                version_count=counts.get(mesh.id, 1),
                outdated=bool(source and source.outdated),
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
