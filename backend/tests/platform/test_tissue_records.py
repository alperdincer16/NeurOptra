"""What a surface that a plan makes says of the tumors: how it is stored, and the figures that it gives."""

from __future__ import annotations

from typing import Any

import numpy as np
import pytest
from fake_imaging import cuboid
from support import plan_with
from test_report_contents import rows_of, short, text_of
from test_reports import IDENTITY, KINDS, Planned, operation

from neuroptra.imaging.types import MeshGeometry
from neuroptra.models import Mesh, MeshVersion
from neuroptra.services.tissue import is_there

CUT = "c" * 32


def record(*tumors: str, scale: float | None = 1, other: bool = False) -> dict[str, Any]:
    return {"scale": scale, "tumors": list(tumors), "other": other}


def side(number: int | str, *structures: str, of: str = CUT) -> dict[str, Any]:
    """What a record says of a part: on which side of a cut it lies."""
    return {"pieces": [[structure, f"{of}.{number}"] for structure in structures]}


def taken_out(mesh: dict[str, Any], version: str | None = None, type_: str = "resect") -> dict[str, Any]:
    """An operation that removes a structure from its step, as the step shows it."""
    before = version or mesh["original_version"]["id"]
    change = {"mesh_id": mesh["id"], "before_version_id": before, "after_version_id": None}
    return operation(type_, "Work", {}, [], [change])


@pytest.fixture
def planned(alice, rt) -> Planned:
    return Planned(alice, rt)


# --------------------------------------------------------------------------- how it is stored


def test_a_surgical_step_keeps_what_it_has_of_the_tumors(alice):
    case = alice.case()
    plan = alice.plan(case)["id"]
    tumor, edema = alice.mesh(case), alice.mesh(case, name="Edema", structure="edema")
    said = record(tumor["id"], scale=1.25, other=True)
    step = {"kind": "simulated", "plan_id": plan}
    made = alice.mesh_version(edema, cuboid((0, 0, 0), (9, 9, 9)), **step, tissue=said)
    assert made["quality"]["tissue"] == said
    part = {"origin": "simulation", "plan_id": plan, "parent_mesh_id": tumor["id"]}
    piece = alice.mesh(case, cuboid((0, 0, 0), (4, 4, 4)), **part, tissue=record(tumor["id"], scale=None))
    assert piece["original_version"]["quality"]["tissue"] == record(tumor["id"], scale=None)
    # Nobody has to say it. A reconstruction never does
    without = alice.mesh_version(tumor, cuboid((0, 0, 0), (8, 8, 8)), **step, tissue=None)
    assert "tissue" not in without["quality"] and "tissue" not in tumor["original_version"]["quality"]
    listed = {
        item["id"]: item["quality"].get("tissue")
        for item in alice.get(f"/meshes/{edema['id']}/versions").json()
    }
    assert listed[made["id"]] == said
    # The same tumor twice is one
    twice = alice.mesh_version(
        edema, cuboid((0, 0, 0), (7, 7, 7)), **step, tissue=record(tumor["id"], tumor["id"])
    )
    assert twice["quality"]["tissue"]["tumors"] == [tumor["id"]]


@pytest.mark.parametrize(
    "said",
    [
        {"scale": 0},
        {"scale": -1},
        {"scale": "NaN"},
        {"scale": float("inf")},
        {"tumors": ["nobody"]},
        {"tumors": ["x" * 65]},
        {"tumors": None},
        {"other": None},
    ],
)
def test_a_record_that_cannot_be_is_refused(alice, said):
    case = alice.case()
    plan, tumor = alice.plan(case)["id"], alice.mesh(case)
    tissue = record(tumor["id"]) | said
    step = {"kind": "simulated", "plan_id": plan, "tissue": tissue}
    refused = alice.mesh_version(tumor, cuboid((0, 0, 0), (9, 9, 9)), 422, **step)
    assert refused["errors"][0]["field"].startswith("tissue")
    part = {"origin": "simulation", "plan_id": plan, "tissue": tissue}
    assert alice.mesh(case, None, 422, **part)["errors"][0]["field"].startswith("tissue")
    assert alice.get(f"/meshes/{tumor['id']}").json()["version_count"] == 1


def test_a_part_of_a_divided_tumor_says_which_one_it_is(alice):
    case = alice.case()
    plan, tumor = alice.plan(case)["id"], alice.mesh(case)
    smaller, name = cuboid((0, 0, 0), (9, 9, 9)), tumor["id"]

    def stored(status: int, **pieces: Any) -> dict[str, Any]:
        said = record(name) | pieces
        return alice.mesh_version(tumor, smaller, status, kind="simulated", plan_id=plan, tissue=said)

    first = stored(201, **side(0, name))
    assert first["quality"]["tissue"] == record(name) | {"pieces": [[name, f"{CUT}.0"]]}
    assert stored(200, **side(0, name))["id"] == first["id"]
    others = [stored(201, **side(1, name)), stored(201, **side(0, name, of="d" * 32)), stored(201)]
    assert len({first["id"], *(version["id"] for version in others)}) == 4
    assert "pieces" not in others[2]["quality"]["tissue"]  # it was never divided
    foreign = alice.mesh(alice.case(name="Another case"))["id"]
    for pieces in ([["nobody"]], [[foreign, f"{CUT}.0"]], [[]], [[name] * 65], [[name]] * 65, None):
        refused = stored(422, pieces=pieces)
        assert refused["errors"][0]["field"].startswith("tissue.pieces")


def test_a_record_names_tumors_of_its_own_case_and_not_too_many(alice):
    case, another = alice.case(), alice.case(name="Another case")
    plan, tumor, foreign = alice.plan(case)["id"], alice.mesh(case), alice.mesh(another)
    step = {"kind": "simulated", "plan_id": plan}
    smaller = cuboid((0, 0, 0), (9, 9, 9))
    for tumors in ([tumor["id"], foreign["id"]], [tumor["id"]] * 65):
        refused = alice.mesh_version(tumor, smaller, 422, **step, tissue=record(*tumors))
        assert refused["errors"][0]["field"] == "tissue.tumors"
    # A tumor that was deleted from the case is still one of it: a plan can go on showing it
    other = alice.mesh(case, name="Second tumor")
    alice.delete(f"/meshes/{other['id']}")
    made = alice.mesh_version(tumor, smaller, **step, tissue=record(tumor["id"], other["id"]))
    assert made["quality"]["tissue"]["tumors"] == [tumor["id"], other["id"]]


def test_only_what_a_plan_makes_has_a_record(alice):
    case = alice.case()
    tumor = alice.mesh(case)
    said = record(tumor["id"])
    refused = alice.mesh_version(tumor, cuboid((0, 0, 0), (9, 9, 9)), 422, kind="edited", tissue=said)
    assert refused["errors"][0]["field"] == "tissue"
    assert alice.mesh(case, None, 422, origin="imported", tissue=said)["errors"][0]["field"] == "tissue"


