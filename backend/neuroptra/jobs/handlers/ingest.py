"""Turns a complete upload into series, segmentations, meshes and tractograms."""

from __future__ import annotations

import re
from collections.abc import Callable, Iterable, Sequence
from dataclasses import dataclass, field
from functools import partial
from pathlib import Path
from typing import Any, TypeVar

import numpy as np
import numpy.typing as npt

from neuroptra import engine, logs
from neuroptra.db import Session, lock_row
from neuroptra.imaging.types import (
    DataWarning,
    GridReference,
    ImagingError,
    ImportedMask,
    ImportedMesh,
    IngestOptions,
    IngestResult,
    MeshGeometry,
    ScaledProgress,
    Volume,
)
from neuroptra.jobs.execution import Finish, JobContext, JobFailed
from neuroptra.jobs.handlers import room
from neuroptra.models import Case, Job, Series, Upload
from neuroptra.runtime import Runtime
from neuroptra.schemas.cases import UploadOptions
from neuroptra.services import builds, images, masks, surfaces, tracts, uploads
from neuroptra.services.images import NewSeries
from neuroptra.services.masks import NewSegmentation
from neuroptra.services.placement import Placement, is_map
from neuroptra.services.surfaces import NewMesh
from neuroptra.services.tracts import NewTractogram
from neuroptra.services.values import IDENTITY, matrix, plain_json, same_matrix
from neuroptra.services.wording import SEQUENCE
from neuroptra.storage.vault import read_uid_salt

GIB = 1024**3
CHOSEN_GONE = (
    "The series that these files belong to was deleted in the meantime. Choose another one and upload them "
    "again."
)
NO_PLACE = (
    "Nothing confirms where the imported {} lie, because the series that they belong to is not aligned with "
    "the reference series. Register the series, then upload these files again."
)
NOT_NAMED = (
    "No series was named for the imported {}, so nothing tells whether they lie in the right place. Upload "
    "these files again and choose the series that they belong to."
)
# Notes that images of a series are missing, were left out, or may stand in the wrong volume
_ABOUT_IMAGES = {
    "fewer_images",
    "series_in_parts",
    "incomplete_frames",
    "extra_images",
    "uncertain_frames",
    "unexplained_images",
}
# Files that say nothing of the images they were made from, see looksLikeMesh and looksLikeTract of the page
_OF_A_SERIES = {".stl", ".obj", ".ply", ".gltf", ".glb", ".trk", ".tck"}
T = TypeVar("T")

# --------------------------------------------------------- the report on files that were not imported
#
# The report on a de-identified upload keeps no names of files (see services/uploads.py). It tells how
# many files a line stands for and of which type they are. The page that sent the files still knows their
# names and finds the right ones by their places in the upload, which say nothing about a patient.

_NUMBER = r"([0-9][0-9,]{0,11})"
_COUNTED = re.compile(_NUMBER + r" (\.\S+|picture|other) files?")  # the library about many files at once
_AND_MORE = re.compile(r"(.*) and " + _NUMBER + " more", re.DOTALL)
_PLACES = 24  # that a line tells at most; a page names the first few files and counts the others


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
        known = kind in ("picture", "other") or uploads.known_ending(kind) == kind
        return (kind if known else ""), _number(counted.group(1)), more
    return uploads.known_ending(label), 1, more


def _line(label: str, reason: str, files: Iterable[Any] = ()) -> dict[str, Any]:
    """A line as the library puts it, with the places of its files as far as the library can trace them.

    ``positions`` are those of uploaded files. ``archives`` are those of archives that hold the other
    files, or ``partial``, some of them, as long as the place of a single file is unknown.
    """
    line: dict[str, Any] = {"file": label, "reason": reason}
    traced = [file for file in files if file.index is not None]
    if positions := {file.index for file in traced if not file.packed}:
        line["positions"] = positions
    if archives := {file.index for file in traced if file.packed}:
        line["archives"] = archives
        _, count, more = _meant(label)
        line["partial"] = len(traced) < count + more
    return line


