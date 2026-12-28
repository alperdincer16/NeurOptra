"""Turns exceptions into the error format of docs/API.md."""

from __future__ import annotations

import logging
from collections.abc import Awaitable, Callable, Sequence
from typing import Any, cast

from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError, ResponseValidationError
from sqlalchemy.exc import DataError, IntegrityError, OperationalError
from starlette.exceptions import HTTPException
from starlette.responses import JSONResponse, Response

from neuroptra.engine import EngineUnavailableError
from neuroptra.errors import ApiError
from neuroptra.imaging.types import ImagingError
from neuroptra.middleware import BodyError
from neuroptra.security.keys import SealError, UnknownKeyError
from neuroptra.storage.backends import BlobMissingError
from neuroptra.storage.crypto import CorruptBlobError

log = logging.getLogger(__name__)

_CODES = {
    400: ("bad_request", "The request could not be read."),
    404: ("not_found", "There is nothing at this address."),
    405: ("method_not_allowed", "This address does not support this kind of request."),
}


def _respond(status: int, code: str, detail: str, **extra: Any) -> JSONResponse:
    return JSONResponse({"detail": detail, "code": code, **extra}, status_code=status)


async def _api_error(_: Request, exc: ApiError) -> Response:
    return JSONResponse(exc.body(), status_code=exc.status, headers=exc.headers)


async def _http_error(_: Request, exc: HTTPException) -> Response:
    if isinstance(exc, BodyError):
        return _respond(exc.status_code, exc.code, str(exc.detail))
    code, detail = _CODES.get(exc.status_code, (f"http_{exc.status_code}", str(exc.detail)))
    return JSONResponse({"detail": detail, "code": code}, status_code=exc.status_code, headers=exc.headers)


# --------------------------------------------------------------------------------- validation

_SOURCES = {"body", "query", "path", "header", "cookie"}


def _field(location: Sequence[int | str]) -> str:
    """Where the value is, without where it came from: ``files.0.size``."""
    parts = [str(part) for part in location]
    return ".".join(parts[1:] if parts and parts[0] in _SOURCES else parts)


def _sentence(error: dict[str, Any]) -> str:
    """A message for people. Never repeats the value, which could be a password or a name."""
    kind, context = error["type"], error.get("ctx") or {}
    if kind in ("too_short", "too_long") and context.get("field_type") == "Value":
        kind = f"string_{kind}"  # a text whose length is checked after it was cleaned
    known = {
        "missing": "This field is required.",
        "string_too_short": "This field is required."
        if context.get("min_length") == 1
        else f"Enter at least {context.get('min_length')} characters.",
        "string_too_long": f"Use at most {context.get('max_length')} characters.",
        "too_long": f"Choose at most {context.get('max_length')}.",
        "too_short": f"Choose at least {context.get('min_length')}.",
        "string_pattern_mismatch": "This value has the wrong form.",
        "json_invalid": "The request is not valid JSON.",
        "extra_forbidden": "This field is not known.",
        "greater_than_equal": f"The smallest possible value is {context.get('ge')}.",
        "greater_than": f"The value must be greater than {context.get('gt')}.",
        "less_than_equal": f"The largest possible value is {context.get('le')}.",
        "less_than": f"The value must be less than {context.get('lt')}.",
        "literal_error": f"Choose one of: {context.get('expected')}.",
        "finite_number": "Enter a finite number.",
    }
    if kind in known:
        return known[kind]
    if kind == "value_error":  # ours, from the schemas
        return str(context.get("error") or error["msg"]).removeprefix("Value error, ")
    message: str = error["msg"]
    return f"{message[:1].upper()}{message[1:].rstrip('.')}."


def validation_response(errors: Sequence[Any]) -> Response:
    listed, seen = [], set()
    for error in errors:
        entry = (_field(error["loc"]), _sentence(error))
        if entry not in seen:
            seen.add(entry)
            listed.append({"field": entry[0], "message": entry[1]})
    if len(listed) == 1:
        field = listed[0]["field"].rpartition(".")[2].replace("_", " ")
        detail = f"{field[:1].upper()}{field[1:]}: {listed[0]['message']}" if field else listed[0]["message"]
    else:
        names = list(dict.fromkeys(entry["field"].rpartition(".")[2].replace("_", " ") for entry in listed))
        detail = f"Check these fields: {', '.join(name for name in names[:8] if name)}."
    return _respond(422, "validation_error", detail, errors=listed[:100])


async def _validation_error(_: Request, exc: RequestValidationError) -> Response:
    return validation_response(exc.errors())


async def _wrong_answer(_: Request, exc: ResponseValidationError) -> Response:
    """A mistake in this program. The original message would repeat the data in the log."""
    places = sorted({f"{'.'.join(map(str, error['loc']))} ({error['type']})" for error in exc.errors()})
    raise TypeError(f"The answer does not match its schema: {', '.join(places[:20])}") from None


# ----------------------------------------------------------------------------------- services


async def _imaging_error(_: Request, exc: ImagingError) -> Response:
    if isinstance(exc, EngineUnavailableError):
        return _respond(503, exc.code, exc.message)
    return _respond(422, exc.code, exc.message)


async def _damaged_file(_: Request, exc: Exception) -> Response:
    log.error("A stored file cannot be read", exc_info=exc)
    return _respond(
        500,
        "stored_file_damaged",
        "A stored file of this case is missing, damaged or cannot be decrypted. Ask your administrator to "
        "restore it from a backup.",
    )


async def _integrity_error(_: Request, exc: IntegrityError) -> Response:
    """Two requests changed the same thing, for example one deleted what the other referred to."""
    log.warning("Conflicting change: %s", type(exc.orig).__name__)
    return _respond(
        409,
        "conflict",
        "Something this refers to was changed or deleted in the meantime. Reload the page and try again.",
    )


async def _data_error(_: Request, exc: DataError) -> Response:
    """The schemas should have refused this value already. The message of the driver may quote it,
    so only the kind of error goes to the log."""
    log.warning("The database refused a value: %s", type(exc.orig).__name__)
    return _respond(422, "invalid_value", "The request contains a value that NeurOptra cannot process.")


async def _database_error(_: Request, exc: OperationalError) -> Response:
    log.error("The database does not answer: %s", type(exc.orig).__name__)
    response = _respond(
        503, "database_unavailable", "The database does not answer at the moment. Try again in a few seconds."
    )
    response.headers["Retry-After"] = "5"
    return response


Handler = Callable[[Request, Exception], Awaitable[Response]]


def install(app: FastAPI) -> None:
    handlers: list[tuple[type[Exception], Any]] = [
        (ApiError, _api_error),
        (HTTPException, _http_error),
        (RequestValidationError, _validation_error),
        (ImagingError, _imaging_error),
        (IntegrityError, _integrity_error),
        (DataError, _data_error),
        (ResponseValidationError, _wrong_answer),
        (OperationalError, _database_error),
    ]
    handlers += [
        (kind, _damaged_file) for kind in (BlobMissingError, CorruptBlobError, SealError, UnknownKeyError)
    ]
    for kind, handler in handlers:
        app.add_exception_handler(kind, cast(Handler, handler))
