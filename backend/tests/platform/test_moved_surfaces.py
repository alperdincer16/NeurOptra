"""Shapes that lie where their series lay before, and what may be said of an edit, a review or an approval."""

from __future__ import annotations

import json
import re
import zipfile
from io import BytesIO
from typing import Any

import pytest
from fake_imaging import box, cuboid, tract_file
from support import plan_with
from test_document_texts import IDENTITY, built, kept_margin, report_of, segmented, showing
from test_exported_files import Registered, export, file_name_of, registered
from test_mask_sources import CHANGED, ELSEWHERE, make, said, scanned, taking
from test_report_contents import placed, planned, rows_of, short, text_of
from test_reports import KINDS, measurement
from test_surface_sources import statements
from test_things_made_in_a_series import add_functional_images, add_map, place, registration_of, review
from test_things_made_in_a_series import register as register_again

from neuroptra import engine
from neuroptra.api import segmentations
from neuroptra.meshing.codec import encode_npmg
from neuroptra.models import MeshVersion
from neuroptra.services import masking, plan_content

__all__ = ["planned", "registered", "scanned"]  # fixtures


@pytest.fixture(autouse=True)
def real_surfaces():
    """What the stand-in builds is not closed, and one of these tests makes a mask of it again."""
    engine.overrides.pop("meshing.build:mesh_from_mask", None)


def checks_of(text: str) -> str:
    """What a report asks to settle first, without what follows it."""
    begin = text.find("Before you rely on this plan")
    return text[begin : text.find("Summary", begin)] if begin >= 0 else ""


def manifest_of(browser, case: str, version: dict[str, Any]) -> dict[str, Any]:
    """What the list of contents says about a model."""
    other = browser.mesh(case, cuboid((90, 90, 90), (99, 99, 99)), name="Other")["current_version"]
    items = [{"mesh_version_id": item["id"]} for item in (version, other)]
    with zipfile.ZipFile(BytesIO(export(browser, case, *items).content)) as file:
        found: dict[str, Any] = json.loads(file.read("manifest.json"))["models"][0]
    return found


def is_marked(browser, case: str, version: dict[str, Any], mark: str) -> bool:
    """Whether the header of a file says it. That of an STL file has no room for everything."""
    file = export(browser, case, {"mesh_version_id": version["id"]}, format="ply").content
    return mark.encode() in file[: file.index(b"end_header")]


# -------------------------------------------------------- surfaces and tracts from files


def bring(registered: Registered, series: str) -> tuple[dict[str, Any], str]:
    """A surface and a tract that were made in the space of a series of the case."""
    browser, case = registered.browser, registered.case
    files = {"Tumor.npmg": encode_npmg(cuboid((0, 0, 0), (10, 10, 10))), "CST.npz": tract_file()}
    done = browser.upload(case, files, reference_series_id=series)["result"]
    return browser.get(f"/meshes/{done['mesh_ids'][0]}").json(), done["tractogram_ids"][0]


def outdated(browser, case: str, mesh: str, tract: str) -> tuple[bool, bool]:
    tracts = {item["id"]: item for item in browser.get(f"/cases/{case}/tractograms").json()}
    return browser.get(f"/meshes/{mesh}").json()["outdated"], tracts[tract]["outdated"]


def test_a_surface_and_a_tract_say_that_their_series_has_left_them_behind(registered):
    """They took the place that the series had when they were imported. Then its registration is rejected."""
    browser, case = registered.browser, registered.case
    mesh, tract = bring(registered, registered.moved)
    version, planned = mesh["current_version"], showing(browser, case, mesh["current_version"])
    assert outdated(browser, case, mesh["id"], tract) == (False, False)
    assert "earlier place" not in report_of(planned)
    assert not is_marked(browser, case, version, "OUTDATED")

    review(registered, registration_of(registered), "rejected")
    assert outdated(browser, case, mesh["id"], tract) == (True, True)
    said = checks_of(report_of(planned))
    assert "after the model was imported, so it lies at the earlier place: Tumor." in said
    assert "after these fiber tracts were imported, so they lie at the earlier place." in said
    assert "Margins to them were measured there: CST." in said
    assert "_outdated" in file_name_of(export(browser, case, {"mesh_version_id": version["id"]}))
    assert is_marked(browser, case, version, "OUTDATED=yes")
    entry = manifest_of(browser, case, version)
    assert entry["outdated"] is True
    assert entry["coordinates"].startswith("It lies where its series lay when it was imported.")
    body = {"series_id": registered.moved, "name": "Mask"}
    refused = browser.post(f"/meshes/{mesh['id']}/voxelize", body, 409).json()
    assert refused["code"] == "series_moved" and "Import the surface again first." in refused["detail"]
    # Nobody is shown how this is known
    for series in browser.get(f"/cases/{case}/series").json():
        assert "tracts" not in series["metadata"]

    # A copy of the case knows it as well, and what moves back is right again
    copy = browser.post(f"/cases/{case}/duplicate", {"name": "Copy"}, 201).json()["id"]
    [twin] = [item for item in browser.get(f"/cases/{copy}/meshes").json() if item["name"] == "Tumor"]
    [line] = browser.get(f"/cases/{copy}/tractograms").json()
    assert twin["outdated"] and line["outdated"]
    register_again(registered, registered.moved)
    assert outdated(browser, case, mesh["id"], tract) == (False, False)


