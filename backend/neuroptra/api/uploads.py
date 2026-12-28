"""Uploads and jobs (docs/API.md sections 5 and 7)."""

from __future__ import annotations

import hashlib
from dataclasses import dataclass
from datetime import timedelta
from typing import Annotated

from fastapi import APIRouter, Depends, Header, Path, Request

from neuroptra import clock
from neuroptra.api import bodies
from neuroptra.db import lock_row
from neuroptra.deps import CaseEdit, ItemContext, JobEdit, JobView, UploadEdit
from neuroptra.errors import ApiError, conflict, invalid, not_found
from neuroptra.jobs.control import cancel
from neuroptra.models import Blob, Job, Series, Upload, UploadChunk, UploadFile, User
from neuroptra.schemas.cases import JobOut, OpenUploadOut, UploadIn, UploadOut
from neuroptra.services import cases, uploads

router = APIRouter()

# 20,000 files with long paths. Known only after it is clear that the person may add images.
_LIST_BYTES = 16 * bodies.MIB


async def _file_list(request: Request, ctx: CaseEdit) -> bytes:
    return await bodies.read(request, _LIST_BYTES)


@router.post(
    "/cases/{case_id}/uploads", status_code=201, tags=["Uploads"], openapi_extra=bodies.described(UploadIn)
)
def create_upload(ctx: CaseEdit, raw: Annotated[bytes, Depends(_file_list)]) -> UploadOut:
    wanted, db, settings = bodies.parse(UploadIn, raw), ctx.db, ctx.rt.settings
    policy = ctx.case.owner.institution
    if policy is not None and policy.force_deidentification:
        wanted.options.deidentify = True
    if (series_id := wanted.options.reference_series_id) is not None:
        series = db.get(Series, series_id)
        if series is None or series.case_id != ctx.case.id:
            raise invalid("This case has no such series.", field="reference_series_id")
    total = uploads.check_limits(wanted.files, settings, cases.used_bytes(db, ctx.case.owner_id))
    upload = uploads.create(
        db,
        case_id=ctx.case.id,
        user_id=ctx.user.id,
        files=wanted.files,
        options=wanted.options,
        settings=settings,
    )
    ctx.audit(
        "upload.started",
        "upload",
        upload.id,
        {"files": len(wanted.files), "bytes": total, "deidentify": wanted.options.deidentify},
    )
    return uploads.present(db, upload)


@router.get("/cases/{case_id}/uploads", tags=["Uploads"])
def list_unfinished_uploads(ctx: CaseEdit) -> list[OpenUploadOut]:
    return uploads.unfinished(ctx.db, ctx.case.id)


@router.get("/uploads/{upload_id}", tags=["Uploads"])
def read_upload(ctx: UploadEdit) -> UploadOut:
    return uploads.present(ctx.db, ctx.item)


# ---------------------------------------------------------------------------------- chunks


@dataclass(frozen=True, slots=True)
class _Target:
    file_id: str
    index: int
    size: int


def _check_open(upload: Upload) -> None:
    if upload.status != "receiving":
        raise conflict("upload_closed", "This upload has ended and takes no more data. Start a new one.")
    if upload.expires_at <= clock.utcnow():
        raise ApiError(410, "upload_expired", "This upload was not continued in time. Start a new one.")


def _target(ctx: UploadEdit, file_id: str, index: Annotated[int, Path(ge=0, le=2**31 - 1)]) -> _Target:
    """The place of a chunk in the upload, which also says how long it has to be."""
    _check_open(ctx.item)
    file = ctx.db.get(UploadFile, file_id)
    ctx.db.commit()
    if file is None or file.upload_id != ctx.item.id or index >= file.chunks:
        raise not_found("part of the upload")
    return _Target(file.id, index, uploads.expected_size(ctx.item, file, index))


async def _chunk(request: Request, target: Annotated[_Target, Depends(_target)]) -> bytearray:
    return await bodies.read_exactly(request, target.size, "chunk")


def _same_as_before(ctx: ItemContext[Upload], target: _Target, digest: str) -> bool:
    stored = ctx.db.get(UploadChunk, (target.file_id, target.index), populate_existing=True)
    return stored is not None and stored.sha256 == digest


def _check_room(ctx: ItemContext[Upload], replaced: UploadChunk | None) -> None:
    """Refuses a chunk that no longer fits into the storage of the owner of the case.

    Called with the new chunk flushed and the case locked. What is refused here is removed from
    the storage when the transaction ends.
    """
    owner_id = ctx.case.owner_id
    # Chunks for other cases of the same person wait here, so that each one counts the others
    lock_row(ctx.db, User, owner_id)
    used = cases.used_bytes(ctx.db, owner_id)
    if replaced is not None and (old := ctx.db.get(Blob, replaced.blob_id)) is not None:
        used -= old.stored_size  # makes room for what replaces it
    uploads.check_room(ctx.rt.settings, used)


