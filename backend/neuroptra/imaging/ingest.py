"""Turns uploaded files into images, masks, meshes and tractograms.

Every file ends up in the result: imported, attached to something that was imported, or in
``rejected`` with a reason, by name or in a line that counts many. Nothing is dropped silently except
what operating systems leave behind, such as ``Thumbs.db``.
"""

from __future__ import annotations

import logging
import re
import traceback
from collections.abc import Callable, Sequence
from dataclasses import dataclass, field
from functools import partial
from pathlib import Path
from typing import Any

import numpy as np
import numpy.typing as npt

from neuroptra.imaging.archive import InputFile, Refused, unpack
from neuroptra.imaging.classify import Acquisition, as_strings, classify, modality_of
from neuroptra.imaging.derived import is_projection, projection_warning
from neuroptra.imaging.dicom_read import read_dicom
from neuroptra.imaging.dicom_seg import read_segmentation
from neuroptra.imaging.geometry import canonicalize, plane_of, spacing_of
from neuroptra.imaging.masks import (
    Guess,
    LabelMap,
    Piece,
    about_guess,
    display_name,
    fit,
    is_mask,
    listed,
    read_label_map,
    read_legend,
    stem_of,
)
from neuroptra.imaging.mesh_read import Kind as MeshKind
from neuroptra.imaging.mesh_read import read_meshes, scrub_mesh
from neuroptra.imaging.naming import (
    clean_name,
    method_from_text,
    names_ct_angiography,
    numbered,
    sequence_from_text,
    without_phase,
)
from neuroptra.imaging.nifti import (
    MAX_IMAGE_BYTES,
    RawImage,
    frames_in,
    read_gradients,
    read_nifti,
    read_sidecar,
    scrub_nifti,
    scrub_voxels,
)
from neuroptra.imaging.nrrdfile import data_files, read_nrrd, scrub_nrrd
from neuroptra.imaging.partners import VOXELS, Partners
from neuroptra.imaging.sniff import Kind, sniff
from neuroptra.imaging.tract_read import read_tractogram, scrub_tractogram
from neuroptra.imaging.types import (
    Cancelled,
    DataWarning,
    GridReference,
    ImagingError,
    ImportedMesh,
    ImportedTractogram,
    IngestOptions,
    IngestResult,
    Progress,
    ScaledProgress,
    Sequence_,
    Volume,
    of_the_server,
)
from neuroptra.imaging.values import looks_like_hounsfield

log = logging.getLogger(__name__)

_LEFT_OUT = "Not medical images or surface models: text files, documents, the index of a disc and the like."
_REASONS: dict[Kind, str] = {
    "empty": "The file is empty.",
    "archive": "This archive format is not supported. Use ZIP or upload the files directly.",
    "picture": "Pictures are not medical images: they carry no position or scale.",
    "unknown": "The file is not in a format NeurOptra reads.",
}
_VIEWER = "Not medical images: a viewer program and what belongs to it."
_DOCUMENTS = (".pdf", ".doc", ".docx", ".rtf", ".odt")
_INDEX = "This is only the index of a disc, without images. Upload the folder with the images."
_CUT_STL = "The STL file is incomplete or damaged: its length does not fit the number of its triangles."
# Nobody knows of these files or misses them. The page does not send them either (frontend/src/lib/files.ts)
_SYSTEM = re.compile(
    r"(?:^|/)(?:\.DS_Store|\._[^/]*|Thumbs\.db|desktop\.ini|\.Spotlight-V100|\.Trashes|__MACOSX)(?:/|$)",
    re.IGNORECASE,
)
_LISTED = 4  # files with the same fault that are listed one by one
_VALUES, _LONGEST = 64, 64  # what is read of a list in the JSON file beside an image, and of each value
_AND_MORE = re.compile(r"(.*) and ([\d,]+) more", re.DOTALL)
_MEDICAL = re.compile(
    r"\.(dcm|dicom|ima|nii|nrrd|nhdr|mha|mhd|mg[hz]|mi[fh]|mnc|img|hdr|par|rec|stl|obj|ply|gltf|glb|"
    r"vt[kpu]|tr[kx]|tck|gii|bvals?|bvecs?|seg|v3d|zip|gz|tar|7z|rar)$",
    re.IGNORECASE,
)
# "DICOM/PAT00001/IM000012" or "00000031": names without an extension that scanners give to images
_DICOM_NAME = re.compile(r"(?:^|[/\\])(?:[a-z]{0,5}[-_.]?\d{3,}|dicom[^/\\.]*[/\\][^.]*)$", re.IGNORECASE)
# Scans of the neck reach up to the face, those of the other parts do not
_FACE = re.compile(
    r"head|brain|skull|orbit|face|sinus|iac|neck|cervical|\bc[ -]?spine|\bct[ -]?spine|whole[ -]?body|"
    r"kopf|sch(?:ä|ae)del|hals|hws"
)
_BELOW = re.compile(
    r"spine|lumb|thora|sacr|chest|abdom|pelvi|lung|heart|liver|kidney|breast|prostate|colon|hip\b|knee|"
    r"ankle|foot|shoulder|elbow|wrist|hand\b|extremity|bws|lws|becken"
)