def test_what_belongs_to_a_series_belongs_to_its_copy_in_a_copy_of_the_case(registered):
    """There, its registration is rejected and accepted again. Nothing of that reaches the original."""
    browser, case = registered.browser, registered.case
    add_map(registered, registered.moved)
    bring(registered, registered.moved)
    (there, _), (home, _) = (place(registered, item) for item in (registered.moved, registered.reference))
    copy = browser.post(f"/cases/{case}/duplicate", {"name": "Copy"}, 201).json()["id"]

    def state(which: str) -> tuple[Any, ...]:
        """Where the series and its map lie, and whether the surface and the tract were left behind."""
        series = {item["sequence"]: item["id"] for item in browser.get(f"/cases/{which}/series").json()}
        [mesh] = browser.get(f"/cases/{which}/meshes").json()
        [tract] = browser.get(f"/cases/{which}/tractograms").json()
        places = (place(registered, series[kind]) for kind in ("T2", "FMRI"))
        return *places, *outdated(browser, which, mesh["id"], tract["id"])

    aligned = (there, True), (there, True), False, False
    apart = (home, False), (home, False), True, True
    assert state(copy) == state(case) == aligned
    [registration] = browser.get(f"/cases/{copy}/registrations").json()
    for status, expected in (("rejected", apart), ("accepted", aligned), ("rejected", apart)):
        review(registered, registration, status)
        assert state(copy) == expected and state(case) == aligned


def test_a_surface_of_a_series_without_a_place_says_so_and_that_it_stays_behind(registered):
    browser, case = registered.browser, registered.case
    images = add_functional_images(registered)
    mesh, tract = bring(registered, images)
    version = {"mesh_version_id": mesh["current_version"]["id"]}
    assert outdated(browser, case, mesh["id"], tract) == (False, False)
    assert "_not_aligned" in file_name_of(export(browser, case, version))
    planned = showing(browser, case, mesh["current_version"])
    assert "not aligned with the reference images, so nothing confirms the place: Tumor." in report_of(
        planned
    )
    body = {"series_id": registered.reference, "name": "Mask"}
    assert browser.post(f"/meshes/{mesh['id']}/voxelize", body, 409).json()["code"] == "not_aligned"

    register_again(registered, images)  # the series gets a place, and leaves both behind
    assert outdated(browser, case, mesh["id"], tract) == (True, True)
    assert "_outdated" in file_name_of(export(browser, case, version))


def test_a_surface_that_belongs_to_the_reference_series_is_not_called_aligned(registered):
    """The page suggests that series for a surface. So this alone says nothing good about its place."""
    browser, case = registered.browser, registered.case
    mesh, _ = bring(registered, registered.reference)
    entry = manifest_of(browser, case, mesh["current_version"])
    assert entry["aligned"] is None and entry["outdated"] is None
    assert entry["coordinates"].startswith("The coordinates of the imported file.")
    body = {"series_id": registered.reference, "name": "Mask"}
    assert browser.post(f"/meshes/{mesh['id']}/voxelize", body, 201).json()["method"] == "imported"


def test_a_surface_that_was_moved_with_its_series_is_not_said_to_lie_as_in_its_file(registered):
    mesh, _ = bring(registered, registered.moved)
    entry = manifest_of(registered.browser, registered.case, mesh["current_version"])
    assert entry["aligned"] is None and entry["outdated"] is None
    assert entry["coordinates"].startswith(
        "The coordinates of the imported file, moved in the same way as the series that it belongs to."
    )


# ------------------------------------------------- surfaces whose segmentation was deleted


def drawn(registered: Registered, series: str, name: str = "Tumor") -> tuple[dict[str, Any], dict[str, Any]]:
    """A mask that a person has drawn, and the model of it."""
    browser = registered.browser
    segmentation = browser.draw(browser.segmentation(registered.case, series, name=name), box()).json()
    return segmentation, built(registered.browser, segmentation)


