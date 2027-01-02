"""What the server accepts as a plan: all that the workstation writes, and nothing that it cannot open.

The workstation opens the last plan of a case by itself. One plan with a structure that had no `transform`
was enough, and nobody could open the case any more.
"""

from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any

import pytest
from fake_imaging import cuboid
from sqlalchemy import update
from support import Browser

from neuroptra.errors import ApiError
from neuroptra.models import PlanVersion
from neuroptra.runtime import Runtime
from neuroptra.services import plans

TYPES = Path(__file__).resolve().parents[3] / "frontend" / "src" / "lib" / "api" / "types.ts"
Data = dict[str, Any]

NOW = "2026-12-28T16:29:27.002Z"
IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]
CAMERA: Data = {"position": [0, 300, 0], "target": [0, 0, 0], "up": [0, 0, 1], "fov": 28}
CAMERA |= {"orthographic": False, "orthoHeight": 200}


def shown(mesh_id: str, version_id: str, **values: Any) -> Data:
    look = {"visible": True, "opacity": 1, "color": "#e8dcc0", "wireframe": False, "locked": False}
    place = {"transform": IDENTITY, "flap": None, "material": "bone"}
    return {"mesh_id": mesh_id, "version_id": version_id} | look | place | values


def measured(kind: str, value: float, unit: str, points: list[Any], *versions: str, **values: Any) -> Data:
    about = {"id": f"measured-{kind}", "type": kind, "label": "", "created_at": NOW}
    source = {"basis": "original", "source": "model", "mesh_version_ids": list(versions)}
    return about | {"points": points, "value": value, "unit": unit} | source | values


def path(purpose: str, name: str, points: list[Any], implant: Data | None = None) -> Data:
    corridor = {"shape": "none" if implant else "cone", "entry_radius_mm": 9, "target_radius_mm": 4}
    look = {"color": "#f2c14e", "visible": True, "preferred": not implant}
    about = {"id": f"path-{purpose}", "name": name, "purpose": purpose, "notes": "", "created_at": NOW}
    return about | look | {"corridor": corridor, "implant": implant, "points": points}