# What something is called when none of the words in its name is known
_NAMELESS = re.compile(r"Imported (?:mask|model|tracts)\b")


@dataclass(slots=True)
class Ingested(IngestResult):
    """The result, and the input file behind each path in it, also behind a cleaned copy.

    Whoever cannot use something of the result can say by it which file that came from. The copies of
    DICOM files are not in it.
    """

    sources: dict[Path, InputFile] = field(default_factory=dict)


@dataclass(slots=True)
class _Job:
    options: IngestOptions
    references: list[GridReference]
    workdir: Path
    files: dict[Kind, list[InputFile]]
    partners: Partners
    result: Ingested = field(default_factory=Ingested)
    label_maps: list[tuple[InputFile, Callable[[], LabelMap]]] = field(default_factory=list)  # read last
    used: set[Path] = field(default_factory=set)
    unfit: dict[Path, str] = field(default_factory=dict)  # gradient tables that were read, and why not used
    guesses: dict[Guess, list[str]] = field(default_factory=dict)  # names of the masks that were put there
    unclear: list[str] = field(default_factory=list)  # names that say little since their words were removed
    copies: int = 0

    def reject(self, item: InputFile, reason: str) -> None:
        self.result.rejected.append(Refused(item.name, reason, [item]))

    def tell_apart(
        self, items: Sequence[Piece | ImportedMesh | ImportedTractogram], known: set[str]
    ) -> list[str]:
        """Gives a number to those with a name that is among the ``known`` ones of this upload.

        Different names become equal when only known words are kept of them. Returns the names that say little
        since then.
        """
        unclear: list[str] = []
        if not self.options.deidentify:
            return unclear
        for item in items:
            name = item.name
            item.name = numbered(name, known)
            known.add(item.name)
            if item.name != name or _NAMELESS.match(name):
                unclear.append(item.name)
        return unclear

    def copy_path(self, item: InputFile, extension: str, prefix: str = "image") -> Path:
        """A new neutral file name for a cleaned copy."""
        folder = self.workdir / "clean"
        folder.mkdir(parents=True, exist_ok=True)
        self.copies += 1
        path = folder / f"{prefix}_{self.copies:04d}{extension}"
        self.result.sources[path] = item
        return path


