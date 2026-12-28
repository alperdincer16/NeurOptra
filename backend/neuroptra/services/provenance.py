"""What is stored about the images behind a surface (docs/API.md section 12).

A surface that was built from a segmentation shows its voxels where the series lay at that time. A mesh
stores both only for the last time it was built. An earlier version can come from other voxels: its label
says from which or, for the first one, what was there before it. It can also come from another place, and
nothing tells where that was.
"""

from __future__ import annotations

import math
import re
from collections.abc import Collection, Iterable, Sequence
from dataclasses import dataclass
from typing import Any

from sqlalchemy import select

from neuroptra.db import Session
from neuroptra.models import Case, Job, Mesh, MeshVersion, Segmentation, SegmentationVersion, Series
from neuroptra.services import surfaces
from neuroptra.services.placement import Placement
from neuroptra.services.values import IDENTITY, same_matrix

_IMPORTED = (
    "The coordinates of the imported file. Nothing says whether they are those of the images of this case."
)
_PLANNED = "Made in a plan. Nothing says whether it comes from the images of this case."
_DELETED = (
    "The segmentation it was built from was deleted. Nothing says where its images lie in the case world."
)
_OWN = "In the coordinates of its own series, which is not aligned with the reference series."
_NOT_CONFIRMED = (
    "Its series is not aligned with the reference series, so its place in the case world is not confirmed."
)
_BEFORE = "It lies where its series lay when it was built. The series has been placed anew since."
_BUILT_AGAIN = (
    "Its model was built more than once. Nothing says where its series lay when this version was made."
)
# How a version is called that was built from the voxels again (jobs/handlers/mesh.py)
_REBUILT = re.compile(r"Rebuilt from segmentation version (\d+)")


@dataclass(frozen=True, slots=True)
class Provenance:
    """What is known about the images behind a surface. None stands for what nothing tells."""

    method: str | None = None  # how its segmentation was made, or "imported"
    aligned: bool | None = None  # whether the place of its series in the case is known
    outdated: bool | None = None  # whether its segmentation shows something else by now, or elsewhere
    coordinates: str = ""  # where it lies, if that is not simply the case world


@dataclass(frozen=True, slots=True)
class Version:
    """A stored version of a surface, without what it looks like."""

    id: str
    mesh_id: str
    kind: str
    volume_ml: float | None
    parent_version_id: str | None


def versions_of(db: Session, case_id: str) -> dict[str, Version]:
    """All versions of all surfaces of a case by their ids, those of deleted surfaces included."""
    columns = select(
        MeshVersion.id,
        MeshVersion.mesh_id,
        MeshVersion.kind,
        MeshVersion.volume_ml,
        MeshVersion.parent_version_id,
    )
    return {row.id: Version(*row) for row in db.execute(columns.where(MeshVersion.case_id == case_id))}


# --------------------------------------------------------------------- what a version was built from


@dataclass(frozen=True, slots=True)
class _Source:
    """The voxels behind a version, as far as anything tells about them."""

    method: str | None
    outdated: bool | None
    there: bool | None  # whether their series still lies where it lay


def _builds(db: Session, mesh_ids: Collection[str]) -> dict[str, list[Any]]:
    """The versions of each surface that were built from a mask, not those that a person has corrected."""
    of = MeshVersion
    query = select(of.mesh_id, of.id, of.kind, of.label, of.quality, of.created_at)
    found: dict[str, list[Any]] = {}
    for row in db.execute(query.where(of.mesh_id.in_(mesh_ids), of.kind != "simulated").order_by(of.number)):
        if row.kind == "original" or "algorithm" in row.quality:  # how the surface was built from the voxels
            found.setdefault(row.mesh_id, []).append(row)
    return found


def _masks(db: Session, segmentation_ids: Collection[str]) -> dict[str, list[Any]]:
    """The versions of each segmentation, the present one last."""
    of = SegmentationVersion
    query = select(
        of.segmentation_id, of.version, of.method, of.sha256, of.voxel_count, of.volume_ml, of.created_at
    )
    found: dict[str, list[Any]] = {}
    for row in db.execute(query.where(of.segmentation_id.in_(segmentation_ids)).order_by(of.version)):
        found.setdefault(row.segmentation_id, []).append(row)
    return found


def _behind(build: Any, masks: Sequence[Any]) -> list[Any]:
    """The masks that a version can have been built from.

    One that was built again is called after its mask. The first one shows a mask that was there before it,
    and says how much its voxels measured.
    """
    if named := _REBUILT.fullmatch(build.label):
        return [mask for mask in masks if mask.version == int(named[1])]
    before = [mask for mask in masks if mask.voxel_count and mask.created_at <= build.created_at]
    size = build.quality.get("voxel_volume_mm3", 0.0)
    return [mask for mask in before if math.isclose(mask.volume_ml * 1000, size, rel_tol=1e-6)] or before


