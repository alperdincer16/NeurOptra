"""Resumable uploads (docs/API.md section 5).

A file arrives in chunks of a fixed size, each encrypted the moment it is received. What is
there is known from the database, so an upload can go on after any interruption.
"""

from __future__ import annotations

import re
from collections.abc import Callable
from datetime import datetime, timedelta
from pathlib import Path

from sqlalchemy import delete, func, select, update

from neuroptra import clock
from neuroptra.config import GIB, Settings
from neuroptra.db import Database, Session, new_id
from neuroptra.errors import ApiError, invalid
from neuroptra.models import Blob, Upload, UploadChunk, UploadFile, User
from neuroptra.schemas.cases import (
    OpenUploadOut,
    UploadFileIn,
    UploadFileOut,
    UploadOptions,
    UploadOut,
)
from neuroptra.schemas.common import PersonRef
from neuroptra.services.quota import check_quota, gigabytes
from neuroptra.storage.backends import BlobStore
from neuroptra.storage.names import unique_names
from neuroptra.storage.vault import CaseVault, remove_blobs


def check_limits(files: list[UploadFileIn], settings: Settings, used: int) -> int:
    """The size of the upload, unless it breaks a limit."""
    if len(files) > settings.upload_max_files:
        raise ApiError(
            413,
            "too_many_files",
            f"One upload can have at most {settings.upload_max_files:,} files. Split it, or pack the "
            "files into a ZIP archive.",
        )
    largest, total = max(file.size for file in files), sum(file.size for file in files)
    if largest > settings.upload_max_file_gb * GIB:
        raise ApiError(
            413,
            "file_too_large",
            f"A single file can have at most {settings.upload_max_file_gb:g} GB; the largest one has "
            f"{gigabytes(largest)}.",
        )
    if total > settings.upload_max_total_gb * GIB:
        raise ApiError(
            413,
            "upload_too_large",
            f"One upload can have at most {settings.upload_max_total_gb:g} GB; this one has "
            f"{gigabytes(total)}. Split it into several uploads.",
        )
    if total == 0:
        raise invalid("The selected files are empty.", field="files", code="empty_upload")
    check_quota(settings, used, total)
    return total


