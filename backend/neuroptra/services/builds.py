"""What the versions of a surface were built from (docs/API.md section 9).

A surface shows the voxels of a segmentation, at the place where their series lay when it was built. Both can
change, and a surface can be built several times. So every version that was built keeps in its ``quality``
what it was built from. A correction and a surgical step rest on the build that they were made from: their
parents lead to it, and what is known about its voxels holds for them, too.
"""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass
from typing import Any

from sqlalchemy import select

from neuroptra.db import Session
from neuroptra.models import Mesh, MeshVersion, Segmentation, SegmentationVersion, Series
from neuroptra.services.values import same_matrix

BUILT_FROM = "built_from"  # in MeshVersion.quality
# Also there, in the first version of a surface that was imported: where the series lay that was named for it
PLACED_WITH = "placed_with"
# In the limitations of a mask that was made from a simulated surface, which is how such a mask is recognized,
# and in the notes of a surface that was built from one
SIMULATED = (
    "Made from a simulated surface. It shows the result of a surgical step, not the anatomy in the images."
)


def is_simulated(segmentation: Segmentation) -> bool:
    """Whether a mask shows the result of a surgical step instead of the images."""
    return SIMULATED in segmentation.limitations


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
        "method": version.method,
        "series_id": series.id,
        "to_world": series.to_world,
    }
    if aligned is not None:
        kept["aligned"] = aligned
    if version.edited_fraction is not None:
        kept |= {"edited_fraction": version.edited_fraction, "began": began}
    return kept | {"simulated": True} if is_simulated(segmentation) else kept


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
class Source:
    """The voxels behind a version. None stands for what nothing tells."""

    method: str | None
    mask_sha256: str | None = None
    to_world: list[list[float]] | None = None  # where their series lay
    series_id: str | None = None
    aligned: bool | None = None  # whether that place was known then
    edited_fraction: float | None = None  # how much of them a person had changed
    began: str | None = None  # how the mask was made that this person has changed

    def differs_from(self, version: SegmentationVersion, series: Series) -> bool:
        """Whether the segmentation shows something else by now, or elsewhere. Also when nothing tells."""
        return self.mask_sha256 != version.sha256 or not same_matrix(self.to_world, series.to_world)


def _kept(build: MeshVersion) -> Source:
    kept = build.quality[BUILT_FROM]
    more = (kept.get(name) for name in ("series_id", "aligned", "edited_fraction", "began"))
    return Source(kept["method"], kept["mask_sha256"], kept["to_world"], *more)


class Versions:
    """The versions of some surfaces and what they rest on, read with two queries for all of them."""

    def __init__(self, db: Session, meshes: Sequence[Mesh]) -> None:
        by_id, of = {mesh.id: mesh for mesh in meshes}, MeshVersion
        columns = select(of.id, of.mesh_id, of.kind, of.parent_version_id).order_by(of.number)
        self._listed: dict[str, list[Any]] = {mesh_id: [] for mesh_id in by_id}
        self._parents: dict[str, str | None] = {}
        for row in db.execute(columns.where(of.mesh_id.in_(by_id))):
            self._listed[row.mesh_id].append(row)
            self._parents[row.id] = row.parent_version_id
        # Plans can have left hundreds of steps. Of those, no more than the above is needed
        shown = {mesh.original_version_id for mesh in meshes} | {mesh.current_version_id for mesh in meshes}
        whole = (of.kind != "simulated") | of.plan_id.is_(None) | of.id.in_(shown)
        query = select(of).where(of.mesh_id.in_(by_id), whole).order_by(of.number)
        self.rows = {version.id: version for version in db.scalars(query)}
        self._builds: dict[str, dict[str, MeshVersion]] = {mesh_id: {} for mesh_id in by_id}
        for version in self.rows.values():
            if is_build(by_id[version.mesh_id], version):
                self._builds[version.mesh_id][version.id] = version

    def count(self, mesh: Mesh) -> int:
        return len(self._listed[mesh.id])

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
            return _kept(build)
        # From before versions kept it. The mesh knows it for its last build. As long as none has kept it,
        # that is the newest one, unless the voxels were changed back to exactly what an older one shows
        known = [_kept(item) for item in builds if BUILT_FROM in item.quality]
        last = Source(mesh.source_method, mesh.source_mask_sha256, mesh.source_to_world)
        if build is builds[-1] and not known:
            return last
        # An earlier mask of the same segmentation. If a later one is an estimate, so was this one
        estimated = any(source.method == "estimated" for source in (*known, last))
        return Source("estimated" if estimated else None)

    def series_of(self, mesh: Mesh) -> str:
        """The series whose voxels a surface shows, by what its builds have kept. Empty if nothing tells."""
        kept = (build.quality.get(BUILT_FROM) or {} for build in self.builds(mesh))
        return next((found["series_id"] for found in kept if found.get("series_id")), "")

    def sources(self, mesh: Mesh) -> list[Source]:
        """The voxels behind all builds of a surface. A piece of it does not say from which one it was cut."""
        found = (self.source(mesh, version_id) for version_id in self._builds[mesh.id])
        return [source for source in found if source is not None]
