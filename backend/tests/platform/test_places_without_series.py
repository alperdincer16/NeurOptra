"""What is said of a place once the series that it depended on was deleted, or was never in place."""

from __future__ import annotations

from types import SimpleNamespace
from typing import Any

import pytest
from fake_imaging import cuboid, image_file
from sqlalchemy import select
from support import plan_with
from test_case_coordinates import register_to
from test_document_texts import IDENTITY, built, report_of, showing
from test_exported_files import (
    OTHER_GRID,
    Registered,
    export,
    file_name_of,
    registered,
    stl_header,
)
from test_mask_sources import CHANGED
from test_moved_surfaces import bring, checks_of, is_marked, manifest_of, tract_file
from test_places import deformed
from test_surface_sources import statements
from test_things_made_in_a_series import add_functional_images, add_map, registration_of, review
from test_things_made_in_a_series import register as register_again

from neuroptra import engine
from neuroptra.meshing.codec import encode_npmg
from neuroptra.models import Mesh, MeshVersion

__all__ = ["deformed", "registered"]  # fixtures

NOT_ALIGNED = "not aligned with the reference images, so nothing confirms the place"
EARLIER_MODEL = "The series was moved after the model was built, so the model lies at the earlier place"
EARLIER_FILE = "The series was moved after the model was imported, so it lies at the earlier place"
TRACTS_MOVED = "after these fiber tracts were imported, so they lie at the earlier place"
TRACTS_APART = "These fiber tracts were imported for images that are not aligned with the reference images"


@pytest.fixture(autouse=True)
def real_surfaces():
    """What the stand-in builds is not closed, and some of these tests make a mask of it."""
    engine.overrides.pop("meshing.build:mesh_from_mask", None)


def drawn(registered: Registered, series: str) -> tuple[str, dict[str, Any]]:
    """A tumor that is drawn in a series, and its model."""
    segmentation = registered.mask(series, "Tumor")
    return segmentation["id"], built(registered.browser, segmentation)


def said_of(browser: Any, case: str, planned: Any, mesh: dict[str, Any], version: str) -> dict[str, Any]:
    """Everything that tells where a surface lies: lists, files and the report."""
    shown = browser.get(f"/meshes/{mesh['id']}", status=None).json()
    file = export(browser, case, {"mesh_version_id": version})
    entry = manifest_of(browser, case, {"id": version})
    return {
        "outdated": shown.get("outdated"),
        "file": file_name_of(file),
        "header": [mark for mark in ("ALIGNED=no", "OUTDATED=yes") if mark in stl_header(file.content)],
        "ply": [
            mark for mark in ("ALIGNED=no", "OUTDATED=yes") if is_marked(browser, case, {"id": version}, mark)
        ],
        "manifest": (entry["aligned"], entry["outdated"]),
        "report": [
            words
            for words in (NOT_ALIGNED, EARLIER_MODEL, EARLIER_FILE, TRACTS_MOVED, TRACTS_APART)
            if words in checks_of(report_of(planned))
        ],
    }


def tract_of(browser: Any, case: str) -> tuple[bool, bool]:
    [tract] = browser.get(f"/cases/{case}/tractograms").json()
    return tract["unaligned"], tract["outdated"]


def tumor_of(browser: Any, case: str) -> dict[str, Any]:
    return next(item for item in browser.get(f"/cases/{case}/meshes").json() if item["name"] == "Tumor")


def refused(browser: Any, mesh: dict[str, Any], series: str) -> str:
    body = {"series_id": series, "name": "Mask"}
    return browser.post(f"/meshes/{mesh['id']}/voxelize", body, 409).json()["code"]


# ------------------------------------------------------------------- a series that was deleted


def test_a_model_keeps_its_marks_when_its_series_is_deleted(registered):
    """Drawn and built where a registration had put the series. That was rejected, and the series deleted."""
    browser, case = registered.browser, registered.case
    segmentation, mesh = drawn(registered, registered.moved)
    version = mesh["current_version"]["id"]
    planned = showing(browser, case, mesh["current_version"])
    review(registered, registration_of(registered), "rejected")
    browser.delete(f"/segmentations/{segmentation}")
    before = said_of(browser, case, planned, mesh, version)
    assert before["outdated"] and before["file"] == "C-1 Tumor_not_aligned_outdated.stl"
    assert before["ply"] == ["ALIGNED=no", "OUTDATED=yes"] and before["manifest"] == (False, True)
    assert before["report"] == [NOT_ALIGNED, EARLIER_MODEL]
    assert refused(browser, mesh, registered.reference) == "not_aligned"

    browser.delete(f"/series/{registered.moved}")
    assert said_of(browser, case, planned, mesh, version) == before
    assert refused(browser, mesh, registered.reference) == "series_moved"
    # So it is in a copy of the case
    copy = browser.post(f"/cases/{case}/duplicate", {"name": "Copy"}, 201).json()["id"]
    twin = tumor_of(browser, copy)
    name = file_name_of(export(browser, copy, {"mesh_version_id": twin["current_version"]["id"]}))
    assert twin["outdated"] and name.endswith("Tumor_not_aligned_outdated.stl")