def test_geometry_that_is_there_is_used_again_only_if_it_says_the_same(alice, rt):
    """A stored version never changes, so a step with the same shape and another record is one of its own."""
    case = alice.case()
    plan, tumor = alice.plan(case)["id"], alice.mesh(case, cuboid((0, 0, 0), (20, 20, 20)))
    other = alice.mesh(case, name="Second tumor")
    half = cuboid((0, 0, 0), (20, 20, 10))

    def stored(geometry: Any, tissue: dict[str, Any] | None, status: int) -> dict[str, Any]:
        return alice.mesh_version(tumor, geometry, status, kind="simulated", plan_id=plan, tissue=tissue)

    plain = stored(half, record(tumor["id"]), 201)
    assert stored(half, record(tumor["id"], scale=1 + 1e-9), 200)["id"] == plain["id"]
    others = [
        stored(half, said, 201)
        for said in (
            record(tumor["id"], scale=2),
            record(tumor["id"], scale=None),
            record(tumor["id"], other=True),
            record(tumor["id"], other["id"]),
            None,  # nothing is known of this one, and that stays so
        )
    ]
    assert len({plain["id"], *(version["id"] for version in others)}) == 6
    for version in others:
        assert stored(half, version["quality"].get("tissue"), 200)["id"] == version["id"]
    assert stored(half, record(other["id"], tumor["id"]), 200)["id"] == others[3]["id"]  # in any order
    with rt.db.read() as db:
        row = db.get(MeshVersion, plain["id"])
        assert row is not None and row.quality["tissue"] == record(tumor["id"])

    # A reconstruction is in its own size, with its own tissue. Only a step that says just that can be it
    whole = cuboid((0, 0, 0), (20, 20, 20))
    for said in (record(tumor["id"]), record(), None):
        assert stored(whole, said, 200)["id"] == tumor["original_version"]["id"]
    assert stored(whole, record(tumor["id"], scale=8), 201)["kind"] == "simulated"


def test_the_copy_of_a_case_names_its_own_tumors(alice, rt):
    planned = Planned(alice, rt)
    wanted = {"name": "Copy", "include_plans": True}
    divided = planned.left(cuboid((0, 0, 0), (20, 20, 5)), **side(0, planned.tumor["id"]))
    planned.data["stages"][2]["objects"][0]["version_id"] = divided
    other = record(planned.tumor["id"]) | side(1, planned.tumor["id"])
    part = {"origin": "simulation", "plan_id": planned.plan["id"], "tissue": other}
    operations, gone = planned.data["stages"][2]["operations"], taken_out(alice.mesh(planned.case, **part))
    before = operations[0]["changes"][0]["after_version_id"]
    change = {"mesh_id": planned.tumor["id"], "before_version_id": before, "after_version_id": divided}
    gone["changes"].append(change)
    operations.append(gone)
    planned.save()
    copy = alice.post(f"/cases/{planned.case}/duplicate", wanted, 201).json()["id"]
    [tumor] = [item for item in alice.get(f"/cases/{copy}/meshes").json() if item["structure"] == "tumor"]
    versions = alice.get(f"/meshes/{tumor['id']}/versions").json()
    assert tumor["id"] != planned.tumor["id"]
    assert [item["quality"]["tissue"] for item in versions if item["kind"] == "simulated"] == [
        record(tumor["id"]) | side(0, tumor["id"]),
        record(tumor["id"]),
    ]
    [plan] = alice.get(f"/cases/{copy}/plans").json()
    table = alice.get(f"/plans/{plan['id']}/measurements.csv").text
    assert "Falx tumor: Extent of resection,,75.0,%" in table


def test_the_copy_of_a_plan_keeps_the_tumors_of_the_case(planned):
    """Parts belong to a plan and are copied with it. The tumor that they come from is the one of the case."""
    alice, tumor = planned.browser, planned.tumor["id"]
    piece = alice.mesh(
        planned.case,
        cuboid((0, 0, 5), (20, 20, 15)),
        name="Falx tumor (part)",
        origin="simulation",
        plan_id=planned.plan["id"],
        parent_mesh_id=tumor,
        tissue=record(tumor) | side(1, tumor),
    )
    shown = {"mesh_id": piece["id"], "version_id": piece["original_version"]["id"], "visible": True}
    rest = planned.left(cuboid((0, 0, 0), (20, 20, 5)), **side(0, tumor))
    planned.data["stages"][2]["objects"][0]["version_id"] = rest
    planned.data["stages"][2]["objects"].append(shown | {"transform": IDENTITY})
    planned.save()
    assert left_in(rows_of(planned)) == ["3 | Falx tumor | 6.0"]
    copy = alice.post(f"/plans/{planned.plan['id']}/duplicate", {"name": "Copy"}, 201).json()
    [own] = [
        item
        for item in alice.get(f"/cases/{planned.case}/meshes", params={"plan_id": copy["id"]}).json()
        if item["plan_id"] == copy["id"]
    ]
    assert own["id"] != piece["id"]
    assert own["original_version"]["quality"]["tissue"] == record(tumor) | side(1, tumor)
    planned.plan, planned.data = copy, alice.get(f"/plans/{copy['id']}").json()["data"]
    assert left_in(rows_of(planned)) == ["3 | Falx tumor | 6.0"]


def test_a_plan_comes_with_the_records_of_the_surfaces_that_it_names(both):
    """The workstation asked for the versions of every structure that a plan had changed, one by one."""
    names, (_, second, last) = (both.tumor["id"], both.second["id"]), both.data["stages"]
    divided = record(names[0]) | side(1, names[0])
    between, shown = both.made(both.tumor, 22.5, record(*names)), both.made(both.tumor, 10, divided)
    older = both.made(both.edema, 20, None)
    both.made(both.tumor, 6, record(names[0]))  # no step has it any more
    second["operations"] = [both.merge(both.tumor, between)]
    last["objects"] = [both.shows(both.tumor, shown), both.shows(both.edema, older)]
    both.save()
    route = f"/plans/{both.plan['id']}"
    said = {between: record(*names), shown: divided, older: None}
    said[both.opened] = record()  # a measurement was taken on it
    assert both.browser.get(route).json()["tissue"] == said
    [listed] = both.browser.get(f"/cases/{both.case}/plans").json()
    copy = both.browser.post(f"{route}/duplicate", {"name": "Copy"}, 201).json()
    assert all("tissue" not in answer for answer in (both.plan, listed, copy))
    # What the case has lost is not asked for again, either. A record is still told
    both.browser.delete(f"/meshes/{both.tumor['id']}")
    lost = {both.tumor["original_version"]["id"]: None}
    assert both.browser.get(route).json()["tissue"] == said | lost


# ------------------------------------------------------------------------ the figures it gives


def left_in(rows: list[dict[str, str]]) -> list[str]:
    """All tumors are told in the first step that changes one of them, and then those that a step changes."""
    found = [row for row in rows if row["Kind"] == "Resection" and "Volume left" in row["Label"]]
    return [f"{row['Step number']} | {row['Structures']} | {row['Value']}" for row in found]


