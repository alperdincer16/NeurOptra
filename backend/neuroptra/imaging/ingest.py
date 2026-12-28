"""Turns uploaded files into images, masks, meshes and tractograms.

Every file ends up in the result: imported, attached to something that was imported, or in
``rejected`` with a reason. Nothing is dropped silently except known clutter such as
``Thumbs.db``.
"""

from __future__ import annotations

import logging
import re
import traceback
from collections.abc import Callable
from dataclasses import dataclass, field
from functools import partial
from pathlib import Path
from typing import Any

import numpy as np
import numpy.typing as npt

from neuroptra.imaging.archive import InputFile, unpack
from neuroptra.imaging.classify import Acquisition, as_strings, classify, modality_of
from neuroptra.imaging.dicom_read import read_dicom
from neuroptra.imaging.dicom_seg import read_segmentation
from neuroptra.imaging.geometry import canonicalize, plane_of, spacing_of
from neuroptra.imaging.masks import LabelMap, display_name, fit, is_mask, read_label_map, stem_of
from neuroptra.imaging.mesh_read import Kind as MeshKind
from neuroptra.imaging.mesh_read import read_meshes, scrub_mesh
from neuroptra.imaging.naming import clean_description, sequence_from_text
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
    IngestOptions,
    IngestResult,
    Progress,
    ScaledProgress,
    Sequence_,
    Volume,
)
from neuroptra.imaging.values import looks_like_hounsfield

log = logging.getLogger(__name__)

_REASONS: dict[Kind, str] = {
    "empty": "The file is empty.",
    "archive": "This archive format is not supported. Use ZIP or upload the files directly.",
    "picture": "Pictures are not medical images: they carry no position or scale.",
    "unknown": "The file is not in a format NeurOptra reads.",
}
_DOCUMENT = re.compile(r"\.(pdf|docx?|rtf|csv|tsv|html?|xml)$", re.IGNORECASE)
_LISTED = 4  # files with the same fault that are listed one by one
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


@dataclass(slots=True)
class _Job:
    options: IngestOptions
    references: list[GridReference]
    workdir: Path
    files: dict[Kind, list[InputFile]]
    partners: Partners
    result: IngestResult = field(default_factory=IngestResult)
    label_maps: list[tuple[str, Callable[[], LabelMap]]] = field(default_factory=list)  # read last
    used: set[Path] = field(default_factory=set)
    copies: int = 0

    def reject(self, name: str, reason: str) -> None:
        self.result.rejected.append((name, reason))

    def copy_path(self, extension: str, prefix: str = "image") -> Path:
        """A new neutral file name for a cleaned copy."""
        folder = self.workdir / "clean"
        folder.mkdir(parents=True, exist_ok=True)
        self.copies += 1
        return folder / f"{prefix}_{self.copies:04d}{extension}"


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
    job = _Job(options, references, workdir, groups, Partners(groups))
    job.result.rejected += _condensed(unpacked.rejected)

    _read_dicom(job, ScaledProgress(progress, 0.1, 0.65))
    _read_images(job, ScaledProgress(progress, 0.65, 0.8))
    _read_surfaces(job, ScaledProgress(progress, 0.8, 0.88))
    _read_tractograms(job, ScaledProgress(progress, 0.88, 0.9))
    progress.report(0.9, "Matching masks to their series")
    for name, read in job.label_maps:
        _guard(job, name, partial(_add_masks, job, read))
    _warn_about_faces(job)
    _name_leftovers(job, files)
    progress.report(1.0, "Finishing the import")
    return job.result


def _condensed(entries: list[tuple[str, str]]) -> list[tuple[str, str]]:
    """One line per reason where a reason applies to many files."""
    names: dict[str, list[str]] = {}
    for name, reason in entries:
        names.setdefault(reason, []).append(name)
    found = []
    for reason, group in names.items():
        if len(group) > _LISTED:
            found.append((f"{group[0]} and {len(group) - 1:,} more", reason))
        else:
            found += [(name, reason) for name in group]
    return found


