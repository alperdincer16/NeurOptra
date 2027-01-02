"""What a file or a report says about itself where the first tests of it stopped.

A picture of a planned screw, a model that was only moved, a series that lost its registration, a
model whose tumor was drawn again: each is easily taken for something that it is not.
"""

from __future__ import annotations

import json
import re
from copy import deepcopy
from typing import Any

import numpy as np
import pytest
from fake_imaging import box, cuboid
from support import plan_with
from test_exported_files import (
    OTHER_GRID,
    STEM,
    Models,
    Registered,
    archive,
    export,
    file_name_of,
    glb_document,
    nifti,
    stl_header,
    stl_records,
)
from test_registration_results import GRID, LARGER, SCALE, ball, register, review, scaling
from test_reports import IDENTITY, KINDS, Planned, measurement, operation, picture

from neuroptra import engine
from neuroptra.imaging.types import Mask, SegmentationOutcome
from neuroptra.models import Mesh, MeshVersion
from neuroptra.services import plan_content
from neuroptra.services.placement import Placement
from neuroptra.services.wording import METHOD

# ----------------------------------------------------------------- what the picture of a step shows

IMAGES = "Reconstruction from medical images."
SIMULATED = "Simulated surgical plan."
SCREW = {
    "kind": "screw",
    "diameter_mm": 6.5,
    "length_mm": 45,
    "head_diameter_mm": 13,
    "head_length_mm": 8,
}
LEAD = {
    "kind": "electrode",
    "diameter_mm": 1.27,
    "contacts": 4,
    "contact_length_mm": 1.5,
    "contact_spacing_mm": 0.5,
    "tip_length_mm": 1.5,
}


def path(corridor: str = "none", **values: Any) -> dict[str, Any]:
    width = {"shape": corridor, "entry_radius_mm": 8, "target_radius_mm": 5}
    described = {"id": "t1", "name": "Path", "purpose": "surgical", "points": [[0, 0, 60], [0, 0, 0]]}
    return described | {"visible": True, "corridor": width, "implant": None} | values


ORIGINS = {
    "Tumor": ("tumor", "imaging", "manual"),
    "Skull": ("skull", "imaging", "automated"),
    "Tract": ("tract", "imaging", "estimated"),
    "Plate": ("instrument", "imported", None),
}


class Scene:
    """A case with structures of every origin, and plans that show them."""

    def __init__(self, browser: Any, rt: Any) -> None:
        self.browser, self.case = browser, browser.case()
        self.meshes = {
            name: browser.mesh(self.case, name=name, structure=structure)
            for name, (structure, _, _) in ORIGINS.items()
        }
        with rt.db.write() as db:  # as if they had been built from segmentations
            for name, (_, origin, method) in ORIGINS.items():
                row = db.get(Mesh, self.meshes[name]["id"])
                assert row is not None
                row.origin, row.source_method = origin, method

    def version(self, name: str) -> str:
        return self.meshes[name]["original_version"]["id"]

    def show(self, *names: str, **values: Any) -> list[dict[str, Any]]:
        shown = {"visible": True, "transform": IDENTITY} | values
        return [{"mesh_id": self.meshes[n]["id"], "version_id": self.version(n)} | shown for n in names]

    def change(self, name: str, after: str | None) -> dict[str, Any]:
        return {"mesh_id": self.meshes[name]["id"], "before_version_id": self.version(name)} | {
            "after_version_id": after
        }

    def words(self, *steps: dict[str, Any], kind: str = "pdf") -> list[str]:
        """What a report says below the picture of each step, before the name of the picture."""
        stages = [{"id": f"s{n}", "name": f"Step {n}", "kind": "custom"} | s for n, s in enumerate(steps, 1)]
        plan = self.browser.plan(self.case, plan_with(*stages))
        images = [
            {"stage_id": stage["id"], "caption": f"picture of {stage['id']}", "png": picture()}
            for stage in stages
        ]
        planned = Planned.__new__(Planned)  # only for the way it asks for reports and reads them
        planned.browser, planned.plan = self.browser, plan
        text = " ".join(planned.pages(kind, images=images, sections=["stages"]))
        words = r"((?:Simulated|Imported|Reconstruction)[^.]*\.)? ?picture of (s\d+)"
        said = {step: found for found, step in re.findall(words, text)}
        return [said[stage["id"]] for stage in stages]


@pytest.fixture
def scene(alice, rt) -> Scene:
    return Scene(alice, rt)


@pytest.mark.parametrize("kind", KINDS)
def test_a_picture_with_a_planned_implant_is_not_a_reconstruction(scene, kind):
    """The anatomy is untouched, but the screw, the lead and the corridor are in no image."""
    skull = scene.show("Skull")
    planned = [
        path(purpose="screw", implant=SCREW),
        path(purpose="electrode", implant=LEAD),
        path("cylinder"),
        path("cone"),
    ]
    steps = [{"objects": skull, "trajectories": [item]} for item in planned]
    assert scene.words(*steps, kind=kind) == [SIMULATED] * 4
    # A line from entry to target is a mark, like a measurement, and what is hidden is not shown
    lines = [path(), path("cone", visible=False), path(implant=SCREW, visible=False)]
    steps = [{"objects": skull, "trajectories": [item]} for item in lines]
    assert scene.words({"objects": skull}, *steps, kind=kind) == [IMAGES] * 4


def test_an_implant_counts_in_every_step_that_shows_it(scene):
    """The table lists a trajectory with the step it came with; the later pictures show it as well."""
    objects, screw = scene.show("Skull"), path(purpose="screw", implant=SCREW)
    steps = [{"objects": objects}, *({"objects": objects, "trajectories": [screw]} for _ in range(2))]
    assert scene.words(*steps) == [IMAGES, SIMULATED, SIMULATED]


@pytest.mark.parametrize("kind", KINDS)
def test_a_picture_without_a_structure_that_was_taken_out_is_not_a_reconstruction(scene, kind):
    """A complete resection leaves an intact skull and nothing else that would say what happened."""
    removal = operation("remove", "Remove Tumor", {}, [], [scene.change("Tumor", None)])
    steps = (
        {"objects": scene.show("Tumor", "Skull")},
        {"objects": scene.show("Skull"), "operations": [removal]},
        {"objects": scene.show("Skull")},
    )
    assert scene.words(*steps, kind=kind) == [IMAGES, SIMULATED, SIMULATED]


def test_a_picture_of_a_step_that_changed_a_structure_is_not_a_reconstruction(scene):
    """Also when what is left of the structure is hidden."""
    plan = scene.browser.plan(scene.case)["id"]
    rest = scene.browser.mesh_version(
        scene.meshes["Tumor"], cuboid((0, 0, 0), (10, 10, 4)), kind="simulated", plan_id=plan
    )["id"]
    debulking = operation("resect", "Debulk", {}, [], [scene.change("Tumor", rest)])
    [hidden] = scene.show("Tumor", version_id=rest, visible=False)
    steps = (
        {"objects": scene.show("Tumor", "Skull")},
        {"objects": [hidden, *scene.show("Skull")], "operations": [debulking]},
        {"objects": [hidden | {"visible": True}, *scene.show("Skull")]},
    )
    assert scene.words(*steps) == [IMAGES, SIMULATED, SIMULATED]


@pytest.mark.parametrize("kind", KINDS)
def test_a_picture_says_what_is_estimated_or_imported(scene, kind):
    steps = [
        {"objects": scene.show("Skull") + scene.show("Tract", "Plate", visible=False)},
        {"objects": scene.show("Skull", "Tract") + scene.show("Plate", visible=False)},
        {"objects": scene.show("Skull", "Plate") + scene.show("Tract", visible=False)},
        {"objects": scene.show("Skull", "Tract", "Plate")},
        {"objects": scene.show("Plate") + scene.show("Skull", "Tract", visible=False)},
    ]
    assert scene.words(*steps, kind=kind) == [
        "Reconstruction from medical images.",
        "Reconstruction from medical images, partly estimated.",
        "Reconstruction from medical images, with imported models.",
        "Reconstruction from medical images, partly estimated, with imported models.",
        "Imported models.",
    ]


