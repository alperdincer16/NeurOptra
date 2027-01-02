"""What reports and files say about edits, reviews and earlier states of the surfaces in them.

Each of these was left out or said wrongly: how much of an estimate a person has redrawn, whose review a
surface has, why a model no longer fits, and that it does when nothing has changed.
"""

from __future__ import annotations

import csv
import io
import json
import zipfile
from copy import deepcopy
from typing import Any

import pytest
import trimesh
from fake_imaging import box, cuboid
from sqlalchemy import update
from test_followup_exports import (
    ANOTHER,
    OTHER_VOXELS,
    at,
    built,
    copied,
    current,
    entries_of,
    kept_margin,
    planned,
    registered,
    report_of,
    segmented,
    showing,
    written,
)
from test_reports import IDENTITY, KINDS, Planned, measurement
from test_review_exports_reports import Registered, export, file_name_of, logged, stl_header
from test_review_geo_backend import review

from neuroptra.models import SegmentationVersion
from neuroptra.services.wording import METHOD

__all__ = ["planned", "registered"]  # fixtures

MORE = box(stop=(7, 6, 5))  # box() and 44 voxels more, 55% of all


def rebuilt(browser: Any, segmentation: dict[str, Any], smoothing: str) -> dict[str, Any]:
    """The model of a segmentation, built again in another way."""
    body = {"smoothing": smoothing}
    job = browser.job(browser.post(f"/segmentations/{segmentation['id']}/mesh", body, 202).json())
    return browser.get(f"/meshes/{job['result']['mesh_id']}").json()


def approve(browser: Any, segmentation: dict[str, Any], status: str = "approved") -> None:
    browser.patch(f"/segmentations/{segmentation['id']}", {"review_status": status})


def put_back(browser: Any, mesh: dict[str, Any], version: dict[str, Any]) -> None:
    browser.post(f"/meshes/{mesh['id']}/restore", {"version_id": version["id"]}, 200)


# ------------------------------------------------------------- how much of its mask a person has changed

FOUND = ["automated", "estimated", "imported"]


@pytest.mark.parametrize("kind", KINDS)
@pytest.mark.parametrize("method", FOUND)
def test_a_report_says_how_much_of_a_mask_a_person_has_changed(registered: Registered, kind, method):
    """An approved estimate of which a person has redrawn half is more than an estimate, and still is one."""
    browser, case = registered.browser, registered.case
    segmentation, first = segmented(browser, case, registered.reference, method)
    edited = browser.draw(segmentation, MORE).json()
    assert edited["edited_fraction"] == pytest.approx(44 / 80)
    now = built(browser, segmentation)
    assert now["source_edited_fraction"] == edited["edited_fraction"]
    approve(browser, segmentation)
    words = f"Tumor {METHOD[method]}, then edited (55% of the voxels)"
    # The surface was built from the voxels again. No person has changed it
    assert f"{words} Approved" in report_of(showing(browser, case, now["current_version"]), kind)
    assert "then edited" not in report_of(showing(browser, case, first["current_version"]), kind)

    parent = now["current_version"]["id"]
    corrected = browser.mesh_version(now, cuboid((0, 0, 0), (3, 3, 3)), parent_version_id=parent)
    assert f"{words}, model edited" in report_of(showing(browser, case, corrected), kind)


def test_a_share_is_never_rounded_to_nothing_or_to_all(registered, rt):
    browser, case = registered.browser, registered.case
    _, mesh = segmented(browser, case, registered.reference, "estimated")
    for share, words in ((0.004, "less than 1%"), (0.014, "1%"), (0.9951, "more than 99%")):
        with rt.db.write() as db:
            db.execute(update(SegmentationVersion).values(edited_fraction=share))
        text = report_of(showing(browser, case, mesh["current_version"]))
        assert f"Tumor Estimated, then edited ({words} of the voxels)" in text