def test_what_a_plan_shows_keeps_its_marks_when_the_series_takes_its_models_along(registered):
    """The model is deleted with the series. The plan goes on showing it, with what it has made of it."""
    browser, case = registered.browser, registered.case
    _, mesh = drawn(registered, registered.moved)
    plan = showing(browser, case, mesh["current_version"])
    cut = browser.mesh_version(mesh, cuboid((0, 0, 0), (5, 5, 5)), kind="simulated", plan_id=plan.plan["id"])
    planned = showing(browser, case, cut)
    review(registered, registration_of(registered), "rejected")
    before = said_of(browser, case, planned, mesh, cut["id"])
    assert "_not_aligned_outdated" in before["file"]
    assert before["report"] == [NOT_ALIGNED, EARLIER_MODEL]
    browser.delete(f"/series/{registered.moved}?cascade=true")
    after = said_of(browser, case, planned, mesh, cut["id"])
    assert after == before | {"outdated": after["outdated"]}


@pytest.mark.parametrize("cascade", ["", "?cascade=true"])
def test_a_surface_and_a_tract_from_files_keep_their_marks_when_the_series_is_deleted(registered, cascade):
    browser, case = registered.browser, registered.case
    mesh, _ = bring(registered, registered.moved)
    version = mesh["current_version"]["id"]
    planned = showing(browser, case, mesh["current_version"])
    review(registered, registration_of(registered), "rejected")
    before = said_of(browser, case, planned, mesh, version)
    assert before["outdated"] and "_outdated" in before["file"]
    assert {EARLIER_FILE, TRACTS_MOVED} <= set(before["report"])
    assert tract_of(browser, case) == (True, True)
    assert refused(browser, mesh, registered.reference) == "series_moved"

    browser.delete(f"/series/{registered.moved}{cascade}")
    assert said_of(browser, case, planned, mesh, version) == before
    assert tract_of(browser, case) == (True, True)
    assert refused(browser, mesh, registered.reference) == "series_moved"
    copy = browser.post(f"/cases/{case}/duplicate", {"name": "Copy"}, 201).json()["id"]
    assert tract_of(browser, copy) == (True, True)
    assert tumor_of(browser, copy)["outdated"]
    # Nobody is shown how this is known
    [tract] = browser.get(f"/cases/{case}/tractograms").json()
    assert set(tract["length_mm"]) == {"min", "mean", "max"}


def test_a_surface_of_images_without_a_place_keeps_its_mark_when_they_are_deleted(registered):
    browser, case = registered.browser, registered.case
    images = add_functional_images(registered)
    mesh, _ = bring(registered, images)
    version = mesh["current_version"]["id"]
    planned = showing(browser, case, mesh["current_version"])
    before = said_of(browser, case, planned, mesh, version)
    assert before["file"] == "C-1 Tumor_not_aligned.stl" and before["outdated"] is False
    assert before["report"] == [NOT_ALIGNED, TRACTS_APART]
    assert tract_of(browser, case) == (True, False)

    browser.delete(f"/series/{images}")
    assert said_of(browser, case, planned, mesh, version) == before
    assert tract_of(browser, case) == (True, False)
    assert refused(browser, mesh, registered.reference) == "not_aligned"


def test_an_import_says_that_nothing_confirms_the_place_of_what_it_brings(registered):
    """Nothing was said of a tract that was made in the space of images that are not aligned."""
    browser, case = registered.browser, registered.case
    images = add_functional_images(registered)
    surface = {"Tumor.npmg": encode_npmg(cuboid((0, 0, 0), (10, 10, 10)))}

    def said(series: str | None, files: dict[str, bytes], case: str = case) -> list[tuple[str, str]]:
        named = {"reference_series_id": series} if series else {}
        found = browser.upload(case, files, **named)["result"]["warnings"]
        return [(item["severity"], item["message"]) for item in found if item["code"] == "unregistered"]

    words = "Nothing confirms where the imported {} lie, because the series that they belong to is not"
    for files, what in (
        ({"CST.npz": tract_file()}, "fiber tracts"),
        (surface, "surfaces"),
        (surface | {"CST.npz": tract_file()}, "surfaces and fiber tracts"),
    ):
        [(severity, message)] = said(images, files)
        assert severity == "warning" and message.startswith(words.format(what))
        for series in (registered.reference, registered.moved):
            assert said(series, files) == []
        # Where somebody leaves open to which series it belongs, as the page allows it for an activation map
        open_ = f"No series was named for the imported {what}, so nothing tells whether they lie in the right"
        [(severity, message)] = said(None, files)
        assert severity == "warning" and message.startswith(open_)
    # With a single series, or none, nobody is asked
    other = browser.case(case_identifier="C-2")
    for _ in range(2):
        assert said(None, surface, other) == []
        browser.series(other, "T1C")


