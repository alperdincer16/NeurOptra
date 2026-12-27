"""Refuses to start an application that has a route without access control.

Every route either appears in ``PUBLIC`` or requires a signed-in person, and every parameter in
its path is checked by a guard from ``deps.py`` or listed in ``SCOPED``. Forgetting a check is
therefore an error at the start of the server and not a hole in it.
"""

from __future__ import annotations

from collections.abc import Iterator
from dataclasses import dataclass

from fastapi import FastAPI
from fastapi.dependencies.models import Dependant
from fastapi.routing import APIRoute, iter_route_contexts

from neuroptra import deps

OPENAPI = "/api/openapi.json"

# What works without signing in
PUBLIC = {
    ("GET", "/api/health"),
    ("GET", "/api/health/ready"),
    ("GET", "/api/dev/outbox"),
    ("POST", "/api/auth/register"),
    ("POST", "/api/auth/verify-email"),
    ("POST", "/api/auth/resend-verification"),
    ("POST", "/api/auth/login"),
    ("POST", "/api/auth/logout"),
    ("GET", "/api/auth/session"),
    ("POST", "/api/auth/forgot-password"),
    ("POST", "/api/auth/reset-password"),
    ("GET", "/api/auth/invitations/{token}"),
}

# What works while the second factor is still missing
UNFINISHED = {
    ("POST", "/api/auth/mfa"),
    ("POST", "/api/account/mfa/setup"),
    ("POST", "/api/account/mfa/confirm"),
}

# Path parameters that only mean something together with one that is guarded, with the reason
SCOPED = {
    ("/api/uploads/{upload_id}/files/{file_id}/chunks/{index}", "file_id"): "looked up within the upload",
    ("/api/uploads/{upload_id}/files/{file_id}/chunks/{index}", "index"): "a position within the file",
}


class UnprotectedRouteError(RuntimeError):
    pass


def _calls(dependant: Dependant) -> Iterator[object]:
    if dependant.call is not None:
        yield dependant.call
    for child in dependant.dependencies:
        yield from _calls(child)


@dataclass(frozen=True, slots=True)
class Endpoint:
    method: str
    path: str
    parameters: tuple[str, ...]
    dependant: Dependant


def endpoints(app: FastAPI) -> list[Endpoint]:
    """Every method of every route, with its full path.

    Anything that is not an ordinary route is an error: what this function does not list is not
    checked.
    """
    found = []
    for route in iter_route_contexts(app.routes):
        if route.path == OPENAPI and app.openapi_url == OPENAPI:
            continue
        if not isinstance(route.original_route, APIRoute) or not route.path or not route.methods:
            raise UnprotectedRouteError(f"{route.path or route.original_route} is not an ordinary route.")
        for method in sorted(route.methods):
            found.append(Endpoint(method, route.path, tuple(route.param_convertors), route.dependant))
    return found


def _problems(route: Endpoint) -> Iterator[str]:
    calls = list(_calls(route.dependant))
    key = (route.method, route.path)
    if key in PUBLIC:
        return
    if key in UNFINISHED:
        if deps.require_session not in calls:
            yield "does not require a session"
        return
    if deps.require_signed_in not in calls:
        yield "does not require a signed-in person"
    guarded = {getattr(call, "guards", None) for call in calls}
    for name in route.parameters:
        if name not in guarded and (route.path, name) not in SCOPED:
            yield f"does not check who may use the {{{name}}} in its path"


def verify(app: FastAPI) -> None:
    routes = endpoints(app)
    problems = [f"{route.method} {route.path} {problem}" for route in routes for problem in _problems(route)]
    # An entry without a route is a typing mistake, or it is left over and would cover a new route
    listed = {(route.method, route.path) for route in routes}
    missing = (PUBLIC | UNFINISHED) - listed - {("GET", "/api/dev/outbox")}
    problems += [f"{method} {path} is listed but does not exist" for method, path in missing]
    paths = {route.path for route in routes}
    problems += [f"{path} is listed but does not exist" for path, _ in SCOPED if path not in paths]
    if problems:
        raise UnprotectedRouteError("These routes are not protected:\n  " + "\n  ".join(sorted(problems)))