class TwoTumors(Planned):
    """The tumor of 8 mL, a second one of 1 mL beside it, and edema, all in every step."""

    def __init__(self, browser: Any, rt: Any) -> None:
        super().__init__(browser, rt)
        beside = cuboid((40, 0, 0), (50, 10, 10))
        self.second = browser.mesh(self.case, beside, name="Second tumor", structure="tumor")
        around = cuboid((-10, -10, -10), (60, 30, 30))
        self.edema = browser.mesh(self.case, around, name="Edema", structure="edema")
        for stage in self.data["stages"]:
            stage["operations"] = []
            stage["objects"] = [self.shows(mesh) for mesh in (self.tumor, self.second, self.edema)]

    def shows(self, mesh: dict[str, Any], version: str | None = None, **how: Any) -> dict[str, Any]:
        version = version or mesh["original_version"]["id"]
        same = {"visible": True, "transform": IDENTITY}
        return {"mesh_id": mesh["id"], "version_id": version} | same | how

    def made(self, mesh: dict[str, Any], height: float, tissue: dict[str, Any] | None) -> str:
        """A surface of 0.4 mL for each mm of its height"""
        surface = cuboid((0, 0, 0), (20, 20, height))
        step = {"kind": "simulated", "plan_id": self.plan["id"], "tissue": tissue}
        return self.browser.mesh_version(mesh, surface, **step)["id"]

    def merge(self, kept: dict[str, Any], version: str) -> dict[str, Any]:
        changes = [
            {"mesh_id": mesh["id"], "before_version_id": mesh["original_version"]["id"]}
            | {"after_version_id": version if mesh is kept else None}
            for mesh in (kept, self.second)
        ]
        return operation("merge", "Merge Second tumor", {}, [], changes)


@pytest.fixture
def both(alice, rt) -> TwoTumors:
    return TwoTumors(alice, rt)


@pytest.mark.parametrize("kind", KINDS)
def test_tumors_that_were_merged_are_one(both, kind):
    """The one that was merged into the other was "100% resected", although nothing was removed."""
    names = (both.tumor["id"], both.second["id"])
    _, second, last = both.data["stages"]
    whole, rest = (both.made(both.tumor, height, record(*names)) for height in (22.5, 4.5))  # 9 and 1.8 mL
    second["operations"] = [both.merge(both.tumor, whole)]
    for stage in (second, last):
        stage["objects"] = [both.shows(both.tumor, whole), both.shows(both.edema)]
    text = text_of(both, kind, "summary", "stages")
    assert "mL left" not in text and "resected" not in text  # nothing was
    assert left_in(rows_of(both)) == []
    last["objects"][0]["version_id"] = rest
    text = text_of(both, kind, "summary", "stages")
    assert "Falx tumor and Second tumor" in text and "9.00 mL originally, 1.80 mL left" in text
    assert "80%" in text and "100%" not in text
    assert left_in(rows_of(both)) == ["3 | Falx tumor and Second tumor | 1.8"]


@pytest.mark.parametrize("kind", KINDS)
def test_a_tumor_that_was_merged_into_other_tissue_has_no_extent(both, kind):
    """It was "100% resected" as well."""
    _, second, last = both.data["stages"]
    mixed = both.made(both.edema, 30, record(both.second["id"], other=True))
    second["operations"] = [both.merge(both.edema, mixed)]
    for stage in (second, last):
        stage["objects"] = [both.shows(both.tumor), both.shows(both.edema, mixed, visible=False)]
    text = text_of(both, kind, "summary", "stages")
    assert "100%" not in text and "1.00 mL left" not in text
    assert "1.00 mL originally, what is left is not known: another structure was joined with it" in text
    # Nothing has happened to the other one, which the summary says, and no step
    assert text.count("8.00 mL originally, 8.00 mL left") == 1


def test_merged_tumors_of_different_size_have_no_extent(both):
    names = (both.tumor["id"], both.second["id"])
    last = both.data["stages"][2]
    mixed = both.made(both.tumor, 40, record(*names, scale=None))
    last["objects"] = [both.shows(both.tumor, mixed)]
    rows = [row for row in rows_of(both) if row["Kind"] == "Resection"]
    unknown = "(not known: parts that overlap or have different sizes were joined)"
    both_names = "Falx tumor and Second tumor"
    assert short(rows, "Label", "Value") == [
        f"{both_names}: Volume at the start | 9.0",
        f"{both_names}: Volume left {unknown} | ",
        f"{both_names}: Extent of resection {unknown} | ",
    ]
    # Both were made twice as large before: one size, which the figures leave out
    last["objects"] = [both.shows(both.tumor, both.made(both.tumor, 45, record(*names, scale=2)))]
    assert left_in(rows_of(both)) == []
    last["objects"] = [both.shows(both.tumor, both.made(both.tumor, 22.5, record(*names, scale=2)))]
    assert left_in(rows_of(both)) == [f"3 | {both_names} | 4.5"]


@pytest.mark.parametrize("kind", KINDS)
def test_a_copy_of_a_tumor_is_nothing_that_is_left_of_it(planned, kind):
    """It counted as a part, so that a tumor of which half was taken out was "0% resected"."""
    copy = planned.browser.mesh(
        planned.case,
        cuboid((0, 0, 0), (20, 20, 20)),
        name="Falx tumor (copy)",
        origin="simulation",
        plan_id=planned.plan["id"],
        parent_mesh_id=planned.tumor["id"],
        tissue=record(),
    )
    shown = {"mesh_id": copy["id"], "version_id": copy["original_version"]["id"], "visible": True}
    for stage in planned.data["stages"][1:]:
        stage["objects"].append(shown | {"transform": IDENTITY})
    half = planned.left(cuboid((0, 0, 0), (20, 20, 10)))
    planned.data["stages"][2]["objects"][0]["version_id"] = half
    text = text_of(planned, kind, "summary", "stages")
    assert "8.00 mL originally, 4.00 mL left" in text and "50%" in text
    # With the original taken out, all of the tumor is
    planned.data["stages"][2]["objects"] = planned.data["stages"][2]["objects"][1:]
    planned.data["stages"][2]["operations"] = [taken_out(planned.tumor, half)]
    assert "8.00 mL originally, 0.00 mL left" in text_of(planned, kind, "summary", "stages")


def test_a_part_beside_the_whole_tumor_gives_no_figure(planned):
    """It was there twice: with a quarter of the tumor taken out, all of it was still "left"."""
    tumor, last = planned.tumor["id"], planned.data["stages"][2]
    part = planned.browser.mesh(
        planned.case,
        cuboid((0, 0, 15), (20, 20, 20)),  # 2 of 8 mL
        name="Falx tumor (part)",
        origin="simulation",
        plan_id=planned.plan["id"],
        parent_mesh_id=tumor,
        tissue=record(tumor) | side(1, tumor),
    )
    shown = {"mesh_id": part["id"], "version_id": part["original_version"]["id"], "transform": IDENTITY}
    main, skull = last["objects"]

    def left(version: str, visible: bool = True) -> list[str]:
        last["objects"] = [main | {"version_id": version}, skull, shown | {"visible": visible}]
        return left_in(rows_of(planned))

    rest = planned.left(cuboid((0, 0, 0), (20, 20, 15)), **side(0, tumor))
    less = planned.left(cuboid((0, 0, 0), (20, 20, 10)), **side(0, tumor))
    assert left(rest) == [] and left(less) == ["3 | Falx tumor | 6.0"]
    # The whole again, something that was made of it, and what is left after it was divided once more
    again = planned.left(cuboid((0, 0, 0), (20, 20, 15)), **side(0, tumor, of="d" * 32))
    for version in (planned.tumor["original_version"]["id"], planned.rest, again):
        assert left(version) == ["3 | Falx tumor | "]
        text = text_of(planned, "pdf", "summary", "stages")
        assert "8.00 mL originally, what is left is not known: part of it is shown twice" in text
    assert left(planned.rest, visible=False) == ["3 | Falx tumor | 2.0"]