def ingest_files(
    files: list[Path],
    options: IngestOptions,
    references: list[GridReference],
    workdir: Path,
    progress: Progress,
) -> IngestResult:
    """Reads every uploaded file. See the module documentation of ``types`` for the contract."""
    progress.report(0.0, "Reading the files")
    workdir.mkdir(parents=True, exist_ok=True)
    unpacked = unpack(files, workdir, ScaledProgress(progress, 0.0, 0.1))
    groups: dict[Kind, list[InputFile]] = {}
    for number, item in enumerate(unpacked.files):
        if number % 200 == 0:
            progress.report(0.1, "Recognizing the files")
        groups.setdefault(sniff(item.path), []).append(item)
    if unpacked.documents:
        groups.setdefault("junk", []).extend(unpacked.documents)
    job = _Job(options, references, workdir, groups, Partners(groups))
    job.result.sources |= {item.path: item for item in unpacked.files}
    job.result.rejected += _condensed(unpacked.rejected)

    _read_dicom(job, ScaledProgress(progress, 0.1, 0.65))
    _read_images(job, ScaledProgress(progress, 0.65, 0.8))
    _read_surfaces(job, ScaledProgress(progress, 0.8, 0.88))
    _read_tractograms(job, ScaledProgress(progress, 0.88, 0.9))
    progress.report(0.9, "Matching masks to their series")
    for item, read in job.label_maps:
        _guard(job, item, partial(_add_masks, job, read))
    job.result.warnings += [about_guess(guess, names) for guess, names in job.guesses.items()]
    _warn_about_names(job)
    _warn_about_faces(job)
    _name_leftovers(job)
    progress.report(1.0, "Finishing the import")
    return job.result


def _condensed(entries: list[Refused]) -> list[Refused]:
    """One line per reason where a reason applies to many files."""
    reasons: dict[str, list[Refused]] = {}
    for entry in entries:
        reasons.setdefault(entry[1], []).append(entry)
    found = []
    for reason, group in reasons.items():
        if len(group) > _LISTED:
            files = [file for entry in group for file in entry.files]
            label = f"{group[0][0]} and {len(files) - len(group[0].files):,} more"
            found.append(Refused(label, reason, files))
        else:
            found += group
    return found


def _traced(entries: Sequence[tuple[str, str]], items: list[InputFile]) -> list[Refused]:
    """The lines of the DICOM reader. One that does not know its files names the first and counts the others.

    So only the first one is known here. But if all files came in one archive, the others did as well.
    """
    names: dict[str, InputFile | None] = {}
    for item in items:
        names[item.name] = None if item.name in names else item  # a name of several files tells none
    together = all(item.packed and item.index == items[0].index for item in items)
    found = []
    for entry in entries:
        if isinstance(entry, Refused):
            found.append(entry)
            continue
        label, reason = entry
        counted = None if label in names else _AND_MORE.fullmatch(label)
        first = names.get(counted[1] if counted else label)
        files = [first] if first else []
        if counted and together:
            files *= 1 + int(counted[2].replace(",", ""))
        found.append(Refused(label, reason, files))
    return found


def _name_leftovers(job: _Job) -> None:
    """Says what was not imported: by name where somebody could miss it, in one line otherwise.

    A disc from a hospital holds pictures of every image and the files of a viewer program.
    """
    lines: list[Refused] = []
    pictures: dict[str, list[InputFile]] = {}
    others: list[InputFile] = []  # in no format that is known
    clutter: list[InputFile] = []  # known to be neither an image nor a model
    for kind, items in job.files.items():
        for item in items:
            if item.path in job.used or _SYSTEM.search(item.name):
                continue
            if kind in ("unknown", "archive", "junk", "picture") and VOXELS.search(item.name):
                reason = (
                    "This file holds voxels only. The header (.hdr) that describes them did not come with "
                    "it or could not be assigned."
                )
                lines.append(Refused(item.name, reason, [item]))
            elif kind == "picture":
                extension = Path(item.name).suffix.lower()
                pictures.setdefault(extension if len(extension) > 1 else "picture", []).append(item)
            elif kind in ("unknown", "empty") and not _is_awaited(item.name):
                others.append(item)
            elif kind == "unknown" and item.name.lower().endswith(".stl"):
                lines.append(Refused(item.name, _CUT_STL, [item]))
            elif kind in _REASONS:
                lines.append(Refused(item.name, _REASONS[kind], [item]))
            elif kind == "dicomdir" and "dicom" not in job.files:
                lines.append(Refused(item.name, _INDEX, [item]))
            elif item.path in job.unfit:
                lines.append(Refused(item.name, job.unfit[item.path], [item]))
            elif kind in ("bval", "bvec"):
                reason = (
                    "No diffusion series with as many images was found that certainly belongs to it. Both "
                    "must lie in the same folder and should have the same name."
                )
                lines.append(Refused(item.name, reason, [item]))
            elif item.path in job.partners.unclear:
                reason = "It was not used, because several images of the same name could be meant."
                lines.append(Refused(item.name, reason, [item]))
            elif kind in ("junk", "dicomdir", "sidecar"):
                clutter.append(item)
    advice = "" if job.result.volumes else " Upload the DICOM series."
    for extension, items in pictures.items():
        reason = _REASONS["picture"] + advice
        if len(items) <= _LISTED:
            lines += [Refused(item.name, reason, [item]) for item in items]
        else:
            lines.append(Refused(f"{len(items):,} {extension} files", reason, items))
    for packed in (False, True):  # a program in an archive tells nothing of what was chosen beside it
        lines += _of_no_use(
            [item for item in others if item.packed is packed],
            [item for item in clutter if item.packed is packed],
        )
    job.result.rejected += _condensed(lines)


