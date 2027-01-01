"""What the report says about simulated surgery, in the words of the workstation."""

from __future__ import annotations

import re
from typing import Any

import pytest
from fake_imaging import cuboid
from support import plan_with
from test_last_reports import rows_of
from test_reports import IDENTITY, KINDS, Planned, operation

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


def volumes_of_the_flap(planned: Planned) -> set[tuple[str, str]]:
    """As the table of the plan gives them, which has to say the same as the report."""
    rows = [row for row in rows_of(planned) if row["Surface"] and row["Structures"] == "Skin flap"]
    return {(row["Label"], f"{float(row['Value']):g}") for row in rows if row["Type"] == "Volume"}