def test_a_tumor_with_an_open_surface_says_why_it_has_no_figure(planned):
    """It was left out without a word, as if no step had taken something of it."""
    half = cuboid((0, 0, 0), (20, 20, 10))
    opened = planned.left(MeshGeometry(half.vertices, half.faces[2:]))
    first, _, last = (stage["objects"][0] for stage in planned.data["stages"])
    last["version_id"] = opened
    why = "its surface is open, which encloses no volume"
    assert left_in(rows_of(planned)) == ["3 | Falx tumor | "]
    text = text_of(planned, "pdf", "summary", "stages")
    assert f"8.00 mL originally, what is left is not known: {why}" in text
    told = f"The residual volume and the extent of resection of Falx tumor are not known: {why}."
    assert told in text
    # Open from the beginning: nothing to compare with, and nothing to tell while no step changes it
    for stage in planned.data["stages"]:
        stage["objects"][0]["version_id"] = opened
    assert left_in(rows_of(planned)) == [] and told not in text_of(planned, "pdf", "summary", "stages")
    last["version_id"] = planned.rest
    assert left_in(rows_of(planned)) == [] and told in text_of(planned, "pdf", "summary", "stages")
    assert first["version_id"] == opened


def test_a_tumor_beside_the_one_that_it_was_merged_into_gives_no_figure(both):
    names, last = (both.tumor["id"], both.second["id"]), both.data["stages"][2]
    merged = both.made(both.tumor, 22.5, record(*names))  # 9 mL
    last["objects"] = [both.shows(both.tumor, merged), both.shows(both.second)]
    assert left_in(rows_of(both)) == ["3 | Falx tumor and Second tumor | "]
    # A part of the second one that was merged into the first one, beside the rest of it
    part, rest = (record(names[1]) | side(number, names[1]) for number in (1, 0))
    with_part = part | record(*names) | {"pieces": [[names[0]], *part["pieces"]]}
    beside = cuboid((40, 0, 0), (50, 10, 2.5))  # 0.25 mL
    step = {"kind": "simulated", "plan_id": both.plan["id"], "tissue": rest}
    left = both.browser.mesh_version(both.second, beside, **step)["id"]
    last["objects"] = [
        both.shows(both.tumor, both.made(both.tumor, 21, with_part)),
        both.shows(both.second, left),
    ]
    assert left_in(rows_of(both)) == ["3 | Falx tumor and Second tumor | 8.65"]


def test_a_model_of_what_is_left_of_a_tumor_is_no_second_one(planned, rt):
    """It is built from a mask that was made of a simulated surface. Without it a step has lost no tumor."""
    told = ("Step number", "Label", "Value")

    def figures():
        return [[row[name] for name in told] for row in rows_of(planned) if row["Kind"] == "Resection"]

    before = figures()
    of_plan = {"origin": "simulation", "plan_id": planned.plan["id"]}
    model = planned.browser.mesh(
        planned.case, cuboid((0, 0, 0), (20, 20, 5)), name="Falx tumor (from surface)", **of_plan
    )
    with rt.db.write() as db:
        mesh = db.get_one(Mesh, model["id"])
        mesh.plan_id, mesh.source_mask_sha256, mesh.source_method = None, "0" * 64, "manual"
        version = db.get_one(MeshVersion, model["original_version"]["id"])
        built = {"method": "manual", "mask_sha256": "0" * 64, "to_world": np.eye(4).tolist()}
        version.plan_id, version.quality = None, version.quality | {"built_from": built | {"simulated": True}}
    shown = {"mesh_id": model["id"], "version_id": model["original_version"]["id"], "visible": True}
    for stage in planned.data["stages"][:2]:
        stage["objects"].append(shown | {"transform": IDENTITY})
    assert figures() == before
    text = text_of(planned, "pdf", "stages")
    assert "(from surface): " not in text
    # It is a tumor that is shown and not counted, and nobody has to find that out
    assert "Models of simulated surfaces, not counted as tumors: Falx tumor (from surface)." in text
    label = "Falx tumor (from surface): Volume"
    told = [row["Label"] for row in rows_of(planned) if row["Label"].startswith(label)]
    assert told == [f"{label} (model of a simulated surface, not counted as a tumor)"]
    for stage in planned.data["stages"][:2]:
        stage["objects"][-1]["visible"] = False
    assert "not counted as" not in text_of(planned, "pdf", "stages")
    # In a plan that starts with it alone it counts
    for stage in planned.data["stages"][:2]:
        stage["objects"] = [stage["objects"][1], shown | {"transform": IDENTITY}]
    planned.data["stages"][2]["objects"] = planned.data["stages"][1]["objects"]
    assert "not counted as" not in text_of(planned, "pdf", "stages")
    assert [row["Label"] for row in rows_of(planned) if row["Label"].startswith(label)] == [label]


def test_a_first_step_that_shows_a_simulated_surface_counts_in_its_own_size(planned):
    first, second, last = planned.data["stages"]
    start = planned.left(cuboid((0, 0, 0), (20, 20, 10)), scale=2)  # 4 mL, which were 2
    for stage in (first, second):
        stage["objects"][0]["version_id"] = start
    last["objects"][0]["version_id"] = planned.left(cuboid((0, 0, 0), (20, 20, 4)), scale=4)
    rows = [row for row in rows_of(planned) if row["Kind"] == "Resection"]
    assert [row["Value"] for row in rows] == ["2.0", "0.4", "80.0"]
    assert rows[0]["Anatomy"] == "Simulated"


def test_a_structure_that_is_called_another_tissue_is_no_tumor_any_more(both):
    """Neither is it one of those that a surface holds together with a tumor."""
    names = (both.tumor["id"], both.second["id"])
    last = both.data["stages"][2]
    last["objects"] = [both.shows(both.tumor, both.made(both.tumor, 4.5, record(*names)))]
    assert left_in(rows_of(both)) == ["3 | Falx tumor and Second tumor | 1.8"]
    both.browser.patch(f"/meshes/{both.second['id']}", {"structure": "edema"})
    assert left_in(rows_of(both)) == ["3 | Falx tumor | "]
    both.browser.patch(f"/meshes/{both.tumor['id']}", {"structure": "edema"})
    assert left_in(rows_of(both)) == []


