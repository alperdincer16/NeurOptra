"""What a report says besides the measurements: what was moved, what the model lacks, and the same figures
in the table of the plan."""

from __future__ import annotations

import csv
import io
import re
from pathlib import Path
from typing import Any

import numpy as np
import pytest
from fake_imaging import box, cuboid, tract_file
from support import plan_with
from test_followup_geo import deformed
from test_followup_plans import scaling
from test_reports import IDENTITY, KINDS, Planned
from test_review_geo_backend import OTHER_GRID, register, review

from neuroptra import engine
from neuroptra.meshing import overlap
from neuroptra.models import MeshVersion
from neuroptra.services import plan_content
from neuroptra.services.wording import amount

__all__ = ["deformed"]  # a fixture


@pytest.fixture
def planned(alice, rt) -> Planned:
    return Planned(alice, rt)


def text_of(planned: Planned, kind: str, *chapters: str, **values: Any) -> str:
    planned.save()
    return " ".join(planned.pages(kind, sections=chapters, **values)).replace(" | ", " ")


def placed(*, shift=(0, 0, 0), scale: float = 1, turn: float = 0) -> list[float]:
    """What the tools store for the tumor: turned and resized around its center, then moved."""
    angle, middle = np.radians(turn), np.array((10.0, 10.0, 10.0))
    linear = scale * np.array(
        [[np.cos(angle), -np.sin(angle), 0], [np.sin(angle), np.cos(angle), 0], [0, 0, 1]]
    )
    transform = np.eye(4)
    transform[:3, :3], transform[:3, 3] = linear, middle - linear @ middle + np.array(shift, float)
    return transform.T.ravel().tolist()


# ------------------------------------------------------------------- structures that a plan moves


@pytest.mark.parametrize("kind", KINDS)
@pytest.mark.parametrize(
    ("how", "words"),
    [
        ({"shift": (0, 0, 12)}, "moved"),
        ({"turn": 30}, "moved"),
        ({"scale": 1.2}, "resized"),  # around its center, which shifts everything else of it
        ({"scale": 1.2, "shift": (5, 0, 0)}, "moved and resized"),
    ],
    ids=["moved", "turned", "resized", "both"],
)
def test_a_structure_that_a_plan_has_moved_is_not_unchanged(planned, kind, how, words):
    """The tool says that the structure is marked as simulated in reports. Only a picture said so."""
    first, second, last = planned.data["stages"]
    last["operations"], last["objects"][0]["version_id"] = [], first["objects"][0]["version_id"]
    before = text_of(planned, kind, "structures", "summary", "stages")
    assert "Changed in step" in before and f"Falx tumor {words}" not in before
    for stage in (first, second):  # the third one puts it back
        stage["objects"][0]["transform"] = placed(**how)
    assert f"{words.capitalize()} in steps 1 and 3" in text_of(planned, kind, "structures")
    # In the table of steps and with the step, which has no operation
    assert f"Falx tumor {words}" in text_of(planned, kind, "summary")
    steps = text_of(planned, kind, "stages")
    assert f"By hand: Falx tumor {words}, simulated" in steps
    assert "before any surgical step" not in steps


def test_an_operation_on_a_structure_that_was_moved_does_not_put_it_back(planned):
    """It works where the structure is shown, and its result starts there without a transform."""
    first, second, last = planned.data["stages"]
    for stage in (first, second):
        stage["objects"][0]["transform"] = placed(shift=(0, 0, 12))
    assert "Changed in step 3, moved in step 1 " in text_of(planned, "pdf", "structures")
    # Moved and changed in the same step, the operation is all that still tells where it was put
    first["objects"][0]["transform"] = second["objects"][0]["transform"] = IDENTITY
    moved = {"mesh_id": planned.tumor["id"], "transform": placed(shift=(0, 0, 12))}
    last["operations"][0]["hand"] = [moved]
    assert "Changed in step 3, moved in step 3 " in text_of(planned, "pdf", "structures")
    # Where an operation puts a new part is no work by hand
    last["operations"][0] |= {"hand": []}
    last["operations"][0]["changes"][0] |= {"before_version_id": None}
    last["objects"][0]["transform"] = placed(shift=(0, 0, 12))
    first["objects"], second["objects"] = first["objects"][1:], second["objects"][1:]
    assert "Created in step 3 " in text_of(planned, "pdf", "structures")