def test_a_series_in_its_place_leaves_no_mark_when_it_is_deleted(registered):
    """A false warning would be worse than none."""
    browser, case = registered.browser, registered.case
    segmentation, mesh = drawn(registered, registered.moved)
    browser.delete(f"/segmentations/{segmentation}")
    other, _ = bring(registered, registered.moved)
    planned = showing(browser, case, mesh["current_version"], other["current_version"])
    browser.delete(f"/series/{registered.moved}")
    for item in (mesh, other):
        after = said_of(browser, case, planned, item, item["current_version"]["id"])
        assert after["file"] == "C-1 Tumor.stl" and after["outdated"] is False
        assert after["ply"] == after["report"] == [] and after["manifest"] == (None, None)
    # The voxels of the reference series do not reach to the tumor that was drawn
    around = browser.series(case, "FLAIR", seed=2, frame="1.1", affine=OTHER_GRID)["id"]
    for item, series in ((mesh, around), (other, registered.reference)):
        body = {"series_id": series, "name": "Mask"}
        made = browser.post(f"/meshes/{item['id']}/voxelize", body, 201).json()
        assert not [line for line in made["limitations"] if "not known whether the images were moved" in line]
    words = "Its series was deleted. It lies where the series lay then."
    assert manifest_of(browser, case, mesh["current_version"])["coordinates"] == words
    assert tract_of(browser, case) == (False, False)


def test_a_rejected_copy_leaves_its_marks_as_well(alice, deformed):
    """It was deformed onto the reference and accepted. Then that was taken back, which deletes the copy."""
    alice.patch(f"/registrations/{deformed.registration['id']}", {"status": "accepted"})
    there = Registered.__new__(Registered)  # only for what it knows of the case
    there.browser, there.case, there.reference = alice, deformed.case, deformed.reference
    mesh, _ = bring(there, deformed.copy)
    version = {"mesh_version_id": mesh["current_version"]["id"]}
    assert file_name_of(export(alice, deformed.case, version)) == "C-1 Tumor.stl"
    assert tract_of(alice, deformed.case) == (False, False)
    alice.patch(f"/registrations/{deformed.registration['id']}", {"status": "rejected"})
    alice.get(f"/series/{deformed.copy}", 404)
    assert file_name_of(export(alice, deformed.case, version)) == "C-1 Tumor_not_aligned.stl"
    assert tract_of(alice, deformed.case) == (True, False)
    assert refused(alice, mesh, deformed.reference) == "not_aligned"


def test_versions_from_before_this_was_kept_open_and_export_as_they_did(registered, rt):
    browser, case = registered.browser, registered.case
    _, mesh = drawn(registered, registered.moved)
    with rt.db.write() as db:
        row = db.get_one(MeshVersion, mesh["current_version"]["id"])
        kept = {**row.quality["built_from"]}
        del kept["series_id"], kept["aligned"]  # the first that kept this much did not name the series
        row.quality = {**row.quality, "built_from": kept}
    planned = showing(browser, case, mesh["current_version"])
    review(registered, registration_of(registered), "rejected")
    before = said_of(browser, case, planned, mesh, mesh["current_version"]["id"])
    browser.delete(f"/series/{registered.moved}?cascade=true")
    after = said_of(browser, case, planned, mesh, mesh["current_version"]["id"])
    assert after == before | {"outdated": after["outdated"]}
    assert after["report"] == [NOT_ALIGNED, EARLIER_MODEL]


@pytest.mark.parametrize("first", ["segmentation", "series"])
@pytest.mark.parametrize("record", ["none", "without the series"])
def test_a_surface_from_before_this_was_kept_keeps_its_marks_as_well(registered, rt, record, first):
    """Its mesh knows where the images lay, and only the segmentation leads to these."""
    browser, case = registered.browser, registered.case
    segmentation, mesh = drawn(registered, registered.moved)
    with rt.db.write() as db:
        row = db.get_one(MeshVersion, mesh["current_version"]["id"])
        kept = {key: value for key, value in row.quality["built_from"].items() if key != "series_id"}
        others = {key: value for key, value in row.quality.items() if key != "built_from"}
        row.quality = others | ({} if record == "none" else {"built_from": kept})
    planned = showing(browser, case, mesh["current_version"])
    review(registered, registration_of(registered), "rejected")
    before = said_of(browser, case, planned, mesh, mesh["current_version"]["id"])
    assert before["outdated"] and before["file"] == "C-1 Tumor_not_aligned_outdated.stl"
    if first == "segmentation":
        browser.delete(f"/segmentations/{segmentation}")
        assert said_of(browser, case, planned, mesh, mesh["current_version"]["id"]) == before
    browser.delete(f"/series/{registered.moved}?cascade=true")
    after = said_of(browser, case, planned, mesh, mesh["current_version"]["id"])
    assert after == before | {"outdated": after["outdated"]}


def test_deleting_a_series_asks_as_often_with_many_versions(registered, rt):
    browser, case = registered.browser, registered.case
    counts = []
    for more in (0, 12):
        series = add_functional_images(registered)
        mesh, _ = bring(registered, series)
        for number in range(more):
            browser.mesh(case, cuboid((number, 0, 0), (number + 5, 5, 5)), name=f"Other {number}")
            browser.upload(
                case,
                {"More.npmg": encode_npmg(cuboid((number, 0, 0), (number + 5, 5, 5)))},
                reference_series_id=series,
            )
        with statements(rt) as counted:
            browser.delete(f"/series/{series}")
        counts.append(len(counted))
        with rt.db.read() as db:
            rows = db.scalars(select(MeshVersion.quality).where(MeshVersion.case_id == case)).all()
        named = [row["placed_with"] for row in rows if row.get("placed_with", {}).get("series_id") == series]
        assert len(named) == 1 + more and all("deleted" in item for item in named)
        browser.delete(f"/meshes/{mesh['id']}")
    assert counts[0] == counts[1]