def test_a_structure_that_was_marked_as_a_tumor_after_it_was_divided_is_not_gone_with_its_main_part(both):
    """It was "100% resected", although a part of it was still shown."""
    last, of_plan = both.data["stages"][2], {"origin": "simulation", "plan_id": both.plan["id"]}
    part, copy = (
        both.browser.mesh(
            both.case,
            cuboid((-10, -10, -10), (0, 0, 0)),
            name=f"Edema ({name})",
            structure="tumor",
            parent_mesh_id=both.edema["id"],
            tissue=record() | more,
            **of_plan,
        )
        for name, more in (("part", side(1, both.edema["id"])), ("copy", {}))
    )
    both.browser.patch(f"/meshes/{both.edema['id']}", {"structure": "tumor"})
    last["objects"] = [both.shows(mesh) for mesh in (both.tumor, both.second, part, copy)]
    untouched = ["3 | Falx tumor | 8.0", "3 | Second tumor | 1.0"]
    assert left_in(rows_of(both)) == [*untouched, "3 | Edema | "]
    unknown = "what is left is not known: it was not marked as a tumor when it was operated on"
    assert unknown in text_of(both, "pdf", "stages")
    last["objects"].remove(both.shows(part))
    last["operations"] = [taken_out(both.edema)]
    assert left_in(rows_of(both)) == [*untouched, "3 | Edema | 0"]


def test_a_tumor_that_is_known_again_is_told(both):
    """The table and the list of steps ended with "not known", while the workstation had a figure."""
    _, second, last = both.data["stages"]
    mixed = both.made(both.tumor, 30, record(both.tumor["id"], other=True))
    second["objects"] = [both.shows(both.tumor, mixed), both.shows(both.second)]
    assert left_in(rows_of(both)) == ["2 | Falx tumor | ", "2 | Second tumor | 1.0", "3 | Falx tumor | 8.0"]
    text = text_of(both, "pdf", "stages")
    assert "Falx tumor after this step: 0% resected, simulated (8.00 mL originally, 8.00 mL left)" in text
    last["objects"] = second["objects"]
    assert left_in(rows_of(both)) == ["2 | Falx tumor | ", "2 | Second tumor | 1.0"]


# ----------------------------------------------------------------------- what nothing has taken out

MISSING = "some of it is in no structure of the step, and no operation up to this step has taken it out"


def test_a_part_is_there_if_a_surface_has_it_or_all_that_it_was_divided_into():
    whole, near, far = ("t",), ("t", "a.0"), ("t", "a.1")
    assert is_there(whole, [whole], []) and is_there(near, [whole], [])
    assert not is_there(whole, [near], [near]) and not is_there(whole, [], [whole])
    assert is_there(whole, [near, far], [near, far]) and not is_there(whole, [near], [near, far])
    assert not is_there(whole, [("s", "a.0"), ("s", "a.1")], [("s", "a.0"), ("s", "a.1")])
    # Divided again, on one side only, and by another cut
    deep = [("t", "a.1", "b.0"), ("t", "a.1", "b.1")]
    assert is_there(whole, [near, *deep], [near, *deep])
    assert not is_there(whole, [near, deep[0]], [near, *deep])
    other = [("t", "c.0"), ("t", "c.1")]
    assert is_there(whole, other, [near, *other])
    assert not is_there(whole, [near, other[0]], [near, far, *other])
    # A cut with more than two sides says so, and one that nobody knows has none that is complete
    three = [("t", f"d.{number}/3") for number in range(3)]
    assert is_there(whole, three, three) and not is_there(whole, three[:2], three[:2])
    for odd in ("e.0/x", "e.0/", "e.0/0", "?e.0"):
        assert not is_there(whole, [("t", odd)], [("t", odd)]), odd


def test_a_tumor_is_not_resected_when_the_surface_that_it_was_merged_into_is_exchanged(both):
    """It was "100% resected" in all later steps, although nothing had been taken out."""
    names = (both.tumor["id"], both.second["id"])
    _, second, last = both.data["stages"]
    whole = both.made(both.tumor, 22.5, record(*names))
    second["operations"] = [both.merge(both.tumor, whole)]
    second["objects"] = [both.shows(both.tumor, whole), both.shows(both.edema)]
    for version, rows in (
        (None, ["3 | Falx tumor | 8.0", "3 | Second tumor | "]),  # as reconstructed
        (both.made(both.tumor, 10, record(names[0])), ["3 | Falx tumor | 4.0", "3 | Second tumor | "]),
    ):
        last["objects"] = [both.shows(both.tumor, version), both.shows(both.edema)]
        assert left_in(rows_of(both)) == rows
        for kind in KINDS:
            text = text_of(both, kind, "summary", "stages")
            assert f"1.00 mL originally, what is left is not known: {MISSING}" in text
            assert "100%" not in text
    # It stays so when the step is deleted in which they were merged
    second["operations"], second["objects"] = [], both.data["stages"][0]["objects"]
    assert left_in(rows_of(both)) == ["3 | Falx tumor | 4.0", "3 | Second tumor | "]
    # Somewhere else in the step, and hidden there, it is only known that it is not missing
    last["objects"] = [both.shows(both.tumor, whole, visible=False), both.shows(both.edema)]
    assert left_in(rows_of(both)) == []


def test_a_tumor_is_not_resected_when_it_is_removed_because_another_surface_has_it(both):
    """United with the first one, the second one was shown twice, so it was removed. Once the first one was
    shown as it was reconstructed, the second one was "100% resected"."""
    names = (both.tumor["id"], both.second["id"])
    _, second, last = both.data["stages"]
    whole = both.made(both.tumor, 22.5, record(*names))
    before = both.tumor["original_version"]["id"]
    change = {"mesh_id": names[0], "before_version_id": before, "after_version_id": whole}
    removed = taken_out(both.second)
    second["operations"] = [operation("boolean", "Unite", {}, [], [change]), removed]
    second["objects"] = [both.shows(both.tumor, whole), both.shows(both.edema)]
    last["objects"] = [both.shows(both.tumor), both.shows(both.edema)]
    assert left_in(rows_of(both)) == ["3 | Falx tumor | 8.0", "3 | Second tumor | "]
    text = text_of(both, "pdf", "stages")
    assert f"1.00 mL originally, what is left is not known: {MISSING}" in text and "100%" not in text
    # The same with the united surface in another structure, or exchanged in the step itself
    second["objects"][0] = both.shows(both.tumor)
    assert left_in(rows_of(both)) == ["2 | Falx tumor | 8.0", "2 | Second tumor | "]
    # Put back by hand before the second one was removed, it does not have that one any more
    removed["hand"] = [{"mesh_id": names[0], "reconstruction": True}]
    assert left_in(rows_of(both)) == ["2 | Falx tumor | 8.0", "2 | Second tumor | 0"]


def united(mesh: dict[str, Any], version: str, with_: str) -> dict[str, Any]:
    """An operation that puts another structure into a surface as well, and leaves that in the step."""
    before = mesh["original_version"]["id"]
    change = {"mesh_id": mesh["id"], "before_version_id": before, "after_version_id": version}
    return operation("optimize", f"Unite {with_} with {mesh['name']}", {}, [], [change])