def _name_leftovers(job: _Job, chosen: list[Path]) -> None:
    """Says what was not imported: by name where somebody could miss it, in one line otherwise.

    A disc from a hospital holds pictures of every image and the files of a viewer program.
    """
    lines: list[tuple[str, str]] = []
    pictures: dict[str, list[InputFile]] = {}
    others: list[InputFile] = []
    clutter: list[str] = []
    for kind, items in job.files.items():
        for item in items:
            if item.path in job.used:
                continue
            if kind in ("unknown", "archive", "junk", "picture") and VOXELS.search(item.name):
                reason = (
                    "This file holds voxels only. The header (.hdr) that describes them did not come with "
                )
                lines.append((item.name, reason + "it or could not be assigned."))
            elif kind == "picture":
                extension = Path(item.name).suffix.lower()
                pictures.setdefault(extension if len(extension) > 1 else "picture", []).append(item)
            elif kind in ("unknown", "empty") and not _is_awaited(item.name):
                others.append(item)
            elif kind in _REASONS:
                lines.append((item.name, _REASONS[kind]))
            elif kind == "junk" and item.path in chosen and _DOCUMENT.search(item.name):
                # Documents that come along in an archive are not worth a message, chosen ones are
                lines.append((item.name, _REASONS["unknown"]))
            elif kind == "junk":
                clutter.append(item.name.lower())
            elif kind in ("bval", "bvec"):
                reason = (
                    "No diffusion series with as many images was found that certainly belongs to it. Both "
                )
                lines.append(
                    (item.name, reason + "must lie in the same folder and should have the same name.")
                )
            elif item.path in job.partners.unclear:
                reason = "It was not used, because several images of the same name could be meant."
                lines.append((item.name, reason))
    advice = "" if job.result.volumes else " Upload the DICOM series."
    for extension, items in pictures.items():
        reason = _REASONS["picture"] + advice
        if len(items) <= _LISTED:
            lines += [(item.name, reason) for item in items]
        else:
            lines.append((f"{len(items):,} {extension} files", reason))
    if any(name.endswith((".exe", ".dll")) for name in clutter):
        text = "Not medical images: a viewer program and what belongs to it."
        lines.append((f"{len(others) + len(clutter):,} other files", text))
    elif len(others) > _LISTED:
        lines.append((f"{len(others):,} other files", "The files are not in a format NeurOptra reads."))
    else:
        lines += [
            (item.name, _REASONS["unknown" if item.path.stat().st_size else "empty"]) for item in others
        ]
    job.result.rejected += _condensed(lines)


def _is_awaited(name: str) -> bool:
    """Whether somebody could expect a file to be an image, a model or the like, judging by its name."""
    return bool(_MEDICAL.search(name) or _DICOM_NAME.search(name))


def _guard(job: _Job, name: str, action: Any) -> None:
    """Runs one import step; a problem with one file never stops the others."""
    try:
        action()
    except Cancelled:
        raise
    except ImagingError as problem:
        job.reject(name, problem.message)
    except MemoryError:
        job.reject(name, "The image is too large to be opened here.")
    except Exception as problem:  # damaged files fail in countless ways inside the format libraries
        log.warning("A file could not be read: %s", type(problem).__name__)
        job.reject(name, "The file is damaged or uses an unusual variant of its format.")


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
            "The DICOM files are too large to be opened here."
            if isinstance(problem, MemoryError)
            else "The DICOM files could not be read: one of them is damaged or uses an unusual variant of "
            "the format."
        )
        job.reject(f"{items[0].name}{more}", reason)
        return
    job.result.volumes += found.volumes
    job.result.rejected += found.rejected
    job.result.warnings += found.warnings
    for file in found.segmentations:
        job.label_maps.append((file.item.name, partial(read_segmentation, file, job.options)))


# ---------------------------------------------------------------------------- NIfTI and NRRD


def _read_images(job: _Job, progress: Progress) -> None:
    singles = [(item, "nifti") for item in job.files.get("nifti", [])]
    singles += [(item, "pair") for kind in ("nifti_header", "analyze") for item in job.files.get(kind, [])]
    singles += [(item, "nrrd") for item in job.files.get("nrrd", [])]
    for number, (item, kind) in enumerate(singles):
        progress.report(number / max(len(singles), 1), "Reading the images")

        def read(item: InputFile = item, kind: str = kind) -> None:
            activation = job.options.kind == "activation"
            if kind == "nrrd":
                job.used.update(part.path for part in data_files(item, job.partners))
                raw = read_nrrd(item, job.partners)
            elif kind == "pair":
                voxels = job.partners.voxels(item)
                job.used.add(voxels.path)
                raw = read_nifti(item, voxels, statistic=activation)
            else:
                raw = read_nifti(item, statistic=activation)
            if raw.data.nbytes > MAX_IMAGE_BYTES:
                raise ImagingError("too_large", "The image is too large to be opened here.")
            if is_mask(raw, job.options.kind):
                job.label_maps.append((item.name, partial(read_label_map, raw, job.options)))
            else:
                job.result.volumes.append(_volume(job, raw))

        _guard(job, item.name, read)


def _sidecar(job: _Job, item: InputFile) -> dict[str, Any]:
    other = job.partners.description(item, "sidecar")
    if other is None:
        return {}
    job.used.add(other.path)
    return read_sidecar(other.path)


