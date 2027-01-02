"""What the report says about simulated surgery, in the words of the workstation."""

from __future__ import annotations

import io
import json
import re
import zipfile
from typing import Any

import pytest
from fake_imaging import cuboid
from support import plan_with
from test_report_contents import rows_of
from test_reports import IDENTITY, KINDS, Planned, measurement, operation

from neuroptra.reports import limitations
from neuroptra.services import plan_content


def settings(type_: str, label: str, **params: Any) -> dict[str, str]:
    done = operation(type_, label, params, [], [])
    stage = {"id": "s1", "name": "Step", "kind": "custom", "updated_at": "1", "operations": [done]}
    [step] = plan_content.read(plan_with(stage)).steps
    return dict(step.operations[0].parameters)


INCISION = {"layers": ["m1"], "closed": False, "closing": None, "widthMm": 1.5, "angleDeg": 110, "bendMm": 14}


def test_an_incision_says_how_far_it_is_held_open():
    held = settings("incision", "Incision", **INCISION, flap=False, spreadMm=30)
    assert held == {"Width of the cut": "1.5 mm", "Held open by": "30 mm"}
    # Not when it is only as wide as the blade, in a plan from before there was this setting, or for a flap
    closed = {"Width of the cut": "1.5 mm"}
    assert settings("incision", "Incision", **INCISION, flap=False, spreadMm=0) == closed
    assert settings("incision", "Incision", **INCISION, flap=False) == closed
    assert "Held open by" not in settings("incision", "Reflect flap", **INCISION, flap=True, spreadMm=30)
    # That the line was cut by the operation before is for the workstation.
    assert "Cut before" not in settings("incision", "Reflect flap", **INCISION, flap=True, cutBefore=True)


def test_a_cut_of_the_muscle_is_named_and_lists_no_points():
    params = {**INCISION, "line": [[83, -15, 5], [83, 15, 5]], "normals": [[1, 0, 0], [1, 0, 0]]}
    cut = settings("muscle_incision", "Muscle incision", **params, flap=False, spreadMm=20)
    assert cut == {"Width of the cut": "1.5 mm", "Held open by": "20 mm"}
    # Without a name of its own it has that of its kind.
    done = operation("muscle_incision", "", params, [], [])
    stage = {"id": "s1", "name": "Step", "kind": "muscle_dissection", "updated_at": "1", "operations": [done]}
    [step] = plan_content.read(plan_with(stage)).steps
    assert step.operations[0].label == "Muscle incision"
    # The lines that a flap of the muscle keeps to are for the workstation.
    cuts = [{"line": params["line"], "widthMm": 1.5}]
    flap = settings(
        "muscle",
        "Submuscular dissection",
        technique="submuscular",
        angleDeg=80,
        bendMm=12,
        layerMm=3,
        cuts=cuts,
    )
    assert flap == {"Turned back by": "80°", "Bend radius at the base": "12 mm"}


def test_the_report_does_not_deny_what_the_simulation_moves():
    told = dict(limitations.listed(coarsest_mm=None, registered=False, implants=False))["Simulation"]
    # Flaps, retracted brain and a wound that is held open do change their shape.
    assert "does not deform" not in told
    assert "retracted brain and the edges of an open wound are pushed aside, by geometric rules" in told
    # Nor is anything that moves with them passed over.
    assert "nothing else moves" not in told
    assert "functional areas in the retracted brain move with it if they are shown and not locked." in told