def test_a_case_without_images_has_pictures_of_imported_models(alice, rt):
    """Surfaces that somebody imported come from no image of this case, whatever they show."""
    planned = Planned(alice, rt)
    with rt.db.write() as db:
        for mesh in (planned.tumor, planned.skull):
            row = db.get(Mesh, mesh["id"])
            assert row is not None
            row.origin, row.source_method = "imported", None
    images = [{"stage_id": f"s{n}", "caption": f"Picture {n}", "png": picture()} for n in (1, 2)]
    text = " ".join(planned.pages("pdf", images=images, sections=["stages"]))
    assert "Imported models. Picture 1" in text and f"{SIMULATED} Picture 2" in text
    assert "Reconstruction from medical images" not in text


@pytest.mark.parametrize("kind", KINDS)
def test_a_picture_without_a_visible_surface_does_not_show_imported_models(scene, kind):
    """It shows the slices: the first look at a case whose images were uploaded, or all models hidden."""
    scene.browser.series(scene.case, "T1C")
    for objects in ([], scene.show("Tumor", "Skull", "Plate", visible=False)):
        assert scene.words({"objects": objects}, kind=kind) == [IMAGES]


@pytest.mark.parametrize("kind", KINDS)
def test_a_structure_that_was_taken_out_still_counts_once_its_model_is_deleted(scene, kind):
    """The workstation then stores the plan without it in any step. The step that took it out says so."""
    removal = operation("remove", "Remove Tumor", {}, [], [scene.change("Tumor", None)])
    unplugged = operation("remove", "Remove Plate", {}, [], [scene.change("Plate", None)])
    scene.browser.delete(f"/meshes/{scene.meshes['Tumor']['id']}")
    scene.browser.delete(f"/meshes/{scene.meshes['Plate']['id']}")
    skull = {"objects": scene.show("Skull")}
    steps = (skull, skull | {"operations": [removal]}, skull)
    assert scene.words(*steps, kind=kind) == [IMAGES, SIMULATED, SIMULATED]
    # A plate comes from no image. Without it the picture shows what the images do
    steps = (skull, skull | {"operations": [unplugged]}, skull)
    assert scene.words(*steps, kind=kind) == [IMAGES] * 3


# --------------------------------------------------------------------- the state a model file shows


def at(x: float, y: float, z: float) -> list[float]:
    """Where a step has put a model, column by column."""
    return [*IDENTITY[:12], x, y, z, 1]


ASIDE = at(100, 0, 0)


class States:
    """A skull in every state that it can be exported in."""

    def __init__(self, browser: Any, **values: Any) -> None:
        self.browser, self.case = browser, browser.case(**({"case_identifier": "NP-0042"} | values))
        self.skull = browser.mesh(self.case, name="Skull", structure="skull")
        plan = browser.plan(self.case)["id"]
        versions = [self.skull["original_version"]]
        for number, kind in enumerate(("edited", "simulated", "simulated")):
            shape = cuboid((0, 0, 0), (10, 10, 9 - number))
            versions.append(browser.mesh_version(self.skull, shape, kind=kind, plan_id=plan))
        self.original, self.edited, self.opened, self.closed = (
            {"mesh_version_id": version["id"]} for version in versions
        )
        self.moved = self.original | {"transform": ASIDE}

    def export(self, *items: dict[str, Any], **values: Any) -> Any:
        return export(self.browser, self.case, *items, **values)


@pytest.fixture
def states(alice) -> States:
    return States(alice)


def test_two_steps_of_a_plan_leave_files_that_can_be_told_apart(states):
    """Alone in a folder, both are a simulated skull. Only the number says which of the two it is."""
    names = {
        "original": "Skull",  # the one reconstruction, which never changes
        "edited": "Skull_edited_v2",
        "opened": "Skull_simulated_v3",
        "closed": "Skull_simulated_v4",
    }
    for what, name in names.items():
        for kind in ("stl", "ply", "glb"):
            response = states.export(getattr(states, what), format=kind)
            assert file_name_of(response) == f"NP-0042 {name}.{kind}"


@pytest.mark.parametrize("kind", ["stl", "ply", "glb"])
def test_one_version_at_two_positions_leaves_two_files_that_can_be_told_apart(states, kind):
    """Version 1 is the reconstruction. Where a step has put it, only a code in the name tells."""
    turned = [0, 1, 0, 0, -1, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]

    def name(place: list[float]) -> str:
        return file_name_of(states.export(states.original | {"transform": place}, format=kind))

    names = [name(place) for place in (at(100, 0, 0), at(0, 100, 0), at(0, 55, 0), turned)]
    pattern = rf"NP-0042 Skull_simulated_v1_moved_\d{{6}}\.{kind}"
    assert all(re.fullmatch(pattern, item) for item in names) and len(set(names)) == 4
    # The same state again, also when a calculation has left a trace in its numbers
    assert name(at(100, 0, 0)) == name(at(100 + 1e-9, -1e-9, 0)) == names[0]


@pytest.mark.parametrize("kind", ["stl", "ply", "glb"])
def test_joined_files_of_two_steps_can_be_told_apart(states, kind):
    """A tumor that no step has changed, and the skull as one step and the next have left it."""
    other = {"mesh_version_id": states.browser.mesh(states.case, name="Tumor")["current_version"]["id"]}

    def name(*items: dict[str, Any]) -> str:
        return file_name_of(states.export(*items, format=kind, combined=True))

    skulls = (states.opened, states.closed, states.moved, states.opened | {"transform": ASIDE})
    names = [name(skull, other) for skull in skulls]
    code = r"\d{6}"
    assert all(re.fullmatch(rf"NP-0042 models_partly_simulated_{code}\.{kind}", item) for item in names)
    assert len(set(names)) == len(skulls) and name(other, states.opened) == names[0]
    assert re.fullmatch(rf"NP-0042 models_partly_edited_{code}\.{kind}", name(states.edited, other))
    # The reconstructions of the case are what they are
    assert name(states.original, other) == f"NP-0042 models.{kind}"


def test_a_joined_file_keeps_every_word_that_its_name_needs(registered, rt):
    """There is room for 80 characters. What keeps a file from fitting the images stands at the end."""
    browser, case = registered.browser, registered.case
    apart = browser.series(case, "CT", seed=2, frame="3.3", affine=OTHER_GRID)["id"]
    changed = registered.mask(registered.reference, "Tumor")
    outdated, lies_apart = built(browser, changed), built(browser, registered.mask(apart, "Clot"))
    with rt.db.write() as db:
        row = db.get_one(MeshVersion, lies_apart["current_version"]["id"])
        row.quality = {"built_from": row.quality["built_from"] | {"method": "estimated"}}
    browser.draw(changed, box(stop=(5, 5, 4)))
    plate = browser.mesh(case, name="Plate")
    edited = browser.mesh_version(plate, cuboid((0, 0, 0), (3, 3, 3)))
    items = [current(outdated), current(lies_apart), {"mesh_version_id": edited["id"]}]
    name = file_name_of(export(browser, case, *items, items[0] | {"transform": ASIDE}, combined=True))
    words = "partly_estimated_edited_simulated_not_aligned_outdated"
    assert re.fullmatch(rf"C-1 models_{words}_\d{{6}}\.stl", name)


def test_the_formats_that_have_room_for_it_name_the_version(states):
    ply = states.export(states.closed, format="ply").content
    assert b"\ncomment KIND=simulated; SOURCE=imported; VERSION=4\n" in ply[:400]
    moved = states.export(states.moved, format="ply")
    code = file_name_of(moved).removesuffix(".ply")[-6:].encode()
    marks = b"KIND=simulated; SOURCE=imported; VERSION=1; MOVED=yes; STATE=" + code
    assert b"\ncomment " + marks + b"\n" in moved.content[:400]
    joined = states.export(states.original, states.moved, format="ply", combined=True)
    code = file_name_of(joined).removesuffix(".ply")[-6:].encode()
    marks = b"KIND=original+simulated; SOURCE=imported; STATE=" + code
    assert b"\ncomment " + marks + b"\n" in joined.content[:400]

    scene = (states.original, states.edited, states.opened)
    files = archive(states.export(*scene, format="obj", combined=True).content)
    lines = files["models.obj"].decode("ascii").splitlines()
    at = lines.index("o Skull_edited_v2")
    assert lines[at - 1] == "# KIND=edited; SOURCE=imported; VERSION=2"
    assert lines[lines.index("o Skull") - 1] == "# KIND=original; SOURCE=imported"

    nodes = glb_document(states.export(*scene, format="glb", combined=True).content)["nodes"][:3]
    assert [node["name"] for node in nodes] == ["Skull", "Skull, edited v2", "Skull, simulated v3"]
    assert [node["extras"].get("version") for node in nodes] == [None, "2", "3"]


