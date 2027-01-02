"""What the versions of a surface were built from (docs/API.md section 9).

A surface shows the voxels of a segmentation, at the place where their series lay when it was built. Both can
change, and a surface can be built several times. So every version that was built keeps in its ``quality``
what it was built from. A correction and a surgical step rest on the build that they were made from: their
parents lead to it, and what is known about its voxels holds for them, too.
"""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import asdict, dataclass
from typing import Any

from sqlalchemy import Select, select

from neuroptra.db import Session
from neuroptra.imaging.types import CALLED_SIMULATED, TOLD
from neuroptra.models import Mesh, MeshVersion, Segmentation, SegmentationVersion, Series
from neuroptra.services.values import same_matrix

BUILT_FROM = "built_from"  # in MeshVersion.quality
# Also there, in the first version of a surface that was imported: where the series lay that was named for it
PLACED_WITH = "placed_with"
# There instead of that, if nobody named one while the series of the case did not all lie in one place
UNNAMED = "unnamed"
# Or this, if the case had no series then. It becomes the above once they do not all lie in one place
BEFORE_IMAGES = "before_images"
# And in every version of a piece of a surface: what that was built from or imported for. The surface can be
# gone before the piece is. It can also be built elsewhere, and the piece cut from it again
CUT_FROM = "cut_from"
# In it, if that is known: the version of the surface that was made from these voxels
BUILD = "version_id"
# There instead of ``to_world``, if the surface had been built in several places by then: all of them
PLACES = "places"
# In each of these once its series was deleted: where that lay last, and whether its place was known
DELETED = "deleted"
# In the limitations of a mask that was made from a simulated surface, which is how such a mask is recognized,
# and in the notes of a surface that was built from one
SIMULATED = (
    "Made from a simulated surface. It shows the result of a surgical step, not the anatomy in the images."
)


def is_simulated(segmentation: Segmentation) -> bool:
    """Whether a mask shows the result of a surgical step instead of the images."""
    return SIMULATED in segmentation.limitations


def is_called_simulated(segmentation: Segmentation) -> bool:
    """The same for a file that leaves and for the surface that is built from it, also if only the name of
    its own file has said so."""
    return is_simulated(segmentation) or CALLED_SIMULATED in segmentation.limitations


def method_of(segmentation: Segmentation, version: SegmentationVersion) -> str:
    """How the voxels of a version were made, for a file that leaves and for the surface that is built from
    them. An imported mask counts as what its own file has told of it. Like an estimate that was made here,
    it stays one until nothing of it is left."""
    said = " ".join(segmentation.limitations)
    if TOLD["estimated"] in said and version.edited_fraction != 1.0:
        return "estimated"
    return "automated" if TOLD["automated"] in said and version.method == "imported" else version.method


def record(
    segmentation: Segmentation,
    version: SegmentationVersion,
    series: Series,
    *,
    aligned: bool | None = None,
    began: str | None = None,
) -> dict[str, Any]:
    """What a version keeps about the voxels it was built from. ``series`` as it was then.

    The segmentation can be deleted, and the series with it. So this also says whether the series was
    ``aligned`` with the reference series and, of a mask that a person has changed, how it ``began``.
    """
    kept: dict[str, Any] = {
        "segmentation_version": version.version,
        "mask_sha256": version.sha256,
        "method": method_of(segmentation, version),
        "series_id": series.id,
        "to_world": series.to_world,
    }
    if aligned is not None:
        kept["aligned"] = aligned
    if version.edited_fraction is not None:
        kept |= {"edited_fraction": version.edited_fraction, "began": began}
    return kept | {"simulated": True} if is_called_simulated(segmentation) else kept


def was_built(mesh: Mesh) -> bool:
    """Whether a surface was made from voxels, also from those of a mask that shows a simulated surface."""
    return mesh.origin == "imaging" or mesh.source_mask_sha256 is not None


def is_build(mesh: Mesh, version: MeshVersion) -> bool:
    """Whether a version was made from voxels, not by a person and not by a step of a plan.

    Those from before versions kept what they were built from say at least how. And the first version of a
    surface from the images always was built.
    """
    first = mesh.origin == "imaging" and version.id == mesh.original_version_id
    return first or BUILT_FROM in version.quality or "algorithm" in version.quality