def test_a_surface_at_an_earlier_place_says_so_without_its_segmentation(registered):
    browser, case = registered.browser, registered.case
    segmentation, mesh = drawn(registered, registered.moved)
    version = {"mesh_version_id": mesh["current_version"]["id"]}
    review(registered, registration_of(registered), "rejected")
    assert browser.get(f"/meshes/{mesh['id']}").json()["outdated"]
    browser.delete(f"/segmentations/{segmentation['id']}")
    assert browser.get(f"/meshes/{mesh['id']}").json()["outdated"]
    said = checks_of(report_of(showing(browser, case, mesh["current_version"])))
    assert "The series was moved after the model was built, so the model lies at the earlier place: " in said
    assert "_outdated" in file_name_of(export(browser, case, version))
    assert is_marked(browser, case, mesh["current_version"], "OUTDATED=yes")
    body = {"series_id": registered.moved, "name": "Mask"}
    refused = browser.post(f"/meshes/{mesh['id']}/voxelize", body, 409).json()
    assert refused["code"] == "series_moved" and refused["detail"].endswith("has to be segmented again.")
    # Back at its place, it is right again, and only the voxels are not known any more
    register_again(registered, registered.moved)
    assert not browser.get(f"/meshes/{mesh['id']}").json()["outdated"]
    assert "_outdated" not in file_name_of(export(browser, case, version))
    entry = manifest_of(browser, case, mesh["current_version"])
    assert entry["aligned"] is True and entry["outdated"] is None and "coordinates" not in entry


@pytest.mark.parametrize("gone", ["segmentation", "series"])
def test_a_surface_of_images_without_a_place_says_so_when_they_are_gone(registered, gone):
    browser, case = registered.browser, registered.case
    images = add_functional_images(registered)
    segmentation, mesh = drawn(registered, images)
    version = {"mesh_version_id": mesh["current_version"]["id"]}
    assert "_not_aligned" in file_name_of(export(browser, case, version))
    browser.delete(f"/segmentations/{segmentation['id']}")
    if gone == "series":
        browser.delete(f"/series/{images}")
    assert "_not_aligned" in file_name_of(export(browser, case, version))
    said = checks_of(report_of(showing(browser, case, mesh["current_version"])))
    assert "so nothing confirms the place: " in said
    words = manifest_of(browser, case, mesh["current_version"])["coordinates"]
    assert ("was deleted since" in words) == (gone == "series")


def test_how_much_a_person_has_changed_is_known_without_the_segmentation(registered):
    """An estimate that a person has corrected, and that was deleted once its model was there."""
    browser, case = registered.browser, registered.case
    segmentation, _ = segmented(browser, case, registered.reference, "estimated")
    browser.draw(segmentation, box(stop=(5, 5, 4)))
    mesh = built(browser, segmentation)
    version = {"mesh_version_id": mesh["current_version"]["id"]}

    def words() -> list[Any]:
        entry = manifest_of(browser, case, mesh["current_version"])
        text = report_of(showing(browser, case, mesh["current_version"]))
        return [
            browser.get(f"/meshes/{mesh['id']}").json()["source_edited_fraction"],
            (entry["source_method"], entry["source_edited_fraction"]),
            re.findall(r"Estimated, then edited \(\d+% of the voxels\)", text),
            file_name_of(export(browser, case, version)),
        ]

    before = words()
    assert before[0] and before[2] and "_estimated_edited" in before[3]
    browser.delete(f"/segmentations/{segmentation['id']}")
    assert words() == before
    # A mask that is made of it knows it as well
    body = {"series_id": registered.reference, "name": "Mask"}
    made = browser.post(f"/meshes/{mesh['id']}/voxelize", body, 201).json()
    assert made["method"] == "estimated" and made["edited_fraction"] == before[0]


# ---------------------------------------------- surfaces from the mask of a simulated surface


def from_a_step(registered: Registered, series: str, mesh: dict[str, Any]) -> tuple[dict, dict]:
    """A mask of what a step of a plan leaves, and the model that was built from it."""
    browser = registered.browser
    plan = browser.plan(registered.case)["id"]
    low, (right, front, top) = mesh["current_version"]["bounds"]
    half = cuboid(low, (right, front, (low[2] + top) / 2))
    step = browser.mesh_version(mesh, half, kind="simulated", plan_id=plan)
    body = {"series_id": series, "version_id": step["id"], "name": "Rest"}
    segmentation = browser.post(f"/meshes/{mesh['id']}/voxelize", body, 201).json()
    return segmentation, built(browser, segmentation)