@dataclass(slots=True)
class _Sum:
    """The files of one type that were refused for one reason."""

    count: int = 0
    more: int = 0  # others that came with them, whose type is not known
    positions: set[int] = field(default_factory=set)
    archives: set[int] = field(default_factory=set)
    complete: bool = True  # whether all of them are at these places


def without_names(rejected: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """The files that were not imported and why, without what they were called."""
    sums: dict[tuple[str, str], _Sum] = {}
    for item in rejected:
        kind, count, more = _meant(item["file"])
        if not kind:  # the type of none of them is known, so they are counted together
            count, more = count + more, 0
        found = sums.setdefault((kind, item["reason"]), _Sum())
        found.count += count
        found.more += more
        positions, archives = item.get("positions", ()), item.get("archives", ())
        found.positions.update(positions)
        found.archives.update(archives)
        found.complete &= not item.get("partial") if archives else len(positions) == count + more
    return [_summary(kind, reason, found) for (kind, reason), found in sums.items()]


def _summary(kind: str, reason: str, found: _Sum) -> dict[str, Any]:
    files = "file" if found.count == 1 else "files"
    if kind.startswith("."):
        label = f"{found.count:,} {files} of type {kind}"
    else:  # pictures and other files as the library sums them up, or files of no known type
        label = f"{found.count:,} {kind} {files}" if kind else f"{found.count:,} {files}"
    line: dict[str, Any] = {"file": f"{label} and {found.more:,} more" if found.more else label}
    line["reason"] = reason
    places = {"positions": found.positions, "archives": found.archives}
    told: dict[str, Any] = {name: sorted(known)[:_PLACES] for name, known in places.items() if known}
    if found.archives and not found.complete:
        told["partial"] = True
    return line | {"count": found.count + found.more, **told} if told else line


def _library_options(
    options: UploadOptions, names: list[Path], known: list[Series], salt: bytes, max_volume_mb: int
) -> IngestOptions:
    positions = {item.id: index for index, item in enumerate(known)}
    # The page asks for the series of surfaces and tracts, and suggests the reference series. So this says
    # nothing of a mask that is recognized beside them: its grid tells the series. For a map none is suggested
    for_others = any(uploads.known_ending(name.name) in _OF_A_SERIES for name in names)
    about_masks = options.kind != "auto" or not for_others
    return IngestOptions(
        deidentify=options.deidentify,
        kind=options.kind,
        sequence=options.sequence,
        mesh_space=options.mesh_space,
        mesh_unit=options.mesh_unit,
        preferred_reference=positions.get(options.reference_series_id or "") if about_masks else None,
        uid_salt=salt,
        max_volume_mb=max_volume_mb,
    )


class _Import:
    """Stores what the library found and remembers the rows for the transaction at the end."""

    def __init__(self, context: JobContext, known: list[Series], options: UploadOptions) -> None:
        self.context = context
        self.known = known
        self.options = options
        # The series that the person named. It is among them, see run()
        self.chosen = next((item for item in known if item.id == options.reference_series_id), None)
        self.sources: dict[Path, Any] = {}  # the uploaded file behind a file the library names
        self.rejected: list[dict[str, Any]] = []
        self.refused: set[tuple[str, tuple[Path, ...]]] = set()
        self.warnings: list[DataWarning] = []
        self.images: list[NewSeries] = []
        self.origins: list[tuple[Series, Series]] = []  # a calculated series and the one it was made from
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

        self.sources = getattr(found, "sources", {})
        self.rejected += [_line(*entry, getattr(entry, "files", ())) for entry in found.rejected]
        self.warnings += found.warnings
        stored: dict[int, NewSeries | None] = {}  # by the volume, None if it could not be stored
        for volume in found.volumes:
            step("Encrypting the images")
            if (image := self._store_volume(volume, volume.source_files)) is not None:
                self.images.append(image)
            stored[id(volume)] = image
        for volume in found.volumes:
            if volume.derived_from is not None:
                image, origin = stored[id(volume)], stored[id(found.volumes[volume.derived_from])]
                if image is not None and origin is not None:
                    self.origins.append((image.row, origin.row))
        for mask in found.masks:
            step("Encrypting the segmentations")
            self._store_mask(mask, found.volumes, stored)
        carrying = {item.row.series_id for item in self.masks}
        self.grids = [item for item in self.grids if item.row.id in carrying]  # empty without their masks
        # Surfaces and tracts take the place of the series they were made from, if the person named one. They
        # keep that place, because the series can be placed anew later
        world = matrix(self.chosen.to_world) if self.chosen else None
        for mesh in found.meshes:
            step("Checking the models")
            if (model := self._store_mesh(mesh, world)) is not None:
                self.meshes.append(model)
                self.warnings += mesh.warnings
        for number, tractogram in enumerate(found.tractograms):
            step("Encrypting the tracts")
            create = partial(
                tracts.create,
                self.context.vault,
                tractogram,
                _moved(tractogram.points, world),
                author=self.context.user_id,
                number=number,
            )
            if (tract := self._stored(create, [tractogram.source_file])) is not None:
                self.tractograms.append(tract)
                self.warnings += tractogram.warnings

    @property
    def _settings(self) -> Any:
        return self.context.rt.settings

    def _reject(self, reason: str, files: Sequence[Path]) -> None:
        """Reports an object that is not stored, by the files it came from. Several can come from one."""
        if (reason, tuple(files)) in self.refused:
            return
        self.refused.add((reason, tuple(files)))
        names = [source.name if (source := self.sources.get(path)) else path.name for path in files]
        label = names[0] if names else "An image"
        if len(names) > 1:
            label += f" and {len(names) - 1:,} more"
        known = [self.sources[path] for path in files if path in self.sources]
        self.rejected.append(_line(label, reason, known))

    def _stored(self, store: Callable[[], T], files: Sequence[Path]) -> T | None:
        """Stores one object. If it has a fault, that is reported and does not cost the others."""
        try:
            return store()
        except engine.EngineUnavailableError:
            raise  # not the fault of a file
        except ImagingError as problem:
            self._reject(problem.message, files)
            return None

    def _store_volume(self, volume: Volume, files: Sequence[Path]) -> NewSeries | None:
        if volume.data.nbytes > self._settings.max_volume_mb * 1024**2:
            self._reject(
                f"The image needs {volume.data.nbytes / GIB:.1f} GB of memory; this server accepts up to "
                f"{self._settings.max_volume_mb / 1024:.1f} GB. Crop or downsample it.",
                files,
            )
            return None
        return self._stored(
            partial(images.store, self.context.vault, volume, created_by=self.context.user_id), files
        )

    def _store_mask(
        self, item: ImportedMask, volumes: list[Volume], stored: dict[int, NewSeries | None]
    ) -> None:
        files = [item.source_file]
        if item.reference_index is not None:
            series = self.known[item.reference_index]
        else:
            among_images = item.upload_volume_index is not None
            volume = volumes[item.upload_volume_index] if among_images else item.volume
            if volume is None:
                self._reject("The mask does not fit any series of this case.", files)
                return
            if id(volume) not in stored:
                grid = stored[id(volume)] = self._store_volume(volume, files)
                if grid is not None:
                    self.grids.append(grid)
            home = stored[id(volume)]
            if home is None:
                if among_images:
                    self._reject("The image this mask belongs to could not be imported.", files)
                return
            series = home.row
        mask = item.mask
        if item.simulated:  # it is recognized by this text, like one that was made here
            mask.limitations.insert(0, builds.SIMULATED)

        def store() -> NewSegmentation:
            return masks.create(
                masks.store_array(self.context.vault, mask.data, series),
                series,
                name=mask.name,
                structure=mask.structure,
                method=mask.method,
                author=self.context.user_id,
                source=mask,
            )

        if (segmentation := self._stored(store, files)) is not None:
            self.masks.append(segmentation)

    def _store_mesh(self, mesh: ImportedMesh, world: npt.NDArray[np.float64] | None) -> NewMesh | None:
        geometry = MeshGeometry(_moved(mesh.geometry.vertices, world), mesh.geometry.faces)
        if len(geometry.vertices) * 12 + len(geometry.faces) * 12 > self._settings.max_geometry_bytes:
            self._reject("The model has too many triangles to be displayed.", [mesh.source_file])
            return None

        def store() -> NewMesh:
            stored = surfaces.store(self.context.vault, geometry)
            stored.placed_with = self.chosen
            return surfaces.create(
                stored,
                case_id=self.context.claim.case_id,
                name=mesh.name,
                structure=mesh.structure or engine.structure_from_name(mesh.name),
                origin="imported",
                label="Imported",
                author=self.context.user_id,
            )

        return self._stored(store, [mesh.source_file])

    # ---------------------------------------------------------------------------------- end

    def result(self) -> dict[str, Any]:
        if self.options.deidentify:
            rejected = without_names(self.rejected)
        else:
            rejected = [{"file": item["file"], "reason": item["reason"]} for item in self.rejected]
        result: dict[str, Any] = plain_json(
            {
                "series_ids": [item.row.id for item in (*self.images, *self.grids)],
                "segmentation_ids": [item.row.id for item in self.masks],
                "mesh_ids": [item.row.id for item in self.meshes],
                "tractogram_ids": [item.row.id for item in self.tractograms],
                "rejected": rejected,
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
        # Only where the person was asked about maps. Otherwise the question was about a tract or a surface
        asked = self.options.kind == "activation"
        maps = [item.row for item in self.images if asked and is_map(item.row)]
        chosen = placement.series.get(self.chosen.id) if self.chosen is not None else None
        if self.chosen is not None and (maps or self.meshes or self.tractograms):
            if chosen is None:
                raise JobFailed(CHOSEN_GONE)
            fixed = self.meshes or self.tractograms
            if fixed and not same_matrix(chosen.to_world, self.chosen.to_world):
                raise JobFailed(
                    "The series that these files belong to was moved while they were imported, because a "
                    "registration was accepted or rejected. Upload them again."
                )
        rows = [item.insert(db) for item in (*self.images, *self.grids)]
        for series, origin in self.origins:
            series.derived_from = origin.id
        if placement.reference is None and rows:
            candidates = rows[: len(self.images)] or rows
            placement.begin(images.choose_reference(candidates))
        if chosen is not None:
            for series in maps:
                self._note(placement.follow(series, chosen, rows))
        for note in placement.place_new(rows):
            self._note(note)
        if rows and not _in_one_place(placement):
            builds.unname(db, case.id)
            tracts.unname(db, case.id)
        self._note(self._about_places(placement, chosen))
        if chosen is not None and asked:
            self._warn_about_frame(placement, chosen, maps)
        self._note(self._about_faults())
        for item in (*self.masks, *self.meshes, *self.tractograms):
            item.insert(db)
        if chosen is not None:
            tracts.keep_place([item.row for item in self.tractograms], chosen)
        if not self.options.deidentify:
            case.contains_phi = True
        meant = [_meant(item["file"]) for item in self.rejected]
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
                "rejected_files": sum(count + more for _, count, more in meant),
                "deidentified": self.options.deidentify,
            },
        )
        # The uploaded files are used up now, which makes room for what was made of them
        upload = lock_row(db, Upload, self.context.params["upload_id"])
        if upload is not None:
            uploads.discard_chunks(db, self.context.rt.store, upload)
        room.require(self.context.rt, db, case)
        return self.result()

    def _about_places(self, placement: Placement, chosen: Series | None) -> DataWarning | None:
        """What to say of surfaces and tracts, which took the place of the series that was named for them."""
        kinds = (("surfaces", self.meshes), ("fiber tracts", self.tractograms))
        what = " and ".join(name for name, items in kinds if items)
        if not what:
            return None
        if chosen is not None:
            missing = chosen.id not in placement.aligned()
            return DataWarning("unregistered", "warning", NO_PLACE.format(what)) if missing else None
        # Where all series lie in one place, it makes no difference to which of them they belong
        if placement.series and _in_one_place(placement):
            return None
        # Images that were there when the upload began can have been deleted since
        had_images = bool(placement.series or self.known)
        why = builds.UNNAMED if had_images else builds.BEFORE_IMAGES
        for mesh in self.meshes:
            mesh.version.quality = {**mesh.version.quality, builds.PLACED_WITH: {why: True}}
        for tract in self.tractograms:
            tract.row.length_mm = {**tract.row.length_mm, builds.PLACED_WITH: {why: True}}
        return DataWarning("unregistered", "warning", NOT_NAMED.format(what)) if had_images else None

    def _about_faults(self) -> DataWarning | None:
        """The notes on a series stand in the list of series. Nobody looks there after a check mark."""
        faulty = sum(
            any(note["severity"] == "error" or note["code"] in _ABOUT_IMAGES for note in item.row.warnings)
            for item in self.images
        )
        if not faulty:
            return None
        what = (
            "One imported series has a serious note"
            if faulty == 1
            else f"{faulty} imported series have serious notes"
        )
        text = (
            f"{what}, for example that images are missing or were left out, or that left and right are not "
            "known. Read the notes in the list of series before you use the images."
        )
        return DataWarning("series_faults", "warning", text)

    def _note(self, note: DataWarning | None) -> None:
        if note is not None and note not in self.warnings:  # once for several maps
            self.warnings.append(note)

    def _warn_about_frame(self, placement: Placement, chosen: Series, maps: list[Series]) -> None:
        """Says so if the series chosen for a map was not used, because its header decides where it lies."""
        sent = maps or [item.row for item in self.images]  # nothing in a DICOM file calls it such a map
        known = placement.known_from(chosen)
        if all(item.id in known and same_matrix(item.to_world, chosen.to_world) for item in sent):
            return
        if all(warning.code != "map_grid" for warning in self.warnings):  # that one gives the reason
            text = (
                "An activation map in DICOM format lies where its header says, so the series that was chosen "
                "for it was not used. Check the overlay, and register the map if it does not match."
            )
            self.warnings.append(DataWarning("map_frame", "warning", text))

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


def _in_one_place(placement: Placement) -> bool:
    """Whether all series of a case lie where the reference series does."""
    known = placement.aligned()
    return all(
        item.id in known and same_matrix(item.to_world, IDENTITY)
        for item in placement.series.values()
        if not placement.is_unreviewed_copy(item)
    )


def _reference(series: Series, placement: Placement) -> GridReference:
    """What the library has to know of a series to find out which masks belong to it."""
    volume = images.header(series)
    # Deformed images from before they noted it know no more about their place than the series they lie on
    unstated = volume.unstated or images.header(placement.grid_from(series)).unstated
    return GridReference(
        volume.dims,
        volume.affine,
        series.frame_of_reference_uid,
        series.series_uid,
        oriented=unstated != "how",
        positioned=unstated != "where",
        other_frames=tuple(volume.known_frames - {series.frame_of_reference_uid}),
        copied=placement.is_copy(series),
        name=SEQUENCE[series.sequence],
        only_masks=series.details.get("role") == "label_map",
        to_world=matrix(series.to_world),
    )


def run(context: JobContext) -> Finish:
    rt, vault, progress = context.rt, context.vault, context.progress
    with rt.db.read() as db:
        upload = db.get(Upload, context.params["upload_id"])
        if upload is None:
            raise JobFailed("The uploaded files are no longer available. Upload them again.")
        case = db.get_one(Case, context.claim.case_id)
        room.check(rt, db, case)
        names = [Path(file.name) for file in upload.files]
        options = UploadOptions.model_validate(upload.options)
        placement = Placement(db, case)
        # Nothing is built on images that a registration deformed and nobody has looked at
        known = [item for item in placement.series.values() if not placement.is_unreviewed_copy(item)]
        if (wanted := options.reference_series_id) is not None and all(item.id != wanted for item in known):
            chosen = placement.series.get(wanted)  # it was there when the upload began
            raise JobFailed((chosen and placement.refusal(chosen)) or CHOSEN_GONE)
        references = [_reference(item, placement) for item in known]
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
        _library_options(options, names, known, salt, rt.settings.max_volume_mb),
        references,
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
    if ending in ("cancelled", "bad_data"):  # an import that is done has used them up itself
        uploads.discard_chunks(db, rt.store, upload)