@pytest.mark.parametrize("length", [46, 100])
def test_a_long_identifier_does_not_cut_off_what_a_file_shows(alice, length):
    """The name of a download has 120 characters. An identifier may have 100 of them."""
    identifier = ("Posterior-fossa-study-of-2026," * 4)[: length - 5] + "-0017"
    states = States(alice, case_identifier=identifier)
    name = file_name_of(states.export(states.opened | {"name": f"{STEM} of the left temporal lobe"}))
    stem = name.removesuffix(".stl")
    assert stem.endswith("_after_second_look_with_resid_simulated_v3") and len(stem) <= 120
    assert stem.startswith("Posterior-fossa-st") and "-0017 Left_temporal" in stem  # and whose it is
    # What has room for the whole identifier keeps it
    assert file_name_of(states.export(states.opened)) == f"{identifier} Skull_simulated_v3.stl"
    assert file_name_of(states.export(states.opened, states.closed)) == f"{identifier} models.zip"


def test_a_joined_file_says_that_its_surfaces_come_from_several_sources(alice, rt):
    """What was seen in the images and what was estimated: 80 bytes do not hold both words."""
    models = Models(alice, rt)
    joined = models.export(models.original, models.nerve, combined=True)
    assert file_name_of(joined) == "NP-0042 models_partly_estimated.stl"
    assert stl_header(joined.content).endswith("; UNIT=mm; KIND=original; SOURCE=estimated+")
    ply = models.export(models.original, models.nerve, combined=True, format="ply").content
    assert b"comment KIND=original; SOURCE=automated+estimated\n" in ply[:400]


def manifest_of(response: Any) -> dict[str, Any]:
    return json.loads(archive(response.content)["manifest.json"])


def test_name_header_list_and_audit_trail_agree_about_a_model_that_was_only_moved(alice, rt):
    """The version that is stored is the reconstruction. What was exported is the plan's."""
    models = Models(alice, rt)
    response = models.export(models.moved, models.edited, models.original)
    moved, edited, original = manifest_of(response)["models"]
    assert (moved["kind"], moved["stored_kind"], moved["version"]) == ("simulated", "original", 1)
    assert np.allclose(np.array(moved["transform_rows"])[:3, 3], (100, 0, 0))
    assert (edited["kind"], edited["stored_kind"]) == ("edited", "edited")
    assert (original["kind"], original["stored_kind"]) == ("original", "original")
    [name] = moved["files"]
    assert re.fullmatch(r"Skull_simulated_v1_moved_\d{6}\.stl", name)
    assert "KIND=simulated" in stl_header(archive(response.content)[name])
    [entry] = alice.get(f"/cases/{models.case}/audit?action=export.models").json()["items"]
    counted = {kind: entry["detail"].get(kind) for kind in ("original", "edited", "simulated")}
    assert counted == {"original": 1, "edited": 1, "simulated": 1}


# ------------------------------------------------------------------- where a file lies, and what fits it


@pytest.fixture
def registered(alice) -> Registered:
    return Registered(alice)


def built(browser: Any, segmentation: dict[str, Any]) -> dict[str, Any]:
    """The model of a segmentation, built now."""
    job = browser.job(browser.post(f"/segmentations/{segmentation['id']}/mesh", {}, 202).json())
    return browser.get(f"/meshes/{job['result']['mesh_id']}").json()


def current(mesh: dict[str, Any]) -> dict[str, Any]:
    return {"mesh_version_id": mesh["current_version"]["id"]}


def forget(rt: Any, *versions: dict[str, Any]) -> None:
    """As if they had been stored before versions kept what they were built from."""
    with rt.db.write() as db:
        for version in versions:
            row = db.get_one(MeshVersion, version["id"])
            how = {"name": "Surface", "version": "1"}  # they said that much, except the test's own surfaces
            kept = {name: value for name, value in row.quality.items() if name != "built_from"}
            row.quality = kept | {"algorithm": how}


def middle(points: np.ndarray) -> np.ndarray:
    return (points.min(axis=0) + points.max(axis=0)) / 2


def test_a_series_that_lost_its_registration_says_where_its_models_were_put(registered, tmp_path):
    """The FLAIR went along with the T2 of its examination, and stays there when that one is deleted."""
    browser, case = registered.browser, registered.case
    flair = browser.series(case, "FLAIR", seed=2, frame="2.2", affine=OTHER_GRID)["id"]
    browser.delete(f"/series/{registered.moved}")
    segmentation = registered.mask(flair)
    mesh = built(browser, segmentation)

    files = archive(registered.masks(segmentation).content)
    [entry] = json.loads(files["manifest.json"])["series"]
    assert entry["aligned"] is False
    assert "not aligned with the reference series" in entry["coordinates"]
    assert "not confirmed" in entry["coordinates"] and "to_world_rows" in entry["coordinates"]
    to_world = np.array(entry["to_world_rows"])
    assert np.allclose(to_world, [[1, 0, 0, 1], [0, 1, 0, 2], [0, 0, 1, 3], [0, 0, 0, 1]])
    mask = nifti(files[entry["files"][0]], tmp_path)
    inside = np.argwhere(np.asanyarray(mask.dataobj) > 0)
    center = (to_world @ mask.affine @ np.append(inside.mean(axis=0), 1))[:3]
    corners = stl_records(export(browser, case, current(mesh)).content)["corners"].reshape(-1, 3)
    assert np.allclose(middle(corners), center, atol=0.01)  # the matrix leads to the model
    [model, _] = manifest_of(export(browser, case, current(mesh), current(browser.mesh(case))))["models"]
    assert (model["aligned"], model["outdated"]) == (False, False)  # it fits its images, wherever they lie
    assert "not confirmed" in model["coordinates"] and "own series" not in model["coordinates"]

    [images] = manifest_of(browser.get(f"/series/{flair}/download?format=nifti"))["series"]
    assert images | {"files": []} == {key: entry[key] for key in images} | {"files": []}


def test_the_list_of_models_says_which_of_them_lie_elsewhere(registered):
    """The numbers of a model mean something in the case world only if its images have a place there."""
    browser, case = registered.browser, registered.case
    apart = browser.series(case, "CT", seed=2, frame="3.3", affine=OTHER_GRID)["id"]
    fits = built(browser, registered.mask(registered.reference, "Tumor"))
    follows = built(browser, registered.mask(registered.moved, "Edema"))
    lies_apart = built(browser, registered.mask(apart, "Clot"))
    imported = browser.mesh(case, name="Plate")
    chosen = [current(mesh) for mesh in (fits, follows, lies_apart, imported)]
    manifest = manifest_of(export(browser, case, *chosen))
    assert manifest["coordinates"].startswith("Case world: the coordinates of the reference series")
    tumor, edema, clot, plate = manifest["models"]
    for entry in (tumor, edema):
        assert (entry["aligned"], entry["outdated"]) == (True, False) and "coordinates" not in entry
    assert (clot["aligned"], clot["outdated"]) == (False, False)
    assert clot["coordinates"] == (
        "In the coordinates of its own series, which is not aligned with the reference series."
    )
    assert clot["files"] == ["Clot_not_aligned.stl"]
    assert (plate["aligned"], plate["outdated"]) == (None, None) and "imported" in plate["coordinates"]
    # A file without such a list says it itself, as far as there is room for it
    alone = export(browser, case, chosen[2], format="ply")
    assert file_name_of(alone) == "C-1 Clot_not_aligned.ply" and b"; ALIGNED=no\n" in alone.content[:400]
    joined = export(browser, case, *chosen[1:3], format="ply", combined=True)
    assert file_name_of(joined) == "C-1 models_partly_not_aligned.ply"
    assert b"; ALIGNED=partly\n" in joined.content[:400]
    assert b"ALIGNED" not in export(browser, case, chosen[0], format="ply").content[:400]

    # The registration is taken back: the model stays where it was built, and nothing vouches for that
    [registration] = browser.get(f"/cases/{case}/registrations").json()
    review(browser, registration, "rejected")
    [_, edema, _, _] = manifest_of(export(browser, case, *chosen))["models"]
    assert (edema["aligned"], edema["outdated"]) == (False, True)
    assert "not confirmed" in edema["coordinates"] and "own series" not in edema["coordinates"]
    # Accepted again, it leads to the same place. Another one does not
    review(browser, registration, "accepted")
    [_, edema, _, _] = manifest_of(export(browser, case, *chosen))["models"]
    assert (edema["aligned"], edema["outdated"]) == (True, False) and "coordinates" not in edema