def create(
    db: Session,
    *,
    case_id: str,
    user_id: str,
    files: list[UploadFileIn],
    options: UploadOptions,
    settings: Settings,
) -> Upload:
    now = clock.utcnow()
    upload = Upload(
        id=new_id(),
        case_id=case_id,
        created_by=user_id,
        chunk_size=settings.upload_chunk_bytes,
        options=options.model_dump(exclude_none=True),
        created_at=now,
        expires_at=now + timedelta(hours=settings.upload_expiry_hours),
    )
    db.add(upload)
    db.flush()
    names = unique_names(file.name for file in files)
    db.add_all(
        UploadFile(
            upload_id=upload.id,
            position=position,
            name=name,
            size=file.size,
            chunks=-(-file.size // upload.chunk_size),  # an empty file has none
        )
        for position, (name, file) in enumerate(zip(names, files, strict=True))
    )
    db.flush()
    db.refresh(upload, ["files"])
    return upload


def _received(db: Session, upload: Upload) -> dict[str, list[int]]:
    query = (
        select(UploadChunk.file_id, UploadChunk.index)
        .join(UploadFile, UploadFile.id == UploadChunk.file_id)
        .where(UploadFile.upload_id == upload.id)
        .order_by(UploadChunk.index)
    )
    received: dict[str, list[int]] = {}
    for file_id, index in db.execute(query):
        received.setdefault(file_id, []).append(index)
    return received


def present(db: Session, upload: Upload) -> UploadOut:
    # Once an upload is complete its chunks are used up, but it did receive all of them
    finished = upload.status in ("processing", "done")
    received = {} if finished else _received(db, upload)
    return UploadOut(
        id=upload.id,
        case_id=upload.case_id,
        status=upload.status,  # type: ignore[arg-type]
        chunk_size=upload.chunk_size,
        files=[
            UploadFileOut(
                id=file.id,
                name=file.name,
                size=file.size,
                chunks=file.chunks,
                received=list(range(file.chunks)) if finished else received.get(file.id, []),
            )
            for file in upload.files
        ],
        options=upload.options,
        expires_at=upload.expires_at,
    )


def unfinished(db: Session, case_id: str, *, limit: int = 50) -> list[OpenUploadOut]:
    """What can still be continued, newest first. Until then its parts take up storage."""
    query = select(Upload, User).outerjoin(User, User.id == Upload.created_by)
    query = query.where(
        Upload.case_id == case_id,
        Upload.status.in_(("receiving", "failed")),
        Upload.expires_at > clock.utcnow(),
    )
    rows = db.execute(query.order_by(Upload.created_at.desc(), Upload.id).limit(limit)).all()
    ours = UploadFile.upload_id.in_([upload.id for upload, _ in rows])
    announced = {
        upload_id: (count, int(size))
        for upload_id, count, size in db.execute(
            select(UploadFile.upload_id, func.count(), func.sum(UploadFile.size))
            .where(ours)
            .group_by(UploadFile.upload_id)
        )
    }
    arrived = {
        upload_id: int(size)
        for upload_id, size in db.execute(
            select(UploadFile.upload_id, func.sum(Blob.size))
            .join(UploadChunk, UploadChunk.file_id == UploadFile.id)
            .join(Blob, Blob.id == UploadChunk.blob_id)
            .where(ours)
            .group_by(UploadFile.upload_id)
        )
    }
    return [
        OpenUploadOut(
            id=upload.id,
            status=upload.status,
            created_by=PersonRef(id=person.id, full_name=person.full_name) if person else None,
            created_at=upload.created_at,
            expires_at=upload.expires_at,
            file_count=announced[upload.id][0],
            total_bytes=announced[upload.id][1],
            received_bytes=arrived.get(upload.id, 0),
        )
        for upload, person in rows
        # A failed import whose files are gone has nothing left to continue
        if upload.status == "receiving" or upload.id in arrived
    ]


def expected_size(upload: Upload, file: UploadFile, index: int) -> int:
    """The exact length of a chunk; only the last one of a file is shorter."""
    return min(upload.chunk_size, file.size - index * upload.chunk_size)


def missing(db: Session, upload: Upload) -> list[dict[str, object]]:
    received = _received(db, upload)
    gaps = []
    for file in upload.files:
        there = set(received.get(file.id, ()))
        if absent := [index for index in range(file.chunks) if index not in there]:
            gaps.append({"file_id": file.id, "name": file.name, "chunks": absent[:1000]})
    return gaps


def chunk_blobs(db: Session, upload_id: str) -> list[str]:
    query = select(UploadChunk.blob_id).join(UploadFile, UploadFile.id == UploadChunk.file_id)
    return list(db.scalars(query.where(UploadFile.upload_id == upload_id)))


def discard_chunks(db: Session, store: BlobStore, upload: Upload) -> None:
    """Forgets the uploaded data. The record of the upload stays, but not under the names of its files if
    they were to be de-identified.

    As long as there is data the names are needed: to go on with the upload, and to read its files by them.
    """
    blob_ids = chunk_blobs(db, upload.id)
    files = select(UploadFile.id).where(UploadFile.upload_id == upload.id)
    db.execute(
        delete(UploadChunk).where(UploadChunk.file_id.in_(files)).execution_options(synchronize_session=False)
    )
    remove_blobs(db, store, upload.case_id, blob_ids)
    if upload.options.get("deidentify", True):
        rows = select(UploadFile.id, UploadFile.position, UploadFile.name)
        found = db.execute(rows.where(UploadFile.upload_id == upload.id)).all()
        renamed = [{"id": id_, "name": _neutral_name(position, name)} for id_, position, name in found]
        if renamed:
            db.execute(update(UploadFile), renamed)


def materialize(
    database: Database, vault: CaseVault, upload_id: str, target: Path, report: Callable[[float], None]
) -> list[Path]:
    """Decrypts the files of a complete upload into a private directory."""
    with database.read() as db:
        files = list(db.get_one(Upload, upload_id).files)
        rows = db.execute(
            select(UploadChunk.file_id, UploadChunk.blob_id)
            .join(UploadFile, UploadFile.id == UploadChunk.file_id)
            .where(UploadFile.upload_id == upload_id)
            .order_by(UploadChunk.index)
        ).all()
    chunks: dict[str, list[str]] = {}
    for file_id, blob_id in rows:
        chunks.setdefault(file_id, []).append(blob_id)
    total = sum(file.size for file in files) or 1
    done, paths = 0, []
    for file in files:
        path = target / file.name
        path.parent.mkdir(parents=True, exist_ok=True)
        with path.open("xb") as output:
            for blob_id in chunks.get(file.id, ()):
                for part in vault.open(blob_id):
                    done += output.write(part)
                report(done / total)
        paths.append(path)
    return paths


# ------------------------------------------------------------------------- names of the files
#
# Names of files and folders often hold the name of the patient or a date of birth ("MUSTERMANN_MAX_
# 19620512/MRT_Kopf/IM0001"). When an upload is de-identified, neither its record nor the report of its
# import keeps them. What may be told is of which type a file is: the ending of its name if that is the
# one of a known format. Any other ending may be a part of a name.

_ENDING = re.compile(
    r"\.(?:seg\.nrrd|(?:nii|hdr|img|raw|tar)\.gz|dcm|dicom|ima|nii|nrrd|nhdr|mh[ad]|mg[hz]|mi[fh]|mnc|img|hdr"
    r"|par|rec|raw|stl|obj|ply|gltf|glb|vt[kpu]|tr[kx]|tck|gii|bvals?|bvecs?|json"
    r"|pdf|docx?|rtf|csv|tsv|html?|xml|txt|jpe?g|png|bmp|gif|tiff?|zip|gz|tar|tgz|7z|rar)$",
    re.IGNORECASE,
)


def known_ending(name: str) -> str:
    found = _ENDING.search(name)
    return found.group(0).lower() if found else ""


def _neutral_name(position: int, name: str) -> str:
    return f"file_{position + 1:04d}{known_ending(name)}"


# ------------------------------------------------------------------------------------ expiry


FINISHED_KEPT = timedelta(days=7)


def is_expired(upload: Upload, now: datetime) -> bool:
    """Unfinished uploads end with their time; finished ones are kept a little longer to look at."""
    if upload.status in ("receiving", "failed"):
        return upload.expires_at <= now
    return upload.status in ("done", "aborted") and upload.expires_at + FINISHED_KEPT <= now


def expired(db: Session, now: datetime, *, limit: int = 100) -> list[str]:
    unfinished = Upload.status.in_(("receiving", "failed")) & (Upload.expires_at <= now)
    finished = Upload.status.in_(("done", "aborted")) & (Upload.expires_at <= now - FINISHED_KEPT)
    return list(db.scalars(select(Upload.id).where(unfinished | finished).limit(limit)))