def _of_no_use(others: list[InputFile], clutter: list[InputFile]) -> list[Refused]:
    """The lines on files that are in no known format, and on those that are no image or model for sure.

    Either all of them came in an archive, or none.
    """
    everything = others + clutter
    if len(everything) > 1 and any(item.name.lower().endswith((".exe", ".dll")) for item in clutter):
        kinds: dict[bool, list[InputFile]] = {False: [], True: []}
        for item in everything:
            kinds[item.name.lower().endswith(_DOCUMENTS)].append(item)
        documents = [_counted(kinds[True], _LEFT_OUT)] if kinds[True] else []  # one can be a report
        return [_counted(kinds[False], _VIEWER), *documents]
    if len(others) > _LISTED:
        return [_counted(everything, "The files are not in a format NeurOptra reads.")]
    lines = [
        Refused(item.name, _REASONS["unknown" if item.path.stat().st_size else "empty"], [item])
        for item in others
    ]
    # What comes along in an archive is not worth a line of its own. What somebody chose is
    if len(clutter) <= _LISTED and not any(item.packed for item in clutter):
        return lines + [Refused(item.name, _LEFT_OUT, [item]) for item in clutter]
    return [*lines, _counted(clutter, _LEFT_OUT)]


def _counted(items: list[InputFile], reason: str) -> Refused:
    return Refused(f"{len(items):,} other {'file' if len(items) == 1 else 'files'}", reason, items)


def _is_awaited(name: str) -> bool:
    """Whether somebody could expect a file to be an image, a model or the like, judging by its name."""
    return bool(_MEDICAL.search(name) or _DICOM_NAME.search(name))


def _guard(job: _Job, item: InputFile, action: Any) -> None:
    """Runs one import step; a problem with one file never stops the others."""
    try:
        action()
    except Cancelled:
        raise
    except ImagingError as problem:
        job.reject(item, problem.message)
    except Exception as problem:  # damaged files fail in countless ways inside the format libraries
        if of_the_server(problem):
            raise
        log.warning("A file could not be read: %s", type(problem).__name__)
        job.reject(item, "The file is damaged or uses an unusual variant of its format.")


# ------------------------------------------------------------------------------------- DICOM


def _read_dicom(job: _Job, progress: Progress) -> None:
    items = job.files.get("dicom", [])
    if not items:
        return
    try:
        found = read_dicom(items, job.options, job.workdir, progress)
    except (Cancelled, ImagingError):
        raise
    except Exception as problem:
        if of_the_server(problem):
            raise
        # The reader answers for each series by itself. What it did not foresee must still not cost the
        # files of other formats, so the DICOM files are given up together and the import goes on
        where = traceback.extract_tb(problem.__traceback__)[-1]
        log.error(
            "The DICOM files could not be read: %s in %s, line %s",
            type(problem).__name__,
            where.name,
            where.lineno,
        )
        more = f" and {len(items) - 1:,} more" if len(items) > 1 else ""
        reason = (
            "The DICOM files could not be read: one of them is damaged or uses an unusual variant of the "
            "format."
        )
        job.result.rejected.append(Refused(f"{items[0].name}{more}", reason, items))
        return
    job.result.volumes += found.volumes
    job.result.rejected += _traced(found.rejected, items)
    job.result.warnings += found.warnings
    for file in found.segmentations:
        job.label_maps.append((file.item, partial(read_segmentation, file, job.options)))


