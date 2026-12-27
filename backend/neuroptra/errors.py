"""Errors that reach the client as ``{"detail": ..., "code": ...}`` (docs/API.md)."""

from __future__ import annotations

from typing import Any


class ApiError(Exception):
    """Ends the request with a status, a stable code and a sentence fit to show to the user."""

    def __init__(
        self,
        status: int,
        code: str,
        detail: str,
        *,
        headers: dict[str, str] | None = None,
        **extra: Any,
    ) -> None:
        super().__init__(detail)
        self.status = status
        self.code = code
        self.detail = detail
        self.headers = headers or {}
        self.extra = extra

    def body(self) -> dict[str, Any]:
        return {"detail": self.detail, "code": self.code, **self.extra}


def not_found(what: str = "resource") -> ApiError:
    """Also the answer for things that exist but that the caller may not see."""
    return ApiError(404, "not_found", f"This {what} does not exist, or you do not have access to it.")


def forbidden(detail: str, code: str = "forbidden") -> ApiError:
    return ApiError(403, code, detail)


def conflict(code: str, detail: str, **extra: Any) -> ApiError:
    return ApiError(409, code, detail, **extra)


def invalid(detail: str, *, field: str | None = None, code: str = "validation_error") -> ApiError:
    errors = [{"field": field, "message": detail}] if field else []
    return ApiError(422, code, detail, errors=errors)


def too_large(detail: str) -> ApiError:
    return ApiError(413, "payload_too_large", detail)
