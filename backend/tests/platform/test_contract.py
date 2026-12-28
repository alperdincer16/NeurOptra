"""docs/API.md and the application list the same routes and error codes."""

from __future__ import annotations

import ast
import re
from pathlib import Path

import pytest

import neuroptra
from neuroptra.api import protection

ROOT = Path(__file__).resolve().parents[3]
CONTRACT = ROOT / "docs" / "API.md"
PROXY = ROOT / "deploy" / "nginx" / "neuroptra.conf.template"
_ROW = re.compile(
    r"^\|\s*((?:GET|POST|PUT|PATCH|DELETE)(?:\s*/\s*(?:GET|POST|PUT|PATCH|DELETE))*)\s*\|\s*(/\S+)"
)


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


_ERRORS = {"ApiError", "BodyError", "conflict", "forbidden", "invalid", "_respond"}
_LIBRARY = {"imaging", "segmentation", "meshing", "samples"}  # their codes are described as a group
_COMMAND_LINE = {"institution_exists"}


def _sources(*, library: bool = False) -> list[str]:
    package = Path(neuroptra.__file__).parent
    paths = [path.relative_to(package) for path in package.rglob("*.py")]
    return [(package / path).read_text() for path in paths if (path.parts[0] in _LIBRARY) == library]


def _codes_in_use() -> set[str]:
    """What the program passes on as the code of an error. Sentences for people do not look like one."""
    found = set()
    for source in _sources():
        for node in ast.walk(ast.parse(source)):
            if isinstance(node, ast.Call) and ast.unparse(node.func) in _ERRORS:
                given = [*node.args, *(item.value for item in node.keywords if item.arg == "code")]
                texts = (item.value for item in given if isinstance(item, ast.Constant))
                found |= {text for text in texts if re.fullmatch(r"[a-z]+(_[a-z]+)*", str(text))}
    return found


@pytest.mark.skipif(not CONTRACT.exists(), reason="the documentation is not part of this checkout")
def test_every_error_code_is_documented_and_nothing_else():
    chapter = CONTRACT.read_text().partition("\n## 15. Error codes\n")[2]
    documented = {
        code
        for line in chapter.splitlines()
        if re.match(r"\| [45]\d\d \|", line)
        for code in re.findall(r"`([a-z_]+)`", line)
    }
    in_use = _codes_in_use()
    assert len(in_use) > 60
    assert in_use - _COMMAND_LINE - documented == set(), "in use but not documented"
    known = "\n".join([*_sources(), PROXY.read_text(), *_sources(library=True)])
    assert {code for code in documented if f'"{code}"' not in known} == set(), "documented but unknown"


def test_the_generated_description_is_complete(app):
    """Also covers the bodies that routes read by themselves."""
    description = app.openapi()
    listed = {(method.upper(), path) for path, item in description["paths"].items() for method in item}
    assert listed == {(item.method, item.path) for item in protection.endpoints(app)}
    known = description["components"]["schemas"]
    wanted = set(re.findall(r'#/components/schemas/([^"\']+)', str(description)))
    assert wanted <= known.keys()
    assert {"UploadIn", "PlanIn", "PlanUpdate", "MeshMeta", "MeshVersionMeta", "ReportRequest"} <= wanted