def test_a_model_from_before_its_series_was_registered_says_so(alice, rt):
    del engine.overrides["meshing.build:mesh_from_mask"]  # the real surfaces say how they were built
    case = alice.case()
    reference = alice.series(case, "T1C", frame="1.1")["id"]
    moving = alice.series(case, "T2", seed=1, frame="2.2", affine=OTHER_GRID)["id"]
    segmentation = alice.draw(alice.segmentation(case, moving, name="Edema"), box()).json()
    before = built(alice, segmentation)
    review(alice, register(alice, moving, reference, "rigid"), "accepted")
    other = alice.mesh(case, name="Plate")
    [edema, _] = manifest_of(export(alice, case, current(before), current(other)))["models"]
    assert (edema["aligned"], edema["outdated"]) == (True, True)
    assert "lay when it was built" in edema["coordinates"]
    # A single file has no list. It says itself that it no longer fits, as the application does
    alone = export(alice, case, current(before), format="ply")
    assert file_name_of(alone) == "C-1 Edema_outdated.ply"
    assert b"; OUTDATED=yes\n" in alone.content[:400] and b"ALIGNED" not in alone.content[:400]

    after = built(alice, segmentation)
    first = {"mesh_version_id": after["original_version"]["id"]}
    now, then = manifest_of(export(alice, case, current(after), first))["models"]
    assert (now["aligned"], now["outdated"]) == (True, False) and "coordinates" not in now
    assert (then["aligned"], then["outdated"]) == (True, True)
    assert "lay when it was built" in then["coordinates"]
    # A model only stores where its series lay for the last time it was built. Older versions do not say it
    forget(rt, after["original_version"])
    [then, _] = manifest_of(export(alice, case, first, current(after)))["models"]
    assert (then["aligned"], then["outdated"]) == (True, None)
    assert "Nothing says where its series lay" in then["coordinates"]


def test_the_list_of_models_says_what_is_outdated_or_no_longer_known(registered):
    browser, case = registered.browser, registered.case
    changed, deleted = (registered.mask(registered.reference, name) for name in ("Tumor", "Edema"))
    tumor, edema = built(browser, changed), built(browser, deleted)
    plan = browser.plan(case)["id"]
    rest = browser.mesh_version(tumor, cuboid((0, 0, 0), (3, 3, 3)), kind="simulated", plan_id=plan)
    piece = browser.mesh(
        case, name="Piece", structure="tumor", origin="simulation", plan_id=plan, parent_mesh_id=tumor["id"]
    )
    browser.draw(browser.get(f"/segmentations/{changed['id']}").json(), box(stop=(5, 5, 4)))
    browser.delete(f"/segmentations/{deleted['id']}")
    chosen = [current(tumor), {"mesh_version_id": rest["id"]}, current(piece), current(edema)]
    files = archive(export(browser, case, *chosen).content)
    *made, gone = json.loads(files["manifest.json"])["models"]
    # Also what a plan made of the outdated model. The surface it was cut from is the same
    assert [(entry["aligned"], entry["outdated"]) for entry in made] == [(True, True)] * 3
    assert [entry["files"] for entry in made] == [
        ["Tumor_outdated.stl"],
        ["Tumor_simulated_v2_outdated.stl"],
        ["Piece_simulated_v1_outdated.stl"],
    ]
    # It still names its series and where that lay. Only what its voxels are now is not known
    assert (gone["aligned"], gone["outdated"]) == (True, None)
    assert "coordinates" not in gone and gone["files"] == ["Edema.stl"]

    joined = export(browser, case, chosen[0], chosen[3], combined=True)
    assert file_name_of(joined) == "C-1 models_partly_outdated.stl"


def test_a_piece_is_known_as_well_as_what_it_was_cut_from(registered):
    browser, case = registered.browser, registered.case
    plan = browser.plan(case)["id"]
    plate = browser.mesh(case, name="Plate")
    made = {"origin": "simulation", "plan_id": plan}
    half = browser.mesh(case, name="Half", parent_mesh_id=plate["id"], **made)
    quarter = browser.mesh(case, name="Quarter", parent_mesh_id=half["id"], **made)
    block = browser.mesh(case, name="Block", **made)
    entries = manifest_of(export(browser, case, *map(current, (plate, half, quarter, block))))["models"]
    assert all((entry["aligned"], entry["outdated"]) == (None, None) for entry in entries)
    words = [entry["coordinates"] for entry in entries]
    assert words[0] == words[1] == words[2] and "imported" in words[0] and "Nothing says" in words[0]
    assert "imported" not in words[3] and "Nothing says" in words[3]


def test_a_case_without_images_has_nothing_that_a_model_could_miss(alice):
    case = alice.case()
    manifest = manifest_of(export(alice, case, *(current(alice.mesh(case, name=name)) for name in "AB")))
    assert "no images" in manifest["coordinates"]
    assert all(entry["aligned"] is None and "coordinates" not in entry for entry in manifest["models"])


def entries_of(browser: Any, case: str, *versions: dict[str, Any]) -> list[dict[str, Any]]:
    """What the list of contents says about these versions."""
    chosen = [{"mesh_version_id": version["id"]} for version in versions]
    manifest = manifest_of(export(browser, case, *chosen, current(browser.mesh(case, name="Plate"))))
    return manifest["models"][: len(versions)]


def test_a_version_that_was_replaced_is_not_said_to_fit(registered):
    """What a mesh stores about its voxels is that of the last time it was built. The first ones are known."""
    del engine.overrides["meshing.build:mesh_from_mask"]  # the real surfaces say how they were built
    browser, case = registered.browser, registered.case
    segmentation = registered.mask(registered.reference, "Tumor")
    first = built(browser, segmentation)
    browser.draw(segmentation, box(stop=(5, 5, 4)))
    second = built(browser, segmentation)
    base = second["current_version"]["id"]
    corrected = browser.mesh_version(second, cuboid((0, 0, 0), (3, 3, 3)), parent_version_id=base)
    versions = [first["current_version"], second["current_version"], corrected]
    assert [version["number"] for version in versions] == [1, 2, 3]

    def outdated() -> list[bool | None]:
        return [entry["outdated"] for entry in entries_of(browser, case, *versions)]

    assert outdated() == [True, False, False]
    # Which version the case shows does not change what each of them was built from
    browser.post(f"/meshes/{first['id']}/restore", {"version_id": versions[0]["id"]}, 200)
    assert outdated() == [True, False, False]


def told(entries: list[dict[str, Any]]) -> list[tuple[bool | None, bool | None, bool]]:
    """Whether each model fits its images, and whether nothing says where these lay when it was built."""
    unknown = ["Nothing says where its series lay" in entry.get("coordinates", "") for entry in entries]
    return [
        (entry["aligned"], entry["outdated"], where) for entry, where in zip(entries, unknown, strict=True)
    ]


def copied(browser: Any, case: str, name: str) -> tuple[str, list[dict[str, Any]]]:
    """A copy of a case, and in it the versions of the model with this name, the first one first."""
    copy = browser.post(f"/cases/{case}/duplicate", {}, 201).json()["id"]
    [mesh] = [item for item in browser.get(f"/cases/{copy}/meshes").json() if item["name"] == name]
    return copy, browser.get(f"/meshes/{mesh['id']}/versions").json()[::-1]


@pytest.mark.parametrize("older", [False, True])
def test_a_surface_that_is_built_again_as_it_was_is_the_last_one(registered, rt, older):
    """The mask is drawn as it was at first, and the model takes its first version again.

    The second one shows other voxels. Whoever goes back to it must not get it as one that fits.
    """
    del engine.overrides["meshing.build:mesh_from_mask"]
    browser, case = registered.browser, registered.case
    segmentation = registered.mask(registered.reference, "Tumor")
    first = built(browser, segmentation)["current_version"]
    other = browser.draw(segmentation, box(stop=(5, 5, 4))).json()
    second = built(browser, segmentation)["current_version"]
    browser.draw(other, box())
    mesh = built(browser, segmentation)
    assert mesh["current_version"]["id"] == first["id"] != second["id"]
    if older:  # nothing tells where the series lay when the second one was built
        forget(rt, first, second)
    fits, does_not = (True, False, False), (True, True, older)
    assert told(entries_of(browser, case, first, second)) == [fits, does_not]
    browser.post(f"/meshes/{mesh['id']}/restore", {"version_id": second["id"]}, 200)
    assert told(entries_of(browser, case, first, second)) == [fits, does_not]
    # A copy of the case comes without the jobs that built them. The voxels tell the same
    copy, versions = copied(browser, case, "Tumor")
    assert told(entries_of(browser, copy, *versions)) == [fits, does_not]