@pytest.mark.parametrize("kind", KINDS)
def test_the_volume_of_a_flap_is_that_before_folding(alice, rt, kind):
    planned = Planned(alice, rt)
    of_plan = {"plan_id": planned.plan["id"]}
    of_scalp = {"name": "Skin flap", "structure": "scalp", "origin": "simulation"}
    flap = alice.mesh(planned.case, cuboid((0, 0, 0), (30, 30, 5)), **of_scalp, **of_plan)
    folded = alice.mesh_version(flap, cuboid((0, 0, 0), (30, 30, 7)), kind="simulated", **of_plan)["id"]
    fold = {"rest_version_id": flap["original_version"]["id"], "angle_deg": 110, "bend_radius_mm": 14}
    placed = {"mesh_id": flap["id"], "version_id": folded, "visible": True, "transform": IDENTITY}
    for stage in planned.data["stages"][1:]:
        stage["objects"] = [*stage["objects"], placed | {"flap": fold}]
    planned.save()
    text = " ".join(planned.pages(kind))
    assert re.search(r"Skin flap.*?4\.50 mL before folding", text)
    assert "6.30 mL" not in text
    assert text.count("before folding") == 1  # and of nothing else
    assert volumes_of_the_flap(planned) == {("Skin flap: Volume (before folding)", "4.5")}
    # 2 x 30 x 30 and 4 x 30 x 5 mm², not the 26.4 cm² of the folded one
    assert sizes_of_the_flap(planned, "Surface area") == {("Skin flap: Surface area (before folding)", "24")}

    # Once an operation has changed the folded shape, only the volume with the fold is known.
    trimmed = alice.mesh_version(flap, cuboid((0, 0, 0), (30, 20, 7)), kind="simulated", **of_plan)["id"]
    change = {"mesh_id": flap["id"], "before_version_id": folded, "after_version_id": trimmed}
    planned.data["stages"][1]["operations"] += [operation("divide", "Divide the flap", {}, [], [change])]
    for stage in planned.data["stages"][1:]:
        stage["objects"][-1]["version_id"] = trimmed
    planned.save()
    text = " ".join(planned.pages(kind))
    assert re.search(r"Skin flap.*?4\.20 mL as folded", text)
    assert "before folding" not in text
    assert volumes_of_the_flap(planned) == {("Skin flap: Volume (as folded)", "4.2")}


def sizes_of_the_flap(planned: Planned, type_: str) -> set[tuple[str, str]]:
    """As the table of the plan gives them, which has to say the same as the report."""
    rows = [row for row in rows_of(planned) if row["Surface"] and row["Structures"] == "Skin flap"]
    return {(row["Label"], f"{float(row['Value']):g}") for row in rows if row["Type"] == type_}


def volumes_of_the_flap(planned: Planned) -> set[tuple[str, str]]:
    return sizes_of_the_flap(planned, "Volume")


def test_an_export_gives_the_volume_of_a_folded_flap_before_folding_as_well(alice, rt):
    planned = Planned(alice, rt)
    of_plan = {"plan_id": planned.plan["id"]}
    of_scalp = {"name": "Skin flap", "structure": "scalp", "origin": "simulation"}
    flap = alice.mesh(planned.case, cuboid((0, 0, 0), (30, 30, 5)), **of_scalp, **of_plan)
    folded = alice.mesh_version(flap, cuboid((0, 0, 0), (30, 30, 7)), kind="simulated", **of_plan)["id"]
    fold = {"rest_version_id": flap["original_version"]["id"], "angle_deg": 110, "bend_radius_mm": 14}
    placed = {"mesh_id": flap["id"], "version_id": folded, "visible": True, "transform": IDENTITY}
    planned.data["stages"][1]["objects"] = [*planned.data["stages"][1]["objects"], placed | {"flap": fold}]
    planned.save()

    def manifest(**of_flap: Any) -> list[dict[str, Any]]:
        items = [{"mesh_version_id": folded, **of_flap}, {"mesh_version_id": planned.opened}]
        wanted = {"items": items, "format": "stl", "space": "RAS", "combined": False}
        response = alice.post(f"/cases/{planned.case}/exports/models", wanted, 200)
        with zipfile.ZipFile(io.BytesIO(response.content)) as files:
            return json.loads(files.read("manifest.json"))["models"]

    turned, bone = manifest()
    assert turned["volume_ml"] == pytest.approx(6.3)  # of the surface in the file
    assert turned["folded"] is True and turned["volume_before_folding_ml"] == pytest.approx(4.5)
    assert not {"folded", "volume_before_folding_ml"} & bone.keys()
    twice = [2, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]
    assert manifest(transform=twice)[0]["volume_before_folding_ml"] == pytest.approx(9)
    # As it was cut, no step shows the flap, but the plan names that version: it is known not to be folded.
    flat = manifest(mesh_version_id=flap["original_version"]["id"])[0]
    assert flat["kind"] == "simulated" and "folded" not in flat

    # Taken out of the step again, it is still known from the plan as it was saved before.
    planned.data["stages"][1]["objects"].pop()
    planned.save()
    planned.save()
    assert manifest()[0]["volume_before_folding_ml"] == pytest.approx(4.5)
    # A simulated surface that no saved state has shown can be a folded one as well. The file says that.
    other = alice.mesh_version(flap, cuboid((0, 0, 0), (30, 30, 8)), kind="simulated", **of_plan)["id"]
    unknown = manifest(mesh_version_id=other)[0]
    assert unknown["folded"] is None and "volume_before_folding_ml" not in unknown