# ------------------------------------------------- other images in place of those that were deleted


@pytest.mark.parametrize("with_map", [False, True])
def test_no_other_images_come_in_place_of_those_that_models_belong_to(registered, with_map):
    """They defined the case world anew. Nothing was said, and a mask of the old tumor was made on them."""
    browser, case, path = registered.browser, registered.case, f"/series/{registered.reference}"
    browser.delete(f"/series/{registered.moved}")
    if with_map:  # which does not take over as the reference series
        add_map(registered, registered.reference)
    segmentation, mesh = drawn(registered, registered.reference)
    browser.delete(f"/segmentations/{segmentation}")
    other, tract = bring(registered, registered.reference)
    assert browser.delete(path, 409).json()["code"] == "reference_in_use"
    # Beside them, other images have no place, and do not take theirs either
    new = browser.series(case, "T2", seed=9, frame="9.9", affine=OTHER_GRID)["id"]
    refusal = browser.delete(path, 409).json()
    assert (
        refusal["code"] == "reference_in_use" and "no other series could take its place" in refusal["detail"]
    )
    for item in (mesh, other):
        assert name_of(browser, case, item["current_version"]["id"]) == "C-1 Tumor.stl"
        assert refused(browser, item, new) == "not_aligned"
    for item in (f"/meshes/{mesh['id']}", f"/meshes/{other['id']}", f"/tractograms/{tract}"):
        browser.delete(path, 409)
        browser.delete(item)
    browser.delete(path)
    assert browser.get(f"/cases/{case}").json()["reference_series_id"] == new


def test_images_stay_for_the_files_that_came_with_them(alice):
    """One upload brought them all, so nobody was asked to which series they belong."""
    case = alice.case()
    surface = encode_npmg(cuboid((0, 0, 0), (10, 10, 10)))
    images = {"t1.npz": image_file("T1C", frame="1.1")}
    done = alice.upload(case, images | {"Tumor.npmg": surface, "CST.npz": tract_file()})["result"]
    [series], [mesh], [tract] = done["series_ids"], done["mesh_ids"], done["tractogram_ids"]
    for item in (f"/meshes/{mesh}", f"/tractograms/{tract}"):
        assert alice.delete(f"/series/{series}", 409).json()["code"] == "reference_in_use"
        alice.delete(item)
    alice.delete(f"/series/{series}")
    # What was there before the first images is as it was
    other = alice.case(case_identifier="C-2")
    alice.upload(other, {"Tumor.npmg": surface})
    alice.upload(other, images)
    version = tumor_of(alice, other)["current_version"]["id"]
    assert name_of(alice, other, version) == "C-2 Tumor.stl"


# ---------------------------------------------------- a file for which nobody has named a series


def test_what_no_series_was_named_for_says_so_later_on(registered):
    """The import did, in one line. Then a tract and a surface looked like ones in the right place."""
    browser, case = registered.browser, registered.case
    surface = encode_npmg(cuboid((0, 0, 0), (10, 10, 10)))
    files = {"Tumor.npmg": surface, "CST.npz": tract_file()}
    browser.upload(case, files)
    mesh, version = tumor_of(browser, case), tumor_of(browser, case)["current_version"]["id"]
    planned = showing(browser, case, mesh["current_version"])
    words = "No series was named for these files when they were imported, so nothing confirms their place"
    after = said_of(browser, case, planned, mesh, version)
    assert after["file"] == "C-1 Tumor_not_aligned.stl" and after["outdated"] is False
    assert after["ply"] == ["ALIGNED=no"] and after["manifest"] == (False, None)
    assert after["report"] == []  # nobody knows of which images it was made
    assert f"{words} or the margins to them: Tumor, CST." in checks_of(report_of(planned))
    assert "No series was named" in manifest_of(browser, case, {"id": version})["coordinates"]
    [tract] = browser.get(f"/cases/{case}/tractograms").json()
    assert (tract["series_id"], tract["unaligned"], tract["outdated"]) == (None, True, False)
    body = {"series_id": registered.reference, "name": "Mask"}
    said = browser.post(f"/meshes/{mesh['id']}/voxelize", body, 409).json()
    assert said["code"] == "not_aligned" and "choose its series" in said["detail"]
    # So does a piece of it
    planned, [piece] = pieces_of(registered, mesh, "Piece")
    assert name_of(browser, case, piece["current_version"]["id"]).endswith("_not_aligned.stl")
    assert f"{words} or the margins to them: Piece, CST." in checks_of(report_of(planned))
    # Where all series lie in one place, there was nothing to name
    other = browser.case(case_identifier="C-2")
    browser.series(other, "T1C")
    browser.upload(other, files)
    mesh = tumor_of(browser, other)
    assert name_of(browser, other, mesh["current_version"]["id"]) == "C-2 Tumor.stl"
    assert tract_of(browser, other) == (False, False)