@pytest.mark.parametrize("older", [False, True])
def test_a_surface_from_a_registration_that_was_taken_back_is_not_said_to_fit(registered, rt, older):
    """The same voxels, built with the registration, without it and with it again. Older ones do not tell."""
    del engine.overrides["meshing.build:mesh_from_mask"]
    browser, case = registered.browser, registered.case
    segmentation = registered.mask(registered.moved, "Edema")
    [registration] = browser.get(f"/cases/{case}/registrations").json()
    first = built(browser, segmentation)["current_version"]
    review(browser, registration, "rejected")
    second = built(browser, segmentation)["current_version"]
    review(browser, registration, "accepted")
    mesh = built(browser, segmentation)
    assert mesh["current_version"]["id"] == first["id"] != second["id"]
    fits, elsewhere, unknown = (True, False, False), (True, True, False), (True, None, True)
    if older:
        forget(rt, first, second)
    does_not = unknown if older else elsewhere
    assert told(entries_of(browser, case, first, second)) == [fits, does_not]
    browser.post(f"/meshes/{mesh['id']}/restore", {"version_id": second["id"]}, 200)
    assert told(entries_of(browser, case, first, second)) == [fits, does_not]
    # In a copy of the case nothing says of older ones which of the two was built last
    copy, versions = copied(browser, case, "Edema")
    assert told(entries_of(browser, copy, *versions)) == [unknown if older else fits, does_not]


def segmented(browser: Any, case: str, series: str, method: str) -> tuple[dict[str, Any], dict[str, Any]]:
    """What an algorithm has found or estimated in a series, with the model that was built from it at once."""

    def segment(volume, structures, progress, companions=(), workdir=None) -> SegmentationOutcome:
        algorithm = {"name": "Test", "version": "1", "kind": "classical", "params": {}}
        return SegmentationOutcome([Mask(box(volume.dims), "Tumor", "tumor", method, algorithm)], [])

    engine.overrides["segmentation.auto:segment"] = segment
    body = {"series_id": series, "structures": ["tumor"]}
    result = browser.job(browser.post(f"/cases/{case}/segmentations/auto", body, 202).json())["result"]
    [segmentation], [mesh] = result["segmentation_ids"], result["mesh_ids"]
    return browser.get(f"/segmentations/{segmentation}").json(), browser.get(f"/meshes/{mesh}").json()


OTHER_VOXELS = box(start=(6, 5, 4), stop=(8, 7, 6))  # nothing of them is in the first mask


@pytest.mark.parametrize("method", ["automated", "estimated"])
def test_a_file_tells_how_its_own_version_was_made(registered, method):
    """An estimate is still one after the case has replaced it by what somebody has drawn."""
    del engine.overrides["meshing.build:mesh_from_mask"]
    browser, case = registered.browser, registered.case
    segmentation, mesh = segmented(browser, case, registered.reference, method)
    assert browser.draw(segmentation, OTHER_VOXELS).json()["method"] == "edited"
    first, second = mesh["current_version"], built(browser, segmentation)["current_version"]
    entries = entries_of(browser, case, first, second)
    assert [entry["source_method"] for entry in entries] == [method, "edited"]

    word = "_estimated" if method == "estimated" else ""
    for version, name, source in (
        (first, f"C-1 Tumor{word}_outdated.ply", method),
        (second, "C-1 Tumor_edited_v2.ply", "edited"),
    ):
        alone = export(browser, case, {"mesh_version_id": version["id"]}, format="ply")
        assert file_name_of(alone) == name
        assert f"; SOURCE={source}".encode() in alone.content[:400]
    stl = export(browser, case, {"mesh_version_id": first["id"]})
    assert stl_header(stl.content).endswith(f"; KIND=original; SOURCE={method}; OUTDATED=yes")


def test_a_file_says_when_nothing_tells_how_its_version_was_made(registered, rt):
    """The masks are gone with their segmentation. What the mesh remembers is that of the last one."""
    del engine.overrides["meshing.build:mesh_from_mask"]
    browser, case = registered.browser, registered.case
    segmentation, mesh = segmented(browser, case, registered.reference, "estimated")
    browser.draw(segmentation, OTHER_VOXELS)
    first, second = mesh["current_version"], built(browser, segmentation)["current_version"]
    browser.delete(f"/segmentations/{segmentation['id']}")
    entries = entries_of(browser, case, first, second)
    assert [entry["source_method"] for entry in entries] == ["estimated", "edited"]
    forget(rt, first, second)
    entries = entries_of(browser, case, first, second)
    assert [entry["source_method"] for entry in entries] == ["unknown", "edited"]
    alone = export(browser, case, {"mesh_version_id": first["id"]})
    assert file_name_of(alone) == "C-1 Tumor_source_unknown.stl"
    assert stl_header(alone.content).endswith("; KIND=original; SOURCE=unknown")
    both = [{"mesh_version_id": version["id"]} for version in (first, second)]
    name = file_name_of(export(browser, case, *both, combined=True))
    assert name.startswith("C-1 models_partly_source_unknown_partly_edited_")


@pytest.mark.parametrize("older", [False, True])
def test_a_piece_says_from_which_surface_it_was_cut_after_that_was_built_again(registered, rt, older):
    """Unless it is from before pieces kept that."""
    del engine.overrides["meshing.build:mesh_from_mask"]
    browser, case = registered.browser, registered.case
    segmentation = registered.mask(registered.reference, "Tumor")
    mesh = built(browser, segmentation)
    made = {"origin": "simulation", "plan_id": browser.plan(case)["id"], "parent_mesh_id": mesh["id"]}
    piece = browser.mesh(case, name="Piece", **made)["current_version"]
    assert told(entries_of(browser, case, piece)) == [(True, False, False)]
    drawn = browser.draw(segmentation, box(stop=(5, 5, 4))).json()
    again = built(browser, segmentation)
    if older:
        forget(rt, again["original_version"], again["current_version"])
        with rt.db.write() as db:  # nor did a piece keep where it was cut
            db.get_one(MeshVersion, piece["id"]).quality = {}
    # Both surfaces lie where the series does, as far as they tell. The first one shows other voxels
    assert told(entries_of(browser, case, piece)) == [(True, None if older else True, older)]
    browser.draw(drawn, OTHER_VOXELS)  # neither of the two shows these
    assert told(entries_of(browser, case, piece)) == [(True, True, older)]


def test_a_correction_by_hand_leaves_the_reconstruction_where_it_was(registered):
    """It is the version that people compare the corrected one with, in one file or in two."""
    browser, case = registered.browser, registered.case
    segmentation = registered.mask(registered.moved, "Edema")
    mesh = built(browser, segmentation)
    corrected = browser.mesh_version(mesh, cuboid((0, 0, 0), (3, 3, 3)), kind="edited")
    plan = browser.plan(case)["id"]
    opened = browser.mesh_version(mesh, cuboid((0, 0, 0), (3, 3, 2)), kind="simulated", plan_id=plan)
    piece = browser.mesh(case, name="Piece", origin="simulation", plan_id=plan, parent_mesh_id=mesh["id"])
    chosen = [mesh["original_version"], corrected, opened, piece["current_version"]]
    items = [{"mesh_version_id": version["id"]} for version in chosen]
    entries = manifest_of(export(browser, case, *items))["models"]
    assert [entry["kind"] for entry in entries] == ["original", "edited", "simulated", "simulated"]
    for entry in entries:
        assert (entry["aligned"], entry["outdated"]) == (True, False) and "coordinates" not in entry


