"""Reading request bodies that are too large to be read before it is known who sends them.

FastAPI reads JSON bodies before it looks at anything else. For large bodies the functions here
are used from dependencies that come after a guard; until then the general limit of 1 MB holds.
"""

from __future__ import annotations

import zlib
from collections.abc import Iterable
from typing import Any, TypeVar

from fastapi import Request
from fastapi.exceptions import RequestValidationError
from pydantic import BaseModel, ValidationError
from python_multipart.exceptions import MultipartParseError
from starlette.datastructures import UploadFile
from starlette.formparsers import MultiPartException, MultiPartParser

from neuroptra.errors import invalid
from neuroptra.middleware import BODY_LIMIT

M = TypeVar("M", bound=BaseModel)

MIB = 1024 * 1024


def allow(request: Request, size: int) -> None:
    """Raises the limit for the (uncompressed) body of this request."""
    request.scope[BODY_LIMIT] = size


async def read(request: Request, limit: int) -> bytes:
    allow(request, limit)
    return await request.body()


async def read_exactly(request: Request, size: int, what: str) -> bytearray:
    """A body whose length is known in advance, without ever holding it twice."""
    allow(request, max(size, 1))
    content = bytearray(size)
    position = 0
    async for part in request.stream():
        content[position : position + len(part)] = part
        position += len(part)
    if position != size:
        raise invalid(f"The {what} must have exactly {size:,} bytes, but {position:,} were sent.")
    return content


def refusal(exc: ValidationError) -> RequestValidationError:
    """The same error FastAPI raises for the bodies it reads itself."""
    errors = exc.errors(include_url=False, include_input=False)
    return RequestValidationError([{**error, "loc": ("body", *error["loc"])} for error in errors])


def parse(model: type[M], raw: bytes | str) -> M:
    try:
        return model.model_validate_json(raw)
    except ValidationError as exc:
        raise refusal(exc) from None


def sent(body: BaseModel, *, required: Iterable[str] = ()) -> dict[str, Any]:
    """The fields a PATCH request contains. Those in ``required`` can be changed but not cleared."""
    values = {name: getattr(body, name) for name in body.model_fields_set}
    for name in required:
        if name in values and values[name] is None:
            raise invalid("This field cannot be empty.", field=name)
    return values


# Models of bodies FastAPI does not see, for the generated documentation
documented: set[type[BaseModel]] = set()


def described(model: type[BaseModel]) -> dict[str, Any]:
    """For ``openapi_extra``: documents a JSON body that is read by hand."""
    documented.add(model)
    schema = {"$ref": f"#/components/schemas/{model.__name__}"}
    return {"requestBody": {"required": True, "content": {"application/json": {"schema": schema}}}}


def form(model: type[BaseModel]) -> dict[str, Any]:
    """The multipart bodies of :func:`read_form`."""
    documented.add(model)
    parts = {
        "meta": {"$ref": f"#/components/schemas/{model.__name__}"},
        "geometry": {"type": "string", "format": "binary", "description": "NPMG, gzip-compressed or not"},
    }
    schema = {"type": "object", "required": list(parts), "properties": parts}
    return {"requestBody": {"required": True, "content": {"multipart/form-data": {"schema": schema}}}}


def binary(description: str, media_type: str = "application/octet-stream") -> dict[str, Any]:
    schema = {"type": "string", "format": "binary", "description": description}
    return {"requestBody": {"required": True, "content": {media_type: {"schema": schema}}}}


# ------------------------------------------------------------------------------- multipart


async def read_form(request: Request, *, file: str, limit: int) -> tuple[str, bytes]:
    """The JSON text ``meta`` and one binary part of a multipart request.

    The parser would write larger files to the system's temporary directory. These contain
    patient anatomy, so they stay in memory.
    """
    if not request.headers.get("content-type", "").lower().startswith("multipart/form-data"):
        raise invalid("Send this as multipart/form-data.")
    allow(request, limit + MIB)
    parser = MultiPartParser(request.headers, request.stream(), max_files=1, max_fields=2, max_part_size=MIB)
    parser.spool_max_size = limit + MIB
    try:
        form = await parser.parse()
    except (MultiPartException, MultipartParseError):
        raise invalid("The parts of the request could not be read.") from None
    try:
        meta, part = form.get("meta"), form.get(file)
        if not isinstance(meta, str):
            raise invalid("The part 'meta' with the description is missing.")
        if not isinstance(part, UploadFile):
            raise invalid(f"The part '{file}' is missing.")
        return meta, await part.read()
    finally:
        await form.close()


def unpacked(content: bytes, limit: int, what: str) -> bytes:
    """Gzip-compressed or not. The limit is checked while unpacking, not afterwards."""
    if content[:2] == b"\x1f\x8b":
        decompressor = zlib.decompressobj(31)
        try:
            content = decompressor.decompress(content, limit + 1)
        except zlib.error:
            raise invalid(f"The compressed {what} is damaged.") from None
        if len(content) <= limit and (not decompressor.eof or decompressor.unused_data):
            raise invalid(f"The compressed {what} is incomplete or has trailing data.")
    if len(content) > limit:
        raise invalid(f"The {what} is larger than the {limit // MIB} MB allowed here.", code="too_large")
    return content
