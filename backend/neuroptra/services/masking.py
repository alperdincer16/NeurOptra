"""Masks made from surfaces.

A mask says where something lies in the images of a series and how it was found there. A surface can answer
both only for the voxels it was built from (see services/builds.py), so this asks for those.
"""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass, replace

import numpy as np
from sqlalchemy import select

from neuroptra import engine
from neuroptra.db import Session
from neuroptra.errors import conflict, invalid
from neuroptra.imaging.types import MaskArray
from neuroptra.models import Blob, Case, Mesh, MeshVersion, Segmentation, SegmentationVersion, Series
from neuroptra.services import builds, images, masks, surfaces
from neuroptra.services.builds import Place, Source
from neuroptra.services.masks import StoredMask
from neuroptra.services.placement import Placement
from neuroptra.services.values import same_matrix
from neuroptra.storage.vault import CaseVault

NOT_ALIGNED = (
    "This series is not aligned with the images that the surface belongs to, so a mask of it would lie at "
    "the wrong place. Register the series first, or choose another one."
)
MOVED = (
    "The images that this surface was built from were moved since, so a mask of it would lie at the wrong "
    "place. Build the surface again first."
)
MOVED_ALONE = (  # nobody can build it again without its segmentation
    "The images that this surface was built from were moved since, so a mask of it would lie at the wrong "
    "place. Its segmentation was deleted, so the structure has to be segmented again."
)
MOVED_FILE = (
    "The series that this surface was imported for was moved since, so a mask of it would lie at the wrong "
    "place. Import the surface again first."
)
MOVED_PIECE = (
    "The images that this piece was cut from were moved since, so a mask of it would lie at the wrong place. "
    "Build the surface again if it is out of date, then update the step that has cut the piece. If an update "
    "leaves this step as it is, make the step again."
)
NEVER_ALIGNED = (
    "The images that this surface belongs to were deleted, and nothing tells how they were aligned with the "
    "images of this case. So no mask can be made of it."
)
NOT_NAMED = (
    "No series was named for this surface when it was imported, so nothing tells where a mask of it would "
    "belong. Import it again and choose its series."
)
UNSURE = (
    "It is not known whether the images were moved after this surface was built, so this mask can lie at the "
    "wrong place. Compare it with the images before you use it."
)
BEFORE = "The estimate, before a person changed it"
_KIND = {"original": "", "edited": ", edited", "simulated": ", simulated"}


@dataclass(slots=True)
class Shown:
    """What a version of a surface shows, in the words of a segmentation."""

    mesh: Mesh
    version: MeshVersion
    surface: Blob
    method: str
    limitations: list[str]
    edited_fraction: float | None = None
    # What was estimated, if a person has changed it since: a mask, or the surface that was built from one
    estimate: Blob | None = None


def describe(db: Session, case: Case, mesh: Mesh, version: MeshVersion, series: Series) -> Shown:
    """Refuses images on which the surface would lie at the wrong place."""
    root = mesh
    while not builds.was_built(root) and root.parent_mesh_id is not None:
        root = db.get_one(Mesh, root.parent_mesh_id)  # a piece shows what it was cut from
    versions = builds.Versions(db, [root])
    # A piece itself says where it lies. It tells the rest as well if it knows from which version of the
    # structure it was cut, or once that structure is gone
    cut = builds.cut_of(db, mesh, version)
    if root is mesh:
        source = versions.source(mesh, version.id)
        sources = [source] if source else []
    elif cut is not None and builds.BUILD in cut:
        sources = [builds.source_in(cut)]
    else:
        sources = versions.sources(root)
    named = db.get_one(MeshVersion, root.original_version_id).quality.get(builds.PLACED_WITH)
    placed = builds.tells_place(cut)
    if cut is not None and "imported" not in cut:
        sources = sources or [builds.source_in(cut)]
    elif placed:
        named = cut
    if named is not None and builds.UNNAMED in named:
        raise conflict("not_aligned", NOT_NAMED)
    if named is not None:
        sources = [replace(builds.source_in(named), method="imported")]
    lying = sources
    if cut is not None and placed and named is None:
        lying = [replace(builds.source_in(cut), to_world=place) for place in builds.places_in(cut)]
    segmentation = db.get(Segmentation, root.segmentation_id) if root.segmentation_id else None
    kept = next((source.series_id for source in lying if source.series_id), None)
    placement = Placement(db, case)
    own = placement.series.get((segmentation.series_id if segmentation else kept) or "")
    if named is not None and own is not None and not same_matrix(named["to_world"], own.to_world):
        raise conflict("series_moved", MOVED_FILE)
    moved = MOVED_PIECE if root is not mesh else MOVED if segmentation else MOVED_ALONE
    last = None if own else next((source.last for source in lying if source.last), None)
    if last and all(item.to_world and not same_matrix(item.to_world, last.to_world) for item in lying):
        raise conflict("series_moved", MOVED_FILE if named is not None else moved)
    if last and not last.aligned:
        raise conflict("not_aligned", NEVER_ALIGNED)
    doubts = _doubts(placement, series, lying if named is None or own else [], own, last, moved)
    if root.origin == "simulation" and not sources and cut is None:
        doubts = [UNSURE]  # the piece does not say either where the images of that structure lay

    simulated = version.kind == "simulated" or mesh.origin == "simulation"
    by_hand = surfaces.by_hand(mesh, version)
    share, before = _edits(db, segmentation, sources[0]) if sources else (None, None)
    said = [builds.SIMULATED] if simulated else []
    if segmentation:
        started = sources[0].began if sources else None
        started = started or masks.began(db, [segmentation.id]).get(segmentation.id)
        said += masks.account(segmentation, share, started).limitations
    surface = db.get_one(Blob, version.geometry_blob_id)
    shown = Shown(mesh, version, surface, "manual", [*dict.fromkeys(said), *doubts])
    if any(source.method == "estimated" for source in sources):
        # Whatever was made of it since, the rest of it was still not seen in the images
        shown.method = "estimated"
        if not simulated:
            if share is None:  # so far, only the surface can have been changed
                build = versions.build_behind(mesh, version.id) if by_hand else None
                before = build.geometry_blob_id if build else None
            elif own is None or own.id != series.id:
                before = None  # that one has another grid
            shown.edited_fraction = share
            shown.estimate = db.get(Blob, before) if before else None
    elif simulated:
        pass
    elif mesh.origin == "imported":
        shown.method = "imported" if version.kind == "original" else "edited"
    else:
        method = (sources[0].method if sources else None) or mesh.source_method or "manual"
        shown.method = "edited" if by_hand and method != "manual" else method
    return shown