def test_the_list_of_masks_has_the_volumes_of_the_application(alice):
    """After an affine registration the case is larger than the scan, in which the voxels of the file lie."""
    case = alice.case()
    fixed = alice.series(case, "T1C", frame="1.1", dims=LARGER, affine=GRID)["id"]
    moving = alice.series(case, "FLAIR", seed=1, frame="2.2", dims=LARGER, affine=GRID)["id"]
    engine.overrides["imaging.registration:register"] = scaling
    del engine.overrides["meshing.build:mesh_from_mask"]  # the real surfaces: as large as their voxels
    segmentation = alice.draw(alice.segmentation(case, moving), ball()).json()
    body = {"segmentation_ids": [segmentation["id"]], "format": "nifti", "combined": False}
    review(alice, register(alice, moving, fixed, "affine"), "accepted")
    mesh = built(alice, segmentation)

    shown = alice.get(f"/segmentations/{segmentation['id']}").json()
    [series] = manifest_of(alice.post(f"/cases/{case}/exports/segmentations", body, 200))["series"]
    [listed] = series["segmentations"]
    in_scan = int(ball().sum()) * 1.5 / 1000
    assert listed["volume_ml"] == shown["volume_ml"] == pytest.approx(in_scan * SCALE**3)
    assert listed["volume_in_scan_ml"] == pytest.approx(in_scan) and listed["voxels"] == int(ball().sum())
    assert listed["limitations"] == shown["limitations"] and "12.5% larger" in listed["limitations"][0]
    [model, _] = manifest_of(export(alice, case, current(mesh), current(alice.mesh(case))))["models"]
    assert model["volume_ml"] == pytest.approx(listed["volume_ml"], rel=0.01)


def test_the_list_of_masks_has_one_volume_where_nothing_was_resized(registered):
    segmentations = [registered.mask(registered.moved, name) for name in ("Edema", "Tumor")]
    [series] = manifest_of(registered.masks(*segmentations))["series"]
    for listed, shown in zip(series["segmentations"], segmentations, strict=True):
        assert listed["volume_ml"] == listed["volume_in_scan_ml"] == pytest.approx(shown["volume_ml"])
        assert listed["limitations"] == []


# ------------------------------------------------------------------ what a plan is built on, in reports

ANOTHER = "The plan shows another reconstruction than the case has now: "
OF_THE_PLAN = "Volume, source and review in this report are those of the one in the plan."


@pytest.fixture
def planned(alice, rt) -> Planned:
    return Planned(alice, rt)


def written(planned: Planned, kind: str, *sections: str) -> str:
    return " ".join(planned.pages(kind, sections=list(sections)))


@pytest.mark.parametrize("kind", KINDS)
def test_a_plan_on_a_surface_that_the_case_has_replaced_says_so(planned, kind):
    """Its volumes and its extent of resection are those of a tumor that the case no longer shows."""
    browser, tumor = planned.browser, planned.tumor
    assert ANOTHER not in written(planned, kind, "summary")
    browser.mesh_version(tumor, cuboid((0, 0, 0), (20, 20, 39)), kind="edited")
    text = written(planned, kind, "summary")
    assert f"{ANOTHER}Falx tumor. {OF_THE_PLAN}" in text
    assert "75%" in text and "8.00 mL originally" in text

    browser.mesh_version(planned.skull, cuboid((0, 0, 0), (50, 60, 71)), kind="edited")
    assert f"{ANOTHER}Falx tumor, Skull." in written(planned, kind, "stages")
    for mesh in (tumor, planned.skull):
        browser.post(f"/meshes/{mesh['id']}/restore", {"version_id": mesh["original_version"]["id"]}, 200)
    assert ANOTHER not in written(planned, kind, "stages")


def test_what_a_step_made_of_a_surface_is_not_taken_for_another_reconstruction(planned):
    """A plan may work on the anatomy in its first step, and parts of it have no version in the case."""
    flap = planned.browser.mesh(
        planned.case, name="Bone flap", structure="skull", origin="simulation", plan_id=planned.plan["id"]
    )
    opened = planned._placed(planned.tumor["original_version"]["id"], planned.opened)
    piece = {"mesh_id": flap["id"], "version_id": flap["original_version"]["id"], "visible": True}
    planned.data["stages"][0]["objects"] = [*opened, piece | {"transform": IDENTITY}]
    planned.save()
    text = written(planned, "pdf", "structures")
    assert ANOTHER not in text and "Bone flap" in text
    # The volume of the skull is that of the reconstruction, not of what the step has left of it
    assert "210.0 mL" in text and "207.0 mL" not in text

    corrected = planned.browser.mesh_version(planned.skull, cuboid((0, 0, 0), (50, 60, 71)), kind="edited")
    assert f"{ANOTHER}Skull." in written(planned, "pdf", "structures")
    assert corrected["kind"] == "edited"


@pytest.mark.parametrize("kind", KINDS)
def test_the_source_of_a_structure_is_that_of_the_surface_in_the_plan(planned, kind):
    """Whatever became of it in the case since: a corrected shape stays marked, a plain one is not."""
    browser, tumor = planned.browser, planned.tumor
    corrected = browser.mesh_version(tumor, cuboid((0, 0, 0), (20, 20, 39)), kind="edited")
    assert "model edited" not in written(planned, kind, "structures")  # the plan has the 8 mL one

    for stage in planned.data["stages"][:2]:
        stage["objects"][0]["version_id"] = corrected["id"]
    planned.save()
    assert "Manual, model edited" in written(planned, kind, "structures")
    first = {"version_id": tumor["original_version"]["id"]}
    browser.post(f"/meshes/{tumor['id']}/restore", first, 200)
    text = written(planned, kind, "structures")
    assert "Manual, model edited" in text and "15.6 mL" in text


def showing(browser: Any, case: str, *versions: dict[str, Any]) -> Planned:
    """A plan whose only step shows these versions."""
    shown = {"visible": True, "transform": IDENTITY}
    objects = [{"mesh_id": item["mesh_id"], "version_id": item["id"]} | shown for item in versions]
    step = {"id": "s1", "name": "Anatomy", "kind": "initial", "objects": objects}
    planned = Planned.__new__(Planned)  # only for the way it asks for reports and reads them
    planned.browser, planned.plan = browser, browser.plan(case, plan_with(step))
    return planned


def report_of(planned: Planned, kind: str = "pdf") -> str:
    """A report with a picture of the step, without the lines between the cells of tables."""
    images = [{"stage_id": "s1", "caption": "picture of it", "png": picture()}]
    return " ".join(planned.pages(kind, images=images)).replace(" | ", " ")


CHANGED = "The segmentation was changed after the model was built: Tumor."
ESTIMATED = "Estimated from an average anatomy, not seen in the images: Tumor."


@pytest.mark.parametrize("kind", KINDS)
@pytest.mark.parametrize("method", ["automated", "estimated"])
def test_a_report_tells_how_the_surface_in_the_plan_was_made(registered, kind, method):
    """The case has replaced it by what somebody has drawn and approved. The plan still shows the old one."""
    del engine.overrides["meshing.build:mesh_from_mask"]
    browser, case = registered.browser, registered.case
    segmentation, mesh = segmented(browser, case, registered.reference, method)
    earlier = showing(browser, case, mesh["current_version"])
    drawn = browser.draw(segmentation, OTHER_VOXELS).json()
    now = built(browser, segmentation)["current_version"]
    approval = {"review_status": "approved", "reviewed_version": drawn["version"]}
    browser.patch(f"/segmentations/{segmentation['id']}", approval)

    text, partly = report_of(earlier, kind), ", partly estimated" if method == "estimated" else ""
    assert f"Tumor {METHOD[method]} Not known {mesh['current_version']['volume_ml']:.2f} mL" in text
    assert f"Reconstruction from medical images{partly}. picture of it" in text
    assert f"{ANOTHER}Tumor. {OF_THE_PLAN}" in text
    # It can have had a review, which was taken back when the voxels were changed
    unknown = "Nothing says whether the reconstruction in the plan was reviewed: Tumor."
    assert unknown in text and "Nobody has reviewed" not in text and CHANGED in text
    assert (ESTIMATED in text) is (method == "estimated") and "Nothing says how" not in text

    text = report_of(showing(browser, case, now), kind)
    assert f"Tumor Edited Approved {now['volume_ml']:.2f} mL" in text
    assert "Reconstruction from medical images. picture of it" in text
    for doubt in (ANOTHER, CHANGED, ESTIMATED, "Nobody has reviewed", "Nothing says"):
        assert doubt not in text


