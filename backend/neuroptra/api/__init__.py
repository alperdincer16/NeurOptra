"""The HTTP interface described in docs/API.md. Everything lies below ``/api``."""

from __future__ import annotations

from fastapi import APIRouter

from neuroptra.api import (
    account,
    auth,
    cases,
    collaboration,
    exports,
    institution,
    meshes,
    plans,
    segmentations,
    series,
    system,
    uploads,
)


def create_router(*, dev_outbox: bool) -> APIRouter:
    router = APIRouter(prefix="/api")
    for module in (
        system,
        auth,
        account,
        institution,
        cases,
        uploads,
        series,
        segmentations,
        meshes,
        plans,
        exports,
        collaboration,
    ):
        router.include_router(module.router)
    if dev_outbox:
        router.include_router(system.outbox)
    return router
