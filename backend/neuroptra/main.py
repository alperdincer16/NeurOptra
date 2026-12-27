"""The web application: ``uvicorn neuroptra.main:app``."""

from __future__ import annotations

import logging
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from typing import Any

from anyio import to_thread
from fastapi import FastAPI
from fastapi.openapi.utils import get_openapi
from fastapi.routing import iter_route_contexts
from pydantic.json_schema import models_json_schema

from neuroptra import __version__, logs, migrations
from neuroptra.api import bodies, create_router, errors, protection
from neuroptra.config import ConfigurationError, Settings, load_settings
from neuroptra.jobs.maintenance import Maintenance
from neuroptra.middleware import BodyMiddleware, RequestMiddleware
from neuroptra.runtime import Runtime

log = logging.getLogger(__name__)


def _prepare(rt: Runtime) -> Maintenance | None:
    """What has to happen before the first request. Runs in a thread because it blocks."""
    settings = rt.settings
    if settings.env == "development":
        migrations.upgrade(rt.db)
    if not rt.mailer.available:
        log.warning(
            "No mail server is configured (NEUROPTRA_SMTP_HOST). People cannot confirm their address, reset "
            "their password or be invited."
        )
    rt.work.sweep()
    rt.runner.start()
    if settings.job_backend == "inline":
        return None
    maintenance = Maintenance(rt)
    maintenance.start()
    return maintenance


@asynccontextmanager
async def _lifespan(app: FastAPI) -> AsyncIterator[None]:
    rt: Runtime = app.state.runtime
    logs.configure(rt.settings)  # again, because the web server has set up its own by now
    maintenance = await to_thread.run_sync(_prepare, rt)
    log.info("NeurOptra %s is ready (%s, jobs: %s)", __version__, rt.settings.env, rt.runner.backend.name)
    try:
        yield
    finally:
        if maintenance is not None:
            await to_thread.run_sync(maintenance.close)
        await to_thread.run_sync(rt.close)


def _describe(app: FastAPI) -> dict[str, Any]:
    """The generated documentation with the bodies that routes read themselves."""
    if app.openapi_schema is None:
        schema = get_openapi(title=app.title, version=app.version, routes=app.routes)
        models = sorted(bodies.documented, key=lambda model: model.__name__)
        _, extra = models_json_schema(
            [(model, "validation") for model in models], ref_template="#/components/schemas/{model}"
        )
        known = schema.setdefault("components", {}).setdefault("schemas", {})
        for name, definition in extra.get("$defs", {}).items():
            known.setdefault(name, definition)
        app.openapi_schema = schema
    return app.openapi_schema


def create_app(settings: Settings | None = None) -> FastAPI:
    settings = settings or load_settings()
    logs.configure(settings)
    app = FastAPI(
        title="NeurOptra",
        version=__version__,
        lifespan=_lifespan,
        # The description of the interface is for developers; docs/API.md is the contract
        openapi_url=None if settings.is_production else protection.OPENAPI,
        docs_url=None,
        redoc_url=None,
        redirect_slashes=False,
    )
    app.state.runtime = Runtime(settings)
    app.openapi = lambda: _describe(app)  # type: ignore[method-assign]
    app.include_router(create_router(dev_outbox=settings.dev_outbox_enabled))
    errors.install(app)
    protection.verify(app)
    app.add_middleware(BodyMiddleware)
    paths = {id(route.original_route): route.path for route in iter_route_contexts(app.routes)}
    app.add_middleware(RequestMiddleware, paths=paths, strict_transport=settings.secure_cookies)  # outermost
    return app


def __getattr__(name: str) -> Any:
    """``app`` is created when the web server asks for it, so that importing this module does
    not need a configuration."""
    if name != "app":
        raise AttributeError(name)
    try:
        application = globals()["app"] = create_app()
    except ConfigurationError as exc:
        raise SystemExit(str(exc)) from None
    return application