def written(skull: str, intact: str, cut: str, flap: str, flat: str, turned: str) -> Data:
    """Two steps with one of everything, in the form in which the workstation stores them."""
    approach = path("surgical", "Trajectory 1", [[60, 0, 60], [0, 0, 0]])
    screw = {"kind": "screw", "diameter_mm": 5.5, "length_mm": 40}
    screw |= {"head_diameter_mm": 13, "head_length_mm": 14}
    electrode = {"kind": "electrode", "diameter_mm": 1.3, "contacts": 8, "contact_length_mm": 1.5}
    electrode |= {"contact_spacing_mm": 0.5, "tip_length_mm": 1.5}
    kept = {"kept_label": "Margin of Trajectory 1 to Skull", "mesh_transforms": [IDENTITY]}
    kept |= {"trajectory_id": approach["id"], "structure_id": skull}
    kept |= {"trajectory_shape": {key: approach[key] for key in ("points", "corridor", "implant")}}
    clip = {"id": "c1", "name": "Axial plane", "normal": [0, 0, -1], "constant": 0}
    clip |= {"enabled": True, "scope": None}
    note = {"id": "n1", "text": "Sylvian vein", "point": [1, 2, 3], "mesh_id": skull, "color": "#f2d06b"}
    first = {
        "id": "52eee095360e4265a728ca636e0e2411",
        "name": "Initial anatomy",
        "kind": "initial",
        "notes": "",
        "created_at": NOW,
        "updated_at": NOW,
        "based_on": None,
        "objects": [shown(skull, intact)],
        "camera": None,
        "clips": [clip, clip | {"id": "c2", "normal": [0.6, 0.8, 0], "constant": -12.5, "scope": [skull]}],
        "measurements": [
            measured("distance", 12.5, "mm", [[0, 0, 0], [12.5, 0, 0]], source="image"),
            measured("angle", 90, "°", [[0, 0, 0], [12.5, 0, 0], [12.5, 5, 0]], intact),
            measured("clearance", -0.4, "mm", [[2.63, 2.63, 2.63], [4, 4, 4]], intact, **kept),
        ],
        "annotations": [note | {"created_at": NOW}],
        "trajectories": [
            approach,
            path("screw", "Screw 1", [[10, 10, 10], [10, 50, 10]], screw),
            path("electrode", "Electrode 1", [[50, 0, 60], [0, 0, 0]], electrode),
        ],
        "operations": [],
    }
    fold = {"rest_version_id": flat, "hinge": [[0, 0, 0], [10, 0, 0]], "normal": [0, 0, 1]}
    fold |= {"direction": [0, 1, 0], "angle_deg": 120, "bend_radius_mm": 8}
    volume = {"key": "flap_volume", "label": "Flap", "value": 12, "unit": "mL", "basis": "simulated"}
    craniotomy = {
        "id": "4e8dffa5ce0b4a9181b752b18a9a5e43",
        "type": "craniotomy",
        "label": "Craniotomy",
        "at": NOW,
        "params": {"flap": "lift", "line": [[0, 0, 92], [10, 0, 91.5]]},
        "changes": [
            {"mesh_id": skull, "before_version_id": intact, "after_version_id": cut},
            {"mesh_id": flap, "before_version_id": None, "after_version_id": flat},
        ],
        "metrics": [volume],
        "hand": [{"mesh_id": skull, "version_id": intact, "transform": IDENTITY}],
    }
    # What a rescued plan keeps of an operation whose surfaces are lost
    rescued = {"id": "o2", "type": "resection", "label": "Resection", "at": NOW, "params": {}, "metrics": []}
    second = first | {
        "id": "9b69747738794ba8bf5c4e181d66c757",
        "name": "Craniotomy",
        "kind": "craniotomy",
        "based_on": {"stage_id": first["id"], "updated_at": NOW},
        "objects": [
            shown(skull, cut, opacity=0.35, transform=[*IDENTITY[:12], 5, 0, 0, 1]),
            shown(flap, turned, visible=False, flap=fold),
        ],
        "camera": CAMERA,
        # From the exposure panel, which marks no place
        "measurements": [measured("derived", 4.2, "cm²", [], cut, basis="simulated")],
        "operations": [craniotomy, rescued | {"changes": [{"mesh_id": skull}]}],
        "adjusted": [{"mesh_id": skull, "moved": True}],
    }
    return {
        "schema": 1,
        "stages": [first, second],
        "active_stage_id": second["id"],
        "viewpoints": [{"id": "v1", "name": "View 1", "camera": CAMERA}],
        "critical_mesh_ids": [skull],
        "acpc": {"ac": [0, 12, 0], "pc": [0, -12, 0], "midline": [0, 0, 30]},
    }


class Planning:
    """A case with a skull that was cut, the flap of the cut, and a plan that shows them."""

    def __init__(self, person: Browser) -> None:
        self.person, self.case = person, person.case()
        skull = person.mesh(self.case, structure="skull")
        self.plan = person.plan(self.case)
        self.address = f"/plans/{self.plan['id']}"
        step = {"kind": "simulated", "plan_id": self.plan["id"]}
        cut = person.mesh_version(skull, cuboid((0, 0, 0), (5, 5, 5)), **step)
        about = {"origin": "simulation", "plan_id": self.plan["id"], "name": "Flap"}
        flap = person.mesh(self.case, cuboid((1, 1, 1), (2, 2, 2)), **about)
        turned = person.mesh_version(flap, cuboid((1, 1, 2), (2, 2, 3)), **step)
        intact, flat = skull["original_version"]["id"], flap["original_version"]["id"]
        self.data = written(skull["id"], intact, cut["id"], flap["id"], flat, turned["id"])

    def create(self, data: Data, status: int = 201) -> Data:
        return self.person.post(f"/cases/{self.case}/plans", {"name": "Plan B", "data": data}, status).json()

    def save(self, data: Data, status: int = 200) -> Data:
        body = {"revision": self.plan["revision"], "data": data}
        answer = self.person.put(self.address, body, status).json()
        if status == 200:
            self.plan = answer
        return answer

    def stored(self) -> Data:
        return self.person.get(self.address).json()["data"]