@pytest.mark.parametrize("method", FOUND)
def test_a_file_says_that_a_person_has_edited_its_mask(registered, method):
    """Also the first surface of a mask that was edited before, which is an "original"."""
    browser, case = registered.browser, registered.case
    segmentation, mesh = segmented(browser, case, registered.reference, method)
    browser.delete(f"/meshes/{mesh['id']}")
    share = browser.draw(segmentation, MORE).json()["edited_fraction"]
    original = built(browser, segmentation)
    assert original["current_version"]["kind"] == "original"
    again = rebuilt(browser, segmentation, "none")["current_version"]
    plan = browser.plan(case)["id"]
    opened = browser.mesh_version(
        original, cuboid((0, 0, 0), (3, 3, 2)), kind="simulated", plan_id=plan, parent_version_id=again["id"]
    )
    word, source = ("_estimated", "estimated") if method == "estimated" else ("", "edited")
    for version, name, kind in (
        (original["original_version"], f"C-1 Tumor{word}_edited", "original"),
        (again, f"C-1 Tumor{word}_edited_v2", "edited"),
        (opened, f"C-1 Tumor{word}_edited_simulated_v3", "simulated"),
    ):
        item = {"mesh_version_id": version["id"]}
        alone = export(browser, case, item, format="ply")
        assert file_name_of(alone) == f"{name}.ply"
        header = alone.content[:400]
        assert f"comment KIND={kind}; SOURCE={source}".encode() in header and b"; EDITED=yes\n" in header
        assert b"+edited" not in header  # which would stand for another surface
        stl = export(browser, case, item)
        assert file_name_of(stl) == f"{name}.stl"
        assert f"; KIND={kind}; SOURCE={source}" in stl_header(stl.content)
        [entry] = entries_of(browser, case, version)
        assert entry["source_edited_fraction"] == share
        assert entry["source_method"] == ("estimated" if method == "estimated" else "edited")


def test_nothing_is_said_about_edits_where_nobody_has_made_any(registered):
    browser, case = registered.browser, registered.case
    segmentation, mesh = segmented(browser, case, registered.reference, "estimated")
    drawn = built(browser, registered.mask(registered.reference, "Clot"))  # by hand, from nothing
    entries = entries_of(browser, case, mesh["current_version"], drawn["current_version"])
    assert [entry["source_edited_fraction"] for entry in entries] == [None, None]
    assert [entry["files"] for entry in entries] == [["Tumor_estimated.stl"], ["Clot.stl"]]
    # Nothing of the estimate is left: this is what somebody has drawn
    browser.draw(segmentation, OTHER_VOXELS)
    now = built(browser, segmentation)["current_version"]
    [entry] = entries_of(browser, case, now)
    assert (entry["source_method"], entry["source_edited_fraction"]) == ("edited", 1.0)
    assert "Tumor Edited Unreviewed" in report_of(showing(browser, case, now))


# ------------------------------------------------------------------- what an earlier surface was built from


@pytest.mark.parametrize("kind", KINDS)
def test_a_surface_from_the_same_voxels_keeps_its_review(registered, kind):
    """Built twice from one mask, in two ways: both show what was approved, whichever the case shows."""
    browser, case = registered.browser, registered.case
    segmentation, mesh = segmented(browser, case, registered.reference, "estimated")
    approve(browser, segmentation)
    first, second = mesh["current_version"], rebuilt(browser, segmentation, "none")["current_version"]
    assert first["id"] != second["id"]
    for version in (first, second):
        text = report_of(showing(browser, case, version), kind)
        assert "Tumor Estimated Approved" in text and "Nothing says" not in text
    for shown in (second, first):
        put_back(browser, mesh, shown)
        for entry in entries_of(browser, case, first, second):
            assert (entry["source_method"], entry["outdated"]) == ("estimated", False)
            assert "coordinates" not in entry
    # A copy of the case comes without the jobs that built them
    copy, versions = copied(browser, case, "Tumor")
    assert [entry["outdated"] for entry in entries_of(browser, copy, *versions)] == [False, False]
    # And what was built stays known without the segmentation
    browser.delete(f"/segmentations/{segmentation['id']}")
    for where in (case, copied(browser, case, "Tumor")[0]):
        [found] = [item for item in browser.get(f"/cases/{where}/meshes").json() if item["name"] == "Tumor"]
        versions = browser.get(f"/meshes/{found['id']}/versions").json()
        methods = [entry["source_method"] for entry in entries_of(browser, where, *versions)]
        assert methods == ["estimated", "estimated"]


@pytest.mark.parametrize("kind", KINDS)
def test_a_report_does_not_say_that_nobody_has_reviewed_what_was_replaced(registered, kind):
    """A changed mask loses its review. Nothing tells any more that an earlier state of it had one."""
    browser, case = registered.browser, registered.case
    for status in ("approved", "rejected"):
        segmentation = registered.mask(registered.reference, status.title())
        name, earlier = status.title(), built(browser, segmentation)["current_version"]
        approve(browser, segmentation, status)
        plan = showing(browser, case, earlier)
        assert f"{name} Peritumoral edema Manual {status.title()}" in report_of(plan, kind)
        browser.draw(browser.get(f"/segmentations/{segmentation['id']}").json(), MORE)
        for again in (False, True):  # the model is as it was, and then built again from what was approved
            if again:
                approve(browser, segmentation)
                built(browser, segmentation)
            text = report_of(plan, kind)
            assert f"{name} Peritumoral edema Manual Not known" in text and "Nobody has reviewed" not in text
            assert f"Nothing says whether the reconstruction in the plan was reviewed: {name}." in text
            assert f"The segmentation was changed after the model was built: {name}." in text


