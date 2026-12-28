"""Resumable uploads (docs/API.md section 5).

A file arrives in chunks of a fixed size, each encrypted the moment it is received. What is
there is known from the database, so an upload can go on after any interruption.
"""

from __future__ import annotations

from collections.abc import Callable
from datetime import datetime, timedelta
from pathlib import Path

from sqlalchemy import delete, func, select

from neuroptra import clock
from neuroptra.config import Settings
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
from neuroptra.storage.backends import BlobStore
from neuroptra.storage.names import unique_names
from neuroptra.storage.vault import CaseVault, remove_blobs

GIB = 1024**3


def _gigabytes(size: float) -> str:
    return f"{size / GIB:.1f} GB"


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
            f"{_gigabytes(largest)}.",
        )
    if total > settings.upload_max_total_gb * GIB:
        raise ApiError(
            413,
            "upload_too_large",
            f"One upload can have at most {settings.upload_max_total_gb:g} GB; this one has "
            f"{_gigabytes(total)}. Split it into several uploads.",
        )
    if total == 0:
        raise invalid("The selected files are empty.", field="files", code="empty_upload")
    check_quota(settings, used, total)
    return total


def check_quota(settings: Settings, used: int, more: int) -> None:
    if used + more > settings.storage_quota_bytes:
        free = max(settings.storage_quota_bytes - used, 0)
        raise ApiError(
            413,
            "quota_exceeded",
            f"This needs {_gigabytes(more)}, but only {_gigabytes(free)} of the storage of this account "
            "are free. Delete cases you no longer need, or ask your administrator for more space.",
        )


def check_room(settings: Settings, used: int) -> None:
    """The same limit for bytes that arrive; ``used`` already counts them.

    An upload is announced against the space that is free at that moment. Several uploads can be
    announced against the same space, so the announcement alone does not keep the quota.
    """
    if used > settings.storage_quota_bytes:
        raise ApiError(
            413,
            "quota_exceeded",
            "The storage of this account is full, so the rest of this upload cannot be stored. Delete "
            "cases you no longer need, or ask your administrator for more space.",
        )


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
    """Forgets the uploaded data, but not what was uploaded."""
    blob_ids = chunk_blobs(db, upload.id)
    files = select(UploadFile.id).where(UploadFile.upload_id == upload.id)
    db.execute(
        delete(UploadChunk).where(UploadChunk.file_id.in_(files)).execution_options(synchronize_session=False)
    )
    remove_blobs(db, store, upload.case_id, blob_ids)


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