@pytest.fixture
def planning(alice) -> Planning:
    return Planning(alice)


MISSING = object()


def changed(data: Data, place: str, value: Any = MISSING) -> Data:
    """The plan with another value at a place like ``stages.0.name``, or without what is there."""
    data = json.loads(json.dumps(data))  # as it is sent: no part of it is in two places
    *way, last = (int(key) if key.isdigit() else key for key in place.split("."))
    parent: Any = data
    for key in way:
        parent = parent[key]
    if value is MISSING:
        del parent[last]
    else:
        parent[last] = value
    return data


def test_a_plan_as_the_workstation_writes_it_is_stored_unchanged(planning):
    assert planning.create(planning.data)["data"] == planning.data
    planning.save(planning.data)
    assert planning.stored() == planning.data


# The workstation stops at any of these while it opens, draws, lists or stores a plan. They were found by
# taking one part after the other out of a plan, or by putting something else in its place.
NO_TEXT = (None, 5, [], {})
NO_LIST = (None, 5, "x", {})
NO_NUMBER = (None, "1", True, False, [], float("nan"), float("inf"), 10**400)
NO_POINT = (*NO_LIST, [], [1, 2], [1, 2, 3, 4], *([1, 2, value] for value in NO_NUMBER))
NO_VECTOR = (*NO_LIST, [], [1, 2], [1, 2, "3"])
NO_LAST = ([], *([value] for value in NO_NUMBER))
OBJECT, OPERATION = "stages.1.objects.0", "stages.1.operations.0"
MEASUREMENT, NOTE, CLIP = "stages.0.measurements.1", "stages.0.annotations.0", "stages.0.clips.0"
PATH, SCREW, ELECTRODE = (f"stages.0.trajectories.{number}" for number in range(3))
NEEDED: dict[str, tuple[Any, ...]] = {
    f"{OBJECT}.mesh_id": NO_TEXT,
    f"{OBJECT}.version_id": NO_TEXT,
    f"{OBJECT}.color": NO_TEXT,
    f"{OBJECT}.visible": (None, 0, "true"),
    f"{OBJECT}.opacity": (*NO_NUMBER, -0.1, 1.1),
    f"{OBJECT}.transform": (*NO_LIST, [*IDENTITY, 0], *([*IDENTITY[:15], *last] for last in NO_LAST)),
    f"{OPERATION}.params": (None, [], "x"),
    f"{OPERATION}.changes": (*NO_LIST, [None], ["x"]),
    f"{OPERATION}.metrics": (*NO_LIST, [None], ["x"]),
    f"{MEASUREMENT}.points": (*NO_LIST, *([[0, 0, 0], point] for point in NO_POINT)),
    f"{MEASUREMENT}.value": NO_NUMBER,
    f"{MEASUREMENT}.mesh_version_ids": (*NO_LIST, [None], [5]),
    f"{MEASUREMENT}.created_at": (None, 5, [], "", "yesterday"),
    f"{NOTE}.text": NO_TEXT,
    f"{NOTE}.point": NO_POINT,
    f"{PATH}.name": NO_TEXT,
    f"{PATH}.color": NO_TEXT,
    f"{PATH}.points": (*NO_LIST, [], [[0, 0, 0]], *([[0, 0, 0], point] for point in NO_POINT)),
    f"{PATH}.corridor": (None, "cone", []),
    f"{SCREW}.implant.kind": (None, "electrode", "plate", []),
    f"{SCREW}.implant.diameter_mm": NO_NUMBER,
    f"{SCREW}.implant.length_mm": NO_NUMBER,
    f"{ELECTRODE}.implant.diameter_mm": NO_NUMBER,
    f"{ELECTRODE}.implant.contacts": NO_NUMBER,
    f"{ELECTRODE}.implant.contact_length_mm": NO_NUMBER,
    f"{ELECTRODE}.implant.contact_spacing_mm": NO_NUMBER,
    f"{CLIP}.normal": NO_VECTOR,
    **{f"stages.1.camera.{name}": NO_VECTOR for name in ("position", "target", "up")},
    **{f"viewpoints.0.camera.{name}": NO_VECTOR for name in ("position", "target", "up")},
    **{f"acpc.{name}": NO_POINT for name in ("ac", "pc", "midline")},
}
# It can do without these, but not with something else in their place
OPTIONAL: dict[str, tuple[Any, ...]] = {
    "stages.0.name": ([], {}),
    "stages.1.camera": (5, "front", [], {}),
    f"{OPERATION}.label": ([], {}),
    f"{OPERATION}.changes.0.before_version_id": (5, [], {}),
    f"{OPERATION}.changes.0.after_version_id": (5, [], {}),
    f"{OPERATION}.metrics.0.label": ([], {}),
    f"{MEASUREMENT}.label": ([], {}),
    f"{SCREW}.implant": (5, "screw", [], {}),
    f"{CLIP}.name": ([], {}),
    f"{CLIP}.scope": (5, "x", {}, [None]),
    "viewpoints.0.name": ([], {}),
    "viewpoints.0.camera": (5, "front", [], {}),
    "acpc": (5, "x", [], {}),
}


