"""Turns a complete upload into series, segmentations, meshes and tractograms."""

from __future__ import annotations

import re
from pathlib import Path
from typing import Any

import numpy as np
import numpy.typing as npt
from sqlalchemy import select, update

from neuroptra import engine, logs
from neuroptra.db import Session, lock_row
from neuroptra.imaging.types import (
    DataWarning,
    GridReference,
    ImportedMask,
    IngestOptions,
    IngestResult,
    MeshGeometry,
    ScaledProgress,
    Volume,
)
from neuroptra.jobs.execution import Finish, JobContext, JobFailed
from neuroptra.models import Case, Job, Series, Upload, UploadFile
from neuroptra.runtime import Runtime
from neuroptra.schemas.cases import UploadOptions
from neuroptra.services import images, masks, surfaces, tracts, uploads
from neuroptra.services.images import NewSeries
from neuroptra.services.masks import NewSegmentation
from neuroptra.services.placement import Placement
from neuroptra.services.surfaces import NewMesh
from neuroptra.services.tracts import NewTractogram
from neuroptra.services.values import matrix, plain_json
from neuroptra.storage.vault import read_uid_salt

GIB = 1024**3

# ----------------------------------------------------- what remains of the names of files
#
# Names of files and folders often hold the name of the patient or a date of birth ("MUSTERMANN_MAX_
# 19620512/MRT_Kopf/IM0001"). When an upload is de-identified, neither the report of its import nor
# its record keeps them. What may be told is how many files a line stands for and of which type they
# are: the ending of a name if it is one of a known format. Any other ending may be a part of a name.
_ENDING = re.compile(
    r"\.(?:seg\.nrrd|(?:nii|hdr|img|raw|tar)\.gz|dcm|dicom|ima|nii|nrrd|nhdr|mh[ad]|mg[hz]|mi[fh]|mnc|img|hdr"
    r"|par|rec|raw|stl|obj|ply|gltf|glb|vt[kpu]|tr[kx]|tck|gii|bvals?|bvecs?|json"
    r"|pdf|docx?|rtf|csv|tsv|html?|xml|txt|jpe?g|png|bmp|gif|tiff?|zip|gz|tar|tgz|7z|rar)$",
    re.IGNORECASE,
)
_NUMBER = r"([0-9][0-9,]{0,11})"
_COUNTED = re.compile(_NUMBER + r" (\.\S+|picture|other) files")  # the library about many files at once
_AND_MORE = re.compile(r"(.*) and " + _NUMBER + " more", re.DOTALL)


def _ending(name: str) -> str:
    found = _ENDING.search(name)
    return found.group(0).lower() if found else ""


def _number(text: str) -> int:
    return int(text.replace(",", ""))


def _meant(label: str) -> tuple[str, int, int]:
    """What a line of the report stands for: a type of file, how many files of it, and how many others.

    Of a group the library names the first file and counts the rest ("IM0001 and 40 more"), so only the
    type of the first one is known.
    """
    more = 0
    if group := _AND_MORE.fullmatch(label):
        label, more = group.group(1), _number(group.group(2))
    if counted := _COUNTED.fullmatch(label):
        kind = counted.group(2).lower()
        known = kind in ("picture", "other") or _ENDING.fullmatch(kind)
        return (kind if known else ""), _number(counted.group(1)), more
    return _ending(label), 1, more


def without_names(rejected: list[dict[str, str]]) -> list[dict[str, str]]:
    """The files that were not imported and why, without what they were called."""
    sums: dict[tuple[str, str], tuple[int, int]] = {}
    for item in rejected:
        kind, count, more = _meant(item["file"])
        if not kind:  # the type of none of them is known, so they are counted together
            count, more = count + more, 0
        before = sums.get((kind, item["reason"]), (0, 0))
        sums[kind, item["reason"]] = before[0] + count, before[1] + more
    found = []
    for (kind, reason), (count, more) in sums.items():
        files = "file" if count == 1 else "files"
        if kind.startswith("."):
            label = f"{count:,} {files} of type {kind}"
        else:  # pictures and other files as the library sums them up, or files of no known type
            label = f"{count:,} {kind} {files}" if kind else f"{count:,} {files}"
        found.append({"file": f"{label} and {more:,} more" if more else label, "reason": reason})
    return found


def neutral_name(position: int, name: str) -> str:
    """What the record of a de-identified upload calls a file once its data is gone."""
    return f"file_{position + 1:04d}{_ending(name)}"


def _library_options(
    options: UploadOptions, known: list[Series], salt: bytes, max_volume_mb: int
) -> IngestOptions:
    positions = {item.id: index for index, item in enumerate(known)}
    return IngestOptions(
        deidentify=options.deidentify,
        kind=options.kind,
        sequence=options.sequence,
        mesh_space=options.mesh_space,
        mesh_unit=options.mesh_unit,
        preferred_reference=positions.get(options.reference_series_id or ""),
        uid_salt=salt,
        max_volume_mb=max_volume_mb,
    )


