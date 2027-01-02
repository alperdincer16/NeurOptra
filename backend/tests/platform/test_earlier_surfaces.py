"""Which versions of a surface lie where their series lay before (``left_behind_ids``). A plan can go on
showing one of them after the surface was built again."""

from __future__ import annotations

from typing import Any

import pytest
from fake_imaging import cuboid
from sqlalchemy import update
from test_document_texts import built, forget
from test_exported_files import Registered, registered
from test_moved_surfaces import bring
from test_places_without_series import pieces_of
from test_things_made_in_a_series import register, registration_of, review

from neuroptra.models import MeshVersion

__all__ = ["registered"]  # a fixture


def read(registered: Registered, mesh: dict[str, Any]) -> dict[str, Any]:
    """A surface as it is now, which a list and the record itself must tell alike."""
    browser = registered.browser
    now = browser.get(f"/meshes/{mesh['id']}").json()
    plan = f"?plan_id={now['plan_id']}" if now["plan_id"] else ""
    assert now in browser.get(f"/cases/{registered.case}/meshes{plan}").json()
    assert now["left_behind"] is (now["current_version"]["id"] in now["left_behind_ids"])
    return now


def behind(registered: Registered, mesh: dict[str, Any]) -> list[str]:
    return read(registered, mesh)["left_behind_ids"]


def cut(registered: Registered, mesh: dict[str, Any], plan: str, parent: str, size: float) -> str:
    """A step of a plan that was made from this version."""
    step = {"kind": "simulated", "plan_id": plan, "parent_version_id": parent}
    return registered.browser.mesh_version(mesh, cuboid((0, 0, 0), (9, 9, size)), **step)["id"]


def test_a_version_lies_where_its_series_lay_when_it_was_built(registered):
    browser = registered.browser
    segmentation = registered.mask(registered.moved, "Tumor")
    mesh = built(browser, segmentation)
    first = mesh["current_version"]["id"]
    plan = pieces_of(registered, mesh, "Piece")[0].plan["id"]
    # A correction and a step lie where the surface does that they were made from
    corrected = browser.mesh_version(mesh, cuboid((0, 0, 0), (9, 9, 9)))["id"]
    early = [first, corrected, cut(registered, mesh, plan, corrected, 4)]
    assert behind(registered, mesh) == []
    review(registered, registration_of(registered), "rejected")
    assert behind(registered, mesh) == early
    again = built(browser, segmentation)["current_version"]["id"]
    late = [again, cut(registered, mesh, plan, again, 3)]
    now = read(registered, mesh)
    assert (now["current_version"]["id"], now["left_behind_ids"]) == (again, early)
    # Back where it was: what was built there is right again, and nothing else
    register(registered, registered.moved)
    assert behind(registered, mesh) == late


@pytest.mark.parametrize("gone", ["nothing", "the segmentation", "the series"])
def test_it_is_known_without_the_images(registered, gone):
    browser = registered.browser
    segmentation = registered.mask(registered.moved, "Tumor")
    mesh = built(browser, segmentation)
    first = mesh["current_version"]["id"]
    review(registered, registration_of(registered), "rejected")
    built(browser, segmentation)
    if gone != "nothing":
        browser.delete(f"/segmentations/{segmentation['id']}")
    if gone == "the series":
        browser.delete(f"/series/{registered.moved}?cascade=true")
    assert behind(registered, mesh) == [first]


def test_an_imported_surface_and_a_piece_lie_in_one_place(registered):
    browser = registered.browser
    mesh, _ = bring(registered, registered.moved)
    planned, [piece] = pieces_of(registered, mesh, "Piece")
    corrected = browser.mesh_version(mesh, cuboid((0, 0, 0), (9, 9, 9)))["id"]
    shape, step = cuboid((-2, -2, -5), (3, 3, 2)), {"kind": "simulated", "plan_id": planned.plan["id"]}
    later = browser.mesh_version(piece, shape, **step)
    assert behind(registered, mesh) == behind(registered, piece) == []
    review(registered, registration_of(registered), "rejected")
    assert behind(registered, mesh) == [mesh["original_version"]["id"], corrected]
    assert behind(registered, piece) == [piece["original_version"]["id"], later["id"]]


def test_a_version_of_which_nothing_tells_where_it_was_built_counts_as_left_behind(registered, rt):
    """Only where the surface was built in several places. Otherwise it cannot lie anywhere else."""
    browser = registered.browser
    segmentation = registered.mask(registered.moved, "Tumor")
    mesh = built(browser, segmentation)
    plan = pieces_of(registered, mesh, "Piece")[0].plan["id"]
    first = mesh["current_version"]["id"]
    orphan = cut(registered, mesh, plan, first, 4)
    with rt.db.write() as db:  # as it is once the step before it was deleted with its plan
        db.execute(update(MeshVersion).where(MeshVersion.id == orphan).values(parent_version_id=None))
    assert behind(registered, mesh) == []
    review(registered, registration_of(registered), "rejected")
    built(browser, segmentation)
    assert behind(registered, mesh) == [first, orphan]
    register(registered, registered.moved)
    assert behind(registered, mesh) == [orphan, read(registered, mesh)["current_version"]["id"]]
    forget(rt, mesh["original_version"])
    assert first in behind(registered, mesh)
