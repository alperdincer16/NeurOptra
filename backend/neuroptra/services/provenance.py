"""What is stored about the images behind a surface (docs/API.md section 12).

A surface that was built from a segmentation shows its voxels where the series lay at that time. Every
version keeps both (services/builds.py). For one from before versions did that, the mesh stores them only if
it was the last to be built. An earlier one can come from other voxels: its label says from which or, for the
first one, what was there before it. It can also come from another place, and nothing tells where that was.
"""

from __future__ import annotations

import math
import re
from collections.abc import Collection, Iterable, Sequence
from dataclasses import dataclass, replace
from datetime import datetime
from typing import Any

from sqlalchemy import select

from neuroptra.db import Session
from neuroptra.models import Case, Job, Mesh, MeshVersion, Segmentation, SegmentationVersion, Series
from neuroptra.services import builds
from neuroptra.services.masks import UNEDITED
from neuroptra.services.placement import Placement
from neuroptra.services.values import IDENTITY, same_matrix
from neuroptra.services.wording import METHOD, NOT_KNOWN

_IMPORTED = (
    "The coordinates of the imported file. Nothing says whether they are those of the images of this case."
)
_MOVED_ALONG = (
    "The coordinates of the imported file, moved in the same way as the series that it belongs to. Nothing "
    "else says whether it lies where the images of this case show it."
)
_PLANNED = "Made in a plan. Nothing says whether it comes from the images of this case."
_DELETED = (
    "The segmentation it was built from was deleted. Nothing says where its images lie in the case world."
)
_GONE = "Its series was deleted. It lies where the series lay then."
_OWN = "In the coordinates of its own series, which is not aligned with the reference series."
_NOT_CONFIRMED = (
    "Its series is not aligned with the reference series, so its place in the case world is not confirmed."
)
_NEVER_CONFIRMED = (
    "Its series was deleted since, and nothing tells how that was aligned with the reference series. So its "
    "place in the case world is not confirmed."
)
_UNNAMED = (
    "The coordinates of the imported file. No series was named for it when it was imported, so its place in "
    "the case world is not confirmed."
)
_BEFORE = "It lies where its series lay when it was built. The series has been placed anew since."
_IMPORTED_BEFORE = "It lies where its series lay when it was imported. The series has been placed anew since."
_BUILT_AGAIN = (
    "Its model was built more than once. Nothing says where its series lay when this version was made."
)
# How a version is called that was built from the voxels again (jobs/handlers/mesh.py)
_REBUILT = re.compile(r"Rebuilt from segmentation version (\d+)")


@dataclass(frozen=True, slots=True)
class Edited:
    """What a person has changed of a mask that was found, estimated or imported."""

    started: str | None  # how that one was made
    share: float  # of the voxels


@dataclass(frozen=True, slots=True)
class Provenance:
    """What is known about the images behind a surface. None stands for what nothing tells."""

    method: str | None = None  # how its segmentation was made, or "imported"
    aligned: bool | None = None  # whether the place of its series in the case is known
    outdated: bool | None = None  # whether its segmentation shows something else by now, or elsewhere
    coordinates: str = ""  # where it lies, if that is not simply the case world
    changed: bool | None = None  # why it is outdated: its segmentation has other voxels by now
    moved: bool | None = None  # or its series was placed anew
    edited: Edited | None = None  # also None if nobody has edited its segmentation
    corrected: bool = False  # the surface itself was changed since it was built, by a person or a plan
    unnamed: bool = False  # not aligned, because nobody has said to which series an imported surface belongs

    @property
    def estimated(self) -> bool:
        """Whether it is an estimate, or was cut from one: no image shows it."""
        return self.method == "estimated"


def _of_the_voxels(share: float) -> str:
    """Rounded, but never to none of them or to all."""
    percent = round(share * 100)
    words = "less than 1%" if percent == 0 else "more than 99%" if percent == 100 else f"{percent}%"
    return f"{words} of the voxels"


