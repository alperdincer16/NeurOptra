"""docs/API.md and the application list the same routes."""

from __future__ import annotations

import re
from pathlib import Path

import pytest

from neuroptra.api import protection

CONTRACT = Path(__file__).resolve().parents[3] / "docs" / "API.md"
_ROW = re.compile(r"^\|\s*((?:GET|POST|PUT|PATCH|DELETE)(?:\s*/\s*(?:GET|POST|PUT|PATCH|DELETE))*)\s*\|\s*(/\S+)")


def _documented() -> set[tuple[str, str]]:
    found = {("GET", "/api/dev/outbox")}  # described in a paragraph of its own
    for line in CONTRACT.read_text().splitlines():
        if match := _ROW.match(line):
            path = re.sub(r"\{\w+\}", "{}", match[2].partition("?")[0])
            found |= {(method.strip(), f"/api{path}") for method in match[1].split("/")}
    return found


@pytest.mark.skipif(not CONTRACT.exists(), reason="the documentation is not part of this checkout")
def test_every_documented_route_exists_and_nothing_else(app):
    routes = {(item.method, re.sub(r"\{\w+\}", "{}", item.path)) for item in protection.endpoints(app)}
    documented = _documented()
    assert len(documented) > 100
    assert documented - routes == set(), "documented but missing"
    assert routes - documented == set(), "implemented but not documented"


def test_the_generated_description_is_complete(app):
    """Also covers the bodies that routes read by themselves."""
    description = app.openapi()
    listed = {
        (method.upper(), path) for path, item in description["paths"].items() for method in item
    }
    assert listed == {(item.method, item.path) for item in protection.endpoints(app)}
    known = description["components"]["schemas"]
    wanted = set(re.findall(r'#/components/schemas/([^"\']+)', str(description)))
    assert wanted <= known.keys()
    assert {"UploadIn", "PlanIn", "PlanUpdate", "MeshMeta", "MeshVersionMeta", "ReportRequest"} <= wanted