def test_files_from_before_any_images_say_so_once_the_series_lie_apart(alice):
    """There was no series to name for them. The same files, uploaded after both series, said so."""
    case = alice.case()
    alice.upload(case, {"Tumor.npmg": encode_npmg(cuboid((0, 0, 0), (10, 10, 10))), "CST.npz": tract_file()})
    mesh = tumor_of(alice, case)
    planned, [piece] = pieces_of(SimpleNamespace(browser=alice, case=case), mesh, "Piece")
    step = {"kind": "simulated", "plan_id": planned.plan["id"]}
    again = alice.mesh_version(
        piece, cuboid((0, 0, 0), (2, 2, 2)), made_from_version_id=mesh["current_version"]["id"], **step
    )
    versions = [*(item["current_version"]["id"] for item in (mesh, piece)), again["id"]]

    def marked() -> list[bool]:
        names = [name_of(alice, case, version) for version in versions]
        return [*("_not_aligned" in name for name in names), tract_of(alice, case)[0]]

    assert marked() == [False] * 4
    series = alice.series(case, "T1C", frame="1.1")["id"]
    assert marked() == [False] * 4  # nothing else that they could belong to
    # A deformed copy that nobody has accepted tells nothing about where these files belong
    other = alice.series(case, "T2", seed=2, frame="1.1")["id"]
    deform = {"fixed_series_id": series, "mode": "deformable"}
    alice.job(alice.post(f"/series/{other}/register", deform, 202).json())
    alice.series(case, "FLAIR", seed=5, frame="1.1")
    assert marked() == [False] * 4
    alice.series(case, "T2", seed=9, frame="9.9", affine=OTHER_GRID)
    assert marked() == [True] * 4
    for item in (mesh, piece):
        assert refused(alice, item, series) == "not_aligned"


# ------------------------------------------------------------ a surface that was left behind


@pytest.mark.parametrize("wrong", ["a scan", "a map"])
def test_files_from_before_the_images_belong_to_them_again_once_the_wrong_ones_are_gone(alice, wrong):
    """The case has the same single series as before the mistake."""
    case = alice.case(case_identifier="C-9")
    files = {"Tumor.npmg": encode_npmg(cuboid((0, 0, 0), (10, 10, 10))), "CST.npz": tract_file()}
    mesh = alice.upload(case, files)["result"]["mesh_ids"][0]
    series = alice.series(case, "T1C", frame="1.1")["id"]
    version = alice.get(f"/meshes/{mesh}").json()["current_version"]["id"]

    def told() -> tuple[str, bool, int]:
        mask = alice.post(f"/meshes/{mesh}/voxelize", {"series_id": series, "name": "Mask"}, status=None)
        name = file_name_of(export(alice, case, {"mesh_version_id": version}))
        return name, tract_of(alice, case)[0], mask.status_code

    before = told()
    assert before == ("C-9 Tumor.stl", False, 201)
    apart = [[1, 0, 0, 5], [0, 1, 0, 6], [0, 0, 2, 7], [0, 0, 0, 1]]
    if wrong == "a map":
        image = image_file("FMRI", seed=5, affine=apart)
        other = alice.upload(case, {"tmap.npz": image}, kind="activation")["result"]["series_ids"][0]
    else:
        other = alice.series(case, "CT", seed=5, frame="7.7", affine=apart)["id"]
    assert told() == ("C-9 Tumor_not_aligned.stl", True, 409)
    alice.delete(f"/series/{other}")
    assert told() == before


def test_a_surface_says_whether_its_series_or_only_its_mask_has_changed(registered):
    """Both make it out of date. Only the first puts it in the wrong place."""
    browser = registered.browser
    segmentation = registered.mask(registered.moved, "Tumor")
    mesh = built(browser, segmentation)

    def marks(item: dict[str, Any]) -> tuple[bool, bool]:
        now = browser.get(f"/meshes/{item['id']}").json()
        return now["outdated"], now["left_behind"]

    _, [piece] = pieces_of(registered, mesh, "Piece")
    assert marks(mesh) == marks(piece) == (False, False)
    browser.draw(segmentation, CHANGED)
    assert marks(mesh) == (True, False)
    mesh = built(browser, segmentation)
    assert marks(mesh) == (False, False)
    corrected = browser.mesh_version(mesh, cuboid((0, 0, 0), (9, 9, 9)))
    review(registered, registration_of(registered), "rejected")
    now = browser.get(f"/meshes/{mesh['id']}").json()
    assert now["current_version"]["id"] == corrected["id"]
    assert (now["outdated"], now["left_behind"]) == marks(piece) == (True, True)
    other, _ = bring(registered, registered.moved)
    assert marks(other) == (False, False)
    register_again(registered, registered.moved)
    # The correction was made from the first build, which shows the mask of before
    assert marks(other) == (True, True) and marks(mesh) == (True, False)


# ------------------------------------------------------------- a piece that a plan has made