def source_of(known: Provenance, kind: str) -> str:
    """Where a version of a structure comes from, in words. That a plan has made it is said elsewhere."""
    source, edited = METHOD.get(known.method or "", NOT_KNOWN), known.edited
    if edited is not None and edited.started and edited.share < 1:  # of which something is left
        source = f"{METHOD[edited.started]}, then edited ({_of_the_voxels(edited.share)})"
    # A surface that was built again counts as edited, too, but no person has changed it
    if kind == "edited" and known.corrected and source != "Edited":
        return f"{source}, model edited"
    return source


@dataclass(frozen=True, slots=True)
class Version:
    """A stored version of a surface, without what it looks like."""

    id: str
    mesh_id: str
    kind: str
    volume_ml: float | None
    parent_version_id: str | None
    bounds: list[list[float]]
    number: int
    created_at: datetime
    quality: dict[str, Any]

    @property
    def center(self) -> tuple[float, ...]:
        return tuple((low + high) / 2 for low, high in zip(*self.bounds, strict=True))


def versions_of(db: Session, case_id: str) -> dict[str, Version]:
    """All versions of all surfaces of a case by their ids, those of deleted surfaces included."""
    columns = select(
        MeshVersion.id,
        MeshVersion.mesh_id,
        MeshVersion.kind,
        MeshVersion.volume_ml,
        MeshVersion.parent_version_id,
        MeshVersion.bounds,
        MeshVersion.number,
        MeshVersion.created_at,
        MeshVersion.quality,
    )
    return {row.id: Version(*row) for row in db.execute(columns.where(MeshVersion.case_id == case_id))}


# --------------------------------------------------------------------- what a version was built from


@dataclass(frozen=True, slots=True)
class _Source:
    """The voxels behind a version, as far as anything tells about them."""

    method: str | None
    changed: bool | None  # whether the segmentation has others by now
    moved: bool | None  # whether their series no longer lies where it lay
    edited: Edited | None
    # Whether their series was aligned when it was deleted or, if nothing says that, when they were built
    aligned: bool | None = None

    @property
    def outdated(self) -> bool | None:
        # Other voxels are out of date wherever they lay. The same ones can lie elsewhere by now
        if self.changed or self.moved:
            return True
        return None if self.changed is None or self.moved is None else False


def _masks(db: Session, segmentation_ids: Collection[str]) -> dict[str, list[Any]]:
    """The versions of each segmentation, the present one last."""
    of = SegmentationVersion
    query = select(
        of.segmentation_id,
        of.version,
        of.method,
        of.edited_fraction,
        of.sha256,
        of.voxel_count,
        of.volume_ml,
        of.created_at,
    )
    found: dict[str, list[Any]] = {}
    for row in db.execute(query.where(of.segmentation_id.in_(segmentation_ids)).order_by(of.version)):
        found.setdefault(row.segmentation_id, []).append(row)
    return found


def _edited(mask: Any, masks: Sequence[Any]) -> Edited | None:
    """What a person has changed of the last mask before it that nobody had touched."""
    if mask.edited_fraction is None:
        return None
    if mask.method in UNEDITED:  # an estimate that was edited is still called one
        return Edited(mask.method, mask.edited_fraction)
    untouched = [item for item in masks if item.method in UNEDITED and item.edited_fraction is None]
    started = [item.method for item in untouched if item.version < mask.version]
    return Edited(started[-1] if started else None, mask.edited_fraction)


