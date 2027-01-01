"""An independent copy of a case.

The copy has its own encryption key, so every file is decrypted and encrypted again. Shares,
comments, the audit trail and the history of plans stay with the original.
"""

from __future__ import annotations

from typing import Any

from sqlalchemy import select

from neuroptra import clock
from neuroptra.db import Session, new_id
from neuroptra.errors import conflict, not_found
from neuroptra.models import (
    Blob,
    Case,
    Mesh,
    MeshVersion,
    Plan,
    PlanGeometry,
    PlanVersion,
    Registration,
    Segmentation,
    SegmentationVersion,
    Series,
    SeriesFrame,
    Tractogram,
    User,
)
from neuroptra.runtime import Runtime
from neuroptra.services import builds, plans
from neuroptra.services.plans import clone
from neuroptra.storage.backends import BlobMissingError
from neuroptra.storage.vault import (
    CaseKeyDestroyedError,
    CaseVault,
    new_case_key,
    open_vault,
    read_uid_salt,
)

_ATTEMPTS = 3


class Duplicate:
    """Copies the files when it is created and the rows with :meth:`insert`, which keeps the
    transaction of the request short. Call :meth:`discard` when the rows are not committed."""

    def __init__(
        self,
        rt: Runtime,
        source: Case,
        owner: User,
        *,
        name: str,
        case_identifier: str,
        include_plans: bool,
    ) -> None:
        self._rt = rt
        self._ids: dict[str, str] = {}  # old id -> new id, for everything that is copied
        try:
            with rt.db.read() as db:
                old = open_vault(db, rt.store, rt.master_keys, source.id)
                uid_salt = read_uid_salt(db, rt.master_keys, source.id)
        except CaseKeyDestroyedError:
            raise not_found("case") from None

        now, case_id = clock.utcnow(), new_id()
        # The same salt: UIDs of later uploads of this patient keep matching the copied series
        self._key, self._vault = new_case_key(rt.store, rt.master_keys, case_id, uid_salt=uid_salt)
        try:
            source = self._copy_files(source.id, old, include_plans)
        except BaseException:
            self.discard()
            raise
        for row in (
            *self._series,
            *self._registrations,
            *self._segmentations,
            *self._meshes,
            *self._surfaces,
            *self._tractograms,
            *self._plans,
        ):
            self._ids[row.id] = new_id()
        self.case = clone(
            source,
            id=case_id,
            owner_id=owner.id,
            name=name,
            case_identifier=case_identifier,
            status="active",
            archived_at=None,
            reference_series_id=self._ids.get(source.reference_series_id or ""),
            thumbnail_blob_id=self._ids.get(source.thumbnail_blob_id or ""),
            created_at=now,
            updated_at=now,
        )

    def discard(self) -> None:
        self._vault.discard()

    def keep(self) -> None:
        self._vault.keep()

    # ---------------------------------------------------------------------------- files

    def _copy_files(self, source_id: str, old: CaseVault, include_plans: bool) -> Case:
        """Copies every file of the case and returns the case as it was when they were listed.

        Nothing holds the case meanwhile, so a file can be gone by the time it is read, for example
        the picture of the case, which every open workstation replaces. The list is read again then.
        Files never change, so those that were copied already do not have to be copied again.
        """
        copies: dict[str, Blob] = {}
        for _ in range(_ATTEMPTS):
            with self._rt.db.snapshot() as db:
                source = self._read(db, source_id, include_plans)
            try:
                for blob in self._blobs:
                    if blob.id not in copies:
                        copies[blob.id] = self._vault.write(blob.kind, old.open(blob.id))
                        copies[blob.id].encoding = blob.encoding
            except BlobMissingError:
                if not self._was_deleted(blob):
                    raise  # the storage is damaged
                continue
            self._ids.update({blob.id: copies[blob.id].id for blob in self._blobs})
            self._copies = [copies.pop(blob.id) for blob in self._blobs]
            self._outdated = [copy.id for copy in copies.values()]
            return source
        raise conflict("conflict", "The case was changed while it was copied. Try again.")

    def _was_deleted(self, blob: Blob) -> bool:
        with self._rt.db.read() as db:
            case = db.get(Case, blob.case_id)
            return case is None or case.deleted_at is not None or db.get(Blob, blob.id) is None

    # -------------------------------------------------------------------------- reading

    def _read(self, db: Session, source_id: str, include_plans: bool) -> Case:
        source = db.get(Case, source_id)
        if source is None or source.deleted_at is not None:
            raise not_found("case")

        def rows(model: Any, *order: Any) -> Any:
            return db.scalars(select(model).where(model.case_id == source.id).order_by(*order)).all()

        self._series = rows(Series, Series.derived_from.is_not(None), Series.created_at)
        self._registrations = rows(Registration)
        self._segmentations = rows(Segmentation, Segmentation.created_at)
        self._tractograms = rows(Tractogram, Tractogram.created_at)
        series_ids = [item.id for item in self._series]
        self._frames = db.scalars(select(SeriesFrame).where(SeriesFrame.series_id.in_(series_ids))).all()
        of_these = SegmentationVersion.segmentation_id.in_([item.id for item in self._segmentations])
        self._masks = db.scalars(select(SegmentationVersion).where(of_these)).all()

        self._plans = rows(Plan, Plan.created_at) if include_plans else []
        self._documents = {plan.id: plans.unpack(plans.current(db, plan).data) for plan in self._plans}
        needed: set[str] = set()
        for document in self._documents.values():
            needed |= plans.version_references(document)
        # Simulated geometry and deleted meshes come along only where a copied plan needs them
        meshes = rows(Mesh, Mesh.created_at)
        surfaces = rows(MeshVersion, MeshVersion.mesh_id, MeshVersion.number)
        self._parents = {item.id: item.parent_version_id for item in surfaces}
        needed_meshes = {item.mesh_id for item in surfaces if item.id in needed}
        self._meshes = [
            mesh
            for mesh in meshes
            if mesh.id in needed_meshes or (mesh.plan_id is None and mesh.deleted_at is None)
        ]
        kept = {mesh.id for mesh in self._meshes}
        first_and_current = {mesh.original_version_id for mesh in self._meshes}
        first_and_current |= {mesh.current_version_id for mesh in self._meshes}
        self._surfaces = [
            item
            for item in surfaces
            if item.mesh_id in kept
            and (builds.may_be_current(item) or item.id in needed or item.id in first_and_current)
        ]

        used = {source.thumbnail_blob_id}
        used.update(item.blob_id for item in (*self._frames, *self._masks, *self._tractograms))
        for item in self._series:
            used.update((item.originals_blob_id, item.thumbnail_blob_id))
        for item in self._surfaces:
            used.update((item.geometry_blob_id, item.preview_blob_id))
        self._blobs: list[Blob] = [blob for blob in rows(Blob) if blob.id in used]
        return source

    # -------------------------------------------------------------------------- writing

    def _again(self, row: Any, *references: str, **changes: Any) -> Any:
        """A copy of a row in the new case whose references point to the other copies."""
        moved: dict[str, Any] = {name: self._ids.get(getattr(row, name) or "") for name in references}
        if hasattr(row, "id"):
            moved["id"] = self._ids[row.id]
        if hasattr(row, "case_id"):
            moved["case_id"] = self.case.id
        return clone(row, **(moved | changes))

    def insert(self, db: Session) -> Case:
        case: Case = self.case
        db.add(case)
        db.flush()
        db.add_all([self._key, *self._copies])
        db.flush()
        self._vault.remove(db, self._outdated)  # copies of files that were deleted a moment later

        # Rows of one table that refer to each other are linked once all of them exist
        links: tuple[str, ...] = ("originals_blob_id", "thumbnail_blob_id")
        series = {
            item.id: self._again(
                item,
                *links,
                derived_from=None,
                registration_id=self._registration(item),
                details=plans.remap(item.details, self._ids),  # a map names the series it was made from
            )
            for item in self._series
        }
        self._add(db, series.values())
        for item in self._series:
            series[item.id].derived_from = self._ids.get(item.derived_from or "")
        self._add(db, [self._again(item, "series_id", "blob_id") for item in self._frames])
        links = ("moving_series_id", "fixed_series_id", "resampled_series_id")
        self._add(db, [self._again(item, *links) for item in self._registrations])
        self._add(db, [self._mask(item) for item in self._segmentations])
        self._add(db, [self._again(item, "segmentation_id", "blob_id") for item in self._masks])
        self._add(db, [self._again(item, "blob_id") for item in self._tractograms])

        copies = {item.id: self._again(item, parent_plan_id=None, revision=1) for item in self._plans}
        self._add(db, copies.values())
        for item in self._plans:
            copies[item.id].parent_plan_id = self._ids.get(item.parent_plan_id or "")

        links = (
            "plan_id",
            "segmentation_id",
            "original_version_id",
            "current_version_id",
            "reviewed_version_id",
        )
        meshes = {item.id: self._again(item, *links, parent_mesh_id=None) for item in self._meshes}
        self._add(db, meshes.values())
        for item in self._meshes:
            meshes[item.id].parent_mesh_id = self._ids.get(item.parent_mesh_id or "")
        links = ("mesh_id", "plan_id", "geometry_blob_id", "preview_blob_id")
        surfaces = {
            # What a surface was built from names the series
            item.id: self._again(
                item, *links, parent_version_id=None, quality=plans.remap(item.quality, self._ids)
            )
            for item in self._surfaces
        }
        self._add(db, surfaces.values())
        for item in self._surfaces:
            surfaces[item.id].parent_version_id = self._made_from(item)

        for item in self._plans:
            self._insert_document(db, item)
        db.flush()
        return case

    def _made_from(self, version: MeshVersion) -> str | None:
        """The parent of a version. Where that is a step of a plan that is not copied, what the step was made
        from: a correction still rests on the voxels behind it, see builds.Versions."""
        parent = version.parent_version_id
        while parent is not None and parent not in self._ids:
            parent = self._parents.get(parent)
        return self._ids.get(parent or "")

    def _registration(self, series: Series) -> str | None:
        """A registration that does not exist any more is still named: that is how a deformed copy
        that nobody has accepted is recognized, see Placement.is_unreviewed_copy."""
        old = series.registration_id
        return self._ids.get(old, old) if old else None

    def _mask(self, item: Segmentation) -> Segmentation:
        """The record of how it was made names the series that a model has read."""
        copied: Segmentation = self._again(
            item, "series_id", algorithm=plans.remap(item.algorithm, self._ids)
        )
        return copied

    @staticmethod
    def _add(db: Session, rows: Any) -> None:
        db.add_all(rows)
        db.flush()

    def _insert_document(self, db: Session, plan: Plan) -> None:
        document = plans.remap(self._documents[plan.id], self._ids)
        copy_id = self._ids[plan.id]
        db.add(
            PlanVersion(
                plan_id=copy_id,
                revision=1,
                stage_count=plan.stage_count,
                data=plans.pack(document),
                created_by=plan.created_by,
                created_at=plan.updated_at,
            )
        )
        references = sorted(plans.version_references(document))
        db.add_all(PlanGeometry(plan_id=copy_id, mesh_version_id=item) for item in references)