def test_a_tumor_is_not_resected_when_the_surface_that_had_it_as_well_is_exchanged_later(both):
    """The second one was removed in the step after the one in which the first one had got it, and then the
    first one was reset: the second one was "100% resected"."""
    names = (both.tumor["id"], both.second["id"])
    first, second, last = both.data["stages"]
    whole = both.made(both.tumor, 22.5, record(*names))
    rest = both.made(both.tumor, 10, record(names[0]))
    second["operations"] = [united(both.tumor, whole, "Second tumor")]
    second["objects"] = [both.shows(both.tumor, whole), both.shows(both.second), both.shows(both.edema)]
    last["operations"] = [taken_out(both.second)]
    last["objects"] = [both.shows(both.tumor), both.shows(both.edema)]
    last["based_on"] = {"stage_id": second["id"], "updated_at": second["updated_at"]}
    last["adjusted"] = [{"mesh_id": names[0], "reset": True}]
    twice, rows = "2 | Falx tumor and Second tumor | ", ["3 | Falx tumor | 8.0", "3 | Second tumor | "]
    assert left_in(rows_of(both)) == [twice, *rows]
    text = text_of(both, "pdf", "stages")
    assert f"1.00 mL originally, what is left is not known: {MISSING}" in text and "100%" not in text
    # What is made of the exchanged surface says nothing of the one that was there before
    reset = {"mesh_id": names[0], "before_version_id": both.tumor["original_version"]["id"]}
    debulked = operation("resection", "Debulk Falx tumor", {}, [], [reset | {"after_version_id": rest}])
    last["operations"].append(debulked | {"hand": [{"mesh_id": names[0], "reconstruction": True}]})
    last["objects"][0] = both.shows(both.tumor, rest)
    marks = last.pop("adjusted")
    rows = ["3 | Falx tumor | 4.0", "3 | Second tumor | "]
    assert left_in(rows_of(both)) == [twice, *rows]
    # Nothing tells what the step began with once the one that it was made from has changed, or is gone
    second["objects"], second["updated_at"] = first["objects"], "2026-07-01T12:00:00.000Z"
    assert left_in(rows_of(both)) == rows
    both.data["stages"] = [first, last]
    assert left_in(rows_of(both)) == [row.replace("3 |", "2 |") for row in rows]
    last["operations"], last["objects"][0] = last["operations"][:1], both.shows(both.tumor)
    assert left_in(rows_of(both)) == ["2 | Falx tumor | 8.0", "2 | Second tumor | 0"]
    last["adjusted"] = marks
    assert left_in(rows_of(both)) == ["2 | Falx tumor | 8.0", "2 | Second tumor | "]
    # The operations tell it where one of them has worked on that surface
    mixed = both.made(both.tumor, 21, record(names[0], other=True))
    last["operations"].insert(0, united(both.tumor, mixed, "Edema"))
    assert left_in(rows_of(both)) == ["2 | Falx tumor | 8.0", "2 | Second tumor | 0"]


def test_a_tumor_is_not_resected_when_the_surface_that_had_it_as_well_is_used_up(both):
    """All in one step: the edema got the first one as well and was removed. Then the first one was merged
    into the second one, and that one was reset: the first one was "100% resected"."""
    names = (both.tumor["id"], both.second["id"])
    last = both.data["stages"][2]
    mixed = both.made(both.edema, 20, record(names[0], other=True))
    whole = both.made(both.second, 22.5, record(*reversed(names)))
    merged = both.merge(both.second, whole)
    merged["changes"] = [*merged["changes"][1:], *taken_out(both.tumor)["changes"]]
    last["operations"] = [united(both.edema, mixed, "Falx tumor"), taken_out(both.edema, mixed), merged]
    last["objects"] = [both.shows(both.second)]
    last["adjusted"] = [{"mesh_id": names[1], "reset": True}]
    assert left_in(rows_of(both)) == ["3 | Falx tumor | ", "3 | Second tumor | 1.0"]


def test_a_tumor_is_not_resected_when_only_a_choice_by_hand_tells_that_another_surface_had_it(both):
    """The united surface was chosen by hand in the step, and the one was deleted that had made it. The table
    said "100% resected", and the workstation that it is not known."""
    names = (both.tumor["id"], both.second["id"])
    last = both.data["stages"][2]
    whole = both.made(both.tumor, 22.5, record(*names))
    removed = taken_out(both.second)
    last["operations"] = [removed | {"hand": [{"mesh_id": names[0], "version_id": whole}]}]
    last["objects"] = [both.shows(both.tumor), both.shows(both.edema)]
    last["adjusted"] = [{"mesh_id": names[0], "reset": True}]
    assert left_in(rows_of(both)) == ["3 | Falx tumor | 8.0", "3 | Second tumor | "]
    told = both.browser.get(f"/plans/{both.plan['id']}").json()["tissue"]
    assert told[whole] == record(*names)


def test_a_tumor_stays_resected_when_a_structure_without_any_of_it_is_reset(both):
    """The edema was reset after the tumor was removed, and then the step before was changed. Nothing tells
    any more what the edema was at the start, and the extent was "not known"."""
    first, second, last = both.data["stages"]
    last["operations"] = [taken_out(both.tumor)]
    last["objects"] = [both.shows(both.second), both.shows(both.edema)]
    last["based_on"] = {"stage_id": second["id"], "updated_at": second["updated_at"]}
    last["adjusted"] = [{"mesh_id": both.edema["id"], "reset": True}]
    rows = ["3 | Falx tumor | 0", "3 | Second tumor | 1.0"]
    assert left_in(rows_of(both)) == rows
    second["updated_at"] = "2026-07-01T12:00:00.000Z"
    assert left_in(rows_of(both)) == rows
    # It can have had some of the tumor then if it has some anywhere in the plan, or if the step is gone
    unknown = ["2 | Falx tumor | ", "2 | Second tumor | 1.0"]  # and the same in the step after it, if any
    mixed = both.made(both.edema, 20, record(both.tumor["id"], other=True))
    shown, second["objects"] = second["objects"], [both.shows(both.edema, mixed), both.shows(both.second)]
    assert left_in(rows_of(both)) == unknown
    second["objects"] = shown
    both.data["stages"] = [first, last]
    assert left_in(rows_of(both)) == unknown


def test_what_was_there_before_a_choice_by_hand_tells_what_a_step_has_taken_out(both):
    """Step 2 had united the tumor with the edema. Both steps after it reset the edema, and the last one had
    removed the tumor. Once step 2 was deleted, nothing named the united surface: "100% resected"."""
    first, second, last = both.data["stages"]
    mixed = both.made(both.edema, 20, record(both.tumor["id"], other=True))
    second["operations"] = [united(both.edema, mixed, "Falx tumor")]
    second["objects"] = [both.shows(both.tumor), both.shows(both.edema, mixed), both.shows(both.second)]
    reset = {"mesh_id": both.edema["id"], "reset": True, "before_version_id": mixed}
    between = last | {"id": "between", "name": "Between", "adjusted": [reset]}
    between["based_on"] = {"stage_id": second["id"], "updated_at": second["updated_at"]}
    between["objects"] = [both.shows(both.tumor), both.shows(both.edema), both.shows(both.second)]
    last["based_on"] = {"stage_id": "between", "updated_at": "2026-05-01T12:00:00.000Z"}
    last["operations"], last["adjusted"] = [taken_out(both.tumor)], [reset]
    last["objects"] = [both.shows(both.edema), both.shows(both.second)]
    both.data["stages"] = [first, between, last]
    unknown = ["3 | Falx tumor | ", "3 | Second tumor | 1.0"]
    assert left_in(rows_of(both)) == unknown
    told = both.browser.get(f"/plans/{both.plan['id']}").json()["tissue"]
    assert told[mixed] == record(both.tumor["id"], other=True)
    # The same once an operation has followed that
    chosen = {"hand": [{"mesh_id": both.edema["id"], "reconstruction": True, "before_version_id": mixed}]}
    last["operations"].append(operation("note", "Note", {}, [], []) | chosen)
    last["adjusted"] = []
    assert left_in(rows_of(both)) == unknown
    # Had it been the edema alone, the tumor was resected, whatever has become of the steps before
    before = both.edema["original_version"]["id"]
    last["operations"], last["adjusted"] = [taken_out(both.tumor)], [reset | {"before_version_id": before}]
    both.data["stages"] = [first, last]
    assert left_in(rows_of(both)) == ["2 | Falx tumor | 0", "2 | Second tumor | 1.0"]
    # A plan cannot name a version there that the case does not have
    last["adjusted"] = [reset | {"before_version_id": "gone"}]
    body = {"revision": both.plan["revision"], "data": plan_with(*both.data["stages"])}
    assert both.browser.put(f"/plans/{both.plan['id']}", body, 422).json()["missing"] == ["gone"]