@pytest.mark.parametrize("kind", KINDS)
def test_a_report_says_what_nothing_tells_about_the_surface_in_the_plan(registered, rt, kind):
    del engine.overrides["meshing.build:mesh_from_mask"]
    browser, case = registered.browser, registered.case
    segmentation, mesh = segmented(browser, case, registered.reference, "estimated")
    earlier = showing(browser, case, mesh["current_version"])
    browser.patch(f"/segmentations/{segmentation['id']}", {"review_status": "approved"})
    assert "Tumor Estimated Approved" in report_of(earlier, kind)

    # The same voxels, built in another way. Older versions do not say where the series lay when they were
    # built: the approval holds for a place as well
    settings = {"smoothing": "none"}
    browser.job(browser.post(f"/segmentations/{segmentation['id']}/mesh", settings, 202).json())
    again = browser.get(f"/meshes/{mesh['id']}").json()
    assert "Tumor Estimated Approved" in report_of(earlier, kind)
    forget(rt, again["original_version"], again["current_version"])
    text = report_of(earlier, kind)
    assert "Tumor Estimated Not known" in text and ESTIMATED in text
    assert "Nothing says whether the reconstruction in the plan was reviewed: Tumor." in text
    assert "Nobody has reviewed" not in text and CHANGED not in text

    # Without its segmentation, nothing says any more how the first one was made
    browser.delete(f"/segmentations/{segmentation['id']}")
    text = report_of(earlier, kind)
    assert "Tumor Not known Not applicable" in text and ESTIMATED not in text
    unknown = "Nothing says how the reconstruction in the plan was made: Tumor."
    assert f"{unknown} It may have been estimated from an average anatomy." in text


@pytest.mark.parametrize("kind", KINDS)
def test_a_case_that_lost_its_images_does_not_call_its_models_imported(alice, monkeypatch, kind):
    """They were deleted with everything that was made from them, but the plan still shows the model. Earlier
    versions allowed that."""
    case = alice.case()
    series = alice.series(case, "T1C")["id"]
    mesh = built(alice, alice.draw(alice.segmentation(case, series), box()).json())
    planned = showing(alice, case, mesh["current_version"], alice.mesh(case, name="Plate")["current_version"])
    with monkeypatch.context() as earlier:
        earlier.setattr(Placement, "_has_geometry", lambda *_, **__: False)
        alice.delete(f"/series/{series}?cascade=true")
    text = report_of(planned, kind)
    assert "Reconstruction from medical images, with imported models. picture of it" in text
    lost = "These structures were made from images that have been deleted: Tumor."
    assert f"The case has no images. {lost}" in text and "imported or created by hand" not in text
    # Without such a structure the sentence is true
    text = report_of(showing(alice, case, alice.mesh(case, name="Rod")["current_version"]), kind)
    assert "The case has no images. All structures were imported or created by hand." in text


@pytest.mark.parametrize("kind", KINDS)
def test_the_steps_after_one_that_is_out_of_date_are_marked_as_well(planned, kind):
    """The workstation counts them all, and computes them all again (timeline/steps.tsx)."""
    since = "was built on an earlier state of another step that has changed since."
    text = written(planned, kind, "summary", "stages")
    assert f"Step 3 {since} The result may no longer fit." in text
    assert text.count("Out of date") == 2  # in the summary and at the step

    closing = planned.data["stages"][2] | {"id": "s4", "name": "Closure", "updated_at": "4"}
    closing |= {"based_on": {"stage_id": "s3", "updated_at": "3"}, "operations": [], "notes": "Dural patch."}
    planned.data["stages"].append(closing)
    planned.save()
    text = written(planned, kind, "summary", "stages")
    assert f"Step 3 {since} Step 4 builds on step 3. The results may no longer fit." in text
    assert text.count("Out of date") == 4
    assert "Built on step 3, which is out of date. The result may no longer fit." in text

    planned.data["stages"].append(closing | {"id": "s5", "based_on": {"stage_id": "s4", "updated_at": "4"}})
    planned.save()
    assert f"Step 3 {since} Steps 4 and 5 build on step 3." in written(planned, kind, "summary")
    planned.data["stages"][3]["updated_at"] = "5"  # changed after the fifth step was made
    planned.save()
    text = written(planned, kind, "summary")
    assert "Steps 3 and 5 were built on an earlier state" in text and "Step 4 builds on step 3." in text


@pytest.mark.parametrize("kind", KINDS)
def test_a_step_made_from_a_surface_that_was_replaced_is_out_of_date(planned, kind):
    """What it left of the old tumor is set against the new one, until the step is computed again."""
    first, second, third = planned.data["stages"]
    third["based_on"]["updated_at"] = "2"  # as the step before it is now
    planned.save()
    assert "Out of date" not in written(planned, kind, "summary")
    corrected = planned.browser.mesh_version(planned.tumor, cuboid((0, 0, 0), (20, 20, 39)), kind="edited")
    for stage in (first, second):  # the workstation follows the case, and leaves what was cut as it is
        stage["objects"][0]["version_id"] = corrected["id"]
    planned.save()
    text = written(planned, kind, "summary")
    assert "15.6 mL originally, 2.00 mL left" in text and "Tumor removal Out of date" in text
    assert "Step 3 was built on an earlier state of another step that has changed since." in text


def test_the_server_finds_the_steps_that_the_workstation_marks_when_it_opens_a_plan():
    """The cases of ``frontend/src/workstation/state/plan-data.test.ts``. Nothing has to be stored first."""

    def outdated(shown: str, *operations: dict[str, Any], built: str = "1") -> bool:
        base = {"id": "s1", "updated_at": "1", "objects": [{"mesh_id": "tumor", "version_id": shown}]}
        step = {"id": "s2", "based_on": {"stage_id": "s1", "updated_at": built}, "operations": operations}
        document = json.loads(json.dumps({"stages": [base, step]}))
        return plan_content.read(document).steps[1].outdated

    def cut(before: str | None, after: str, mesh: str = "tumor", **values: Any) -> dict[str, Any]:
        change = {"mesh_id": mesh, "before_version_id": before, "after_version_id": after}
        return {"changes": [change]} | values

    assert not outdated("v1", cut("v1", "rest"))
    assert outdated("v2", cut("v1", "rest"))
    # What a second operation begins with is what the first one has left
    assert not outdated("v1", cut("v1", "rest"), cut("rest", "less"))
    assert outdated("v2", cut("v1", "rest"), cut("v2", "less"))
    # A piece that the step has made, or a structure that the step before does not show, was not replaced
    assert not outdated("v1", cut(None, "p1", "piece"), cut("p1", "p2", "piece"), cut("s1", "s2", "skull"))
    # A version that was chosen by hand before the operation is chosen again. A position is no version
    for chosen in ({"version_id": "v1"}, {"reconstruction": True}, {"fold": {"angle_deg": 90}}):
        assert not outdated("v2", cut("v1", "rest", hand=[{"mesh_id": "tumor"} | chosen]))
    assert outdated("v2", cut("v1", "rest", hand=[{"mesh_id": "tumor", "transform": IDENTITY}]))
    assert outdated("v2", cut("v1", "rest", hand=[{"mesh_id": "skull", "version_id": "v1"}]))
    # How the workstation stores what it has marked: built on a time that no step has
    assert outdated("v1", cut("v1", "rest"), built="")
    # The document is stored as it came. What cannot be read says nothing
    broken = {"hand": [None, {"mesh_id": 3, "fold": 1}], "changes": ["x", {"mesh_id": []}]}
    assert not outdated("v1", broken, {"hand": 7, "changes": None})


@pytest.mark.parametrize("kind", KINDS)
def test_the_table_of_trajectories_is_not_taken_for_a_check_of_the_paths(planned, kind):
    where = "Below a path are only the margins that were kept in a step."
    words = f"{where} It can come closer to other structures."
    for chapters in (["trajectories"], ["trajectories", "measurements"]):
        assert words in written(planned, kind, *chapters)


def kept_margin(label: str, value: float, way: dict[str, Any], *versions: str) -> dict[str, Any]:
    """The margin of a path as "Keep in this step" stores it (frontend/src/workstation/state/margins.ts)."""
    shape = deepcopy({name: way[name] for name in ("points", "corridor", "implant")})  # as it is now
    kept = measurement(label, label, value, "mm", "simulated", *versions) | {"type": "clearance"}
    return kept | {"trajectory_id": way["id"], "structure_id": "m1", "trajectory_shape": shape}