def pieces_of(registered: Registered, mesh: dict[str, Any], *names: str) -> tuple[Any, list[dict[str, Any]]]:
    """A plan that shows nothing but a piece of a surface, a piece of that piece and so on."""
    browser, planned = registered.browser, showing(registered.browser, registered.case)
    pieces = [mesh]
    for name in names:
        part = {"origin": "simulation", "plan_id": planned.plan["id"], "parent_mesh_id": pieces[-1]["id"]}
        shape = cuboid((-2, -2, -5), (3, 3, 3))
        pieces.append(browser.mesh(registered.case, shape, name=name, **part))
    shown = [{"mesh_id": item["id"], "version_id": item["current_version"]["id"]} for item in pieces[1:]]
    step = {"id": "s1", "name": "Anatomy", "kind": "initial"}
    step["objects"] = [item | {"visible": True, "transform": IDENTITY} for item in shown]
    body = {"revision": planned.plan["revision"], "data": plan_with(step)}
    planned.plan = browser.put(f"/plans/{planned.plan['id']}", body, 200).json()
    return planned, pieces[1:]


def whole(registered: Registered, source: str) -> dict[str, Any]:
    """A surface of the series that is registered: drawn there, or imported for it."""
    if source == "imported":
        return bring(registered, registered.moved)[0]
    return drawn(registered, registered.moved)[1]


def name_of(browser: Any, case: str, version: str) -> str:
    return file_name_of(export(browser, case, {"mesh_version_id": version}))


@pytest.mark.parametrize("source", ["drawn", "imported"])
def test_a_report_names_a_piece_that_lies_at_an_earlier_place(registered, source):
    """The file said so, the report did not."""
    browser, case = registered.browser, registered.case
    planned, [piece] = pieces_of(registered, whole(registered, source), "Piece")
    version = piece["current_version"]["id"]
    assert said_of(browser, case, planned, piece, version)["report"] == []
    review(registered, registration_of(registered), "rejected")
    after = said_of(browser, case, planned, piece, version)
    assert after["file"] == "C-1 Piece_simulated_v1_not_aligned_outdated.stl"
    assert after["report"][:2] == [NOT_ALIGNED, EARLIER_MODEL]
    text = checks_of(report_of(planned))
    assert f"{EARLIER_MODEL}: Piece." in text and f"{NOT_ALIGNED}: Piece." in text
    # What is only said of anatomy stays so
    assert "reviewed" not in text and "Nothing says how the reconstruction" not in text


@pytest.mark.parametrize("source", ["drawn", "imported"])
def test_a_piece_knows_its_place_without_what_it_was_cut_from(registered, rt, source):
    """A copy of the case has no structure for it, and one that was deleted is removed a day later."""
    browser, case, mesh = registered.browser, registered.case, whole(registered, source)
    _, pieces = pieces_of(registered, mesh, "Piece", "Half")
    review(registered, registration_of(registered), "rejected")
    marks = "_simulated_v1_not_aligned_outdated.stl"
    with rt.db.write() as db:
        db.delete(db.get_one(Mesh, mesh["id"]))
    for gone in (False, True):
        if gone:
            browser.delete(f"/series/{registered.moved}?cascade=true")
        for item in pieces:
            assert name_of(browser, case, item["current_version"]["id"]) == f"C-1 {item['name']}{marks}"
            assert refused(browser, item, registered.reference) in ("series_moved", "not_aligned")
    copy = browser.post(f"/cases/{case}/duplicate", {"name": "Copy", "include_plans": True}, 201).json()["id"]
    with rt.db.read() as db:
        query = select(MeshVersion.id).join(Mesh, Mesh.id == MeshVersion.mesh_id)
        twins = db.scalars(query.where(Mesh.case_id == copy, Mesh.origin == "simulation")).all()
    assert len(twins) == 2 and all(name_of(browser, copy, twin).endswith(marks) for twin in twins)


@pytest.mark.parametrize("then", ["accepted", "rejected"])
def test_a_piece_stays_at_its_place_when_its_structure_is_built_again(registered, then):
    """The structure lies right after that. The piece still lies where the step has cut it."""
    browser, case = registered.browser, registered.case
    if then == "accepted":
        review(registered, registration_of(registered), "rejected")
    segmentation = registered.mask(registered.moved, "Tumor")
    planned, [piece] = pieces_of(registered, built(browser, segmentation), "Piece")
    if then == "accepted":
        register_again(registered, registered.moved)
    else:
        review(registered, registration_of(registered), "rejected")
    mesh, apart = built(browser, segmentation), then == "rejected"
    marks, version = "_not_aligned_outdated" if apart else "_outdated", piece["current_version"]["id"]
    for current in (True, False):  # once more without the structure, which the piece outlives
        after = said_of(browser, case, planned, piece, version)
        assert after["file"] == f"C-1 Piece_simulated_v1{marks}.stl" and after["outdated"]
        assert after["manifest"] == (not apart, True) and EARLIER_MODEL in after["report"]
        assert f"{EARLIER_MODEL}: Piece." in checks_of(report_of(planned))
        assert browser.get(f"/meshes/{piece['id']}").json()["left_behind"]
        assert refused(browser, piece, registered.moved) == "series_moved"
        if current:
            name = name_of(browser, case, mesh["current_version"]["id"])
            assert "outdated" not in name and ("not_aligned" in name) is apart
            browser.delete(f"/meshes/{mesh['id']}")


