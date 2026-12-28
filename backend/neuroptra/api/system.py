"""State of the service and what it can do (docs/API.md sections 3 and 14)."""

from __future__ import annotations

import logging

from fastapi import APIRouter, Response
from sqlalchemy import select

from neuroptra import __version__, engine
from neuroptra.deps import DbSession, RuntimeDep, SignedIn
from neuroptra.errors import not_found
from neuroptra.imaging.types import ImagingError
from neuroptra.models import OutboxEmail
from neuroptra.readiness import OK, check_services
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


@router.get("/health/ready", responses={503: {"model": Readiness}})
def readiness(rt: RuntimeDep, response: Response) -> Readiness:
    """One word about each service for the outside. The reason goes to the log."""
    states = check_services(rt)
    for name, state in states.items():
        if state.error is not None:
            log.warning("Not ready: the %s does not answer (%s)", name, type(state.error).__name__)
    if any(state.word != OK for state in states.values()):
        response.status_code = 503
    return Readiness(**{name: state.word for name, state in states.items()})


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
# These are done by background jobs, which start only when somebody takes them
_BACKGROUND = frozenset({"import", "registration", "segmentation", "meshing", "sample_cases"})


def _standstill(rt: Runtime) -> str:
    """Why background jobs would not start now, or an empty text."""
    try:
        workers = rt.runner.backend.workers(limit=1)
    except Exception as exc:
        log.warning("The workers cannot be asked (%s)", type(exc).__name__)
        return "The queue for background jobs does not answer. Jobs wait until it does."
    if workers == 0:
        return "No background worker is running. Jobs wait until one is started."
    return ""


def _features(rt: Runtime) -> dict[str, Feature]:
    standstill, found = _standstill(rt), {}
    for name, targets in _FEATURES.items():
        reason = standstill if name in _BACKGROUND else ""
        if not engine.available(*targets):
            reason = "This function is not installed on this server."
        found[name] = Feature(available=not reason, reason=reason)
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