@pytest.mark.parametrize("kind", KINDS)
def test_the_volume_as_reconstructed_is_not_called_the_original_one(planned, kind):
    """It is that of the surface the plan is built on, which a person can have corrected before."""
    corrected = planned.browser.mesh_version(planned.skull, cuboid((0, 0, 0), (50, 60, 50)), kind="edited")
    for stage in planned.data["stages"]:
        stage["objects"][1]["version_id"] = corrected["id"]
    planned.data["stages"][1]["operations"] = []
    text = text_of(planned, kind, "structures")
    assert "Volume as reconstructed" in text and "Original volume" not in text and "150.0 mL" in text


# ------------------------------------------------------------------- structures the model does not have

ABSENT = "Not part of the model: {}. Distances and conflicts say nothing about them."
CRITICAL = [
    "brainstem",
    "ventricles",
    "functional area",
    "arteries",
    "veins",
    "dural venous sinuses",
    "cranial nerves",
    "white matter tracts",
]


@pytest.mark.parametrize("kind", KINDS)
def test_a_report_names_the_critical_structures_that_the_model_lacks(planned, kind):
    """Without them, a path without a conflict looks like the result of a check."""
    assert ABSENT.format(", ".join(CRITICAL)) in text_of(planned, kind, "trajectories")
    arteries = planned.browser.mesh(planned.case, cuboid((0, 0, 0), (5, 5, 5)), structure="arteries")
    # Nothing was compared with a structure that is in the case only
    assert ABSENT.format(", ".join(CRITICAL)) in text_of(planned, kind, "trajectories")
    version = {"mesh_id": arteries["id"], "version_id": arteries["original_version"]["id"]}
    planned.data["stages"][0]["objects"].append(version | {"visible": False, "transform": IDENTITY})
    rest = [name for name in CRITICAL if name != "arteries"]
    assert ABSENT.format(", ".join(rest)) in text_of(planned, kind, "trajectories")
    # Fiber tracts have no surface, and every path is compared with them
    planned.browser.upload(planned.case, {"a.npz": tract_file()})
    assert ABSENT.format(", ".join(rest[:-1])) in text_of(planned, kind, "trajectories")


def test_a_report_of_the_spine_names_what_matters_there(alice, rt):
    planned = Planned(alice, rt, region="spine_lumbar")
    expected = ABSENT.format("spinal canal, spinal cord, nerve roots, spinal vessels")
    assert expected in text_of(planned, "pdf", "trajectories")


# --------------------------------------------------------------------- the same figures in the table


def rows_of(planned: Planned) -> list[dict[str, str]]:
    planned.save()
    content = planned.browser.get(f"/plans/{planned.plan['id']}/measurements.csv").content
    return list(csv.DictReader(io.StringIO(content.decode("utf-8-sig"))))


def short(rows: list[dict[str, str]], *columns: str) -> list[str]:
    return [" | ".join(row[name] for name in columns) for row in rows]