def _gradients(job: _Job, item: InputFile, frames: int) -> tuple[list[float], list[list[float]]]:
    """FSL gradient tables of a 4-D image: those of the same name, or else the only ones in its folder,
    where FSL calls them bvals and bvecs, unless another image there has as many frames."""
    kinds: tuple[Kind, ...] = ("bval", "bvec")
    found = {kind: table for kind in kinds if (table := job.partners.description(item, kind))}
    if not found and all(frames_in(other.path) != frames for other in job.partners.other_images(item)):
        found = {kind: table for kind in kinds if (table := job.partners.folder_table(item, kind))}
    if not found:
        return [], []
    values, directions = read_gradients(
        found["bval"].path if "bval" in found else None, found["bvec"].path if "bvec" in found else None
    )
    if any(count not in (0, frames) for count in (len(values), len(directions))):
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
    b_values, directions = _gradients(job, item, data.shape[3]) if data.ndim == 4 else ([], [])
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
    text = str(sidecar.get("Description") or "") or stem
    description = clean_description(text) if options.deidentify else display_name(stem, "custom", False, "")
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
    text = f"{sidecar.get('Description', '')} {stem}".strip()
    if sequence_from_text(text) is None and "/" in name:
        text = f"{text} {name.rsplit('/', 2)[-2]}"  # a folder may be named after the sequence
    if sidecar:
        found = classify(
            Acquisition(
                modality=str(sidecar.get("Modality", "")),
                text=text,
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
    if looks_like_hounsfield(data):
        said = sequence_from_text(text)
        return (said if said in ("CT", "CTA") else "CT"), "inferred", None
    found = classify(Acquisition(text=text))
    sequence = sequence_from_text(text) if sequence_from_text(text) in ("CT", "CTA") else found.sequence
    return sequence or "OTHER", "inferred", found.contrast


def _preserve(job: _Job, raw: RawImage) -> list[Path]:
    """The files to store as the original: untouched, or without free text when de-identifying."""
    if not job.options.deidentify:
        return list(raw.source_files)
    first, *others = raw.source_files
    if raw.source_format == "nrrd":
        target = job.copy_path(".nrrd")
        scrub_nrrd(first, others, target)
        return [target]
    compressed = first.read_bytes()[:2] == b"\x1f\x8b"
    if others:
        header = job.copy_path(".hdr")
        scrub_nifti(first, header)
        voxels = header.with_suffix(".img")
        scrub_voxels(first, others[0], voxels)
        return [header, voxels]
    target = job.copy_path(".nii.gz" if compressed else ".nii")
    scrub_nifti(first, target)
    return [target]


def _add_masks(job: _Job, read: Callable[[], LabelMap]) -> None:
    """Attaches masks to their series, once all series of the upload are known."""
    label_map = read()
    job.result.masks += fit(label_map, job.references, job.options.preferred_reference, job.result.volumes)
    job.result.warnings += label_map.warnings


# ----------------------------------------------------------------------- surfaces and tractograms


def _read_surfaces(job: _Job, progress: Progress) -> None:
    kinds: tuple[MeshKind, ...] = ("stl", "obj", "ply", "gltf", "glb")
    found = [(item, kind) for kind in kinds for item in job.files.get(kind, [])]
    volumes = [
        GridReference(volume.dims, volume.affine, volume.frame_of_reference_uid)
        for volume in job.result.volumes
    ]
    for number, (item, kind) in enumerate(found):
        progress.report(number / len(found), "Reading the surface models")

        def read(item: InputFile = item, kind: MeshKind = kind) -> None:
            meshes, used = read_meshes(item, kind, job.partners, job.options, job.references or volumes)
            job.used.update(used)
            if job.options.deidentify:
                extension = ".glb" if kind == "gltf" else f".{kind}"
                copy = job.copy_path(extension, "model")
                scrub_mesh(item.path, kind, meshes, copy)
                for mesh in meshes:
                    mesh.source_file = copy
            job.result.meshes += meshes

        _guard(job, item.name, read)


def _read_tractograms(job: _Job, progress: Progress) -> None:
    items = job.files.get("trk", []) + job.files.get("tck", [])
    for number, item in enumerate(items):
        progress.report(number / len(items), "Reading the tractograms")

        def read(item: InputFile = item) -> None:
            tractogram = read_tractogram(item, job.options.deidentify)
            if job.options.deidentify:
                copy = job.copy_path(f".{tractogram.source_format}", "tracts")
                scrub_tractogram(tractogram, item.path, copy)
                tractogram.source_file = copy
            job.result.tractograms.append(tractogram)

        _guard(job, item.name, read)


# ----------------------------------------------------------------------------------- general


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