# ---------------------------------------------------------------------------- NIfTI and NRRD


def _read_images(job: _Job, progress: Progress) -> None:
    singles = [(item, "nifti") for item in job.files.get("nifti", [])]
    singles += [(item, "pair") for kind in ("nifti_header", "analyze") for item in job.files.get(kind, [])]
    singles += [(item, "nrrd") for item in job.files.get("nrrd", [])]
    for number, (item, kind) in enumerate(singles):
        progress.report(number / max(len(singles), 1), "Reading the images")

        def read(item: InputFile = item, kind: str = kind) -> None:
            activation, most = job.options.kind == "activation", job.options.max_volume_mb << 20
            if kind == "nrrd":
                job.used.update(part.path for part in data_files(item, job.partners))
                raw = read_nrrd(item, job.partners, most)
            elif kind == "pair":
                voxels = job.partners.voxels(item)
                job.used.add(voxels.path)
                raw = read_nifti(item, voxels, statistic=activation, most=most)
            else:
                raw = read_nifti(item, statistic=activation, most=most)
            if raw.data.nbytes > MAX_IMAGE_BYTES:
                raise ImagingError("too_large", "The image is too large to be opened here.")
            if is_mask(raw, job.options.kind):
                if not raw.segments and (legend := job.partners.legend(item)) is not None:
                    raw.segments = read_legend(legend.path)
                    if raw.segments:
                        job.used.add(legend.path)
                job.label_maps.append((item, partial(read_label_map, raw, job.options)))
            else:
                job.result.volumes.append(_volume(job, raw))

        _guard(job, item, read)


def _sidecar(job: _Job, item: InputFile) -> dict[str, Any]:
    other = job.partners.description(item, "sidecar")
    if other is None:
        return {}
    job.used.add(other.path)
    content = read_sidecar(other.path)
    if not content:
        reason = "It could not be read, so what it says about the image of the same name was not used."
        job.reject(other, reason)
    return {
        # DICOM allows 64 characters. The time that a pattern needs can grow with the square of the length
        key: [str(part)[:_LONGEST] for part in value[:_VALUES]] if isinstance(value, list) else value
        for key, value in content.items()
    }


def _gradients(
    job: _Job, item: InputFile, frames: int, warnings: list[DataWarning]
) -> tuple[list[float], list[list[float]]]:
    """FSL gradient tables of a 4-D image: those of the same name, or else the only ones in its folder,
    where FSL calls them bvals and bvecs, unless another image there has as many frames."""
    kinds: tuple[Kind, ...] = ("bval", "bvec")
    found = {kind: table for kind in kinds if (table := job.partners.description(item, kind))}
    named = bool(found)
    if not found and all(frames_in(other.path) != frames for other in job.partners.other_images(item)):
        found = {kind: table for kind in kinds if (table := job.partners.folder_table(item, kind))}
    if not found:
        return [], []
    values, directions = read_gradients(
        found["bval"].path if "bval" in found else None, found["bvec"].path if "bvec" in found else None
    )
    for what, count in (("weightings", len(values)), ("directions", len(directions))):
        if count in (0, frames):
            continue
        if named:  # the only tables of a folder need not belong to this image
            text = f"The file with the diffusion {what} lists {count:,} values for {frames:,} volumes. "
            text += "They were not used."
            if what == "directions" and values:
                text += " Neither were the weightings."
            warnings.append(DataWarning("diffusion_table_mismatch", "warning", text))
            for kind, table in found.items():
                sound = (kind == "bval") != (what == "weightings")
                reason = (
                    f"The file with the diffusion {what} lists {count:,} values for {frames:,} volumes, so "
                )
                reason += "this file was not used either." if sound else "it was not used."
                job.unfit[table.path] = reason
        return [], []
    job.used.update(table.path for table in found.values())
    return values, directions