def may_be_current(version: MeshVersion) -> bool:
    """What a plan has made of a surface never becomes current. A build can, whatever its mask shows."""
    return version.kind != "simulated" or BUILT_FROM in version.quality


@dataclass(frozen=True, slots=True)
class Place:
    """Where a series lies, or where it lay when it was deleted."""

    to_world: list[list[float]]
    aligned: bool  # whether that place in the case is known


def last_place(kept: dict[str, Any]) -> Place | None:
    """What a record of the above, or that of a tract, says of its series once that was deleted."""
    return Place(**kept[DELETED]) if DELETED in kept else None


def remember_place(db: Session, series: Series, aligned: bool) -> None:
    """Before a series is deleted: what was made from it goes on knowing where it lay last.

    Otherwise a surface that it had left behind would look like one in the right place.
    """
    last = {DELETED: asdict(Place(series.to_world, aligned))}
    drawn = select(Mesh.id).join(Segmentation, Segmentation.id == Mesh.segmentation_id)
    shown = set(db.scalars(drawn.where(Segmentation.series_id == series.id)))
    for version in db.scalars(select(MeshVersion).where(MeshVersion.case_id == series.case_id)):
        for key in (BUILT_FROM, PLACED_WITH, CUT_FROM):
            kept = version.quality.get(key)
            # The first versions that kept what they were built from did not name the series
            if kept and kept.get("series_id", series.id if version.mesh_id in shown else None) == series.id:
                version.quality = {**version.quality, key: {**kept, **last}}


def placed_by_hand(case_id: str) -> Select[tuple[MeshVersion]]:
    """The versions of imported surfaces and of pieces. Only these can have the records ``PLACED_WITH`` and
    ``CUT_FROM``."""
    query = select(MeshVersion).join(Mesh, Mesh.id == MeshVersion.mesh_id)
    return query.where(Mesh.case_id == case_id, Mesh.origin != "imaging")


def unname(db: Session, case_id: str, *, unclear: bool = True) -> None:
    """Once the series of a case do not all lie in one place: nobody has said to which of them the surfaces
    belong that were imported before all of them. It is not ``unclear`` any more once they do so again."""
    for version in db.scalars(placed_by_hand(case_id)):
        for key in (PLACED_WITH, CUT_FROM):
            kept = version.quality.get(key, {})
            if BEFORE_IMAGES in kept:
                version.quality = {**version.quality, key: unnamed(kept, unclear)}


def unnamed(kept: dict[str, Any], unclear: bool) -> dict[str, Any]:
    """What a record of the above says from then on."""
    rest = {name: value for name, value in kept.items() if name != UNNAMED}
    return {**rest, UNNAMED: True} if unclear else rest


@dataclass(frozen=True, slots=True)
class Source:
    """The voxels behind a version. None stands for what nothing tells."""

    method: str | None
    mask_sha256: str | None = None
    to_world: list[list[float]] | None = None  # where their series lay
    series_id: str | None = None
    aligned: bool | None = None  # whether that place was known then
    edited_fraction: float | None = None  # how much of them a person had changed
    began: str | None = None  # how the mask was made that this person has changed
    last: Place | None = None  # of their series, if that was deleted

    def differs_from(self, version: SegmentationVersion, series: Series) -> bool:
        """Whether the segmentation shows something else by now, or elsewhere. Also when nothing tells."""
        return self.mask_sha256 != version.sha256 or not same_matrix(self.to_world, series.to_world)


_FIELDS = ("method", "mask_sha256", "to_world", "series_id", "aligned", "edited_fraction", "began")


def source_in(kept: dict[str, Any]) -> Source:
    """What one of the records above says."""
    return Source(*(kept.get(name) for name in _FIELDS), last_place(kept))