def test_an_exposure_is_out_of_date_once_what_can_hide_the_target_is_another(alice, rt):
    planned = Planned(alice, rt)
    skin = alice.mesh(planned.case, cuboid((0, 0, 0), (60, 70, 80)), name="Skin", structure="scalp")
    gone = {"name": "Cavity", "structure": "cavity", "origin": "simulation", "plan_id": planned.plan["id"]}
    cavity = alice.mesh(planned.case, cuboid((0, 0, 0), (9, 9, 9)), **gone)
    tumor = planned.tumor["original_version"]["id"]
    exposure = measurement("e1", "Exposed surface of Falx tumor", 2.41, "cm²", "simulated", tumor)
    exposure |= {"type": "derived", "points": [], "mesh_transforms": [IDENTITY]}
    exposure["in_the_way"] = {"mesh_version_ids": [planned.opened], "mesh_transforms": [IDENTITY]}
    step = planned.data["stages"][1]
    step["measurements"] = [exposure]

    def placed(mesh: dict, **values: Any) -> dict:
        version = mesh["original_version"]["id"]
        return {"mesh_id": mesh["id"], "version_id": version, "visible": True, "transform": IDENTITY} | values

    def label(*objects: dict) -> str:
        step["objects"] = list(objects)
        planned.save()
        table = alice.get(f"/plans/{planned.plan['id']}/measurements.csv").text
        [row] = [line for line in table.splitlines() if "Exposed surface" in line]
        return re.search(r"Exposed surface of Falx tumor( \(.*?\))?", row)[0]

    target, skull = placed(planned.tumor), placed(planned.skull, version_id=planned.opened)
    same, cover = "Exposed surface of Falx tumor", "(out of date: a structure that can be in the way"
    assert label(target, skull) == same
    # Neither a hidden target, nor what is hidden now as it was then, nor a cavity changes the figure.
    unseen = placed(skin, visible=False)
    assert label(target | {"visible": False}, skull, unseen, placed(cavity)) == same
    assert label(target, skull | {"visible": False}) == f"{same} {cover} was hidden since)"
    assert label(target, skull, placed(skin)) == f"{same} {cover} was shown since)"
    moved = [*IDENTITY[:12], 5, 0, 0, 1]
    assert label(target, skull | {"transform": moved}) == f"{same} {cover} has been moved since)"
    assert label(target, placed(planned.skull)) == f"{same} {cover} has changed since)"
    resected = placed(planned.tumor, version_id=planned.rest)
    assert label(resected, skull) == f"{same} (out of date: the structure has changed since)"
    assert f"{same} (out of date: the structure has changed since)" in " ".join(planned.pages("pdf"))