@router.put(
    "/uploads/{upload_id}/files/{file_id}/chunks/{index}",
    status_code=204,
    tags=["Uploads"],
    openapi_extra=bodies.binary("The bytes of this chunk"),
)
def save_chunk(
    ctx: UploadEdit,
    target: Annotated[_Target, Depends(_target)],
    content: Annotated[bytearray, Depends(_chunk)],
    x_chunk_sha256: Annotated[str | None, Header(max_length=64)] = None,
) -> None:
    """Can be repeated at will. Sending other bytes for the same chunk replaces it."""
    digest = hashlib.sha256(content).hexdigest()
    if x_chunk_sha256 is not None and x_chunk_sha256.lower() != digest:
        raise ApiError(
            422, "checksum_mismatch", "This part of the file was damaged on the way. It has to be sent again."
        )
    known = _same_as_before(ctx, target, digest)
    ctx.db.commit()
    blob = None if known else ctx.write_blob("chunk", content)
    upload = ctx.lock()
    _check_open(upload)
    upload.expires_at = clock.utcnow() + timedelta(hours=ctx.rt.settings.upload_expiry_hours)
    if blob is None:
        return
    ctx.db.flush()
    previous = ctx.db.get(UploadChunk, (target.file_id, target.index), populate_existing=True)
    _check_room(ctx, previous)
    if previous is None:
        ctx.db.add(UploadChunk(file_id=target.file_id, index=target.index, blob_id=blob.id, sha256=digest))
    else:
        replaced = previous.blob_id
        previous.blob_id, previous.sha256 = blob.id, digest
        ctx.db.flush()
        ctx.vault.remove(ctx.db, [replaced])


# ------------------------------------------------------------------------------------- end


@router.post("/uploads/{upload_id}/complete", status_code=202, tags=["Uploads"])
def complete_upload(ctx: UploadEdit) -> JobOut:
    """Starts the import. Asking again returns the job that is already doing it."""
    db, upload = ctx.db, ctx.lock()
    job = db.get(Job, upload.job_id) if upload.job_id else None
    if job is not None and upload.status in ("processing", "done"):
        return JobOut.model_validate(job)
    # After a problem of the server the files are kept, and the import can be started again
    if upload.status == "aborted" or (upload.status == "failed" and not uploads.chunk_blobs(db, upload.id)):
        raise conflict("upload_closed", "The files of this upload are gone. Upload them again.")
    if gaps := uploads.missing(db, upload):
        count = sum(len(gap["chunks"]) for gap in gaps)  # type: ignore[arg-type, misc]
        what = "One part is" if count == 1 else f"{count:,} parts are"
        raise conflict("incomplete_upload", f"{what} still missing.", missing=gaps[:200])
    job = ctx.rt.runner.submit(
        db, case_id=ctx.case.id, user_id=ctx.user.id, kind="ingest", params={"upload_id": upload.id}
    )
    upload.status, upload.job_id = "processing", job.id
    ctx.audit("upload.completed", "upload", upload.id)
    return JobOut.model_validate(job)


@router.delete("/uploads/{upload_id}", status_code=204, tags=["Uploads"])
def abort_upload(ctx: UploadEdit) -> None:
    db = ctx.db
    ctx.lock_case()
    # The job before the upload: a job that ends locks them in this order
    job = lock_row(db, Job, ctx.item.job_id) if ctx.item.job_id else None
    upload = ctx.lock()
    if upload.job_id != (job.id if job else None):
        raise conflict("conflict", "The import of these files was started just now. Try again.")
    if upload.status in ("done", "aborted"):
        return
    if upload.status == "processing" and job is not None:
        cancel(ctx.rt, db, job)  # marks the upload as aborted when it has stopped
    else:
        uploads.discard_chunks(db, ctx.rt.store, upload)
        upload.status = "aborted"
    ctx.audit("upload.aborted", "upload", upload.id)


# ------------------------------------------------------------------------------------ jobs


@router.get("/jobs/{job_id}", tags=["Jobs"])
def read_job(ctx: JobView) -> JobOut:
    return JobOut.model_validate(ctx.item)


@router.post("/jobs/{job_id}/cancel", status_code=202, tags=["Jobs"])
def cancel_job(ctx: JobEdit) -> JobOut:
    job = ctx.lock()
    cancel(ctx.rt, ctx.db, job)
    return JobOut.model_validate(job)