def test_what_was_there_before_a_choice_by_hand_tells_how_a_tumor_was_divided(both):
    """Step 2 had divided the tumor. The last one reset it and removed it, and then its other part. Once step
    2 was deleted, the report and the table said "not known" where the workstation gave 100%."""
    first, _, last = both.data["stages"]
    tumor = both.tumor["id"]
    half = both.made(both.tumor, 10, record(tumor) | side(0, tumor))
    more = {"origin": "simulation", "plan_id": both.plan["id"], "parent_mesh_id": tumor}
    part = both.browser.mesh(both.case, **more, tissue=record(tumor) | side(1, tumor))
    reset = {"mesh_id": tumor, "reconstruction": True, "before_version_id": half}
    last["operations"] = [taken_out(both.tumor) | {"hand": [reset]}, taken_out(part)]
    last["objects"] = [both.shows(both.second)]
    last["based_on"] = {"stage_id": "deleted", "updated_at": "2026-05-01T12:00:00.000Z"}
    both.data["stages"] = [first, last]
    assert left_in(rows_of(both)) == ["2 | Falx tumor | 0", "2 | Second tumor | 1.0"]
    # Nothing tells that the two were all of it where a plan of before names no version there
    del reset["before_version_id"]
    assert left_in(rows_of(both)) == ["2 | Falx tumor | ", "2 | Second tumor | 1.0"]


def test_an_operation_tells_nothing_of_the_steps_before_it(both):
    """Both were taken out together in step 3. Then step 2, which had merged them, was set back to the
    anatomy: the second one was "100% resected" there, although nothing is done to it in that step."""
    names = (both.tumor["id"], both.second["id"])
    _, second, last = both.data["stages"]
    whole = both.made(both.tumor, 22.5, record(*names))
    second["operations"] = [both.merge(both.tumor, whole)]
    second["objects"] = [both.shows(both.tumor), both.shows(both.edema)]
    last["operations"], last["objects"] = [taken_out(both.tumor, whole)], [both.shows(both.edema)]
    gone = ["Falx tumor | 0", "Second tumor | 0"]
    before = ["2 | Falx tumor | 8.0", "2 | Second tumor | "]
    assert left_in(rows_of(both)) == [*before, *(f"3 | {row}" for row in gone)]
    # A step that was made from the resection goes on without them, also where it was moved in front of it
    closure = last | {"id": "closure", "name": "Closure", "kind": "custom", "operations": []}
    closure["based_on"] = {"stage_id": last["id"], "updated_at": last["updated_at"]}
    both.data["stages"] = [both.data["stages"][0], closure, second, last]
    there = [f"2 | {row}" for row in gone]
    assert left_in(rows_of(both))[:4] == [*there, "3 | Falx tumor | 8.0", "3 | Second tumor | "]


def test_a_part_that_is_lost_leaves_no_figure_beside_the_others(planned):
    """A part of 2 mL was merged back, and then the version from before was used: "25% resected"."""
    tumor, (_, second, last) = planned.tumor["id"], planned.data["stages"]
    skull = last["objects"][1]
    main = planned.left(cuboid((0, 0, 0), (20, 20, 15)), **side(0, tumor))
    more = {"origin": "simulation", "plan_id": planned.plan["id"], "parent_mesh_id": tumor}
    upper = cuboid((0, 0, 15), (20, 20, 20))
    part = planned.browser.mesh(planned.case, upper, **more, tissue=record(tumor) | side(1, tumor))
    version = part["original_version"]["id"]
    both_sides = {"pieces": [*side(0, tumor)["pieces"], *side(1, tumor)["pieces"]]}
    together = planned.left(cuboid((0, 0, 0), (20, 20, 19.9)), **both_sides)
    change = {"mesh_id": tumor, "before_version_id": main, "after_version_id": together}
    back = taken_out(part, type_="merge")
    second["operations"] = [back | {"changes": [change, *back["changes"]]}]
    second["objects"] = last["objects"] = [{"mesh_id": tumor, "version_id": together}, skull]
    assert left_in(rows_of(planned)) == ["2 | Falx tumor | 7.96"]
    last["objects"] = [{"mesh_id": tumor, "version_id": main}, skull]
    assert left_in(rows_of(planned)) == ["2 | Falx tumor | 7.96", "3 | Falx tumor | "]
    assert f"what is left is not known: {MISSING}" in text_of(planned, "pdf", "stages")
    # The part in the step, hidden there, or taken out
    for visible in (True, False):
        shown = {"mesh_id": part["id"], "version_id": version, "visible": visible, "transform": IDENTITY}
        last["objects"] = [{"mesh_id": tumor, "version_id": main}, skull, shown]
        assert left_in(rows_of(planned))[1:] == ([f"3 | Falx tumor | {'8.0' if visible else '6.0'}"])
    last["objects"], last["operations"] = last["objects"][:2], [taken_out(part)]
    assert left_in(rows_of(planned))[1:] == ["3 | Falx tumor | 6.0"]
    # An operation does not take out what it has made of the structure, whatever is shown of that
    made = {"mesh_id": part["id"], "before_version_id": None, "after_version_id": version}
    cut = taken_out(planned.tumor)
    second["operations"], second["objects"] = [], [skull]
    last["operations"], last["objects"] = [cut | {"changes": [made, *cut["changes"]]}], [skull]
    assert left_in(rows_of(planned)) == ["2 | Falx tumor | "]


@pytest.mark.parametrize("recorded", [True, False])
def test_a_complete_resection_after_a_merge_is_one_of_both_tumors(both, recorded):
    """Of the second one it was said that no operation had taken it out, because two bones were merged, or
    because the plan was from before there were records."""
    _, second, last = both.data["stages"]
    names = (both.tumor["id"], both.second["id"])
    whole = both.made(both.tumor, 22.5, record(*names) if recorded else None)
    mixed = both.made(both.edema, 20, record(other=True) if recorded else None)
    second["operations"] = [both.merge(both.tumor, whole)]
    second["objects"] = [both.shows(both.tumor, whole), both.shows(both.edema)]
    last["operations"] = [taken_out(both.tumor, whole)]
    last["objects"] = [both.shows(both.edema, mixed)]
    rows = ["3 | Falx tumor | 0", "3 | Second tumor | 0"]
    assert left_in(rows_of(both))[0 if recorded else 1 :] == rows
    text = text_of(both, "pdf", "summary")
    assert "no operation of this plan" not in text and "1.00 mL originally, 0.00 mL left" in text
    # Without that operation nothing tells where they are
    last["operations"] = []
    assert left_in(rows_of(both))[-2:] == ["3 | Falx tumor | ", "3 | Second tumor | "]