@pytest.mark.parametrize("what", ["nobody has looked", "rejected", "changed"])
def test_the_report_looks_at_a_surface_from_a_simulated_mask_like_at_any_other(registered, what):
    browser, case = registered.browser, registered.case
    _, tumor = drawn(registered, registered.reference)
    segmentation, rest = from_a_step(registered, registered.reference, tumor)
    said, review_of_it = "Nobody has reviewed 1 structure: Rest.", "Unreviewed"
    if what == "rejected":
        answer = {"review_status": "rejected", "reviewed_version": segmentation["version"]}
        browser.patch(f"/segmentations/{segmentation['id']}", answer)
        said, review_of_it = "Rejected in review, but still part of the plan: Rest.", "Rejected"
    elif what == "changed":
        browser.draw(segmentation, box(stop=(7, 6, 5)))
        said, review_of_it = "The segmentation was changed after the model was built: Rest.", "Not known"
    plan = showing(browser, case, rest["current_version"])
    assert said in checks_of(report_of(plan))
    for kind in KINDS:
        text = report_of(plan, kind)
        made = text[text.index("Created by the simulation") :]
        assert re.search(rf"Structure Review Volume .*?Rest .*?{review_of_it} ", made)


def test_what_is_left_of_a_surface_from_a_simulated_mask_is_still_told(registered):
    """It can be resected in a plan like any other tumor."""
    browser, case = registered.browser, registered.case
    _, tumor = drawn(registered, registered.reference)
    _, rest = from_a_step(registered, registered.reference, tumor)
    volume = rest["current_version"]["volume_ml"]
    plan = browser.plan(case)
    cut = browser.mesh_version(rest, cuboid((0, 0, 0), (1, 1, 1)), kind="simulated", plan_id=plan["id"])
    shown = {"mesh_id": rest["id"], "visible": True, "transform": IDENTITY}
    steps = [
        {"id": f"s{number}", "name": f"Step {number}", "kind": "resection"}
        | {"objects": [shown | {"version_id": version["id"]}]}
        for number, version in enumerate([rest["current_version"], cut], 1)
    ]
    planned = showing(browser, case)
    planned.plan = browser.put(
        f"/plans/{plan['id']}", {"revision": plan["revision"], "data": plan_with(*steps)}, 200
    ).json()
    text = report_of(planned)
    assert "Extent of resection" in text
    assert f"{volume:.2f} mL at the start, simulated, less than 0.01 mL left" in text


def test_a_surface_from_a_simulated_mask_says_that_its_series_was_moved(registered):
    browser, case = registered.browser, registered.case
    _, tumor = drawn(registered, registered.moved)
    _, rest = from_a_step(registered, registered.moved, tumor)
    version = {"mesh_version_id": rest["current_version"]["id"]}
    assert "_outdated" not in file_name_of(export(browser, case, version))
    review(registered, registration_of(registered), "rejected")
    assert file_name_of(export(browser, case, version)).endswith("_not_aligned_outdated.stl")
    entry = manifest_of(browser, case, rest["current_version"])
    assert (entry["aligned"], entry["outdated"]) == (False, True)


def test_an_earlier_build_says_that_its_series_was_moved(registered):
    browser, case = registered.browser, registered.case
    segmentation, mesh = drawn(registered, registered.moved)
    browser.job(browser.post(f"/segmentations/{segmentation['id']}/mesh", {"smoothing": "none"}, 202).json())
    review(registered, registration_of(registered), "rejected")
    assert "_outdated" in file_name_of(
        export(browser, case, {"mesh_version_id": mesh["current_version"]["id"]})
    )


def test_a_piece_without_what_it_was_cut_from_does_not_hide_that_its_place_is_not_known(registered, rt):
    """Its structure was deleted. A copy of the case has the piece with the plan, and no structure for it."""
    browser, case = registered.browser, registered.case
    _, mesh = drawn(registered, registered.moved)
    plan = browser.plan(case)
    part = {"origin": "simulation", "plan_id": plan["id"], "parent_mesh_id": mesh["id"], "name": "Piece"}
    piece = browser.mesh(case, cuboid((-2, -2, -5), (3, 3, 3)), **part)
    shown = {"mesh_id": piece["id"], "version_id": piece["current_version"]["id"]}
    step = {"id": "s1", "name": "Step", "kind": "resection"}
    step |= {"objects": [shown | {"visible": True, "transform": IDENTITY}]}
    browser.put(f"/plans/{plan['id']}", {"revision": plan["revision"], "data": plan_with(step)}, 200)
    with rt.db.write() as db:  # as if it had been stored before pieces kept what they were cut from
        row = db.get_one(MeshVersion, piece["current_version"]["id"])
        row.quality = {key: value for key, value in row.quality.items() if key != "cut_from"}
    browser.delete(f"/meshes/{mesh['id']}")
    wanted = {"name": "Copy", "include_plans": True}
    copy = browser.post(f"/cases/{case}/duplicate", wanted, 201).json()["id"]
    [there] = [
        item["id"] for item in browser.get(f"/cases/{copy}/series").json() if item["sequence"] == "T1C"
    ]
    [other] = browser.get(f"/cases/{copy}/plans").json()
    [twin] = browser.get(f"/cases/{copy}/meshes?plan_id={other['id']}").json()
    assert twin["parent_mesh_id"] is None
    made = browser.post(f"/meshes/{twin['id']}/voxelize", {"series_id": there, "name": "Mask"}, 201).json()
    assert masking.UNSURE in made["limitations"]


