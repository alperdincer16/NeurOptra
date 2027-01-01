"""What a surface that a plan makes says of the tumors: how it is stored, and the figures that it gives."""

from __future__ import annotations

from typing import Any

import pytest
from fake_imaging import cuboid
from support import plan_with
from test_last_reports import rows_of, short, text_of
from test_reports import IDENTITY, KINDS, Planned, operation

from neuroptra.models import MeshVersion


def record(*tumors: str, scale: float | None = 1, other: bool = False) -> dict[str, Any]:
    return {"scale": scale, "tumors": list(tumors), "other": other}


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
    copy = alice.post(f"/cases/{planned.case}/duplicate", wanted, 201).json()["id"]
    [tumor] = [item for item in alice.get(f"/cases/{copy}/meshes").json() if item["structure"] == "tumor"]
    versions = alice.get(f"/meshes/{tumor['id']}/versions").json()
    assert tumor["id"] != planned.tumor["id"]
    assert [item["quality"]["tissue"] for item in versions if item["kind"] == "simulated"] == [
        record(tumor["id"])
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
        tissue=record(tumor),
    )
    shown = {"mesh_id": piece["id"], "version_id": piece["original_version"]["id"], "visible": True}
    planned.data["stages"][2]["objects"].append(shown | {"transform": IDENTITY})
    planned.save()
    assert left_in(rows_of(planned)) == ["3 | Falx tumor | 6.0"]
    copy = alice.post(f"/plans/{planned.plan['id']}/duplicate", {"name": "Copy"}, 201).json()
    [own] = [
        item
        for item in alice.get(f"/cases/{planned.case}/meshes", params={"plan_id": copy["id"]}).json()
        if item["plan_id"] == copy["id"]
    ]
    assert own["id"] != piece["id"] and own["original_version"]["quality"]["tissue"] == record(tumor)
    planned.plan, planned.data = copy, alice.get(f"/plans/{copy['id']}").json()["data"]
    assert left_in(rows_of(planned)) == ["3 | Falx tumor | 6.0"]


# ------------------------------------------------------------------------ the figures it gives


def left_in(rows: list[dict[str, str]]) -> list[str]:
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
    assert "100%" not in text and "mL left" not in text
    assert "1.00 mL originally, what is left is not known: another structure was joined with it" in text
    assert "8.00 mL" not in text  # nothing has happened to the other one


def test_merged_tumors_of_different_size_have_no_extent(both):
    names = (both.tumor["id"], both.second["id"])
    last = both.data["stages"][2]
    mixed = both.made(both.tumor, 40, record(*names, scale=None))
    last["objects"] = [both.shows(both.tumor, mixed)]
    rows = [row for row in rows_of(both) if row["Kind"] == "Resection"]
    unknown = "(not known: parts of different size were joined)"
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
    # With the original gone, all of the tumor is
    planned.data["stages"][2]["objects"] = planned.data["stages"][2]["objects"][1:]
    assert "8.00 mL originally, 0.00 mL left" in text_of(planned, kind, "summary", "stages")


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


# --------------------------------------------------------------- plans from before there were records


def test_an_older_plan_has_no_figure_for_what_its_surfaces_do_not_tell(both):
    """A tumor that such a plan has merged into another structure is not taken out, either."""
    _, second, last = both.data["stages"]
    old = both.made(both.tumor, 4, None)
    last["objects"][0]["version_id"] = old
    assert left_in(rows_of(both)) == ["3 | Falx tumor | "]
    for kept, name in ((both.tumor, "Falx tumor and Second tumor"), (both.edema, "Second tumor")):
        joined = both.made(kept, 22.5, None)
        second["operations"] = [both.merge(kept, joined)]
        for stage in (second, last):
            shown = [both.shows(mesh) for mesh in (both.tumor, both.edema) if mesh is not kept]
            stage["objects"] = [*shown, both.shows(kept, joined)]
        assert left_in(rows_of(both)) == [f"2 | {name} | "], name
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
    assert left_in(rows_of(planned)) == ["3 | Falx tumor | 0"]


def test_a_plan_file_without_objects_or_operations_is_still_read(planned):
    stages = [{"id": "s1", "name": "Anatomy"}, {"id": "s2", "name": "Odd", "operations": [{"type": "merge"}]}]
    planned.data = plan_with(*stages)
    assert left_in(rows_of(planned)) == []
