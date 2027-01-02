"""Series: between encrypted files, database rows and the volumes of the imaging library."""

from __future__ import annotations

import io
import zipfile
from collections.abc import Iterable, Iterator, Sequence
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path
from typing import Any

import numpy as np
import numpy.typing as npt
from sqlalchemy import func, select

from neuroptra import engine
from neuroptra.db import Database, Session, new_id
from neuroptra.imaging.types import ANATOMICAL, Affine, DataWarning, ImagingError, Volume, from_wire
from neuroptra.models import Blob, Series, SeriesFrame
from neuroptra.schemas.imaging import SeriesOut
from neuroptra.services.values import (
    IDENTITY,
    ITEM_BYTES,
    finite,
    matrix,
    one_line,
    plain_json,
    rows,
)
from neuroptra.storage.backends import BlobMissingError
from neuroptra.storage.vault import CaseVault

_COPY_BYTES = 1024 * 1024


def world_affine(series: Series) -> Affine:
    """Voxel index to case world."""
    return np.asarray(matrix(series.to_world) @ matrix(series.affine), dtype=np.float64)


def voxel_volume_mm3(series: Series) -> float:
    return float(abs(np.linalg.det(matrix(series.affine)[:3, :3])))


# ---------------------------------------------------------------------------------- reading


def header(series: Series, data: npt.NDArray[Any] | None = None, *, affine: Affine | None = None) -> Volume:
    """The volume of a series. Without voxels its data is an empty array of the right shape.

    ``affine`` places it in other coordinates than its own.
    """
    if data is None:
        shape = series.dims if series.frames == 1 else (*series.dims, series.frames)
        data = np.broadcast_to(np.zeros((), dtype=series.dtype), shape)
    return Volume(
        data=data,
        affine=matrix(series.affine) if affine is None else affine.copy(),
        modality=series.modality,  # type: ignore[arg-type]
        sequence=series.sequence,  # type: ignore[arg-type]
        sequence_source=series.sequence_source,  # type: ignore[arg-type]
        description=series.description,
        unit=series.unit,
        source_format=series.source_format,  # type: ignore[arg-type]
        window=(series.window["center"], series.window["width"]),
        frame_of_reference_uid=series.frame_of_reference_uid,
        study_uid=series.study_uid,
        series_uid=series.series_uid,
        acquisition_plane=series.acquisition_plane,  # type: ignore[arg-type]
        metadata={**series.details, "series_id": series.id},
        warnings=[DataWarning(**warning) for warning in series.warnings],
        deidentified=series.deidentified,
    )


def frame_blobs(db: Session, series_id: str) -> list[Blob]:
    query = select(Blob).join(SeriesFrame, SeriesFrame.blob_id == Blob.id)
    return list(db.scalars(query.where(SeriesFrame.series_id == series_id).order_by(SeriesFrame.frame)))


def _stored_frames(database: Database, series: Series) -> list[Blob]:
    with database.read() as db:
        blobs = frame_blobs(db, series.id)
    if len(blobs) != series.frames:
        raise ImagingError(
            "series_deleted", "A series of this case was deleted while it was needed. Try again."
        )
    return blobs


def load(database: Database, vault: CaseVault, series: Series, *, affine: Affine | None = None) -> Volume:
    """Reads a series with all its frames into memory. ``affine`` as in :func:`header`."""
    blobs = _stored_frames(database, series)
    size = series.voxels * ITEM_BYTES[series.dtype]
    raw = bytearray(size * len(blobs))
    view = memoryview(raw)
    for index, blob in enumerate(blobs):
        try:
            view[index * size : (index + 1) * size] = vault.read(blob, size=size)
        except BlobMissingError:
            _stored_frames(database, series)  # not a damaged storage when somebody just deleted it
            raise
    # Frames lie one after the other in memory, which is exactly what "frames last, i fastest" means
    dims = series.dims if series.frames == 1 else (*series.dims, series.frames)
    return header(series, from_wire(raw, dims, series.dtype), affine=affine)  # type: ignore[arg-type]


# ---------------------------------------------------------------------------------- writing


@dataclass(slots=True)
class NewSeries:
    """Files are written, rows are waiting for the transaction."""

    row: Series
    blobs: list[Blob]
    frames: list[SeriesFrame] = field(default_factory=list)

    def insert(self, db: Session) -> Series:
        db.add_all(self.blobs)
        db.flush()
        db.add(self.row)
        db.flush()
        db.add_all(self.frames)
        db.flush()
        return self.row


def _wire(data: npt.NDArray[Any]) -> memoryview:
    """The bytes of one frame, i fastest, without a copy when the array already is in that order."""
    little = data.astype(data.dtype.newbyteorder("<"), copy=False)
    return memoryview(np.asfortranarray(little).ravel(order="K")).cast("B")