# ------------------------------------------------------------------ whose review a report prints


def line_of(text: str) -> str:
    """The review of the tumor in the table of structures."""
    [found] = re.findall(r"Tumor Manual(?:, model edited)? (Approved|Rejected|Unreviewed|Not known)", text)
    return found


@pytest.mark.parametrize("status", ["rejected", "unreviewed", "approved"])
@pytest.mark.parametrize("correction", ["approved", "unreviewed"])
def test_a_report_has_the_review_of_the_surface_in_the_plan(registered, status, correction):
    """The case has a correction of it by now, with a review of its own."""
    browser, case = registered.browser, registered.case
    segmentation, mesh = drawn(registered, registered.reference)
    answer = {"review_status": status, "reviewed_version": segmentation["version"]}
    browser.patch(f"/segmentations/{segmentation['id']}", answer)
    later = browser.mesh_version(mesh, cuboid((-2, -2, -5), (2, 2, -3)), kind="edited")
    if correction == "approved":
        answer = {"review_status": "approved", "reviewed_version_id": later["id"]}
        browser.patch(f"/meshes/{mesh['id']}", answer)
    text = report_of(showing(browser, case, mesh["current_version"]))
    assert line_of(text) == status.capitalize()
    said = "Rejected in review, but still part of the plan: Tumor."
    assert (said in text) == (status == "rejected")
    assert ("Nobody has reviewed 1 structure: Tumor." in text) == (status == "unreviewed")


def test_an_approval_that_a_later_one_has_replaced_is_not_denied(registered):
    """Only the last approval of a correction is stored. The one in the plan had its own."""
    browser, case = registered.browser, registered.case
    _, mesh = drawn(registered, registered.reference)
    plans = []
    for depth in (3, 4):
        version = browser.mesh_version(mesh, cuboid((0, 0, 0), (3, 3, depth)), kind="edited")
        answer = {"review_status": "approved", "reviewed_version_id": version["id"]}
        browser.patch(f"/meshes/{mesh['id']}", answer)
        plans.append(showing(browser, case, version))
    earlier, later = map(report_of, plans)
    assert (line_of(earlier), line_of(later)) == ("Not known", "Approved")
    assert "Nobody has reviewed" not in earlier


# ------------------------------------------------------------ a step that shows nothing any more


@pytest.mark.parametrize("kind", KINDS)
def test_a_value_on_the_last_structure_of_a_step_does_not_outlive_it(planned, kind):
    """The step takes out the only structure it had. That its list is empty says that it shows nothing."""
    tumor = planned.tumor["original_version"]["id"]
    first, second, last = planned.data["stages"]
    [path] = second["trajectories"]
    for stage, count in ((first, 1), (second, 1), (last, 0)):
        stage["objects"] = stage["objects"][:count]
    last["operations"][0]["changes"][0]["after_version_id"] = None
    last["measurements"] = [
        measurement("m3", "Depth", 18.3, "mm", "original", tumor),
        kept_margin("Margin to Falx tumor", 5.1, path, tumor),
    ]
    since = " (out of date: the structure has changed since)"
    text = text_of(planned, kind)
    assert f"Depth{since}" in text and f"Margin to Falx tumor{since}" in text
    assert "what they were taken on has changed since: " in checks_of(text)
    rows = [row for row in rows_of(planned) if row["Step number"] == "3" and row["Kind"] == "Measurement"]
    assert short(rows, "Label", "Still fits") == [f"Depth{since} | No", f"Margin to Falx tumor{since} | No"]
    # A plan from elsewhere that does not say what its steps show is another matter
    item = last["measurements"][0]
    assert [plan_content._since(item, stage, ()) for stage in ({}, {"objects": None})] == [(None, "")] * 2


# --------------------------------------------------------------------- the volume at the start