def test_the_table_has_the_paths_the_resection_and_the_surfaces_of_the_report(planned):
    """It had the measurements alone, although the report of the same plan prints all of these."""
    rows = rows_of(planned)
    assert [row["Kind"] for row in rows[:5]] == [*["Measurement"] * 2, *["Result of an operation"] * 3]
    by_kind = {
        kind: [row for row in rows if row["Kind"] == kind] for kind in ("Path", "Resection", "Surface")
    }
    assert sum(map(len, by_kind.values())) == len(rows) - 5
    assert short(by_kind["Path"], "Step number", "Label", "Value", "Unit", "Path") == [
        "2 | To the tumor center: Length | 70.0 | mm | To the tumor center",
        "2 | To the tumor center: Angle to the sagittal plane | 0.0 | ° | To the tumor center",
        "2 | To the tumor center: Angle to the coronal plane | 0.0 | ° | To the tumor center",
        "2 | To the tumor center: Angle to the axial plane | 90.0 | ° | To the tumor center",
    ]
    points = "Points (x y z in mm; x right, y anterior, z superior)"
    assert by_kind["Path"][0][points] == "10.00 10.00 80.00; 10.00 10.00 10.00"
    assert short(by_kind["Resection"], "Step number", "Label", "Value", "Unit", "Anatomy") == [
        "3 | Falx tumor: Volume at the start | 8.0 | mL | Original",
        "3 | Falx tumor: Volume left | 2.0 | mL | Simulated",
        "3 | Falx tumor: Extent of resection | 75.0 | % | Simulated",
    ]
    surfaces = short(by_kind["Surface"], "Step number", "Label", "Value", "Anatomy", "Surface", "Source")
    assert surfaces == [
        "1 | Falx tumor: Volume | 8.0 | Original | Original | Manual",
        "1 | Falx tumor: Surface area | 24.0 | Original | Original | Manual",
        "1 | Skull: Volume | 210.0 | Original | Original | Manual",
        "1 | Skull: Surface area | 214.0 | Original | Original | Manual",
        "2 | Skull: Volume | 207.0 | Simulated | Simulated | Manual",
        "2 | Skull: Surface area | 211.8 | Simulated | Simulated | Manual",
        "3 | Falx tumor: Volume | 2.0 | Simulated | Simulated | Manual",
        "3 | Falx tumor: Surface area | 12.0 | Simulated | Simulated | Manual",
    ]
    text = text_of(planned, "pdf", "summary", "trajectories", "structures")
    for figure in ("70.0 mm", "90.0°", "8.00 mL originally, 2.00 mL left", "75%", "210.0 mL"):
        assert figure in text, figure


def test_the_table_says_what_a_plan_has_moved_or_resized(planned):
    """A surface that was resized evenly has another area. That of a stretched one depends on its shape."""
    first, second, last = planned.data["stages"]
    last["operations"], last["objects"][0]["version_id"] = [], first["objects"][0]["version_id"]
    second["objects"][0]["transform"] = placed(scale=2)
    last["objects"][0]["transform"] = [2, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]
    rows = [row for row in rows_of(planned) if row["Kind"] == "Surface" and row["Structures"] == "Falx tumor"]
    assert short(rows, "Step number", "Label", "Value", "Surface", "Anatomy") == [
        "1 | Falx tumor: Volume | 8.0 | Original | Original",
        "1 | Falx tumor: Surface area | 24.0 | Original | Original",
        "2 | Falx tumor: Volume | 64.0 | Simulated | Simulated",
        "2 | Falx tumor: Surface area | 96.0 | Simulated | Simulated",
        "3 | Falx tumor: Volume | 16.0 | Simulated | Simulated",
        "3 | Falx tumor: Surface area (stretched, not known) |  | Simulated | Simulated",
    ]


def test_the_table_gives_a_resection_in_the_size_that_was_reconstructed(planned):
    """Resizing a tumor by hand is no resection, and the operation took it in the size that it had then."""
    shown = planned.data["stages"][2]["objects"][0]
    shown["version_id"] = planned.left(cuboid((0, 0, 0), (20, 20, 5)), scale=8)
    resized = "(in its size before it was resized by hand)"
    rows = [row for row in rows_of(planned) if row["Kind"] == "Resection"]
    assert short(rows, "Label", "Value", "Anatomy") == [
        f"Falx tumor: Volume at the start {resized} | 8.0 | Original",
        f"Falx tumor: Volume left {resized} | 0.25 | Simulated",
        f"Falx tumor: Extent of resection {resized} | 96.875 | Simulated",
    ]
    # Parts of different sizes were joined in it. Nothing tells how much of the tumor that is.
    shown["version_id"] = planned.left(cuboid((0, 0, 0), (20, 20, 5)), scale=None)
    unknown = "(not known: parts that overlap or have different sizes were joined)"
    rows = [row for row in rows_of(planned) if row["Kind"] == "Resection"]
    assert short(rows, "Label", "Value", "Anatomy") == [
        "Falx tumor: Volume at the start | 8.0 | Original",
        f"Falx tumor: Volume left {unknown} |  | Simulated",
        f"Falx tumor: Extent of resection {unknown} |  | Simulated",
    ]