def test_joined_tumors_that_are_apart_again_are_told_with_what_they_have_then(both):
    """The table and the list of steps ended with the figure of both, from the step before."""
    names = (both.tumor["id"], both.second["id"])
    second = both.data["stages"][1]
    less = both.made(both.tumor, 12.5, record(*names))  # 5 of 9 mL
    second["objects"] = [both.shows(both.tumor, less), both.shows(both.edema)]
    assert left_in(rows_of(both)) == [
        "2 | Falx tumor and Second tumor | 5.0",
        "3 | Falx tumor | 8.0",
        "3 | Second tumor | 1.0",
    ]
    text = text_of(both, "pdf", "stages")
    assert "Falx tumor after this step: 0% resected, simulated (8.00 mL originally, 8.00 mL left)" in text
    # Joined with nothing taken out they are as whole as apart
    whole = both.made(both.tumor, 22.5, record(*names))
    second["objects"] = [both.shows(both.tumor, whole), both.shows(both.edema)]
    assert left_in(rows_of(both)) == []


# --------------------------------------------------------------- plans from before there were records


def test_an_older_plan_has_no_figure_for_what_its_surfaces_do_not_tell(both):
    """A tumor that such a plan has merged into another structure is not taken out, either."""
    _, second, last = both.data["stages"]
    old = both.made(both.tumor, 4, None)
    last["objects"][0]["version_id"] = old
    assert left_in(rows_of(both)) == ["3 | Falx tumor | ", "3 | Second tumor | 1.0"]
    untouched = ["2 | Falx tumor | 8.0"]
    for kept, name, others in (
        (both.tumor, "Falx tumor and Second tumor", []),
        (both.edema, "Second tumor", untouched),
    ):
        joined = both.made(kept, 22.5, None)
        second["operations"] = [both.merge(kept, joined)]
        for stage in (second, last):
            shown = [both.shows(mesh) for mesh in (both.tumor, both.edema) if mesh is not kept]
            stage["objects"] = [*shown, both.shows(kept, joined)]
        assert left_in(rows_of(both)) == [*others, f"2 | {name} | "], name
        said = f"of {name} are not known: the surface was stored before NeurOptra recorded"
        assert said in text_of(both, "pdf", "summary"), name


def test_an_older_part_or_copy_of_a_tumor_leaves_its_figures_open(planned):
    """Nothing tells the one from the other. What an older plan has taken out is still gone."""
    more = {"origin": "simulation", "plan_id": planned.plan["id"], "parent_mesh_id": planned.tumor["id"]}
    piece = planned.browser.mesh(planned.case, cuboid((0, 0, 0), (9, 9, 9)), **more)
    cavity = planned.browser.mesh(
        planned.case, cuboid((0, 0, 0), (20, 20, 15)), **(more | {"structure": "cavity"})
    )
    skull, last = planned.data["stages"][2]["objects"][1], planned.data["stages"][2]
    shown = [
        {"mesh_id": mesh["id"], "version_id": mesh["original_version"]["id"], "visible": True}
        | {"transform": IDENTITY}
        for mesh in (piece, cavity)
    ]
    last["objects"] = [skull, *shown]
    assert left_in(rows_of(planned)) == ["3 | Falx tumor | "]
    last["objects"] = [skull, shown[1]]
    gone = {"mesh_id": planned.tumor["id"], "before_version_id": planned.rest, "after_version_id": None}
    last["operations"] = [operation("resect", "Resect the tumor", {}, [], [gone])]
    assert left_in(rows_of(planned)) == ["3 | Falx tumor | 0"]


def test_the_operations_of_an_older_plan_tell_what_was_united_and_divided(both):
    """A tumor that the panel had united with another one counted as resected once it was taken out of the
    step, although the other one still had it. So did one of which a part was lost."""
    _, second, last = both.data["stages"]
    old = both.made(both.tumor, 15, None)
    less = {"mesh_id": both.tumor["id"], "before_version_id": both.tumor["original_version"]["id"]}
    less["after_version_id"] = old
    united = operation("optimize", "Unite Second tumor with Falx tumor", {}, [], [less])
    second["operations"] = [united, taken_out(both.second, type_="remove")]
    for stage in (second, last):
        stage["objects"] = [both.shows(both.tumor, old), both.shows(both.edema)]
    assert left_in(rows_of(both)) == ["2 | Falx tumor and Second tumor | "]

    more = {"origin": "simulation", "plan_id": both.plan["id"], "parent_mesh_id": both.tumor["id"]}
    piece = both.browser.mesh(both.case, cuboid((0, 0, 0), (9, 9, 9)), **more)
    new = {"mesh_id": piece["id"], "before_version_id": None}
    new["after_version_id"] = piece["original_version"]["id"]
    second["operations"] = [operation("separate", "Separate Falx tumor", {}, [], [less, new])]
    second["operations"].append(taken_out(both.tumor, old))
    for stage in (second, last):
        stage["objects"] = [both.shows(both.second), both.shows(both.edema)]
    assert left_in(rows_of(both)) == ["2 | Falx tumor | ", "2 | Second tumor | 1.0"]
    second["operations"].append(taken_out(piece))
    assert left_in(rows_of(both)) == ["2 | Falx tumor | 0", "2 | Second tumor | 1.0"]


def test_a_tumor_that_is_gone_without_an_operation_that_took_it_out_has_no_figure(both):
    """The step that merged it was deleted, in a plan from before the surfaces told it. Or it was merged when
    it was no tumor yet."""
    last = both.data["stages"][2]
    others, untouched = [both.shows(mesh) for mesh in (both.tumor, both.edema)], "3 | Falx tumor | 8.0"
    for mixed, name in ((None, "older"), (record(other=True), "marked later")):
        last["objects"] = [others[0], both.shows(both.edema, both.made(both.edema, 20, mixed))]
        assert left_in(rows_of(both)) == [untouched, "3 | Second tumor | "], name
    assert f"1.00 mL originally, what is left is not known: {MISSING}" in text_of(both, "pdf", "stages")
    for type_, left in (("merge", ""), ("resect", "0")):
        last["operations"] = [taken_out(both.second, type_=type_)]
        assert left_in(rows_of(both)) == [untouched, f"3 | Second tumor | {left}"], type_
    # Also where every surface tells what is in it, and none has it
    last["operations"], last["objects"] = [], others
    assert left_in(rows_of(both)) == [untouched, "3 | Second tumor | "]


def test_a_plan_file_without_objects_or_operations_is_still_read(planned):
    stages = [{"id": "s1", "name": "Anatomy"}, {"id": "s2", "name": "Odd", "operations": [{"type": "merge"}]}]
    planned.data = plan_with(*stages)
    assert left_in(rows_of(planned)) == []