@pytest.mark.parametrize("kind", KINDS)
def test_a_margin_that_was_kept_says_when_it_is_that_of_an_earlier_path(planned, kind):
    """The workstation says so beside the path. Who has only the report would take it for the present one."""
    step = planned.data["stages"][1]
    [way] = step["trajectories"]
    wide, narrow = "Margin of the path to Skull", "Corridor of the path cuts into Falx tumor"
    step["measurements"] += [
        kept_margin(wide, 4.2, way, planned.opened),
        kept_margin(narrow, -2.34, way, planned.tumor["original_version"]["id"]),
    ]
    planned.save()
    text = written(planned, kind, "measurements").replace(" | ", " ")  # between cells
    assert f"{wide} 2 Bone work Model: Skull 4.2 mm" in text
    assert f"{narrow} 2 Bone work Model: Falx tumor -2.3 mm" in text

    way["points"][1] = [10, 14, 10]
    planned.save()
    text = written(planned, kind, "measurements").replace(" | ", " ")
    table = planned.browser.get(f"/plans/{planned.plan['id']}/measurements.csv").text
    for label in (wide, narrow):
        marked = f"{label} (out of date: the path has changed since)"
        assert f"{marked} 2 Bone work" in text and f",{marked},Clearance," in table


UNKEPT = "margin to a critical structure was kept"


@pytest.mark.parametrize("kind", KINDS)
def test_the_table_of_trajectories_names_the_paths_without_a_kept_margin(planned, kind):
    """Beside a path whose margin is in the report, another one is easily taken for one without conflicts."""
    second, third = planned.data["stages"][1:]
    [way] = second["trajectories"]
    side = path("cylinder", id="t2", name="Lateral path", points=[[60, 10, 40], [10, 10, 10]])
    second["trajectories"].append(side)

    def without_margin() -> list[str]:
        planned.save()
        text = written(planned, kind, "trajectories", "measurements").replace(" | ", " ")
        rows = text[text.index("Corridor or implant") : text.index("Positions in millimeters")]
        if kind == "pptx":  # the note stands above the table
            rows = text[text.index("Corridor or implant") : text.index("Measurements:")]
        names = re.findall(r"(To the tumor center|Lateral path)", rows)
        marked = re.split(r"To the tumor center|Lateral path", rows)[1:]
        return [name for name, row in zip(names, marked, strict=True) if UNKEPT in row]

    tumor = planned.tumor["original_version"]["id"]
    assert without_margin() == ["To the tumor center", "Lateral path"]
    second["measurements"].append(kept_margin("Margin of the path to Falx tumor", 4.2, way, tumor))
    assert without_margin() == ["Lateral path"]
    # The skull is not marked as critical. A fiber tract always is, and has no surface
    second["measurements"].append(kept_margin("Margin of Lateral path to Skull", 3.1, side, planned.opened))
    assert without_margin() == ["Lateral path"]
    third["trajectories"] = deepcopy(second["trajectories"])
    third["measurements"].append(kept_margin("Margin of Lateral path to CST", 6.0, side))  # one step later
    assert without_margin() == []
    # A path that was changed is another one, and is listed again
    third["trajectories"][1]["points"][1] = [10, 14, 10]
    third["measurements"].pop()
    assert without_margin() == ["Lateral path", "Lateral path"]
    third["measurements"].append(kept_margin("New margin", 5.0, third["trajectories"][1]))
    assert without_margin() == ["Lateral path"]
    # Also in a report without the table of measurements
    assert written(planned, kind, "trajectories").count(UNKEPT) == 1


@pytest.mark.parametrize("kind", KINDS)
def test_a_margin_says_when_its_structure_was_moved_since(planned, kind):
    """The panel says so beside the path. The surface is the same version, but it lies elsewhere."""
    step = planned.data["stages"][1]
    [way], tumor = step["trajectories"], planned.tumor["original_version"]["id"]
    label = "Margin of the path to Falx tumor"
    kept = kept_margin(label, 4.2, way, tumor) | {"basis": "original", "mesh_transforms": [IDENTITY]}
    step["measurements"].append(kept)
    planned.save()
    assert "out of date: the" not in written(planned, kind, "measurements")
    [placed] = [item for item in step["objects"] if item["mesh_id"] == planned.tumor["id"]]
    placed["transform"] = at(25, 0, 0)
    planned.save()
    table = planned.browser.get(f"/plans/{planned.plan['id']}/measurements.csv").text
    marked = f"{label} (out of date: the structure has been moved since)"
    assert marked in written(planned, kind, "measurements") and f",{marked},Clearance," in table


def test_a_distance_that_was_kept_is_compared_with_what_its_step_shows():
    way = path("cylinder")

    def mark(shown: str = "v1", ways: tuple[dict[str, Any], ...] = (way,), **values: Any) -> str:
        kept = kept_margin("Kept", 3.0, way, "v1") | values
        objects = [{"mesh_id": "m1", "version_id": shown}, {"mesh_id": "m2", "version_id": "w1"}]
        stage = {"id": "s1", "measurements": [kept], "trajectories": ways, "objects": objects}
        [value] = plan_content.read(json.loads(json.dumps({"stages": [stage]}))).measurements
        return value.label.removeprefix("Kept")

    assert mark() == mark(ways=(way | {"name": "Other", "preferred": True, "visible": False},)) == ""
    cone = way["corridor"] | {"shape": "cone"}
    for other in ({"points": [[0, 0, 60], [0, 0, 0.1]]}, {"corridor": cone}, {"implant": SCREW}):
        assert mark(ways=(way | other,)) == " (out of date: the path has changed since)"
    assert mark(trajectory_shape=None) == " (out of date: the path has changed since)"  # nothing tells
    assert mark(ways=()) == mark(ways=(way | {"id": "t2"},)) == " (out of date: the path was deleted since)"
    assert mark("v2") == " (out of date: the structure has changed since)"
    # A fiber tract has no version, and the distance between two structures no path
    assert mark("v2", mesh_version_ids=[]) == ""
    between = {"trajectory_id": None, "trajectory_shape": None, "mesh_version_ids": ["v1", "w1"]}
    assert mark(**between) == "" and mark("v2", **between) == " (out of date: a structure has changed since)"
    # Whatever was measured on the model: the workstation marks them all
    for kind in ("distance", "angle", "path", "surface_area", "volume", "derived"):
        assert mark("v2", **between, type=kind) == " (out of date: a structure has changed since)"
    assert mark("v2", **between, type="distance", source="image") == ""


def test_a_distance_that_was_kept_is_compared_with_where_its_structures_lie():
    aside, further = at(25, 0, 0), at(25, 0, 0.001)

    def mark(now: Any, then: Any = None, basis: str = "simulated", *others: Any, **values: Any) -> str:
        kept = measurement("m1", "Kept", 3.0, "mm", basis, "v1", *("w1" for _ in others))
        kept |= {"type": "clearance"} | ({"mesh_transforms": then} if then is not None else {}) | values
        objects = [{"mesh_id": "m1", "version_id": "v1", "transform": now}]
        objects += [{"mesh_id": "m2", "version_id": "w1", "transform": other} for other in others]
        stage = {"id": "s1", "measurements": [kept], "objects": objects}
        [value] = plan_content.read(json.loads(json.dumps({"stages": [stage]}))).measurements
        return value.label.removeprefix("Kept")

    moved = " (out of date: the structure has been moved since)"
    assert mark(IDENTITY, [IDENTITY]) == mark(aside, [aside]) == ""
    assert mark(aside, [[value + 1e-9 for value in aside]]) == ""  # the same after a calculation
    assert mark(aside, [IDENTITY]) == mark(IDENTITY, [aside]) == mark(further, [aside]) == moved
    # Of two structures, either can have been moved
    either = " (out of date: a structure has been moved since)"
    assert mark(IDENTITY, [IDENTITY, aside], "simulated", aside) == ""
    assert mark(IDENTITY, [IDENTITY, aside], "simulated", further) == either
    assert mark(aside, [IDENTITY, aside], "simulated", aside) == either
    # Older plans do not store where the structures lay. A distance on the original anatomy was measured
    # where that was reconstructed. Of any other one nothing tells whether it was before or after the move
    assert mark(IDENTITY) == mark(IDENTITY, basis="original") == mark(None, basis="original") == ""
    assert mark(aside, basis="original") == moved
    assert mark(aside) == " (may be out of date: the structure has been moved)"
    assert mark(IDENTITY, None, "simulated", aside) == " (may be out of date: a structure has been moved)"
    # What cannot be read tells nothing
    for broken in ([], [IDENTITY, IDENTITY], 7):
        assert mark(aside, broken, basis="original") == moved and mark(IDENTITY, broken) == ""
    assert mark(aside, [None]) == mark(aside, [[1, 2]]) == moved  # nothing moves nothing