def test_the_table_does_not_say_that_all_is_gone_while_something_is_left(planned):
    """The report says "> 99%" then. Rounded to four digits the number would be 100."""
    crumb = cuboid((0, 0, 0), (0.1, 0.1, 0.1))
    made = planned.browser.mesh_version(planned.tumor, crumb, kind="simulated", plan_id=planned.plan["id"])
    planned.data["stages"][2]["objects"][0]["version_id"] = made["id"]
    extent = [row["Value"] for row in rows_of(planned) if row["Label"].endswith("Extent of resection")]
    assert len(extent) == 1 and 99.9 < float(extent[0]) < 100
    assert "> 99%" in text_of(planned, "pdf", "summary")


# --------------------------------------------------------------- what a volume and a place do not tell


def pages_of(browser: Any, case: str, kind: str) -> str:
    """The report of a plan that shows what the case has."""
    planned = Planned.__new__(Planned)
    planned.browser, planned.case, planned.plan = browser, case, browser.plan(case)
    return " ".join(planned.pages(kind)).replace(" | ", " ")


@pytest.mark.parametrize("kind", KINDS)
def test_a_registration_that_nobody_accepted_is_called_so(alice, deformed, kind):
    """The deformed copy was "not aligned", as if nobody had ever tried."""
    text = pages_of(alice, deformed.case, kind)
    assert "Registration not accepted" in text and "Not aligned with the reference images: " in text
    review(alice, deformed.registration, "accepted")
    text = pages_of(alice, deformed.case, kind)
    assert "Registration not accepted" not in text and "Registered (deformable)" in text


@pytest.mark.parametrize("kind", KINDS)
def test_a_volume_says_when_the_size_of_its_series_was_changed(alice, kind):
    """The segmentation and the model say so. The report printed the volume alone."""
    case = alice.case()
    fixed = alice.series(case, "T1C", frame="1.1")["id"]
    moving = alice.series(case, "FLAIR", seed=1, frame="2.2", affine=OTHER_GRID)["id"]
    drawn = alice.draw(alice.segmentation(case, moving), box()).json()
    alice.mesh(case, name="Plate")
    engine.overrides["imaging.registration:register"] = scaling
    review(alice, register(alice, moving, fixed, "affine"), "accepted")
    alice.job(alice.post(f"/segmentations/{drawn['id']}/mesh", {}, 202).json())
    text = pages_of(alice, case, kind)
    assert text.count("mL, 12.5% larger than in the scan") == 1
    [mesh] = [item for item in alice.get(f"/cases/{case}/meshes").json() if item["name"] != "Plate"]
    shown = {"mesh_id": mesh["id"], "version_id": mesh["current_version"]["id"], "visible": True}
    step = {"id": "s1", "name": "Anatomy", "kind": "initial", "updated_at": "1"}
    plan = alice.plan(case, plan_with(step | {"objects": [shown | {"transform": IDENTITY}]}))
    table = alice.get(f"/plans/{plan['id']}/measurements.csv").text
    assert f"{mesh['name']}: Volume (12.5% larger than in the scan)," in table


@pytest.mark.parametrize("kind", KINDS)
def test_a_volume_says_when_parts_of_the_surface_can_count_twice(alice, monkeypatch, kind):
    case = alice.case()
    monkeypatch.setattr(overlap, "_PAIRS", 0)  # as if it took too long to measure what they share
    one, other = cuboid(), cuboid((5, 5, 5), (15, 15, 15))
    points, faces = (one.vertices, other.vertices), (one.faces, other.faces + 8)
    alice.mesh(case, type(one)(np.concatenate(points), np.concatenate(faces)), name="Double")
    alice.mesh(case, name="Single")
    text = pages_of(alice, case, kind)
    assert "can count that more than once: Double." in text
    assert text.count("mL, can count parts of it twice") == 1