def test_a_piece_of_what_was_built_in_two_places_is_left_behind_in_a_third(registered):
    """Build, register and build again before anything is cut: the program itself asks for this order. The
    piece does not say in which of both places it lies, but the series is now in none of them."""
    browser, case = registered.browser, registered.case
    review(registered, registration_of(registered), "rejected")
    segmentation = registered.mask(registered.moved, "Tumor")
    built(browser, segmentation)
    register_again(registered, registered.moved)
    planned, [piece] = pieces_of(registered, built(browser, segmentation), "Piece")
    version = piece["current_version"]["id"]
    assert said_of(browser, case, planned, piece, version)["file"] == "C-1 Piece_simulated_v1.stl"
    flair = browser.series(case, "FLAIR", seed=3, frame="3.3")["id"]
    register_again(registered, flair)
    register_to(registered, registered.moved, flair)  # lies better now than after the first registration
    mesh = built(browser, segmentation)
    assert "outdated" not in name_of(browser, case, mesh["current_version"]["id"])
    after = said_of(browser, case, planned, piece, version)
    assert after["file"] == "C-1 Piece_simulated_v1_outdated.stl" and after["outdated"]
    assert after["manifest"] == (True, True) and EARLIER_MODEL in after["report"]
    assert browser.get(f"/meshes/{piece['id']}").json()["left_behind"]
    assert refused(browser, piece, registered.moved) == "series_moved"


def test_a_piece_of_an_imported_surface_goes_by_the_series_that_takes_over(registered):
    """Its own record comes before that of the surface, so it names the same series as that."""
    browser, case, mesh = registered.browser, registered.case, whole(registered, "imported")
    _, [piece] = pieces_of(registered, mesh, "Piece")
    second = browser.series(case, "FLAIR", seed=3, frame="2.2")["id"]  # of the same examination
    browser.delete(f"/series/{registered.moved}")
    register_again(registered, second)
    for moved in (False, True):
        if moved:  # the other series has its own place then
            review(registered, registration_of(registered), "rejected")
        for item in (mesh, piece):
            name = name_of(browser, case, item["current_version"]["id"])
            assert name.endswith("_outdated.stl") is moved
            assert browser.get(f"/meshes/{item['id']}").json()["left_behind"] is moved


def test_a_piece_of_a_surface_that_was_built_in_two_places_does_not_say_in_which_it_lies(registered, rt):
    browser, case = registered.browser, registered.case
    review(registered, registration_of(registered), "rejected")
    segmentation = registered.mask(registered.moved, "Tumor")
    built(browser, segmentation)
    register_again(registered, registered.moved)
    mesh = built(browser, segmentation)
    planned, [piece] = pieces_of(registered, mesh, "Piece")
    version = piece["current_version"]["id"]
    with rt.db.write() as db:
        db.delete(db.get_one(Mesh, mesh["id"]))
    after = said_of(browser, case, planned, piece, version)
    assert after["file"] == "C-1 Piece_simulated_v1.stl" and after["report"] == []
    assert after["manifest"] == (True, None)


# ------------------------------------------------------------ a piece with several versions


def cut_again(registered: Registered, planned: Any, piece: dict[str, Any], mesh: dict[str, Any]) -> str:
    """An updated step cuts the piece from the surface that its structure has now."""
    low, high = mesh["current_version"]["bounds"]
    shape = cuboid(tuple(low), tuple(value - 0.5 for value in high))
    step = {"kind": "simulated", "plan_id": planned.plan["id"]}
    made_from = mesh["current_version"]["id"]
    return registered.browser.mesh_version(piece, shape, made_from_version_id=made_from, **step)["id"]


def left_behind(browser: Any, mesh: dict[str, Any]) -> list[str]:
    """The versions that do not lie where their series does."""
    shown = browser.get(f"/meshes/{mesh['id']}").json()
    behind = shown["current_version"]["id"] in shown["left_behind_ids"]
    assert shown["left_behind"] is shown["outdated"] is behind
    return shown["left_behind_ids"]


def may_be_a_mask(browser: Any, mesh: dict[str, Any], version: str, series: str) -> bool:
    """Whether a version counts as lying where its images do. These need not have a voxel in it."""
    body = {"series_id": series, "version_id": version, "name": "Mask"}
    answer = browser.post(f"/meshes/{mesh['id']}/voxelize", body, None)
    if answer.status_code == 201:
        return not any("is not known" in said for said in answer.json()["limitations"])
    assert answer.json()["code"] in ("series_moved", "empty_mask")
    return answer.json()["code"] == "empty_mask"