def _last_jobs(db: Session, case: Case) -> dict[str, str]:
    """The version that the last job has left for each surface. It can be one that was there before."""
    query = select(Job.result).where(Job.case_id == case.id, Job.kind == "mesh", Job.status == "done")
    results = [result for result in db.scalars(query.order_by(Job.updated_at)) if result]
    return {result["mesh_id"]: result["mesh_version_id"] for result in results}


def _agreed(values: Iterable[Any]) -> Any:
    """What holds in every case, or None."""
    found = set(values)
    return found.pop() if len(found) == 1 else None


def _last(mesh: Mesh, behind: dict[str, list[Any]], jobs: dict[str, str]) -> str | None:
    """The version that a surface was last built as. What the mesh stores about its source holds for it."""
    if len(behind) == 1:
        return next(iter(behind))
    if (left := jobs.get(mesh.id)) in behind:
        return left
    # The jobs of a case are not copied with it. The mesh still knows the mask of the last one
    known = mesh.source_mask_sha256
    return _agreed(key for key, masks in behind.items() if any(mask.sha256 == known for mask in masks))


def _sources(
    db: Session, case: Case, meshes: Sequence[Mesh], series: dict[str, Series | None]
) -> dict[str, dict[str, _Source]]:
    """What is known about each version that was built from a mask, by the mesh and the version."""
    built = _builds(db, [mesh.id for mesh in meshes])
    again = [mesh for mesh in meshes if len(built.get(mesh.id, ())) > 1]
    masks = _masks(db, {mesh.segmentation_id for mesh in again if mesh.segmentation_id})
    jobs = _last_jobs(db, case) if again else {}
    outdated = {item.id: item.outdated for item in surfaces.present(db, meshes)}
    found: dict[str, dict[str, _Source]] = {}
    for mesh in meshes:
        own, place = masks.get(mesh.segmentation_id or "", []), series[mesh.id]
        behind = {build.id: _behind(build, own) for build in built.get(mesh.id, ())}
        found[mesh.id] = {
            key: _Source(
                _agreed(mask.method for mask in some),
                # Other voxels are out of date wherever they lay. The same ones can lie elsewhere by now
                True if some and all(mask.sha256 != own[-1].sha256 for mask in some) else None,
                None,
            )
            for key, some in behind.items()
        }
        if (last := _last(mesh, behind, jobs)) is not None:
            there = place is not None and same_matrix(mesh.source_to_world, place.to_world)
            found[mesh.id][last] = _Source(mesh.source_method, outdated[mesh.id], there)
    return found


def trace(db: Session, case: Case, version_ids: Iterable[str]) -> dict[str, Provenance]:
    """Follows versions back to their images, those that a plan has made through what they were cut from."""
    versions = versions_of(db, case.id)
    meshes = {mesh.id: mesh for mesh in db.scalars(select(Mesh).where(Mesh.case_id == case.id))}

    def root_of(version: Version) -> Mesh | None:
        mesh = meshes.get(version.mesh_id)
        while mesh is not None and mesh.origin == "simulation":
            mesh = meshes.get(mesh.parent_mesh_id or "")
        return mesh

    shown = {key: versions[key] for key in version_ids if key in versions}
    roots = {key: root_of(version) for key, version in shown.items()}
    imaged = {mesh.id: mesh for mesh in roots.values() if mesh is not None and mesh.origin == "imaging"}
    placement = Placement(db, case)
    aligned, has_images = placement.aligned(), placement.reference is not None
    query = select(Segmentation.id, Segmentation.series_id).where(Segmentation.case_id == case.id)
    series_ids = {row[0]: row[1] for row in db.execute(query)}
    series = {
        mesh.id: placement.series.get(series_ids.get(mesh.segmentation_id or "", ""))
        for mesh in imaged.values()
    }
    sources = _sources(db, case, list(imaged.values()), series)

    def follow(version: Version, root: Mesh | None) -> Provenance:
        if root is None:
            return Provenance(coordinates=_PLANNED if has_images else "")
        if root.id not in imaged:
            return Provenance("imported", coordinates=_IMPORTED if has_images else "")
        built, base = sources[root.id], version
        while base.id not in built and base.parent_version_id in versions:
            base = versions[base.parent_version_id]
        # A piece says what it was cut from, but not which version of it
        possible = [built[base.id]] if base.id in built else list(built.values())
        method = _agreed(source.method for source in possible)
        place = series[root.id]
        if place is None:
            return Provenance(method, coordinates=_DELETED)
        there = _agreed(source.there for source in possible)
        if place.id not in aligned:
            words = _OWN if there and same_matrix(place.to_world, IDENTITY) else _NOT_CONFIRMED
        else:
            words = _BUILT_AGAIN if there is None else "" if there else _BEFORE
        outdated = _agreed(source.outdated for source in possible)
        return Provenance(method, place.id in aligned, outdated, words)

    return {key: follow(version, roots[key]) for key, version in shown.items()}