def _world_directions(directions: list[list[float]], affine: npt.NDArray[np.float64]) -> list[list[float]]:
    """FSL gradient directions, given along the image axes, as unit vectors in RAS."""
    axes = affine[:3, :3] / spacing_of(affine)
    # FSL stores x reversed for images with a positive determinant
    flip = np.array([-1.0 if np.linalg.det(axes) > 0 else 1.0, 1.0, 1.0])
    world = (np.asarray(directions) * flip) @ axes.T
    return [[round(float(v), 5) for v in row] for row in world]


def _volume(job: _Job, raw: RawImage) -> Volume:
    """A picture of the patient from a NIfTI or NRRD file."""
    options, item = job.options, raw.item
    stem = stem_of(item.name)
    data, affine = canonicalize(raw.data, raw.affine)
    data = np.ascontiguousarray(data)
    warnings, metadata = list(raw.warnings), dict(raw.metadata)
    if float(data.min()) == float(data.max()):
        raise ImagingError("empty_volume", "Every voxel has the same value; the image is empty.")

    activation = options.kind == "activation" or raw.intent == "statistic"
    sidecar = _sidecar(job, item)
    b_values, directions = _gradients(job, item, data.shape[3], warnings) if data.ndim == 4 else ([], [])
    if b_values:
        metadata["b_values"] = [round(value, 1) for value in b_values]
    if directions:
        metadata["b_vectors_ras"] = _world_directions(directions, raw.affine)
    b_values = b_values or metadata.get("b_values", [])

    sequence, source, contrast = _recognize(stem, item.name, data, sidecar, b_values, directions, warnings)
    statistic = raw.statistic
    if activation:
        sequence, source = "FMRI", "header" if raw.intent == "statistic" else "user"
        statistic = statistic or _statistic_of(stem)
        metadata |= {"role": "activation", "statistic": statistic or "unknown"}
        if statistic is None:
            warnings.append(
                DataWarning(
                    "unknown_statistic",
                    "warning",
                    "The file does not say which statistic it holds. Thresholds refer to its raw values.",
                )
            )
    if options.sequence is not None:
        sequence, source = options.sequence, "user"
    modality = modality_of(sequence)
    if contrast is not None:
        metadata["contrast_agent"] = contrast
    metadata |= {
        name: sidecar[key]
        for key, name in _SIDECAR_NAMES.items()
        if key in sidecar and sidecar[key] not in (None, "", [])
    }

    unit = "a.u."
    if activation:
        unit = "z" if statistic == "z" else ""
    elif modality == "CT":
        if float(data.min()) < 0:
            unit = "HU"
        else:
            warnings.append(
                DataWarning(
                    "not_hounsfield",
                    "warning",
                    "The values of this CT are not Hounsfield units. Thresholds for bone and tissue do not "
                    "apply.",
                )
            )
    names = [str(sidecar.get(key) or "") for key in ("SeriesDescription", "ProtocolName")]
    vessels = not {"CTA", "MRA", "MRV", "SWI"}.isdisjoint((sequence, sequence_from_text(names[1])))
    if is_projection(f"{stem} {names[0]}", as_strings(sidecar.get("ImageType")), vessels=vessels):
        metadata["role"] = "projection"
        warnings.append(projection_warning(metadata.get("slice_thickness_mm")))
    cleaned = (clean_name(name, activation=activation) for name in (*names, stem))
    shown = next((text for text in cleaned if text), "")
    description = shown if options.deidentify else display_name(stem, "custom", False, "")
    return Volume(
        data,
        affine,
        modality,
        sequence,
        source,  # type: ignore[arg-type]
        description=description,
        unit=unit,
        source_format=raw.source_format,
        acquisition_plane=plane_of(affine),
        metadata=metadata,
        warnings=warnings,
        source_files=_preserve(job, raw),
        deidentified=options.deidentify,
    )


_SIDECAR_NAMES = {
    "EchoTime": "echo_time_ms",
    "RepetitionTime": "repetition_time_ms",
    "InversionTime": "inversion_time_ms",
    "FlipAngle": "flip_angle_deg",
    "MagneticFieldStrength": "field_strength_t",
    "SliceThickness": "slice_thickness_mm",
    "Manufacturer": "manufacturer",
    "ManufacturersModelName": "model",
}


