"""What happens to every request before and after the application sees it."""

from __future__ import annotations

import asyncio
import json
import logging
import re
import time
import zlib
from collections.abc import Mapping
from uuid import uuid4

from starlette.datastructures import Headers, MutableHeaders
from starlette.exceptions import HTTPException
from starlette.requests import ClientDisconnect
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from neuroptra import logs
from neuroptra.deps import SAFE_METHODS

log = logging.getLogger("neuroptra.http")

_REQUEST_ID = re.compile(r"[A-Za-z0-9\-]{8,64}")

SECURITY_HEADERS = {
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    # This is an API: nothing it returns is meant to run or to be embedded
    "Content-Security-Policy": (
        "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"
    ),
    "Cross-Origin-Resource-Policy": "same-origin",
    "Cross-Origin-Opener-Policy": "same-origin",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=()",
}


class RequestMiddleware:
    """Request id, security headers, access log and the answer to unexpected errors."""

    def __init__(self, app: ASGIApp, *, paths: Mapping[int, str], strict_transport: bool) -> None:
        """``paths`` has the full path of every route by its id. A route that belongs to an
        included router only knows its own part of it."""
        self._app = app
        self._paths = paths
        self._headers = dict(SECURITY_HEADERS)
        if strict_transport:
            self._headers["Strict-Transport-Security"] = "max-age=31536000; includeSubDomains"

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self._app(scope, receive, send)
            return
        headers = Headers(scope=scope)
        given = headers.get("x-request-id", "")
        request_id = given if _REQUEST_ID.fullmatch(given) else uuid4().hex
        token = logs.request_id.set(request_id)
        started = time.perf_counter()
        status: int | None = None

        async def send_with_headers(message: Message) -> None:
            nonlocal status
            if message["type"] == "http.response.start":
                status = message["status"]
                outgoing = MutableHeaders(raw=message.setdefault("headers", []))
                for name, value in self._headers.items():
                    outgoing.setdefault(name, value)
                outgoing.setdefault("Cache-Control", "private, no-store")
                outgoing["X-Request-ID"] = request_id
            await send(message)

        try:
            if scope["method"] not in SAFE_METHODS and headers.get("sec-fetch-site") == "cross-site":
                # Browsers add this header themselves. The cookie is SameSite=Strict anyway;
                # this also covers requests that need no cookie, such as signing in.
                await _respond(
                    send_with_headers, 403, "csrf_failed", "Requests from other websites are not accepted."
                )
                return
            if "\0" in scope["path"]:  # nothing has such a name, and PostgreSQL refuses to look
                await _respond(send_with_headers, 404, "not_found", "There is nothing at this address.")
                return
            if b"%00" in scope["query_string"]:
                await _respond(
                    send_with_headers, 422, "validation_error", "The address contains an invisible character."
                )
                return
            await self._app(scope, receive, send_with_headers)
        except ClientDisconnect:  # while sending, for example an upload: no fault, and nobody to answer
            status = status or 499
        except Exception:
            log.exception("Unexpected error")
            if status is not None:
                raise  # the response has started; breaking the connection is the only way to say so
            await _respond(
                send_with_headers,
                500,
                "internal_error",
                "The server ran into an unexpected problem. Try again. If it keeps failing, report the "
                f"request number {request_id} to your administrator.",
            )
        finally:
            log.info(
                "%s %s",
                scope["method"],
                self._paths.get(id(scope.get("route")), "(no route)"),
                extra={
                    "status": status or 500,
                    "ms": round((time.perf_counter() - started) * 1000, 1),
                    "user_id": scope.get("state", {}).get("user_id"),
                },
            )
            logs.request_id.reset(token)


async def _respond(send: Send, status: int, code: str, detail: str) -> None:
    body = json.dumps({"detail": detail, "code": code}).encode()
    headers = [(b"content-type", b"application/json"), (b"content-length", str(len(body)).encode())]
    await send({"type": "http.response.start", "status": status, "headers": headers})
    await send({"type": "http.response.body", "body": body})


# ------------------------------------------------------------------------------ request bodies

BODY_LIMIT = "neuroptra.body_limit"  # scope key; raised by routes that expect more
DEFAULT_BODY_LIMIT = 1024 * 1024
_PIECE = 256 * 1024


class BodyError(HTTPException):
    """An HTTPException, because FastAPI turns every other error while reading into a plain 400."""

    def __init__(self, status: int, code: str, detail: str) -> None:
        super().__init__(status, detail)
        self.code = code


class BodyMiddleware:
    """Enforces a size limit on every request body and unpacks gzip-compressed ones.

    The limit applies to the unpacked size, which is checked piece by piece while unpacking, so
    a small request cannot expand into a large amount of memory. Routes that accept more raise
    the limit in the request scope, after they have checked who is asking.
    """

    def __init__(self, app: ASGIApp) -> None:
        self._app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] == "http" and scope["method"] not in SAFE_METHODS:
            scope[BODY_LIMIT] = DEFAULT_BODY_LIMIT
            receive = _Body(scope, receive).receive
        await self._app(scope, receive, send)


class _Body:
    def __init__(self, scope: Scope, receive: Receive) -> None:
        headers = Headers(scope=scope)
        self._scope = scope
        self._receive = receive
        self._encoding = headers.get("content-encoding", "identity").strip().lower() or "identity"
        length = headers.get("content-length", "")
        self._announced = int(length) if length.isdigit() else 0
        self._total = 0
        self._decompressor = zlib.decompressobj(31) if self._encoding == "gzip" else None
        self._input = b""
        self._input_done = False

    def _check(self, size: int) -> None:
        limit = self._scope[BODY_LIMIT]
        if size > limit:
            allowed = f"{limit // (1024 * 1024)} MB" if limit >= 1024 * 1024 else f"{limit // 1024} KB"
            raise BodyError(
                413, "payload_too_large", f"The request is larger than the {allowed} allowed here."
            )

    async def receive(self) -> Message:
        if self._encoding not in ("identity", "gzip"):
            raise BodyError(
                415, "unsupported_encoding", "Send the request uncompressed or compressed with gzip."
            )
        self._check(self._announced)
        if self._decompressor is not None:
            return await self._receive_unpacked(self._decompressor)
        message = await self._receive()
        if message["type"] == "http.request":
            self._total += len(message.get("body", b""))
            self._check(self._total)
        return message

    async def _receive_unpacked(self, decompressor: zlib._Decompress) -> Message:
        while True:
            if self._input:
                try:
                    piece = decompressor.decompress(self._input, _PIECE)
                except zlib.error as exc:
                    raise BodyError(400, "invalid_gzip", "The compressed request is damaged.") from exc
                self._input = decompressor.unconsumed_tail
                if decompressor.eof and (self._input or decompressor.unused_data):
                    raise BodyError(400, "invalid_gzip", "The compressed request has trailing data.")
                self._total += len(piece)
                self._check(self._total)
                await asyncio.sleep(0)  # unpacking keeps the event loop busy; let others in
                if piece:
                    more = not (decompressor.eof and self._input_done)
                    return {"type": "http.request", "body": piece, "more_body": more}
            elif self._input_done:
                if not decompressor.eof:
                    raise BodyError(400, "invalid_gzip", "The compressed request is incomplete.")
                return {"type": "http.request", "body": b"", "more_body": False}
            else:
                message = await self._receive()
                if message["type"] != "http.request":
                    return message
                self._input = message.get("body", b"")
                self._input_done = not message.get("more_body", False)