@pytest.mark.parametrize("kind", KINDS)
@pytest.mark.parametrize("how", ["resized", "cut", "moved"])
def test_the_volume_at_the_start_is_one_number_and_says_whether_it_is_simulated(planned, kind, how):
    """The table of structures had another one under that name: the one as reconstructed.

    Of a tumor that was resized by hand, both volumes are those without that.
    """
    for stage in planned.data["stages"]:
        if how != "cut":
            stage["objects"][0]["transform"] = (
                placed(scale=2) if how == "resized" else placed(shift=(9, 0, 0))
            )
    planned.data["stages"][0]["objects"][0]["version_id"] = {
        "cut": planned.rest,
    }.get(how, planned.tumor["original_version"]["id"])
    planned.data["stages"][2]["objects"][0]["version_id"] = smaller = planned.left(
        cuboid((0, 0, 0), (10, 10, 10)), scale=8 if how == "resized" else 1
    )
    planned.data["stages"][1]["objects"][0]["version_id"] = planned.data["stages"][0]["objects"][0][
        "version_id"
    ]
    planned.data["stages"][2]["operations"][0]["changes"][0]["after_version_id"] = smaller
    text = text_of(planned, kind)
    start, left = {"resized": ("8.00 mL", "0.12 mL"), "cut": ("2.00 mL", "1.00 mL")}.get(
        how, ("8.00 mL", "1.00 mL")
    )
    words = "at the start, simulated" if how == "cut" else "originally"  # moving changes no volume
    assert f"{start} {words}, {left} left" in text and ("originally" in text) == (how != "cut")
    assert ("in its size before it was resized by hand" in text) == (how == "resized")
    shown = text_of(planned, kind, "structures")
    assert "Volume as reconstructed" in shown and "Volume at the start" not in shown
    assert "8.00 mL" in shown and (start in shown) == (how != "cut")
    table = [row for row in rows_of(planned) if row["Label"].startswith("Falx tumor: Volume")]
    first = next(row for row in table if row["Kind"] == "Surface")
    begin = next(row for row in table if row["Label"].startswith("Falx tumor: Volume at the start"))
    if how == "resized":
        assert (begin["Value"], begin["Anatomy"]) == ("8.0", "Original") and "before it was" in begin["Label"]
        assert (first["Value"], first["Anatomy"]) == ("64.0", "Simulated")
    else:
        assert (begin["Value"], begin["Anatomy"]) == (first["Value"], first["Anatomy"])
        assert begin["Anatomy"] == "Simulated"


def test_two_tumors_of_one_name_are_told_apart(planned):
    """What was taken from one of them was told again after every later step."""
    browser = planned.browser
    other = browser.mesh(planned.case, cuboid((30, 0, 0), (40, 10, 10)), name="Falx tumor", structure="tumor")
    half = browser.mesh_version(
        other, cuboid((30, 0, 0), (40, 10, 5)), kind="simulated", plan_id=planned.plan["id"]
    )
    shown = {"mesh_id": other["id"], "visible": True, "transform": IDENTITY}
    planned.data["stages"].append(
        {"id": "s4", "name": "Second tumor", "kind": "resection", "updated_at": "4"}
    )
    planned.data["stages"].append({"id": "s5", "name": "Closing", "kind": "closure", "updated_at": "5"})
    for stage, version in zip(
        planned.data["stages"], [other["original_version"]] * 3 + [half] * 2, strict=True
    ):
        stage["objects"] = [*(stage.get("objects") or planned._placed(planned.rest, planned.opened))]
        stage["objects"].append(shown | {"version_id": version["id"]})
    text_of(planned, "pdf")
    told = short(
        [row for row in rows_of(planned) if row["Label"].endswith("Volume left")], "Step number", "Value"
    )
    assert told == ["3 | 2.0", "3 | 1.0", "4 | 0.5"]  # the other one is as it was in step 3


def test_a_report_does_not_read_every_ancestor_of_a_step_by_itself(planned, rt):
    """What is said about the size of a surface is that of the one it goes back to, many steps before."""

    def asked() -> tuple[int, int]:
        planned.save()
        with statements(rt) as report:
            planned.pages("pdf")
        with statements(rt) as table:
            planned.browser.get(f"/plans/{planned.plan['id']}/measurements.csv")
        return len(report), len(table)

    few = asked()
    before = planned.rest
    for depth in range(12):
        before = planned.browser.mesh_version(
            planned.tumor,
            cuboid((0, 0, 0), (20, 20, 4.9 - depth / 10)),
            kind="simulated",
            plan_id=planned.plan["id"],
            parent_version_id=before,
        )["id"]
    last = planned.data["stages"][2]
    last["objects"][0]["version_id"] = last["operations"][0]["changes"][0]["after_version_id"] = before
    assert asked() == few


# --------------------------------------------------- edits that outlive what they were made on