def _doubts(
    placement: Placement,
    series: Series,
    sources: Sequence[Source],
    own: Series | None,
    last: Place | None,
    moved: str,
) -> list[str]:
    """What is not known about the place of a surface. ``own`` is the series whose voxels it shows, or
    ``last`` where that lay when it was deleted. ``moved`` is said when it lies elsewhere by now.

    A surface without any lies in the coordinates of the case: it came with a file or was made in a plan.
    """
    placement.require_reviewed(series)
    if series.id not in (placement.known_from(own) if own else placement.aligned()):
        raise conflict("not_aligned", NOT_ALIGNED)
    # A piece does not say from which build it was cut, and the oldest builds not where they were made
    now = own or last
    there = [same_matrix(item.to_world, now.to_world) if now and item.to_world else None for item in sources]
    if there and all(answer is False for answer in there):
        raise conflict("series_moved", moved)
    return [] if all(there) else [UNSURE]


def _edits(db: Session, segmentation: Segmentation | None, source: Source) -> tuple[float | None, str | None]:
    """How much of an estimated mask a person has changed, and the file with the mask from before that."""
    if segmentation is None:
        return source.edited_fraction, None  # the file was deleted with the segmentation
    of = SegmentationVersion
    columns = select(of.sha256, of.method, of.edited_fraction, of.blob_id)
    rows = db.execute(columns.where(of.segmentation_id == segmentation.id).order_by(of.version)).all()
    share = next((row.edited_fraction for row in rows if row.sha256 == source.mask_sha256), None)
    before = [row.blob_id for row in rows if row.method == "estimated" and row.edited_fraction is None]
    return share, before[-1] if before else None


@dataclass(slots=True)
class NewMask:
    """A segmentation that was made from a surface, before it is stored.

    An estimate that a person has changed comes first, as in a copy of an edited mask: later edits are
    compared with it, too.
    """

    shown: Shown
    series: Series
    stored: StoredMask
    estimate: StoredMask | None = None

    def insert(self, db: Session, *, name: str, author: str) -> Segmentation:
        shown, mesh, version = self.shown, self.shown.mesh, self.shown.version
        note = f"Made from the model {mesh.name}, version {version.number}{_KIND[version.kind]}"
        made = masks.create(
            self.estimate or self.stored,
            self.series,
            name=name,
            structure=mesh.structure,
            method="estimated" if self.estimate else shown.method,
            author=author,
            color=mesh.color,
            note=BEFORE if self.estimate else note,
        )
        made.row.limitations = shown.limitations
        if self.estimate is None:
            made.version.edited_fraction = shown.edited_fraction
            return made.insert(db)
        segmentation = made.insert(db)
        masks.add_version(
            db,
            segmentation,
            self.stored,
            method=shown.method,
            author=author,
            note=note,
            edited_fraction=shown.edited_fraction,
        )
        return segmentation


def make(vault: CaseVault, shown: Shown, series: Series) -> NewMask:
    """Stores the voxels in a surface, and those that were estimated if a person has changed them since."""
    mask = _voxels(vault, shown.surface, series)
    if not np.any(mask):
        raise invalid("The surface does not enclose any voxel of this series.", code="empty_mask")
    made = NewMask(shown, series, masks.store_array(vault, mask, series))
    if shown.estimate is None:
        return made
    before = _voxels(vault, shown.estimate, series)
    if np.array_equal(before, mask):
        shown.edited_fraction = None
        return made
    if not np.any(before & mask):
        shown.method = "edited"  # nothing in it comes from the estimate any more
    shown.edited_fraction = masks.changed_share(before, mask)
    made.estimate = masks.store_array(vault, before, series)
    return made


def _voxels(vault: CaseVault, blob: Blob, series: Series) -> MaskArray:
    """A stored surface on the grid of a series, or a mask of that series."""
    if blob.kind == "mask":
        return masks.to_array(vault.read(blob, size=series.voxels), series)
    geometry = surfaces.read_geometry(vault, blob)
    return engine.mask_from_mesh(geometry, series.dims, images.world_affine(series))