def _statistic_of(stem: str) -> str | None:
    lowered = stem.lower()
    for word, name in (
        ("zstat", "z"),
        ("zmap", "z"),
        ("zscore", "z"),
        ("tstat", "t"),
        ("tmap", "t"),
        ("spmt", "t"),
    ):
        if word in lowered.replace("_", "").replace("-", ""):
            return name
    return None


def _recognize(
    stem: str,
    name: str,
    data: npt.NDArray[Any],
    sidecar: dict[str, Any],
    b_values: list[float],
    directions: list[list[float]],
    warnings: list[DataWarning],
) -> tuple[Sequence_, str, bool | None]:
    """Sequence of an image without a DICOM header: sidecar, gradient table, name, then intensities."""
    if b_values or directions:
        distinct = {tuple(np.round(row, 2)) for row, b in zip(directions, b_values, strict=False) if b > 50}
        return ("DTI" if len(distinct) >= 6 else "DWI"), "header", None
    title, protocol = (str(sidecar.get(key) or "") for key in ("SeriesDescription", "ProtocolName"))
    text = f"{title} {_without_protocol(stem, protocol) if title else stem}".strip()
    if sequence_from_text(text) is None and method_from_text(text) is None and "/" in name:
        text = f"{text} {name.rsplit('/', 2)[-2]}"  # a folder may be named after the sequence
    modality = str(sidecar.get("Modality", "")).upper()
    if not sidecar and (looks_like_hounsfield(data) or sequence_from_text(text) in ("CT", "CTA")):
        modality = "CT"
    if sequence_from_text(text) == "CTA" or (modality == "CT" and names_ct_angiography(text)):
        text = without_phase(text)
    if sidecar:
        found = classify(
            Acquisition(
                modality=modality,
                text=text,
                protocol=protocol,
                image_type=as_strings(sidecar.get("ImageType")),
                scanning_sequence=as_strings(sidecar.get("ScanningSequence")),
                sequence_variant=as_strings(sidecar.get("SequenceVariant")),
                tr=sidecar.get("RepetitionTime"),
                te=sidecar.get("EchoTime"),
                ti=sidecar.get("InversionTime"),
                flip=sidecar.get("FlipAngle"),
                three_d=sidecar.get("MRAcquisitionType") == "3D",
                agent="yes" if sidecar.get("ContrastAgent") else None,
                frames=data.shape[3] if data.ndim == 4 else 1,
            )
        )
        warnings += [DataWarning("sequence_conflict", "warning", note) for note in found.notes]
        return found.sequence, found.source, found.contrast
    found = classify(Acquisition(modality=modality, text=text))
    return found.sequence, "inferred", found.contrast


def _without_protocol(stem: str, protocol: str) -> str:
    """The name of a file without the name of the protocol, which converters put into it.

    It may be that of the whole examination, so it tells nothing about this series in particular.
    """
    words = [re.escape(word) for word in re.findall(r"[A-Za-z0-9]+", protocol[:_LONGEST])]
    return re.sub(r"[^A-Za-z0-9]*".join(words), " ", stem, flags=re.IGNORECASE) if words else stem


def _preserve(job: _Job, raw: RawImage) -> list[Path]:
    """The files to store as the original: untouched, or without free text when de-identifying."""
    if not job.options.deidentify:
        return list(raw.source_files)
    first, *others = raw.source_files
    if raw.source_format == "nrrd":
        target = job.copy_path(raw.item, ".nrrd")
        scrub_nrrd(first, others, target)
        return [target]
    compressed = first.read_bytes()[:2] == b"\x1f\x8b"
    if others:
        header = job.copy_path(raw.item, ".hdr")
        scrub_nifti(first, header)
        voxels = header.with_suffix(".img")
        job.result.sources[voxels] = job.result.sources[others[0]]
        scrub_voxels(first, others[0], voxels)
        return [header, voxels]
    target = job.copy_path(raw.item, ".nii.gz" if compressed else ".nii")
    scrub_nifti(first, target)
    return [target]