def test_edits_of_a_deleted_segmentation_stay_with_its_series(scanned):
    """What was found in one series says nothing about another one."""
    browser, case, series = scanned
    origin = make(browser, case, series, "automated")
    other = browser.series(case, "T2", seed=1)["id"]
    for status in ("there", "deleted"):
        [error] = taking(browser, origin, 422, series_id=other)["errors"]
        assert error["field"] == "origin_id" and "another series" in error["message"], status
        if status == "there":
            browser.delete(f"/segmentations/{origin['id']}")
    assert taking(browser, origin)["method"] == "edited"


@pytest.mark.parametrize("method", ["automated", "estimated", "imported"])
def test_edits_of_a_mask_of_which_nothing_was_left_do_not_describe_an_algorithm(scanned, method):
    """They can still rest on an earlier version. So what was said about that one stays, but no number."""
    browser, case, series = scanned
    origin = make(browser, case, series, method)
    limits = origin["limitations"]
    browser.draw(origin, ELSEWHERE)
    browser.delete(f"/segmentations/{origin['id']}")
    kept = taking(browser, origin)
    assert (kept["algorithm"], kept["confidence"]) == (None, None)
    assert kept["limitations"][:-1] == limits and "nothing tells how much" in kept["limitations"][-1]
    assert kept["method"] == ("estimated" if method == "estimated" else "edited")


@pytest.mark.parametrize("method", ["automated", "estimated", "imported"])
def test_a_mask_from_a_surface_says_what_it_began_as(scanned, method):
    """It has no algorithm. That does not mean that somebody has imported it."""
    browser, case, series = scanned
    mesh = built(browser, make(browser, case, series, method))
    body = {"series_id": series, "name": "From the surface"}
    mask = browser.post(f"/meshes/{mesh['id']}/voxelize", body, 201).json()
    assert mask["method"] == method and mask["algorithm"] is None
    drawn = browser.draw(mask, ELSEWHERE).json()
    what = {"automated": "an automatic result", "estimated": "an estimate"}.get(method, "an imported mask")
    words = [f"It began as {what}. Nothing of that is left."]
    assert drawn["limitations"] == words
    copy = browser.post(f"/segmentations/{mask['id']}/duplicate", status=201).json()
    body = {"segmentation_ids": [mask["id"], copy["id"]], "format": "nifti"}
    exported = browser.post(f"/cases/{case}/exports/segmentations", body, 200)
    with zipfile.ZipFile(BytesIO(exported.content)) as file:
        [listed] = json.loads(file.read("manifest.json"))["series"]
    assert [item["limitations"] for item in [*listed["segmentations"], copy]] == [words] * 3
    # And so does a mask from the surface of this one
    again = built(browser, drawn)
    body = {"series_id": series, "name": "Once more"}
    assert words[0] in browser.post(f"/meshes/{again['id']}/voxelize", body, 201).json()["limitations"]


def test_an_origin_that_is_deleted_meanwhile_is_not_called_a_damaged_file(scanned, monkeypatch):
    browser, case, series = scanned
    origin = make(browser, case, series, "automated")
    browser.draw(origin, CHANGED)
    copied = segmentations._copied

    def late(*given: Any) -> Any:
        monkeypatch.setattr(segmentations, "_copied", copied)
        browser.delete(f"/segmentations/{origin['id']}")
        return copied(*given)

    monkeypatch.setattr(segmentations, "_copied", late)
    kept = taking(browser, origin)
    assert said(kept) == said(taking(browser, origin))  # which was asked for after the deletion
    assert kept["method"] == "edited" and kept["algorithm"] and kept["edited_fraction"] is None
    assert len(browser.get(f"/cases/{case}/segmentations").json()) == 2


# ------------------------------------------------------- what somebody has reserved or approved


def test_an_approval_says_nothing_about_another_structure(registered):
    """Somebody has looked at the voxels of a tumor. The model is called an artery now, or the mask is."""
    browser, case = registered.browser, registered.case
    segmentation, mesh = drawn(registered, registered.reference)

    def approve(what: str, status: str = "approved") -> None:
        now = browser.get(f"/segmentations/{segmentation['id']}").json()
        seen = {"reviewed_version": now["version"], "structure": what}
        browser.patch(f"/segmentations/{segmentation['id']}", {"review_status": status} | seen)

    def status() -> str:
        return browser.get(f"/meshes/{mesh['id']}").json()["review_status"]

    plan = showing(browser, case, mesh["current_version"])
    approve("tumor")
    assert status() == "approved" and "Nobody has reviewed" not in report_of(plan)
    browser.patch(f"/meshes/{mesh['id']}", {"structure": "arteries"})
    assert status() == "unreviewed" and "Nobody has reviewed 1 structure: Tumor." in report_of(plan)
    answer = {"review_status": "approved", "reviewed_version_id": mesh["current_version"]["id"]}
    refusal = browser.patch(f"/meshes/{mesh['id']}", answer, 422).json()["detail"]
    assert refusal.endswith("Review the segmentation instead. First give both the same structure.")
    approve("arteries")
    assert status() == "approved"
    approve("edema")
    assert status() == "unreviewed"
    approve("edema", "rejected")  # which tells something about the voxels all the same
    assert status() == "rejected"