@pytest.mark.parametrize("gone", [None, "mesh", "series"])
def test_each_version_of_a_piece_lies_where_it_was_cut(registered, gone):
    """Updating the step clears the mark, and there is one again when the series goes back."""
    browser, case = registered.browser, registered.case
    segmentation = registered.mask(registered.moved, "Tumor")
    planned, [piece] = pieces_of(registered, built(browser, segmentation), "Piece")
    first = piece["original_version"]["id"]
    review(registered, registration_of(registered), "rejected")
    assert left_behind(browser, piece) == [first]
    second = cut_again(registered, planned, piece, built(browser, segmentation))
    changed = {"kind": "simulated", "plan_id": planned.plan["id"], "parent_version_id": second}
    third = browser.mesh_version(piece, cuboid((1, 1, 1), (3, 3, 3)), **changed)["id"]  # is not cut again
    assert left_behind(browser, piece) == [first]
    assert [name_of(browser, case, version) for version in (first, second, third)] == [
        "C-1 Piece_simulated_v1_not_aligned_outdated.stl",
        "C-1 Piece_simulated_v2_not_aligned.stl",
        "C-1 Piece_simulated_v3_not_aligned.stl",
    ]
    masks = [may_be_a_mask(browser, piece, version, registered.moved) for version in (first, second, third)]
    assert masks == [False, True, True]

    register_again(registered, registered.moved)  # back to where the piece was cut first
    if gone == "mesh":
        browser.delete(f"/meshes/{piece['parent_mesh_id']}")
    elif gone == "series":
        browser.delete(f"/series/{registered.moved}?cascade=true")
    assert left_behind(browser, piece) == [second, third]
    assert [name_of(browser, case, version) for version in (first, second, third)] == [
        "C-1 Piece_simulated_v1.stl",
        "C-1 Piece_simulated_v2_outdated.stl",
        "C-1 Piece_simulated_v3_outdated.stl",
    ]
    if gone != "series":
        masks = [
            may_be_a_mask(browser, piece, version, registered.moved) for version in (first, second, third)
        ]
        assert masks == [True, False, False]


def test_a_copy_lies_where_the_version_does_that_it_was_made_from(registered):
    """The structure can have been built at both places by then, and the step show the earlier surface."""
    browser, case = registered.browser, registered.case
    segmentation = registered.mask(registered.moved, "Tumor")
    earlier = built(browser, segmentation)["current_version"]["id"]
    review(registered, registration_of(registered), "rejected")
    mesh = built(browser, segmentation)
    plan = browser.plan(case)["id"]
    made = {"origin": "simulation", "plan_id": plan, "parent_mesh_id": mesh["id"], "name": "Copy"}
    step = {"kind": "simulated", "plan_id": plan, "parent_version_id": earlier}
    opened = browser.mesh_version(mesh, cuboid((1, 1, 1), (4, 4, 4)), **step)["id"]
    sources = {earlier: True, opened: True, mesh["current_version"]["id"]: False}
    for version, behind in sources.items():
        copy = browser.mesh(case, cuboid((1, 1, 1), (3, 3, 3)), made_from_version_id=version, **made)
        kept = copy["original_version"]["quality"]["cut_from"]
        assert kept["version_id"] == (earlier if behind else version) and "places" not in kept
        assert bool(left_behind(browser, copy)) is behind
        # And so does a copy of the copy, and a piece of it
        again = made | {"parent_mesh_id": copy["id"]}
        shape = cuboid((1, 1, 1), (2, 2, 2))
        for named in ({}, {"made_from_version_id": copy["original_version"]["id"]}):
            other = browser.mesh(case, shape, **again, **named)
            assert other["original_version"]["quality"]["cut_from"] == kept
            assert bool(left_behind(browser, other)) is behind


def test_a_version_that_is_gone_is_no_reason_to_lose_a_piece(registered):
    """Somebody can have deleted the plan whose step it was cut from."""
    browser, case = registered.browser, registered.case
    mesh = whole(registered, "drawn")
    plan = browser.plan(case)["id"]
    made = {"origin": "simulation", "plan_id": plan, "parent_mesh_id": mesh["id"], "name": "Piece"}
    foreign = browser.mesh(browser.case(), name="Other")["current_version"]["id"]
    told = []
    for version in (None, "0" * 32, foreign):
        named = {"made_from_version_id": version} if version else {}
        told.append(browser.mesh(case, **made, **named)["original_version"]["quality"]["cut_from"])
    assert told[0] == told[1] == told[2] and told[0]["version_id"] == mesh["current_version"]["id"]


def test_only_what_a_plan_makes_is_cut_from_something(registered):
    browser, case, mesh = registered.browser, registered.case, whole(registered, "drawn")
    named = {"made_from_version_id": mesh["current_version"]["id"]}
    plan = browser.plan(case)["id"]
    refusals = [
        browser.mesh(case, name="File", status=422, **named),
        browser.mesh_version(mesh, cuboid((0, 0, 0), (2, 2, 2)), 422, **named),
        browser.mesh_version(
            mesh, cuboid((0, 0, 0), (2, 2, 2)), 422, kind="simulated", plan_id=plan, **named
        ),
    ]
    assert all(said["errors"][0]["field"] == "made_from_version_id" for said in refusals), refusals


def test_the_same_shape_cut_elsewhere_is_another_version(registered):
    browser = registered.browser
    segmentation = registered.mask(registered.moved, "Tumor")
    planned, [piece] = pieces_of(registered, built(browser, segmentation), "Piece")
    review(registered, registration_of(registered), "rejected")
    mesh = built(browser, segmentation)
    step = {"kind": "simulated", "plan_id": planned.plan["id"]}
    step["made_from_version_id"] = mesh["current_version"]["id"]
    shape = cuboid((-2, -2, -5), (3, 3, 3))  # as the first one
    second = browser.mesh_version(piece, shape, **step)
    assert second["number"] == 2
    assert browser.mesh_version(piece, shape, 200, **step)["id"] == second["id"]  # sent once more