class Versions:
    """The versions of some surfaces and what they rest on, read with two queries for all of them."""

    def __init__(self, db: Session, meshes: Sequence[Mesh]) -> None:
        by_id, of = {mesh.id: mesh for mesh in meshes}, MeshVersion
        columns = select(of.id, of.mesh_id, of.kind, of.parent_version_id, of.quality[CUT_FROM].label("cut"))
        self._listed: dict[str, list[Any]] = {mesh_id: [] for mesh_id in by_id}
        self._parents: dict[str, str | None] = {}
        for row in db.execute(columns.where(of.mesh_id.in_(by_id)).order_by(of.number)):
            self._listed[row.mesh_id].append(row)
            self._parents[row.id] = row.parent_version_id
        self._cuts = {row.id: row.cut for listed in self._listed.values() for row in listed if row.cut}
        # Plans can have left hundreds of steps. Of those, no more than the above is needed
        shown = {mesh.original_version_id for mesh in meshes} | {mesh.current_version_id for mesh in meshes}
        whole = (of.kind != "simulated") | of.plan_id.is_(None) | of.id.in_(shown)
        query = select(of).where(of.mesh_id.in_(by_id), whole).order_by(of.number)
        self.rows = {version.id: version for version in db.scalars(query)}
        self._builds: dict[str, dict[str, MeshVersion]] = {mesh_id: {} for mesh_id in by_id}
        for version in self.rows.values():
            if is_build(by_id[version.mesh_id], version):
                self._builds[version.mesh_id][version.id] = version

    def every(self, mesh: Mesh) -> list[str]:
        """All versions, oldest first."""
        return [row.id for row in self._listed[mesh.id]]

    def builds(self, mesh: Mesh) -> list[MeshVersion]:
        """The versions that were made from voxels, oldest first."""
        return list(self._builds[mesh.id].values())

    def reconstructions(self, mesh: Mesh) -> list[str]:
        """The original and its corrections, oldest first. Whatever else there is, is simulated."""
        return [row.id for row in self._listed[mesh.id] if row.kind != "simulated"]

    def build_behind(self, mesh: Mesh, version_id: str) -> MeshVersion | None:
        """The build that a version rests on, which can be itself. None if there is none, or nothing tells."""
        builds = self._builds[mesh.id]
        node: str | None = version_id
        while node is not None:
            if node in builds:
                return builds[node]
            node = self._parents.get(node)
        # A version no longer knows what it was made from once that was deleted with its plan
        return next(iter(builds.values())) if len(builds) == 1 else None

    def source(self, mesh: Mesh, version_id: str) -> Source | None:
        """The voxels behind a version. None for a surface that was not built from any."""
        builds, build = list(self._builds[mesh.id].values()), self.build_behind(mesh, version_id)
        if not builds:
            return None
        if build is not None and BUILT_FROM in build.quality:
            return source_in(build.quality[BUILT_FROM])
        # From before versions kept it. The mesh knows it for its last build. As long as none has kept it,
        # that is the newest one, unless the voxels were changed back to exactly what an older one shows
        known = [source_in(item.quality[BUILT_FROM]) for item in builds if BUILT_FROM in item.quality]
        last = Source(mesh.source_method, mesh.source_mask_sha256, mesh.source_to_world)
        if build is builds[-1] and not known:
            return last
        # An earlier mask of the same segmentation. If a later one is an estimate, so was this one
        estimated = any(source.method == "estimated" for source in (*known, last))
        return Source("estimated" if estimated else None)

    def cut(self, mesh: Mesh, version_id: str) -> dict[str, Any] | None:
        """What a version of a piece keeps of the surface that it was cut from. None for everything else."""
        return self._cuts.get(version_id) or self._cuts.get(mesh.original_version_id)

    def series_of(self, mesh: Mesh) -> str:
        """The series whose voxels a surface shows, by what its builds have kept. Empty if nothing tells."""
        kept = (build.quality.get(BUILT_FROM) or {} for build in self.builds(mesh))
        return next((found["series_id"] for found in kept if found.get("series_id")), "")

    def elsewhere(self, mesh: Mesh, place: list[list[float]]) -> list[str]:
        """The versions of every kind that go back to voxels which did not lie here, oldest first. One counts
        as such also if nothing tells where its voxels lay, or to which of several builds it goes back."""
        here = {}
        for version_id in self._builds[mesh.id]:
            source = self.source(mesh, version_id)
            here[version_id] = source is not None and same_matrix(source.to_world, place)
        if all(here.values()):
            return []
        behind = ((version_id, self.build_behind(mesh, version_id)) for version_id in self.every(mesh))
        return [version_id for version_id, build in behind if build is None or not here[build.id]]

    def sources(self, mesh: Mesh) -> list[Source]:
        """The voxels behind all builds of a surface, for a piece that does not say from which it was cut."""
        found = (self.source(mesh, version_id) for version_id in self._builds[mesh.id])
        return [source for source in found if source is not None]