def test_what_the_owner_has_reserved_keeps_its_mask(registered, bob):
    """Without it, the surface would have no review any more, and nobody could build it again."""
    browser, case = registered.browser, registered.case
    browser.share(case, bob, "edit")
    segmentation, mesh = drawn(registered, registered.reference)
    answer = {"review_status": "approved", "reviewed_version": segmentation["version"]}
    browser.patch(f"/segmentations/{segmentation['id']}", answer)
    browser.patch(f"/meshes/{mesh['id']}", {"owner_only": True})
    jobs = len(browser.get(f"/cases/{case}/jobs").json())
    for refused in (
        bob.delete(f"/segmentations/{segmentation['id']}", 403),
        bob.post(f"/segmentations/{segmentation['id']}/mesh", {}, 403),
    ):
        assert refused.json()["code"] == "owner_only"
    assert browser.get(f"/meshes/{mesh['id']}").json()["review_status"] == "approved"
    assert len(browser.get(f"/cases/{case}/jobs").json()) == jobs
    # Nobody else is in the way of the owner, nor of anybody once it is given free
    browser.job(browser.post(f"/segmentations/{segmentation['id']}/mesh", {}, 202).json())
    browser.patch(f"/meshes/{mesh['id']}", {"owner_only": False})
    bob.delete(f"/segmentations/{segmentation['id']}")


# --------------------------------------------------------------------- another reference series


@pytest.mark.parametrize("what", ["model", "tract", "plan"])
def test_the_advice_of_a_refused_reference_leads_to_it(registered, what):
    browser, case = registered.browser, registered.case
    wanted = {"reference_series_id": registered.moved}
    if what == "plan":
        path = {"name": "Entry", "points": [[0, 0, 0], [10, 0, 0]]}
        browser.plan(case, plan_with({"id": "a", "trajectories": [path]}))
    else:
        name, data = ("m.npmg", encode_npmg(cuboid())) if what == "model" else ("t.npz", tract_file())
        browser.upload(case, {name: data}, reference_series_id=registered.reference)
    detail = browser.patch(f"/cases/{case}", wanted, 409).json()["detail"]
    copy = {"name": "Copy", "include_plans": False}
    there = browser.post(f"/cases/{case}/duplicate", copy, 201).json()["id"]
    if what == "plan":
        assert detail.endswith("Duplicate the case without plans, or delete them first.")
    else:
        assert detail.endswith("Delete them first, or duplicate the case and delete them in the copy.")
        for kind in ("meshes", "tractograms"):
            for item in browser.get(f"/cases/{there}/{kind}").json():
                browser.delete(f"/{kind}/{item['id']}")
    [moved] = [item for item in browser.get(f"/cases/{there}/series").json() if item["sequence"] == "T2"]
    browser.patch(f"/cases/{there}", {"reference_series_id": moved["id"]})


def test_a_plan_from_before_another_reference_is_not_stored(registered, bob):
    """Bob has it open while the owner deletes it and chooses another reference series. Then he keeps it."""
    browser, case = registered.browser, registered.case
    browser.share(case, bob, "edit")
    path = {"id": "p", "name": "Path", "points": [[0, 0, 0], [10, 0, 0]], "visible": True}
    data = plan_with({"id": "s1", "name": "Step", "kind": "initial", "trajectories": [path]})
    kept = {"name": "Kept", "data": data, "reference_series_id": registered.reference}
    plan = bob.post(f"/cases/{case}/plans", kept, 201).json()
    browser.delete(f"/plans/{plan['id']}?revision={plan['revision']}")
    browser.patch(f"/cases/{case}", {"reference_series_id": registered.moved})
    refused = bob.post(f"/cases/{case}/plans", kept, 409).json()
    assert refused["code"] == "reference_changed"
    assert browser.get(f"/cases/{case}/plans").json() == []
    # What it says to do helps: the earlier one again, or a plan that begins with the images as they lie now
    browser.patch(f"/cases/{case}", {"reference_series_id": registered.reference})
    bob.post(f"/cases/{case}/plans", kept, 201)