@pytest.mark.parametrize("kind", KINDS)
def test_the_review_is_that_of_the_surface_in_the_plan(registered, kind):
    """A correction by hand that nobody has approved, in a plan. The case went back to what was approved."""
    browser, case = registered.browser, registered.case
    segmentation = registered.mask(registered.reference)
    mesh = built(browser, segmentation)
    approve(browser, segmentation)
    corrected = browser.mesh_version(mesh, cuboid((0, 0, 0), (3, 3, 3)))
    plans = [showing(browser, case, version) for version in (mesh["current_version"], corrected)]
    for shown in (corrected, mesh["current_version"]):
        put_back(browser, mesh, shown)
        original, edited = (report_of(plan, kind) for plan in plans)
        assert "Edema Peritumoral edema Manual Approved" in original and "Nobody has reviewed" not in original
        assert "Edema Peritumoral edema Manual, model edited Unreviewed" in edited
        assert "Nobody has reviewed 1 structure: Edema." in edited
        assert (ANOTHER in original) != (ANOTHER in edited)


@pytest.mark.parametrize("kind", KINDS)
def test_a_report_says_whether_the_mask_was_changed_or_its_series_moved(registered, kind):
    """A model stays where it was built. It is at the wrong place then, whatever its mask shows."""
    browser, case = registered.browser, registered.case
    segmentation = registered.mask(registered.moved, "Edema")
    plan = showing(browser, case, built(browser, segmentation)["current_version"])
    changed = "The segmentation was changed after the model was built"
    moved = "The series was moved after the model was built, so the model lies at the earlier place"
    text = report_of(plan, kind)
    assert changed not in text and moved not in text

    [registration] = browser.get(f"/cases/{case}/registrations").json()
    review(browser, registration, "rejected")
    text = report_of(plan, kind)
    assert f"{moved}: Edema." in text and changed not in text
    browser.draw(browser.get(f"/segmentations/{segmentation['id']}").json(), MORE)
    text = report_of(plan, kind)
    assert f"{moved}: Edema." in text and f"{changed}: Edema." in text
    review(browser, registration, "accepted")
    text = report_of(plan, kind)
    assert f"{changed}: Edema." in text and moved not in text


# ------------------------------------------------------------------------------ the header of an STL file


def test_an_stl_header_says_what_keeps_a_file_from_fitting_before_any_number(registered):
    """Its 80 bytes have room for one more word after two kinds. The number of a state is none."""
    browser, case = registered.browser, registered.case
    segmentation = registered.mask(registered.reference, "Tumor")
    mesh = built(browser, segmentation)
    edited = browser.mesh_version(mesh, cuboid((0, 0, 0), (3, 3, 3)))
    both = [current(mesh), {"mesh_version_id": edited["id"]}]

    def header(*items: dict[str, Any]) -> str:
        return stl_header(export(browser, case, *items, combined=True).content)

    assert header(*both).endswith("; UNIT=mm; KIND=original+edited")
    browser.draw(segmentation, MORE)
    assert header(*both).endswith("; UNIT=mm; KIND=original+edited; OUTDATED=yes")
    moved = both[0] | {"transform": [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 9, 0, 0, 1]}
    assert "STATE" not in header(moved) and "STATE" not in header(*both, moved)
    ply = export(browser, case, *both, combined=True, format="ply").content[:400]
    assert b"; STATE=" in ply and b"; OUTDATED=yes" in ply


# -------------------------------------------------------------------- the margins that were kept of a path

UNKEPT = "No margin to a critical structure was kept"
OUTDATED = "No up-to-date margin to a critical structure was kept"


def below_the_paths(planned: Planned, kind: str) -> str:
    """The table of trajectories, without the lines between its cells."""
    planned.save()
    text = written(planned, kind, "trajectories").replace(" | ", " ")
    return text[text.index("Corridor or implant") :]