class _Import:
    """Stores what the library found and remembers the rows for the transaction at the end."""

    def __init__(self, context: JobContext, known: list[Series], options: UploadOptions) -> None:
        self.context = context
        self.known = known
        self.options = options
        self.rejected: list[dict[str, str]] = []
        self.warnings: list[DataWarning] = []
        self.images: list[NewSeries] = []
        self.grids: list[NewSeries] = []  # images that only exist to carry a mask
        self.masks: list[NewSegmentation] = []
        self.meshes: list[NewMesh] = []
        self.tractograms: list[NewTractogram] = []

    def take(self, found: IngestResult) -> None:
        progress = self.context.progress
        steps = max(len(found.volumes) + len(found.masks) + len(found.meshes) + len(found.tractograms), 1)
        done = 0

        def step(stage: str) -> None:
            nonlocal done
            progress.report(0.75 + 0.24 * done / steps, stage)
            done += 1

        self.rejected += [{"file": name, "reason": reason} for name, reason in found.rejected]
        self.warnings += found.warnings
        by_volume: dict[int, NewSeries] = {}
        for volume in found.volumes:
            step("Encrypting the images")
            if (item := self._store_volume(volume)) is not None:
                by_volume[id(volume)] = item
                self.images.append(item)
        for mask in found.masks:
            step("Encrypting the segmentations")
            self._store_mask(mask, found.volumes, by_volume)
        world = self._mesh_placement()
        for mesh in found.meshes:
            step("Checking the models")
            self.warnings += mesh.warnings
            geometry = MeshGeometry(_moved(mesh.geometry.vertices, world), mesh.geometry.faces)
            if len(geometry.vertices) * 12 + len(geometry.faces) * 12 > self._settings.max_geometry_bytes:
                self._reject(mesh.source_file, "The model has too many triangles to be displayed.")
                continue
            self.meshes.append(
                surfaces.create(
                    surfaces.store(self.context.vault, geometry),
                    case_id=self.context.claim.case_id,
                    name=mesh.name,
                    structure=engine.structure_from_name(mesh.name),
                    origin="imported",
                    label="Imported",
                    author=self.context.user_id,
                )
            )
        for number, tractogram in enumerate(found.tractograms):
            step("Encrypting the tracts")
            self.warnings += tractogram.warnings
            points = _moved(tractogram.points, world)
            self.tractograms.append(
                tracts.create(
                    self.context.vault, tractogram, points, author=self.context.user_id, number=number
                )
            )

    @property
    def _settings(self) -> Any:
        return self.context.rt.settings

    def _reject(self, path: Path, reason: str) -> None:
        self.rejected.append({"file": path.name, "reason": reason})

    def _store_volume(self, volume: Volume) -> NewSeries | None:
        if volume.data.nbytes > self._settings.max_volume_mb * 1024**2:
            name = volume.source_files[0].name if volume.source_files else volume.description
            self.rejected.append(
                {
                    "file": name,
                    "reason": f"The image needs {volume.data.nbytes / GIB:.1f} GB of memory; this server "
                    f"accepts up to {self._settings.max_volume_mb / 1024:.1f} GB. Crop or downsample it.",
                }
            )
            return None
        return images.store(self.context.vault, volume, created_by=self.context.user_id)

    def _store_mask(self, item: ImportedMask, volumes: list[Volume], by_volume: dict[int, NewSeries]) -> None:
        if item.reference_index is not None:
            series = self.known[item.reference_index]
        else:
            volume = item.volume
            if item.upload_volume_index is not None:
                volume = volumes[item.upload_volume_index]
            if volume is None:
                self._reject(item.source_file, "The mask does not fit any series of this case.")
                return
            if id(volume) not in by_volume:
                if item.upload_volume_index is not None:
                    self._reject(item.source_file, "The image this mask belongs to could not be imported.")
                    return
                stored = self._store_volume(volume)
                if stored is None:
                    return
                by_volume[id(volume)] = stored
                self.grids.append(stored)
            series = by_volume[id(volume)].row
        mask = item.mask
        self.masks.append(
            masks.create(
                masks.store_array(self.context.vault, mask.data, series),
                series,
                name=mask.name,
                structure=mask.structure,
                method=mask.method,
                author=self.context.user_id,
                source=mask,
            )
        )

    def _mesh_placement(self) -> npt.NDArray[np.float64] | None:
        """Surfaces and tracts follow the series they were made from, if the person named one."""
        wanted = self.options.reference_series_id
        series = next((item for item in self.known if item.id == wanted), None)
        return matrix(series.to_world) if series else None

    # ---------------------------------------------------------------------------------- end

    def result(self) -> dict[str, Any]:
        result: dict[str, Any] = plain_json(
            {
                "series_ids": [item.row.id for item in (*self.images, *self.grids)],
                "segmentation_ids": [item.row.id for item in self.masks],
                "mesh_ids": [item.row.id for item in self.meshes],
                "tractogram_ids": [item.row.id for item in self.tractograms],
                "rejected": without_names(self.rejected) if self.options.deidentify else self.rejected,
                "warnings": [images.warning_json(warning) for warning in self.warnings],
            }
        )
        return result

    @property
    def is_empty(self) -> bool:
        return not (self.images or self.grids or self.masks or self.meshes or self.tractograms)

    def finish(self, db: Session, case: Case) -> dict[str, Any]:
        placement = Placement(db, case)
        self._warn_about_repetition(placement)
        needed = {item.row.series_id for item in self.masks} & {item.id for item in self.known}
        if not needed <= placement.series.keys():
            raise JobFailed(
                "The series these masks belong to was deleted while they were imported. Upload the masks "
                "together with their images."
            )
        rows = [item.insert(db) for item in (*self.images, *self.grids)]
        if placement.reference is None and rows:
            candidates = rows[: len(self.images)] or rows
            case.reference_series_id = images.choose_reference(candidates).id
        placement.place_new(rows)
        for item in (*self.masks, *self.meshes, *self.tractograms):
            item.insert(db)
        if not self.options.deidentify:
            case.contains_phi = True
        self.context.audit(
            db,
            case,
            "upload.imported",
            "upload",
            resource_id=self.context.params["upload_id"],
            detail={
                "series": len(rows),
                "segmentations": len(self.masks),
                "meshes": len(self.meshes),
                "tractograms": len(self.tractograms),
                "rejected_files": len(self.rejected),
                "deidentified": self.options.deidentify,
            },
        )
        return self.result()

    def _warn_about_repetition(self, placement: Placement) -> None:
        known = {item.series_uid for item in placement.series.values() if item.series_uid}
        repeated = sum(1 for item in self.images if item.row.series_uid in known)
        if repeated:
            what = "One series was" if repeated == 1 else f"{repeated} series were"
            self.warnings.append(
                DataWarning(
                    "duplicate_series",
                    "info",
                    f"{what} already part of this case. The new copy was added as well; delete the one you "
                    "do not need.",
                )
            )