def _add_masks(job: _Job, read: Callable[[], LabelMap]) -> None:
    """Attaches masks to their series, once all series of the upload are known."""
    label_map = read()
    unclear = job.tell_apart(label_map.pieces, {item.mask.name for item in job.result.masks})
    found = fit(label_map, job.references, job.options.preferred_reference, job.result.volumes)
    job.result.masks += found
    names = {item.mask.name for item in found}
    job.unclear += [name for name in unclear if name in names]
    if label_map.guess is None:
        job.result.warnings += label_map.warnings
    else:  # said once for all masks that were put onto the same image
        job.guesses.setdefault(label_map.guess, []).extend(item.mask.name for item in found)
        said = about_guess(label_map.guess)
        job.result.warnings += [note for note in label_map.warnings if note != said]


# ----------------------------------------------------------------------- surfaces and tractograms


def _read_surfaces(job: _Job, progress: Progress) -> None:
    kinds: tuple[MeshKind, ...] = ("stl", "obj", "ply", "gltf", "glb")
    found = [(item, kind) for kind in kinds for item in job.files.get(kind, [])]
    if job.files.get("obj"):
        # The colors of these models. They are not taken over, but the files belong to the models
        junk = job.files.get("junk", [])
        job.used.update(item.path for item in junk if item.name.lower().endswith(".mtl"))
    volumes = [
        GridReference(volume.dims, volume.affine, volume.frame_of_reference_uid)
        for volume in job.result.volumes
    ]
    for number, (item, kind) in enumerate(found):
        progress.report(number / len(found), "Reading the surface models")

        def read(item: InputFile = item, kind: MeshKind = kind) -> None:
            meshes, used = read_meshes(item, kind, job.partners, job.options, job.references or volumes)
            job.used.update(used)
            unclear = job.tell_apart(meshes, {mesh.name for mesh in job.result.meshes})
            if job.options.deidentify:
                extension = ".glb" if kind == "gltf" else f".{kind}"
                copy = job.copy_path(item, extension, "model")
                scrub_mesh(item.path, kind, meshes, copy)
                for mesh in meshes:
                    mesh.source_file = copy
            job.result.meshes += meshes
            job.unclear += unclear

        _guard(job, item, read)


def _read_tractograms(job: _Job, progress: Progress) -> None:
    items = job.files.get("trk", []) + job.files.get("tck", [])
    for number, item in enumerate(items):
        progress.report(number / len(items), "Reading the tractograms")

        def read(item: InputFile = item) -> None:
            tractogram = read_tractogram(item, job.options.deidentify)
            unclear = job.tell_apart([tractogram], {other.name for other in job.result.tractograms})
            if job.options.deidentify:
                copy = job.copy_path(item, f".{tractogram.source_format}", "tracts")
                scrub_tractogram(tractogram, item.path, copy)
                tractogram.source_file = copy
            job.result.tractograms.append(tractogram)
            job.unclear += unclear

        _guard(job, item, read)


# ----------------------------------------------------------------------------------- general


def _warn_about_names(job: _Job) -> None:
    if job.unclear:
        text = (
            "Only words that NeurOptra knows were kept of the names of files and structures, because a name "
            f"can identify a patient. These say little now: {listed(job.unclear)}. Compare them with your "
            "files and rename them."
        )
        job.result.warnings.append(DataWarning("names_shortened", "info", text))


def _warn_about_faces(job: _Job) -> None:
    """A thin-slice head scan shows the face, whatever has been removed from its header."""
    if not job.options.deidentify:
        return
    for volume in job.result.volumes:
        text = f"{volume.description} {volume.metadata.get('body_part', '')}".lower()
        below = _BELOW.search(text) and not _FACE.search(text)
        if (
            volume.modality in ("MR", "CT")
            and max(volume.spacing) <= 3.0
            and not below
            and volume.frames == 1
        ):
            job.result.warnings.append(
                DataWarning(
                    "facial_features",
                    "info",
                    "Names, dates and numbers were removed, but a face can still be reconstructed from a "
                    "head scan with thin slices. Treat the images as identifiable when you share them.",
                )
            )
            return