def name_series(db: Session, segmentations: Sequence[Segmentation]) -> None:
    """Before segmentations are deleted: the first versions did not keep what they were built from, or not the
    series. Their mesh knows the one and the segmentation the other, and nothing leads from one to the other
    any more once that is gone."""
    series = {item.id: item.series_id for item in segmentations}
    meshes = db.scalars(select(Mesh).where(Mesh.segmentation_id.in_(series))).all()
    versions = Versions(db, meshes)
    for mesh in meshes:
        builds = versions.builds(mesh)
        for build in builds:
            kept = build.quality.get(BUILT_FROM)
            if kept is None and len(builds) == 1 and mesh.source_to_world:
                kept = {"mask_sha256": mesh.source_mask_sha256, "to_world": mesh.source_to_world}
                kept |= {"method": mesh.source_method} if mesh.source_method else {}
            if kept is not None and "series_id" not in kept:
                named = {**kept, "series_id": series[str(mesh.segmentation_id)]}
                build.quality = {**build.quality, BUILT_FROM: named}


def tells_place(kept: dict[str, Any] | None) -> bool:
    """Whether the record of a piece says where it lies. The structure that it was cut from can be built again
    at another place, and the piece does not go there. It does not say so if nobody had to name a series."""
    return kept is not None and not {"to_world", PLACES, UNNAMED}.isdisjoint(kept)


def places_in(kept: dict[str, Any]) -> list[list[list[float]]]:
    """Where its series can have lain. Once it lies in none of these, the surface was left behind."""
    return kept.get(PLACES) or [kept["to_world"]]


def cut_of(db: Session, mesh: Mesh, version: MeshVersion) -> dict[str, Any] | None:
    """What a version of a piece keeps of the surface that it was cut from. Without a record of its own, it
    lies where the first version does."""
    first = db.get_one(MeshVersion, mesh.original_version_id)
    return version.quality.get(CUT_FROM) or first.quality.get(CUT_FROM)


def cut_from(db: Session, parent: Mesh, version: MeshVersion | None) -> dict[str, Any] | None:
    """What a piece keeps of the surface that it is cut or copied from, or of what that was cut from. None if
    nothing tells where that lay.

    If nobody has said from which ``version`` of the surface, this is only what holds for all of its builds.
    """
    while not was_built(parent) and parent.origin == "simulation":
        known = version or db.get_one(MeshVersion, parent.original_version_id)
        if (kept := cut_of(db, parent, known)) is not None or parent.parent_mesh_id is None:
            return kept
        parent, version = db.get_one(Mesh, parent.parent_mesh_id), None
    if not was_built(parent):
        named = db.get_one(MeshVersion, parent.original_version_id).quality.get(PLACED_WITH)
        return {"imported": True, **(named or {})}
    versions = Versions(db, [parent])
    build = versions.build_behind(parent, version.id if version else "")
    behind = versions.source(parent, build.id) if build else None
    sources = [behind] if behind else versions.sources(parent)
    told = {name: [getattr(source, name) for source in sources] for name in _FIELDS}
    kept = {name: found[0] for name, found in told.items() if found and found.count(found[0]) == len(found)}
    segmentation = db.get(Segmentation, parent.segmentation_id) if parent.segmentation_id else None
    kept["series_id"] = segmentation.series_id if segmentation else versions.series_of(parent) or None
    if last := next((source.last for source in sources if source.last), None):
        kept[DELETED] = asdict(last)
    if "to_world" not in kept and sources and all(source.to_world for source in sources):
        kept[PLACES] = [source.to_world for source in sources]
    if build is not None:
        kept[BUILD] = build.id
    return {name: value for name, value in kept.items() if value is not None}