def _behind(build: MeshVersion, masks: Sequence[Any]) -> list[Any]:
    """The masks that a version can have been built from which does not say so itself.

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


def _now(source: builds.Source, own: Sequence[Any], series: Series | None) -> _Source:
    """What a version has kept, compared with the masks of its segmentation and with its series. One that was
    deleted counts as it was then."""
    mask = next((mask for mask in reversed(own) if mask.sha256 == source.mask_sha256), None)
    share = source.edited_fraction  # the version knows it, too, once the segmentation was deleted
    place = series or source.last
    return _Source(
        source.method,
        source.mask_sha256 != own[-1].sha256 if own else None,
        None if place is None else not same_matrix(source.to_world, place.to_world),
        _edited(mask, own) if mask else None if share is None else Edited(source.began, share),
        (source.last or source).aligned,
    )


def _sources(
    db: Session,
    case: Case,
    meshes: Sequence[Mesh],
    series: dict[str, Series | None],
    versions: builds.Versions,
) -> dict[str, dict[str, _Source]]:
    """What is known about each version that was built from a mask, by the mesh and the version."""
    masks = _masks(db, {mesh.segmentation_id for mesh in meshes if mesh.segmentation_id})
    kept = {
        mesh.id: [item.id for item in versions.builds(mesh) if builds.BUILT_FROM in item.quality]
        for mesh in meshes
    }
    unclear = any(not kept[mesh.id] and len(versions.builds(mesh)) > 1 for mesh in meshes)
    jobs = _last_jobs(db, case) if unclear else {}
    found: dict[str, dict[str, _Source]] = {}
    for mesh in meshes:
        own, place = masks.get(mesh.segmentation_id or "", []), series[mesh.id]
        behind = {build.id: _behind(build, own) for build in versions.builds(mesh)}
        found[mesh.id] = {
            key: _Source(
                _agreed(mask.method for mask in some),
                _agreed(mask.sha256 != own[-1].sha256 for mask in some),
                None,
                _agreed(_edited(mask, own) for mask in some),
            )
            for key, some in behind.items()
        }
        known = {key: versions.source(mesh, key) for key in kept[mesh.id]}
        if not known and (last := _last(mesh, behind, jobs)) is not None:
            known[last] = builds.Source(mesh.source_method, mesh.source_mask_sha256, mesh.source_to_world)
        found[mesh.id].update({key: _now(source, own, place) for key, source in known.items()})
    return found


def _noted(db: Session, meshes: Sequence[Mesh]) -> dict[str, dict[str, Any]]:
    """What the first versions of imported surfaces and of pieces have kept of their series, by the mesh."""
    first = MeshVersion.id.in_({mesh.original_version_id for mesh in meshes})
    found = db.execute(select(MeshVersion.mesh_id, MeshVersion.quality).where(first))
    keys = (builds.PLACED_WITH, builds.CUT_FROM)
    return {row[0]: row[1][key] for row in found for key in keys if key in row[1]}


def trace(db: Session, case: Case, version_ids: Iterable[str]) -> dict[str, Provenance]:
    """Follows versions back to their images, those that a plan has made through what they were cut from."""
    versions = versions_of(db, case.id)
    meshes = {mesh.id: mesh for mesh in db.scalars(select(Mesh).where(Mesh.case_id == case.id))}

    def root_of(version: Version) -> Mesh | None:
        mesh = meshes.get(version.mesh_id)
        while mesh is not None and not (mesh.origin == "imported" or builds.was_built(mesh)):
            mesh = meshes.get(mesh.parent_mesh_id or "")
        return mesh

    shown = {key: versions[key] for key in version_ids if key in versions}
    roots = {key: root_of(version) for key, version in shown.items()}
    imaged = {mesh.id: mesh for mesh in roots.values() if mesh is not None and builds.was_built(mesh)}
    placement = Placement(db, case)
    aligned, has_images = placement.aligned(), placement.reference is not None
    query = select(Segmentation.id, Segmentation.series_id).where(Segmentation.case_id == case.id)
    series_ids = {row[0]: row[1] for row in db.execute(query)}
    behind = builds.Versions(db, list(imaged.values()))
    # Once the segmentation was deleted, what was built from it still names the series
    series = {
        mesh.id: placement.series.get(series_ids.get(mesh.segmentation_id or "") or behind.series_of(mesh))
        for mesh in imaged.values()
    }
    # A piece itself says where it lies, and what the surface was made from that it was cut from
    pieces = {item.mesh_id for key, item in shown.items() if roots[key] is not meshes[item.mesh_id]}
    named = [mesh for mesh in roots.values() if mesh is not None and mesh.id not in imaged]
    noted = _noted(db, [*named, *(meshes[key] for key in pieces)])
    sources = _sources(db, case, list(imaged.values()), series, behind)

    def imported(kept: dict[str, Any], corrected: bool) -> Provenance:
        if builds.UNNAMED in kept:
            return Provenance("imported", False, coordinates=_UNNAMED, corrected=corrected, unnamed=True)
        words = _IMPORTED if has_images else ""
        here = placement.series.get(kept.get("series_id", ""))
        place = builds.Place(here.to_world, here.id in aligned) if here else builds.last_place(kept)
        if place is None:
            return Provenance("imported", coordinates=words, corrected=corrected)
        # Somebody has said to which series it belongs. That alone proves nothing, but it can tell that
        # the surface lies in the wrong place
        moved = not same_matrix(kept["to_world"], place.to_world)
        apart = _NOT_CONFIRMED if here else _NEVER_CONFIRMED
        if has_images and not same_matrix(kept["to_world"], IDENTITY):
            words = _MOVED_ALONG
        words = _IMPORTED_BEFORE if moved else words if place.aligned else apart
        return Provenance(
            "imported",
            aligned=None if place.aligned else False,
            outdated=True if moved else None,
            coordinates=words,
            moved=moved,
            corrected=corrected,
        )

    def lying(kept: dict[str, Any], place: Series | None) -> _Source:
        """A piece of what was built in several places lies wrong once its series lies in none of them."""
        source = builds.source_in(kept)
        found = [_now(replace(source, to_world=there), (), place) for there in builds.places_in(kept)]
        return replace(found[0], moved=_agreed(item.moved for item in found))

    def follow(version: Version, root: Mesh | None) -> Provenance:
        kept = None
        if version.mesh_id in pieces:  # which can have been cut from several versions, one after the other
            kept = version.quality.get(builds.CUT_FROM) or noted.get(version.mesh_id)
        if kept is not None and "imported" in kept and (root is None or builds.tells_place(kept)):
            return imported(kept, corrected=True)
        if root is None:
            if kept is None:
                return Provenance(coordinates=_PLANNED if has_images else "")
            source, place = builds.source_in(kept), placement.series.get(kept.get("series_id", ""))
            if builds.tells_place(kept):
                behind_it = lying(kept, place)
            else:  # the builds of that surface lay in different places
                behind_it = replace(_now(source, (), place), moved=None)
            return built([behind_it], place, corrected=True)
        if root.id not in imaged:
            return imported(noted.get(root.id, {}), corrected=version.id != root.original_version_id)
        # A piece does not always say from which version it was cut
        build = behind.build_behind(root, version.id)
        known = sources[root.id].get(build.id if build else (kept or {}).get(builds.BUILD, ""))
        possible = [known] if known else list(sources[root.id].values())
        if kept is not None and builds.tells_place(kept):
            own = lying(kept, series[root.id])
            possible = [replace(source, moved=own.moved, aligned=own.aligned) for source in possible]
        return built(possible, series[root.id], corrected=build is None or build.id != version.id)

    def built(possible: Sequence[_Source], place: Series | None, corrected: bool) -> Provenance:
        method = _agreed(source.method for source in possible)
        edited = _agreed(source.edited for source in possible)
        moved = _agreed(source.moved for source in possible)
        if place is None:
            apart = _agreed(source.aligned for source in possible) is False
            there = {True: _BEFORE, False: _GONE, None: _DELETED}[moved]
            words, known = (_NEVER_CONFIRMED, False) if apart else (there, None)
            return Provenance(method, known, moved or None, words, None, moved, edited, corrected)
        if place.id not in aligned:
            there = moved is False and same_matrix(place.to_world, IDENTITY)
            words = _OWN if there else _NOT_CONFIRMED
        else:
            words = _BUILT_AGAIN if moved is None else _BEFORE if moved else ""
        outdated = _agreed(source.outdated for source in possible)
        changed = _agreed(source.changed for source in possible)
        known = place.id in aligned
        return Provenance(method, known, outdated, words, changed, moved, edited, corrected)

    return {key: follow(version, roots[key]) for key, version in shown.items()}
