"""Binary responses: patient data, always private, encrypted at rest and compressed on the way."""

from __future__ import annotations

import gzip
from collections.abc import Iterable, Iterator
from itertools import chain
from urllib.parse import quote

from fastapi import Request
from pydantic import BaseModel
from starlette.responses import Response, StreamingResponse

from neuroptra.models import Blob
from neuroptra.services.exports import Download
from neuroptra.storage.vault import CaseVault

PRIVATE = "private, no-store"
BINARY = "application/octet-stream"
_COMPRESS_FROM = 16 * 1024


def _started(parts: Iterable[bytes]) -> Iterator[bytes]:
    """Reads the first piece now, so that a missing or damaged file still becomes an error response."""
    iterator = iter(parts)
    return chain([next(iterator, b"")], iterator)


def unchanged(request: Request, etag: str, headers: dict[str, str] | None = None) -> Response | None:
    """The answer 304 when the client already has what this tag stands for."""
    given = request.headers.get("if-none-match", "")
    if not any(item.strip().removeprefix("W/") in (etag, "*") for item in given.split(",")):
        return None
    return Response(status_code=304, headers={"ETag": etag, "Cache-Control": PRIVATE, **(headers or {})})


def _accepts_gzip(request: Request) -> bool:
    for entry in request.headers.get("accept-encoding", "").split(","):
        name, _, parameters = entry.partition(";")
        if name.strip().lower() in ("gzip", "*"):
            return parameters.replace(" ", "") not in ("q=0", "q=0.0", "q=0.00", "q=0.000")
    return False


def immutable(
    request: Request,
    vault: CaseVault,
    blob: Blob,
    *,
    media_type: str = BINARY,
    headers: dict[str, str] | None = None,
) -> Response:
    """A stored file as it is. It never changes, so its id is its entity tag."""
    etag = f'"{blob.id}"'
    if (answer := unchanged(request, etag, headers)) is not None:
        return answer
    sent = {"ETag": etag, "Cache-Control": PRIVATE, **(headers or {})}
    sent["Content-Length"] = str(blob.size)
    if blob.encoding:
        sent["Content-Encoding"] = blob.encoding
    return StreamingResponse(_started(vault.open(blob.id)), media_type=media_type, headers=sent)


def compressed(content: bytes, *, etag: str | None = None, headers: dict[str, str] | None = None) -> Response:
    """Computed binary data."""
    sent = {"Cache-Control": PRIVATE, "Content-Encoding": "gzip", **(headers or {})}
    if etag:
        sent["ETag"] = etag
    return Response(gzip.compress(content, 5, mtime=0), media_type=BINARY, headers=sent)


def json_document(request: Request, document: BaseModel, *, status_code: int = 200) -> Response:
    """For documents that can be large. Small ones are not worth compressing."""
    content = document.model_dump_json().encode()
    headers = {"Cache-Control": PRIVATE, "Vary": "Accept-Encoding"}
    if len(content) >= _COMPRESS_FROM and _accepts_gzip(request):
        content = gzip.compress(content, 5, mtime=0)
        headers["Content-Encoding"] = "gzip"
    return Response(content, status_code, headers=headers, media_type="application/json")


def download(file: Download, *, length: int | None = None) -> Response:
    """Saved by the browser instead of being shown."""
    plain = "".join(char if char.isascii() and char not in '"\\%' else "_" for char in file.name)
    exact = quote(file.name, safe="")
    headers = {
        "Cache-Control": PRIVATE,
        "Content-Disposition": f"attachment; filename=\"{plain}\"; filename*=UTF-8''{exact}",
    }
    if isinstance(file.content, bytes):
        return Response(file.content, media_type=file.media_type, headers=headers)
    if length is not None:
        headers["Content-Length"] = str(length)
    return StreamingResponse(_started(file.content), media_type=file.media_type, headers=headers)