def store(vault: CaseVault, volume: Volume, *, created_by: str | None) -> NewSeries:
    """Encrypts a volume with its originals and preview. The caller sets ``to_world``."""
    dtype = volume.data.dtype.name
    if dtype not in ITEM_BYTES or volume.data.ndim not in (3, 4):
        raise ValueError(f"Unsupported volume: {dtype}, {volume.data.ndim} dimensions")
    blobs: list[Blob] = []
    series_id = new_id()
    frames = []
    for index in range(volume.frames):
        data = volume.data if volume.data.ndim == 3 else volume.data[..., index]
        blob = vault.write("volume", [_wire(data)], compress=True)
        blobs.append(blob)
        frames.append(SeriesFrame(series_id=series_id, frame=index, blob_id=blob.id))
    thumbnail = vault.write("thumbnail", engine.thumbnail_png(volume))
    blobs.append(thumbnail)
    originals = None
    if volume.source_files:
        names = original_names(volume.source_files, neutral=volume.deidentified)
        originals = vault.write("originals", zip_stream(zip(names, volume.source_files, strict=True)))
        blobs.append(originals)

    center, width = engine.default_window(volume)  # that of the file, unless it shows no anatomy
    row = Series(
        id=series_id,
        case_id=vault.case_id,
        modality=volume.modality,
        sequence=volume.sequence,
        sequence_source=volume.sequence_source,
        description=one_line(volume.description, 500),
        source_format=volume.source_format,
        nx=volume.dims[0],
        ny=volume.dims[1],
        nz=volume.dims[2],
        frames=volume.frames,
        spacing=[float(value) for value in volume.spacing],
        affine=rows(volume.affine),
        to_world=IDENTITY,
        dtype=dtype,
        unit=one_line(volume.unit, 20),
        intensity={key: finite(value) for key, value in engine.intensity_summary(volume).items()},
        window={"center": finite(center), "width": max(finite(width, 1.0), 1e-6)},
        acquisition_plane=volume.acquisition_plane,
        num_files=len(volume.source_files),
        size_bytes=int(np.prod(volume.data.shape)) * ITEM_BYTES[dtype],
        warnings=[warning_json(warning) for warning in volume.warnings],
        deidentified=volume.deidentified,
        details=plain_json(volume.metadata),
        frame_of_reference_uid=volume.frame_of_reference_uid,
        study_uid=volume.study_uid,
        series_uid=volume.series_uid,
        originals_blob_id=originals.id if originals else None,
        thumbnail_blob_id=thumbnail.id,
        created_by=created_by,
    )
    return NewSeries(row, blobs, frames)


def warning_json(warning: DataWarning) -> dict[str, str]:
    return {"code": warning.code, "severity": warning.severity, "message": plain_json(warning.message)}


def correct_sequence(series: Series, sequence: str) -> None:
    """What a person says about a series counts more than what its header says."""
    series.sequence, series.sequence_source = sequence, "user"
    if sequence == "OTHER":
        return
    series.modality = "CT" if sequence in ("CT", "CTA") else "MR"
    # The unit follows the same rule as during the import: air is negative in Hounsfield units
    if series.modality == "MR" and series.unit == "HU":
        series.unit = "a.u."
    elif series.modality == "CT" and series.unit == "a.u." and series.intensity["min"] < 0:
        series.unit = "HU"


# -------------------------------------------------------------------------------- originals


def original_names(files: Sequence[Path], *, neutral: bool) -> list[str]:
    """Names inside the archive: as uploaded, or numbered when names could identify a patient."""
    if neutral:
        width = max(4, len(str(len(files))))
        return [f"{number:0{width}d}{_extension(path)}" for number, path in enumerate(files, 1)]
    parents = [set(path.parents) for path in files]
    shared = max(set.intersection(*parents), key=lambda path: len(path.parts))
    return [path.relative_to(shared).as_posix() for path in files]


def _extension(path: Path) -> str:
    name = path.name.lower()
    for known in (".nii.gz", ".nii", ".nrrd", ".nhdr", ".raw.gz", ".raw", ".bval", ".bvec", ".hdr", ".img"):
        if name.endswith(known):
            return known
    return ".dcm"


class _Sink(io.RawIOBase):
    """Collects what the ZIP writer produces until it is passed on."""

    def __init__(self) -> None:
        self._parts: list[bytes] = []

    def writable(self) -> bool:
        return True

    def write(self, data: Any) -> int:
        self._parts.append(bytes(data))
        return len(self._parts[-1])

    def take(self) -> bytes:
        content = b"".join(self._parts)
        self._parts.clear()
        return content


def zip_stream(files: Iterable[tuple[str, Path | bytes]]) -> Iterator[bytes]:
    """A ZIP archive as a stream, so that its size does not matter. Contents are unchanged."""
    sink = _Sink()
    with zipfile.ZipFile(sink, "w", zipfile.ZIP_DEFLATED, compresslevel=4) as archive:
        for name, source in files:
            # The fixed default date of 1980 keeps the time of the examination out of it
            info = zipfile.ZipInfo(name)
            info.compress_type = zipfile.ZIP_DEFLATED
            info.external_attr = 0o600 << 16
            with archive.open(info, "w", force_zip64=True) as target:
                if isinstance(source, bytes):
                    target.write(source)
                else:
                    with source.open("rb") as file:
                        while part := file.read(_COPY_BYTES):
                            target.write(part)
                            yield sink.take()
            yield sink.take()
    yield sink.take()