def test_a_plan_that_the_workstation_cannot_open_is_refused(planning):
    plans.check_document(planning.data)
    wrong = [(place, value) for place, values in NEEDED.items() for value in (MISSING, *values)]
    wrong += [(place, value) for place, values in OPTIONAL.items() for value in values]
    for place, value in wrong:
        # The refusal names the key in the entry, however deep inside the mistake is
        [key] = re.findall(r"^(?:(?:stages|viewpoints)\.\d\.)?(?:\w+\.\d\.)?(\w+)", place)
        try:
            plans.check_document(changed(planning.data, place, value))
        except ApiError as refusal:
            assert refusal.status == 422 and f"needs a valid '{key}'" in refusal.detail, (place, value)
        else:
            pytest.fail(f"accepted: {place} = {value!r}")


def test_the_refusal_says_where_and_nothing_is_stored(planning):
    planning.save(planning.data)
    known = [planning.plan["id"]]
    for place, words in {
        f"{OBJECT}.transform": "Entry 1 of 'objects' in stage 2 of the plan needs a valid 'transform'.",
        f"{ELECTRODE}.points": "Entry 3 of 'trajectories' in stage 1 of the plan needs a valid 'points'.",
        "stages.1.camera.up": "Stage 2 of the plan needs a valid 'camera'.",
        "viewpoints.0.camera.up": "Entry 1 of 'viewpoints' in the plan needs a valid 'camera'.",
        "acpc.pc": "The plan needs a valid 'acpc'.",
    }.items():
        data = changed(planning.data, place)
        for refusal in (planning.create(data, 422), planning.save(data, 422)):
            assert (refusal["code"], refusal["detail"]) == ("validation_error", words)
    # Python reads this from JSON, a browser does not
    raw = json.dumps({"revision": planning.plan["revision"], "data": planning.data})
    raw = raw.replace('"value": 90', '"value": NaN')
    typed = {"Content-Type": "application/json"}
    planning.person.put(planning.address, content=raw.encode(), headers=typed, status=422)
    assert [plan["id"] for plan in planning.person.get(f"/cases/{planning.case}/plans").json()] == known
    assert planning.stored() == planning.data