@pytest.mark.parametrize("kind", KINDS)
def test_a_report_says_below_a_path_what_it_cuts_or_crosses(planned, kind):
    """The line with its length, angles and corridor looks the same whether an artery lies in it or not."""
    step, following = planned.data["stages"][1:]
    [way], tumor = step["trajectories"], planned.tumor["original_version"]["id"]
    assert UNKEPT in below_the_paths(planned, kind)

    wide, cut = "Margin of the path to Skull", "Corridor of the path cuts into Falx tumor"
    crossing = "The path crosses Corticospinal tract (estimated structure)"
    step["measurements"] += [kept_margin(wide, 4.2, way, planned.opened), kept_margin(cut, -2.34, way, tumor)]
    following["measurements"] += [kept_margin(crossing, 0, way)]
    text = below_the_paths(planned, kind)
    # Under the path, each with the step that kept it. The step after carries the first two over
    for line in (f"{wide}: 4.2 mm, step 2", f"{cut}: -2.3 mm, step 2", f"{crossing}: 0.0 mm, step 3"):
        assert text.count(line) == 1 and text.index("To the tumor center") < text.index(line)
    assert UNKEPT not in text
    # They are the same figures as in the table of measurements, which a report can be without
    both = written(planned, kind, "trajectories", "measurements").replace(" | ", " ")
    assert f"{cut} 2 Bone work Model: Falx tumor -2.3 mm" in both

    # A name that a person gave it does not hide what it is
    named = kept_margin("Clearance", -2.34, way, tumor) | {"kept_label": cut}
    step["measurements"][-1:] = [named]
    assert f"Clearance ({cut}): -2.3 mm, step 2" in below_the_paths(planned, kind)
    step["measurements"][-1:] = [named | {"value": 3.0, "kept_label": "Margin of the path to Falx tumor"}]
    assert "Clearance: 3.0 mm, step 2" in below_the_paths(planned, kind)


@pytest.mark.parametrize("kind", KINDS)
def test_a_path_whose_margin_is_out_of_date_says_so(planned, kind):
    """The table of measurements has that margin. To say that none was kept would contradict it."""
    step, following = planned.data["stages"][1:]
    [way], tumor = step["trajectories"], planned.tumor["original_version"]["id"]
    step["measurements"].append(kept_margin("Margin of the path to Falx tumor", 4.2, way, tumor))
    assert UNKEPT not in below_the_paths(planned, kind)
    way["points"][1] = [10, 14, 10]
    following["trajectories"] = deepcopy([way])
    text = below_the_paths(planned, kind)
    assert OUTDATED in text and UNKEPT not in text and "4.2 mm" not in text
    # Of a structure that is not critical, no margin to a critical one was kept
    step["measurements"][-1] |= {"mesh_version_ids": [planned.opened], "structure_id": planned.skull["id"]}
    text = below_the_paths(planned, kind)
    assert UNKEPT in text and OUTDATED not in text
    # The critical structure is not the one in this step any more. Its margin says which one that was
    step["measurements"][-1] |= {"mesh_version_ids": [planned.rest], "structure_id": planned.tumor["id"]}
    assert OUTDATED in below_the_paths(planned, kind)


@pytest.mark.parametrize("kind", KINDS)
def test_many_margins_stay_with_their_path(planned, kind):
    """More than a page or a slide can hold. Each of them is there once."""
    step = planned.data["stages"][1]
    [way], tumor = step["trajectories"], planned.tumor["original_version"]["id"]
    names = [f"Margin of the path to structure {number:02d} of the base of the skull" for number in range(70)]
    step["measurements"] += [
        kept_margin(name, 1.5, way, tumor) | {"id": name, "structure_id": name} for name in names
    ]
    text = below_the_paths(planned, kind)
    assert all(text.count(f"{name}: 1.5 mm, step 2") == 1 for name in names)


# ----------------------------------------------------------------- values that no longer fit what is shown


def table(planned: Planned) -> list[dict[str, str]]:
    planned.save()
    content = planned.browser.get(f"/plans/{planned.plan['id']}/measurements.csv").content
    return list(csv.DictReader(io.StringIO(content.decode("utf-8-sig"))))