def _moved(points: npt.NDArray[np.float32], world: npt.NDArray[np.float64] | None) -> npt.NDArray[np.float32]:
    if world is None:
        return points
    return np.asarray(points @ world[:3, :3].T + world[:3, 3], dtype=np.float32)


def run(context: JobContext) -> Finish:
    rt, vault, progress = context.rt, context.vault, context.progress
    with rt.db.read() as db:
        upload = db.get(Upload, context.params["upload_id"])
        if upload is None:
            raise JobFailed("The uploaded files are no longer available. Upload them again.")
        names = [Path(file.name) for file in upload.files]
        options = UploadOptions.model_validate(upload.options)
        query = select(Series).where(Series.case_id == context.claim.case_id)
        known = list(db.scalars(query.order_by(Series.created_at, Series.id)))
        salt = read_uid_salt(db, rt.master_keys, context.claim.case_id)
    logs.private_names.set(logs.names_in(names))

    incoming = context.workdir / "input"
    incoming.mkdir(mode=0o700)
    files = uploads.materialize(
        rt.db,
        vault,
        upload.id,
        incoming,
        lambda fraction: progress.report(0.15 * fraction, "Decrypting the uploaded files"),
    )
    found = engine.ingest_files(
        files,
        _library_options(options, known, salt, rt.settings.max_volume_mb),
        [GridReference(item.dims, matrix(item.affine), item.frame_of_reference_uid) for item in known],
        context.workdir / "work",
        ScaledProgress(progress, 0.15, 0.75),
    )
    imported = _Import(context, known, options)
    imported.take(found)
    if imported.is_empty:
        reasons = {item["reason"] for item in imported.rejected}
        message = "None of the files could be imported."
        if len(reasons) == 1:
            message += f" {reasons.pop()}"
        elif reasons:
            message += " The list below says why."
        raise JobFailed(message, imported.result())
    return imported.finish


def after_end(rt: Runtime, db: Session, job: Job, ending: str) -> None:
    """The upload follows its job. Its files are kept only where another attempt could help."""
    upload = lock_row(db, Upload, job.params["upload_id"])
    if upload is None or upload.job_id != job.id:
        return
    upload.status = {"done": "done", "cancelled": "aborted"}.get(ending, "failed")
    if ending != "server_problem":
        uploads.discard_chunks(db, rt.store, upload)
        if upload.options.get("deidentify", True):
            _forget_names(db, upload)


def _forget_names(db: Session, upload: Upload) -> None:
    """The record of a de-identified upload stays, but not under the names of its files.

    Until its data is gone the names are needed: another attempt reads the files by them.
    """
    files = select(UploadFile.id, UploadFile.position, UploadFile.name).where(
        UploadFile.upload_id == upload.id
    )
    renamed = [{"id": id_, "name": neutral_name(position, name)} for id_, position, name in db.execute(files)]
    if renamed:
        db.execute(update(UploadFile), renamed)