def test_everything_else_stays_free(planning):
    """The workstation may add to its document without a change of the server, and leave out what it does
    not rely on."""
    skull, cut = (planning.data["stages"][1]["objects"][0][key] for key in ("mesh_id", "version_id"))
    look = {"visible": True, "opacity": 0.5, "color": "#ffffff", "transform": IDENTITY}
    way = {"name": "", "color": "#ffffff", "points": [[0, 0, 0], [1, 1, 1], [2, 2, 2]], "corridor": {}}
    # A pane without a size has a camera that is not finite. JSON writes null there, which the workstation
    # copes with: refusing it would lose the work of a session.
    lost = {"position": [None, 0, None], "target": [0, 0, 0], "up": [0, 0, 1]}
    stage = {
        "id": "a",
        "objects": [{"mesh_id": skull, "version_id": cut, "new": {"as": [None, "it is"]}} | look],
        "operations": [{"params": {}, "changes": [{}], "metrics": [{}]}],
        "measurements": [{"points": [], "value": 0, "mesh_version_ids": [], "created_at": "2026-12-28"}],
        "annotations": [{"text": "", "point": [0.5, -1e-9, 1e300]}],
        "trajectories": [way, way | {"implant": None}],
        "clips": [{"normal": [None, None, None]}],
        "camera": lost,
        "new": 1.5,
    }
    data = {"schema": 1, "stages": [stage], "viewpoints": [{}, {"camera": lost}], "critical_mesh_ids": []}
    planning.save(data | {"é": None})
    assert planning.stored() == data | {"é": None}


def test_a_plan_that_was_stored_before_still_opens(rt: Runtime, planning):
    """The check is for what comes in. What is there can be read, branched and copied with its case."""
    planning.save(planning.data)
    data = changed(planning.data, f"{OBJECT}.transform")
    with rt.db.write() as db:
        row = (PlanVersion.plan_id == planning.plan["id"], PlanVersion.revision == planning.plan["revision"])
        assert db.execute(update(PlanVersion).where(*row).values(data=plans.pack(data))).rowcount == 1
    assert planning.stored() == data
    person, case = planning.person, planning.case
    for how in ("branch", "duplicate"):
        copy = person.post(f"{planning.address}/{how}", {"name": how}, 201).json()["data"]
        assert "transform" not in copy["stages"][1]["objects"][0]
    copied = person.post(f"/cases/{case}/duplicate", {"include_plans": True}, 201).json()["id"]
    assert len(person.get(f"/cases/{copied}/plans").json()) == 3
    # But it does not come back as the newest revision, with which the workstation would open the case
    planning.save(planning.data)
    refusal = person.post(f"{planning.address}/restore", {"revision": planning.plan["revision"] - 1}, 422)
    assert "transform" in refusal.json()["detail"] and planning.stored() == planning.data


@pytest.mark.skipif(not TYPES.exists(), reason="the frontend is not part of this checkout")
def test_the_types_of_the_workstation_always_have_what_is_needed():
    """Otherwise the workstation could write a plan that is refused, and the work in it would be lost."""
    source = re.sub(r"/\*.*?\*/", "", TYPES.read_text(), flags=re.DOTALL)

    def always(interface: str) -> set[str]:
        body = re.search(rf"^export interface {interface} \{{(.*?)\}}$", source, re.DOTALL | re.MULTILINE)
        assert body, interface
        fields = re.findall(r"(?:^|;)\s*(\w+): ([^;]+)", body[1])  # an optional one has a question mark
        return {name for name, kind in fields if "| null" not in kind}

    interfaces = {"objects": "StageObject", "operations": "Operation", "measurements": "Measurement"}
    interfaces |= {"annotations": "Annotation", "trajectories": "Trajectory", "clips": "ClipPlane"}
    assert set(interfaces) == set(plans.STAGE_LISTS)
    for name, interface in interfaces.items():
        needed = {key for key, check in plans.ENTRIES[name].items() if not check(None)}
        assert needed and needed <= always(interface), name