@pytest.mark.parametrize("kind", KINDS)
def test_a_value_on_a_shape_that_the_step_no_longer_shows_says_so(planned, kind):
    """The tumor was replaced, moved or taken out after somebody has measured it."""
    first = planned.data["stages"][0]
    tumor, diameter = first["objects"][0], "Largest diameter"
    [size] = first["measurements"]
    for stage in planned.data["stages"][1:]:  # where the tumor is another one, and the value of no interest
        stage["measurements"] = []
    image = measurement("m9", "Width of the ventricle", 8.0, "mm", "original")
    first["measurements"] = [size | {"mesh_transforms": [IDENTITY]}, image]
    changed, moved = (f"(out of date: the structure has {how} since)" for how in ("changed", "been moved"))

    def told() -> tuple[str, str, str]:
        rows = {row["Label"]: row["Still fits"] for row in table(planned) if row["Kind"] == "Measurement"}
        text = written(planned, kind, "measurements").replace(" | ", " ")
        assert rows.pop("Width of the ventricle") == ""  # what was measured on images stays as it is
        [(label, fits)] = rows.items()
        listed = f"because what they were taken on has changed since: {diameter}." in text
        assert listed is (fits == "No") and f"{label} 1 Anatomy" in text
        return label, fits, label.removeprefix(diameter).strip()

    assert told() == (diameter, "Yes", "")
    tumor["transform"] = at(0, 0, 4)
    assert told()[1:] == ("No", moved)
    tumor["transform"] = IDENTITY
    other = planned.browser.mesh_version(planned.tumor, cuboid((0, 0, 0), (20, 20, 39)), kind="edited")
    tumor["version_id"] = other["id"]
    assert told()[1:] == ("No", changed)
    first["objects"].remove(tumor)
    assert told()[1:] == ("No", changed)


@pytest.mark.parametrize("kind", ["distance", "angle", "path", "surface_area", "volume", "derived"])
def test_every_kind_of_value_on_the_model_is_judged_alike(planned, kind):
    """The workstation marks them all (tools/measured.ts)."""
    step = planned.data["stages"][1]
    skull, edge = step["objects"][1], step["measurements"][1]
    edge |= {"type": kind, "mesh_transforms": [IDENTITY]}

    def fits() -> str:
        [row] = [row for row in table(planned) if row["Label"].startswith("Edge to the midline")]
        return row["Still fits"]

    assert fits() == "Yes"
    skull["transform"] = at(0, 0, 4)
    assert fits() == "No"
    # One from before the place of its surfaces was stored can have been measured after the move
    del edge["mesh_transforms"]
    assert fits() == "Not known"
    words = "may be out of date, because a structure was moved: Edge to the midline."
    assert words in written(planned, "pdf", "summary")
    skull |= {"transform": IDENTITY, "version_id": planned.skull["original_version"]["id"]}
    assert fits() == "No"


def test_an_area_straight_across_an_outline_is_not_called_a_surface_area(planned):
    """The workstation gives it where the surface inside an outline has an opening (tools/basic.ts)."""
    edge = planned.data["stages"][1]["measurements"][1]
    edge |= {"type": "image_area", "unit": "cm²", "mesh_transforms": [IDENTITY]}
    for label, told in (("Area straight across", "Area straight across"), ("", "Area")):
        edge["label"] = label
        [row] = [row for row in table(planned) if row["Unit"] == "cm²" and row["Kind"] == "Measurement"]
        assert (row["Label"], row["Type"]) == (told, "Area")
        text = written(planned, "pdf", "measurements")
        assert told in text and "Surface area" not in text and "Image area" not in text


def test_an_exposure_is_judged_by_what_can_be_in_the_way_as_well(planned):
    """A bone that was put back covers the tumor again, which itself is as it was."""
    step = planned.data["stages"][1]
    tumor, skull = step["objects"]
    way = {"mesh_version_ids": [skull["version_id"]], "mesh_transforms": [IDENTITY]}
    step["measurements"] = [
        measurement("m5", "Exposed", 40.0, "%", "simulated", tumor["version_id"])
        | {"type": "derived", "mesh_transforms": [IDENTITY], "in_the_way": way}
    ]
    [row] = [row for row in table(planned) if row["Label"].startswith("Exposed")]
    assert (row["Label"], row["Still fits"]) == ("Exposed", "Yes")
    for change, words in (
        ({"version_id": planned.skull["original_version"]["id"]}, "has changed"),
        ({"version_id": skull["version_id"], "transform": at(0, 0, 4)}, "has been moved"),
    ):
        skull |= change
        [row] = [row for row in table(planned) if row["Label"].startswith("Exposed")]
        assert row["Still fits"] == "No"
        assert row["Label"] == f"Exposed (out of date: a structure that can be in the way {words} since)"


