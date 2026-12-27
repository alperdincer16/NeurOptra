"""State of the service and what it can do (docs/API.md sections 3 and 14)."""

from __future__ import annotations

import logging
from collections.abc import Callable

from fastapi import APIRouter, Response
from sqlalchemy import select, text

from neuroptra import __version__, engine, migrations
from neuroptra.deps import DbSession, RuntimeDep, SignedIn
from neuroptra.errors import not_found
from neuroptra.imaging.types import ImagingError
from neuroptra.models import OutboxEmail
from neuroptra.runtime import Runtime
from neuroptra.schemas.accounts import OutboxEmailOut
from neuroptra.schemas.plans import (
    Feature,
    Health,
    ModelInfo,
    Readiness,
    StructureOut,
    SystemCapabilities,
)

log = logging.getLogger(__name__)
router = APIRouter(tags=["System"])


@router.get("/health")
def health() -> Health:
    return Health(status="ok", version=__version__)


def _database(rt: Runtime) -> str:
    with rt.db.read() as db:
        db.execute(text("SELECT 1"))
        return "ok" if migrations.is_current(db) else "migrations pending"


def _checked(name: str, check: Callable[[], object]) -> str:
    """One word for the outside. The reason goes to the log."""
    try:
        answer = check()
    except Exception as exc:
        log.warning("Not ready: %s does not answer (%s)", name, type(exc).__name__)
        return "unavailable"
    return answer if isinstance(answer, str) else "ok"


@router.get("/health/ready", responses={503: {"model": Readiness}})
def readiness(rt: RuntimeDep, response: Response) -> Readiness:
    state = Readiness(
        database=_checked("the database", lambda: _database(rt)),
        storage=_checked("the file storage", rt.store.check),
        queue=_checked("the job queue", lambda: rt.runner.backend.check()),
    )
    if {state.database, state.storage, state.queue} != {"ok"}:
        response.status_code = 503
    return state


_FEATURES: dict[str, tuple[str, ...]] = {
    "import": ("imaging.ingest:ingest_files",),
    "registration": ("imaging.registration:register",),
    "segmentation": ("segmentation.auto:segment",),
    "meshing": ("meshing.build:mesh_from_mask", "meshing.codec:encode_npmg"),
    "model_export": ("meshing.exporters:export_mesh",),
    "segmentation_export": ("segmentation.exporters:export_masks",),
    "sample_cases": ("samples:build_sample",),
    "reports": (),
    "presentations": (),
}


def _features(rt: Runtime) -> dict[str, Feature]:
    found = {
        name: Feature(available=True, reason="")
        if engine.available(*targets)
        else Feature(available=False, reason="This function is not installed on this server.")
        for name, targets in _FEATURES.items()
    }
    found["email"] = (
        Feature(available=True, reason="")
        if rt.mailer.available
        else Feature(available=False, reason="No mail server is configured.")
    )
    return found


@router.get("/system/capabilities")
def capabilities(rt: RuntimeDep, principal: SignedIn) -> SystemCapabilities:
    try:
        models = [ModelInfo.model_validate(entry) for entry in engine.model_registry()]
    except ImagingError:
        models = []
    return SystemCapabilities(
        version=__version__,
        environment=rt.settings.env,
        job_backend=rt.runner.backend.name,
        features=_features(rt),
        models=models,
    )


@router.get("/system/structures")
def structures(principal: SignedIn) -> list[StructureOut]:
    return [StructureOut.model_validate(item) for item in engine.structures()]


# Added to the application only when it runs in development or in tests without a mail server
outbox = APIRouter(prefix="/dev", tags=["Development"])


@outbox.get("/outbox")
def read_outbox(rt: RuntimeDep, db: DbSession) -> list[OutboxEmailOut]:
    if not rt.settings.dev_outbox_enabled:
        raise not_found("page")
    query = select(OutboxEmail).order_by(OutboxEmail.created_at.desc(), OutboxEmail.id.desc()).limit(50)
    return [OutboxEmailOut.model_validate(email) for email in db.scalars(query)]