@pytest.mark.parametrize("kind", KINDS)
def test_a_resection_says_when_its_volumes_can_count_parts_twice(planned, rt, kind):
    assert "count parts" not in text_of(planned, kind, "summary", "stages")
    with rt.db.write() as db:
        version = db.get(MeshVersion, planned.tumor["original_version"]["id"])
        version.quality = {**version.quality, "overlap_mm3": None}
    text = text_of(planned, kind, "summary", "stages")
    assert text.count("8.00 mL originally, 2.00 mL left, can count parts of it twice") == 2
    labels = [row["Label"] for row in rows_of(planned) if row["Kind"] in ("Resection", "Surface")]
    marked = [label for label in labels if label.endswith(" (can count parts of it twice)")]
    assert [label for label in labels if label.startswith("Falx tumor: ") and "area" not in label] == marked
    assert len(marked) == 5


def test_a_crumb_is_not_nothing():
    assert [amount(value, "mL") for value in (0, 0.0049, 0.005, 0.02)] == [
        "0.00 mL",
        "less than 0.01 mL",
        "0.01 mL",
        "0.02 mL",
    ]
    assert amount(0.001, "mm") == "0.0 mm"


# ------------------------------------------------------------------------ the settings of an operation

WORKSTATION = Path(__file__).parents[3] / "frontend/src/workstation"
CLEAR = {"technique", "method", "side"}  # whose own name says what they are


def settings_of_the_workstation() -> set[tuple[str, str]]:
    """The fields of everything that an operation stores as its parameters, each with its type."""
    found: set[tuple[str, str]] = set()
    fields = re.compile(r"^export interface (\w+)[^{]*\{(.*?)\}\n", re.MULTILINE | re.DOTALL)
    surgery = (WORKSTATION / "state/surgery.ts").read_text("utf-8")
    for name, body in fields.findall(re.sub(r"/\*.*?\*/", "", surgery, flags=re.DOTALL)):
        if name.endswith("Params") or name in ("Outline", "SpineBox"):
            found |= set(re.findall(r"(\w+)\??: ([^;]+)", re.sub(r"\{[^}]*\}", "object", body)))
    for file in WORKSTATION.rglob("*.ts"):
        if not file.name.endswith((".test.ts", ".fixtures.ts")):
            for body in re.findall(r"params: \{ ([^{}.]+(?:\.id[^{}.]*)*) \}", file.read_text("utf-8")):
                found |= {(part.split(":")[0].strip(), "number") for part in body.split(",")}
    return found


def example(of: str) -> Any:
    words = re.search(r"'([^']+)'", of)
    if words and "[" not in of:
        return words.group(1)
    plain = {"number": 3.5, "boolean": True, "string": "Something", "string[]": ["a" * 32]}
    return plain.get(of.strip(), [[1, 2, 3]])


def test_a_report_knows_every_setting_that_an_operation_stores():
    """A new one needs its words in _LABELS of services/plan_content.py, or has to stand in _TECHNICAL there.

    "Reflect flap ... Cut before: Yes" is no setting of a surgeon.
    """
    settings = settings_of_the_workstation()
    names = {name for name, _ in settings}
    assert {"cutBefore", "kerfMm", "influence", "rimMm", "resumed", "openDeg", "mesh_id", "other_id"} <= names
    unknown = []
    for name, of in sorted(settings):
        key = re.sub(r"(?<=[a-z0-9])(?=[A-Z])", "_", name).lower()
        printed = plan_content._parameters({name: example(of)}, "Operation")
        if printed and key not in plan_content._LABELS and key not in CLEAR:
            unknown.append((name, printed))
    assert unknown == []