def test_the_table_of_measurements_names_the_path_of_a_margin(planned):
    step = planned.data["stages"][1]
    [way], tumor = step["trajectories"], planned.tumor["original_version"]["id"]
    step["measurements"].append(kept_margin("Margin to Falx tumor", 4.2, way, tumor))
    rows = {row["Label"]: row for row in table(planned)}
    assert rows["Margin to Falx tumor"]["Path"] == "To the tumor center"
    assert rows["Edge to the midline"]["Path"] == rows["Open the skull: Opening length"]["Path"] == ""
    assert rows["Open the skull: Opening length"]["Still fits"] == ""  # what an operation has found
    # Readers of the table that count its columns go on working
    first = planned.browser.get(f"/plans/{planned.plan['id']}/measurements.csv").text.splitlines()[0]
    assert "Time (UTC),Still fits,Path" in first


# ------------------------------------------------------------------- what a file says about how it looks


def materials_of(glb: bytes) -> list[tuple[float, str | None]]:
    """The opacity of each surface, and how a viewer is told to mix it with what lies behind."""
    document = json.loads(glb[20 : 20 + int.from_bytes(glb[12:16], "little")])
    return [
        (material["pbrMetallicRoughness"]["baseColorFactor"][3], material.get("alphaMode"))
        for material in document["materials"]
    ]


def test_a_scene_keeps_the_opacity_that_a_step_shows(alice):
    """The dialog promises it. Every surface was opaque, so the skull hid what lies inside."""
    case = alice.case()
    skull, tumor = (alice.mesh(case, name=name)["current_version"]["id"] for name in ("Skull", "Tumor"))
    items = [{"mesh_version_id": skull, "color": "#ff0000", "opacity": 0.4}, {"mesh_version_id": tumor}]
    content = export(alice, case, *items, format="glb", combined=True).content
    assert materials_of(content) == [(0.4, "BLEND"), (1.0, None)]
    scene = trimesh.load(io.BytesIO(content), file_type="glb")
    colors = [part.visual.material.baseColorFactor.tolist() for part in scene.geometry.values()]
    assert colors[0] == [255, 0, 0, 102] and colors[1][3] == 255
    packed = zipfile.ZipFile(io.BytesIO(export(alice, case, *items, format="obj", combined=True).content))
    [lines] = [packed.read(name).decode().splitlines() for name in packed.namelist() if name.endswith(".mtl")]
    assert [line for line in lines if line.startswith("d ")] == ["d 0.4", "d 1"]
    export(alice, case, items[0] | {"opacity": 1.5}, status=422)


def test_the_parts_of_a_joined_surface_keep_their_colors(alice):
    """All of them had the color of the first one."""
    case = alice.case()
    items = [
        {"mesh_version_id": alice.mesh(case, cuboid(at, end))["current_version"]["id"], "color": color}
        for at, end, color in (((0, 0, 0), (1, 1, 1), "#ff0000"), ((5, 0, 0), (6, 1, 1), "#0000ff"))
    ]
    items[1]["opacity"] = 0.5  # which this format has no place for
    content = export(alice, case, *items, format="ply", combined=True).content
    surface = trimesh.load(io.BytesIO(content), file_type="ply", process=False)
    first = surface.vertices[:, 0] < 3
    assert {tuple(color) for color in surface.visual.vertex_colors[first, :3].tolist()} == {(255, 0, 0)}
    assert {tuple(color) for color in surface.visual.vertex_colors[~first, :3].tolist()} == {(0, 0, 255)}


@pytest.mark.parametrize("kind", KINDS)
def test_a_report_says_how_a_retraction_moves_tissue(planned: Planned, kind):
    """It said that tissue does not deform when it is retracted, which the tool does."""
    text = " ".join(planned.pages(kind, sections=["summary"]))
    assert "pushed aside, by geometric rules" in text and "does not deform" not in text


def test_the_record_of_a_picture_with_two_steps_names_both(alice):
    """It named the step that was open alone, although the picture shows another one beside it."""
    case = alice.case()
    sent = {
        "content": "panes",
        "width": 1920,
        "height": 1080,
        "plan_id": "a" * 32,
        "stage_id": "b" * 32,
        "step": 3,
        "compared_plan_id": "c" * 32,
        "compared_stage_id": "d" * 32,
        "compared_step": 1,
    }
    assert logged(alice, case, "screenshot", sent) == sent
    names = {"compared_plan_id": "Erika Mustermann", "compared_stage_id": "x/y", "compared_step": -1}
    dropped = {name: value for name, value in sent.items() if name not in names}
    assert logged(alice, case, "screenshot", sent | names) == dropped