# --------------------------------------------------------------------------------- response


def _alignment_warning(contradicts: bool) -> dict[str, str]:
    if contradicts:  # both scanners said where they were, and it was not the same place
        return {
            "code": "unregistered",
            "severity": "warning",
            "message": "This series was acquired in another frame of reference than the reference series. "
            "Register it before you compare positions.",
        }
    return {
        "code": "unregistered",
        "severity": "info",
        "message": "The files do not say whether this series is aligned with the reference series. Check "
        "the overlay, and register the series if it does not match.",
    }


def stored_sizes(db: Session, chosen: Iterable[Series]) -> dict[str, int]:
    """How much of the storage each series takes: its voxels, its original files and its picture."""
    beside = {
        blob_id: series.id
        for series in chosen
        for blob_id in (series.originals_blob_id, series.thumbnail_blob_id)
        if blob_id
    }
    found = dict.fromkeys((series.id for series in chosen), 0)
    frames = select(SeriesFrame.series_id, func.sum(Blob.stored_size)).join(
        Blob, Blob.id == SeriesFrame.blob_id
    )
    for series_id, size in db.execute(
        frames.where(SeriesFrame.series_id.in_(found)).group_by(SeriesFrame.series_id)
    ):
        found[series_id] += int(size)
    for blob_id, size in db.execute(select(Blob.id, Blob.stored_size).where(Blob.id.in_(beside))):
        found[beside[blob_id]] += size
    return found


def present(series: Series, *, aligned: bool, contradicts: bool, stored: int) -> SeriesOut:
    """``contradicts``: the headers name two different frames of reference."""
    extra = [] if aligned else [_alignment_warning(contradicts)]
    return SeriesOut(
        id=series.id,
        case_id=series.case_id,
        modality=series.modality,  # type: ignore[arg-type]
        sequence=series.sequence,  # type: ignore[arg-type]
        sequence_source=series.sequence_source,  # type: ignore[arg-type]
        description=series.description,
        source_format=series.source_format,  # type: ignore[arg-type]
        dims=series.dims,
        frames=series.frames,
        spacing=tuple(series.spacing),  # type: ignore[arg-type]
        affine=series.affine,
        to_world=series.to_world,
        dtype=series.dtype,  # type: ignore[arg-type]
        unit=series.unit,
        intensity=series.intensity,  # type: ignore[arg-type]
        window=series.window,  # type: ignore[arg-type]
        acquisition_plane=series.acquisition_plane,  # type: ignore[arg-type]
        num_files=series.num_files,
        size_bytes=series.size_bytes,
        stored_bytes=stored,
        warnings=[*series.warnings, *extra],  # type: ignore[list-item]
        deidentified=series.deidentified,
        metadata=series.details,
        derived_from=series.derived_from,
        registration_id=series.registration_id,
        created_at=series.created_at,
    )


_CALCULATED_ROLES = ("reformat", "projection", "map", "average", "phase")


def choose_reference(candidates: Sequence[Series]) -> Series:
    """The series everything else is placed relative to: anatomical, single time point, sharpest.

    Among series of about the same resolution, an acquired one comes before one calculated from
    it, because a reformat is no sharper than its source, however fine its grid is.
    """

    def rank(series: Series) -> tuple[bool, float, bool, int, int]:
        anatomical = series.sequence in ANATOMICAL and series.frames == 1
        kind = ANATOMICAL.index(series.sequence) if series.sequence in ANATOMICAL else len(ANATOMICAL)
        return not anatomical, _resolution(series), _calculated(series), kind, -series.voxels

    return min(candidates, key=rank)


def _resolution(series: Series) -> float:
    """The coarsest dimension of what a voxel shows, to half a millimeter.

    Slabs can be thicker than the distance between them, as in a projection.
    """
    thickness = series.details.get("slice_thickness_mm")
    coarsest = max(*series.spacing, float(thickness) if isinstance(thickness, int | float) else 0.0)
    return round(coarsest * 2) / 2


def _calculated(series: Series) -> bool:
    """Made from other images: a registered copy, or what the scanner calculated from an acquisition."""
    image_type = series.details.get("image_type")
    stated = isinstance(image_type, list) and image_type[:1] == ["DERIVED"]
    return series.derived_from is not None or stated or series.details.get("role") in _CALCULATED_ROLES


def in_order(series: Iterable[Series]) -> list[Series]:
    """As a reader expects them: examinations in the order they arrived, their series by number."""
    items = list(series)
    arrived: dict[str, datetime] = {}
    for item in items:
        group = item.study_uid or item.id
        arrived[group] = min(arrived.get(group, item.created_at), item.created_at)

    def place(item: Series) -> tuple[datetime, str, bool, float, datetime, str]:
        number = item.details.get("series_number")
        known = isinstance(number, int | float)
        group = item.study_uid or item.id
        return arrived[group], group, not known, float(number) if known else 0.0, item.created_at, item.id

    return sorted(items, key=place)
