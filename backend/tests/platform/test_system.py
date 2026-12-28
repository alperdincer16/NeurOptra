"""What the server says about its own state."""

from __future__ import annotations

import re
import tomllib
from pathlib import Path

import pytest

from neuroptra import engine
from neuroptra.imaging.types import ImagingError
from neuroptra.segmentation import models

BACKGROUND = {"import", "registration", "segmentation", "meshing", "sample_cases"}
MODEL = {
    "id": "a",
    "name": "Tumor regions",
    "version": "1.2",
    "structures": ["tumor"],
    "required_sequences": ["T1C"],
    "available": True,
    "reason": "",
    "license": "Apache-2.0",
    "intended_use": "Research",
}


def broken(*_, **__):
    raise ConnectionError("redis://:geheim@queue does not answer")


def test_readiness_is_public_and_says_only_what_is_wrong(world, rt, monkeypatch):
    anybody = world.anonymous()
    ready = {"database": "ok", "storage": "ok", "queue": "ok"}
    assert anybody.get("/health/ready").json() == ready
    for part, target in (("queue", rt.runner.backend), ("storage", rt.store)):
        with monkeypatch.context() as patch:
            patch.setattr(target, "check", broken)
            assert anybody.get("/health/ready", 503).json() == ready | {part: "unavailable"}
    assert anybody.get("/health").json()["status"] == "ok"


def test_background_functions_need_somebody_who_does_the_work(alice, rt, monkeypatch):
    def features() -> dict[str, str]:
        found = alice.get("/system/capabilities").json()["features"]
        assert found.keys() >= BACKGROUND
        assert all(item["available"] is not bool(item["reason"]) for item in found.values())
        return {name: item["reason"] for name, item in found.items() if item["reason"]}

    assert features() == {}  # jobs run in this process
    for workers, reason in (
        (lambda limit=None: 0, "No background worker is running."),
        (broken, "The queue for background jobs does not answer."),
    ):
        monkeypatch.setattr(rt.runner.backend, "workers", workers)
        assert features().keys() == BACKGROUND
        assert all(text.startswith(reason) for text in features().values())
    monkeypatch.setattr(rt.runner.backend, "workers", lambda limit=None: 2)
    monkeypatch.setattr(engine, "available", lambda *targets: "samples:build_sample" not in targets)
    assert features() == {"sample_cases": "This function is not installed on this server."}


@pytest.mark.parametrize("source", [None, "https://example.org/model"])
def test_models_are_described(alice, monkeypatch, source):
    entry = MODEL | ({"source": source} if source else {})
    monkeypatch.setitem(engine.overrides, "segmentation.auto:model_registry", lambda: [entry])
    assert alice.get("/system/capabilities").json()["models"] == [MODEL | {"source": source}]


def test_a_missing_library_does_not_hide_the_rest(alice, monkeypatch):
    def missing():
        raise ImagingError("engine_unavailable", "This function is not installed on this server.")

    monkeypatch.setitem(engine.overrides, "segmentation.auto:model_registry", missing)
    found = alice.get("/system/capabilities").json()
    assert found["models"] == [] and found["environment"] == "test" and found["job_backend"] == "inline"


def test_the_extra_for_trained_models_installs_what_they_need():
    """Otherwise a model stays "Python packages are missing" after following docs/AI_MODELS.md."""
    project = tomllib.loads((Path(__file__).parents[2] / "pyproject.toml").read_text())["project"]
    lines = project["dependencies"] + project["optional-dependencies"]["ai"]
    installed = {re.split(r"[<>=!~\[; ]", line)[0].lower() for line in lines}
    needed = {package for packages in models._PACKAGES.values() for package in packages}
    assert {{"ignite": "pytorch-ignite"}.get(package, package) for package in needed} <= installed
