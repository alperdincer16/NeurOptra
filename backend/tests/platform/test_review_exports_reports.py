"""What a file or a document that leaves the application says about itself.

Models, masks, tables, reports and slides are passed on without the application around them. Each
has to say on its own which case it belongs to, where its coordinates lie, and what in it is
simulated.
"""

from __future__ import annotations

import csv
import io
import json
import re
import struct
import zipfile
from typing import Any

import numpy as np
import pytest
from fake_imaging import AFFINE, box, cuboid
from support import plan_with
from test_reports import KINDS, Planned, picture

from neuroptra.imaging.types import MeshGeometry
from neuroptra.meshing.exporters import export_mesh
from neuroptra.models import Mesh
from neuroptra.reports import content
from neuroptra.services import plan_content


def archive(content: bytes) -> dict[str, bytes]:
    with zipfile.ZipFile(io.BytesIO(content)) as file:
        assert file.testzip() is None
        return {name: file.read(name) for name in file.namelist()}


def stl_records(content: bytes) -> np.ndarray:
    count = struct.unpack("<I", content[80:84])[0]
    kind = np.dtype([("normal", "<f4", 3), ("corners", "<f4", (3, 3)), ("extra", "<u2")])
    return np.frombuffer(content[84:], kind, count)


def export(browser, case: str, *items, status: int = 200, **values):
    body = {"items": list(items), "format": "stl", "space": "RAS", "combined": False} | values
    return browser.post(f"/cases/{case}/exports/models", body, status)


def file_name_of(response) -> str:
    return response.headers["content-disposition"].split('filename="')[1].split('"')[0]


# ------------------------------------------------------------------------- normals of an STL file


@pytest.mark.parametrize("space", ["RAS", "LPS"])
def test_normals_in_an_stl_file_have_length_one(alice, space):
    case = alice.case()
    version = alice.mesh(case, cuboid((1, 2, 3), (41, 62, 83)))["current_version"]
    records = stl_records(export(alice, case, {"mesh_version_id": version["id"]}, space=space).content)
    assert len(records) == 12
    first, second, third = (records["corners"][:, corner].astype(float) for corner in range(3))
    across = np.cross(second - first, third - first)  # as long as twice the area of the triangle
    assert np.linalg.norm(across, axis=1).min() > 1000
    assert np.allclose(np.linalg.norm(records["normal"], axis=1), 1, atol=1e-5)
    assert np.allclose(records["normal"], across / np.linalg.norm(across, axis=1, keepdims=True), atol=1e-5)


def test_a_triangle_without_area_has_no_normal():
    vertices = np.array([[0, 0, 0], [10, 0, 0], [0, 10, 0], [20, 0, 0]], dtype=np.float32)
    faces = np.array([[0, 1, 2], [0, 1, 3]], dtype=np.uint32)  # the second one is a line
    [(_, content)] = export_mesh([("Flat", MeshGeometry(vertices, faces), "#808080")], "stl", "RAS")
    assert stl_records(content)["normal"].tolist() == [[0, 0, 1], [0, 0, 0]]


# ------------------------------------------------------------------------------ steps out of date


def stage(id_: str, updated_at: str, base: tuple[str, str] | None = None, **values: Any) -> dict[str, Any]:
    based_on = {"based_on": {"stage_id": base[0], "updated_at": base[1]}} if base else {}
    return {"id": id_, "name": id_, "kind": "custom", "updated_at": updated_at} | based_on | values


def outdated(*stages: dict[str, Any]) -> list[bool]:
    return [step.outdated for step in plan_content.read(plan_with(*stages)).steps]


CUT = {"id": "o1", "type": "cut", "label": "Cut", "params": {}, "metrics": [], "changes": []}


def test_a_step_is_out_of_date_when_work_was_put_between_it_and_its_base():
    """The rule of the workstation (isOutdated in frontend/src/workstation/state/plan-data.ts)."""
    first, last = stage("a", "1"), stage("c", "3", ("a", "1"))
    assert outdated(first, stage("b", "2", ("a", "1")), last) == [False, False, False]
    assert outdated(first, stage("b", "2", ("a", "1"), operations=[CUT]), last) == [False, False, True]
    moved = [{"mesh_id": "m1", "moved": True}]
    assert outdated(first, stage("b", "2", ("a", "1"), adjusted=moved), last) == [False, False, True]
    assert outdated(first, stage("b", "2", ("a", "1"), adjusted=[]), last) == [False, False, False]
    # A step with operations of its own is not out of date for them
    assert outdated(first, stage("b", "2", ("a", "1"), operations=[CUT])) == [False, False]


def test_a_step_is_out_of_date_when_its_base_changed_moved_or_disappeared():
    assert outdated(stage("a", "2"), stage("b", "3", ("a", "1"))) == [False, True]
    assert outdated(stage("b", "3", ("a", "1")), stage("a", "1")) == [True, False]
    assert outdated(stage("b", "3", ("gone", "1"))) == [True]
    assert outdated(stage("a", "1"), stage("b", "3")) == [False, False]


# ---------------------------------------------------------------------- pictures made in the browser


def logged(browser, case: str, kind: str, detail: dict[str, Any]) -> dict[str, Any]:
    browser.post(f"/cases/{case}/exports/log", {"kind": kind, "detail": detail}, 204)
    return browser.get(f"/cases/{case}/audit?action=export.{kind}").json()["items"][0]["detail"]


def test_the_audit_trail_says_what_a_picture_or_video_showed(alice):
    case = alice.case()
    picture = {"content": "3d", "width": 1920, "height": 1080, "plan_id": "p" * 32, "stage_id": "s1a2b3"}
    assert logged(alice, case, "screenshot", picture | {"step": "Erika Mustermann"}) == picture
    assert logged(alice, case, "screenshot", {"content": "panes", "width": 800, "height": 600}) == {
        "content": "panes",
        "width": 800,
        "height": 600,
    }
    video = {"content": "plan", "width": 1280, "height": 720, "steps": 7, "plan_id": "p" * 32}
    assert logged(alice, case, "video", video) == video
    assert logged(alice, case, "video", {"content": "turn", "steps": 1}) == {"content": "turn", "steps": 1}


def test_free_text_about_a_picture_is_still_not_recorded(alice):
    case = alice.case()
    detail = {"content": "Erika Mustermann", "steps": "Erika", "plan_id": "Erika Mustermann", "stage_id": 7}
    assert logged(alice, case, "screenshot", detail | {"width": 10}) == {"width": 10}
    assert logged(alice, case, "video", {"content": "3D", "steps": -1, "plan_id": "a b"}) == {}


# ------------------------------------------------------------------------- the table of measurements


def test_the_table_of_measurements_names_its_case(alice):
    case = alice.case(case_identifier="=MRN 1/2")
    measured = {
        "id": "m1",
        "type": "distance",
        "label": "Width",
        "value": 12.5,
        "unit": "mm",
        "basis": "original",
        "source": "image",
        "points": [[0, 0, 0], [12.5, 0, 0]],
        "mesh_version_ids": [],
        "created_at": "2026-05-01T10:00:00Z",
    }
    stages = [{"id": "s1", "name": "Initial", "kind": "initial", "measurements": [measured]}]
    plan = alice.plan(case, plan_with(*stages), name="Plan A")
    response = alice.get(f"/plans/{plan['id']}/measurements.csv")
    # Two plans of two patients are both called "Plan A": the name of the file starts with the case
    assert file_name_of(response) == "=MRN 1 2 Plan A measurements.csv"
    head, row = list(csv.reader(io.StringIO(response.content.decode("utf-8-sig"))))
    assert head[:2] == ["Case", "Plan"]
    assert row[:2] == ["'=MRN 1/2", "Plan A"]  # as text, not as a formula


# ------------------------------------------------------------------------------- names of files

STEM = "Left temporal glioma resection cavity after second look with residual enhancement"


def stl_width(content: bytes) -> float:
    return float(stl_records(content)["corners"][:, :, 0].max())


def test_models_with_long_names_keep_files_of_their_own(alice):
    """An exporter keeps 80 characters of a name. What tells two models apart must lie within them."""
    case = alice.case()
    names = [f"{STEM} (part 1)", f"{STEM} (part 2)", "N" * 90, "N" * 90]
    assert len(STEM) == 81
    items = []
    for number, name in enumerate(names, 1):
        version = alice.mesh(case, cuboid((0, 0, 0), (number, 1, 1)), name=name)["current_version"]
        items.append({"mesh_version_id": version["id"]})
    files = archive(export(alice, case, *items).content)
    manifest = json.loads(files.pop("manifest.json"))
    assert len(files) == 4
    assert [entry["name"] for entry in manifest["models"]] == names
    for number, entry in enumerate(manifest["models"], 1):
        [name] = entry["files"]
        assert stl_width(files[name]) == number  # the file holds the model that the list names

    files = archive(export(alice, case, *items, format="obj").content)
    manifest = json.loads(files.pop("manifest.json"))
    assert len(files) == 8
    for entry in manifest["models"]:
        surface, material = sorted(entry["files"], key=lambda name: name.endswith(".mtl"))
        assert f"mtllib {material}\n".encode() in files[surface]


# ------------------------------------------------------------- what a single model file says of itself


def stl_header(content: bytes) -> str:
    return content[:80].decode("ascii").rstrip()


def glb_document(content: bytes) -> dict[str, Any]:
    length = struct.unpack("<I", content[12:16])[0]
    return json.loads(content[20 : 20 + length])


class Models:
    """A skull as it was reconstructed, corrected by hand and opened in a plan, and what else there is."""

    def __init__(self, browser: Any, rt: Any) -> None:
        self.browser = browser
        self.case = browser.case(case_identifier="NP-0042")
        skull = browser.mesh(self.case, cuboid((0, 0, 0), (50, 60, 70)), name="Skull", structure="skull")
        nerve = browser.mesh(self.case, cuboid((0, 0, 0), (1, 1, 30)), name="Facial nerve", structure="nerve")
        with rt.db.write() as db:  # as if they came from images
            for mesh, method in ((skull, "automated"), (nerve, "estimated")):
                row = db.get(Mesh, mesh["id"])
                assert row is not None
                row.origin, row.source_method = "imaging", method
        plan = browser.plan(self.case)["id"]
        self.original = {"mesh_version_id": skull["original_version"]["id"]}
        edited = browser.mesh_version(skull, cuboid((0, 0, 0), (50, 60, 71)), kind="edited")
        opened = browser.mesh_version(skull, cuboid((0, 0, 0), (50, 60, 69)), kind="simulated", plan_id=plan)
        self.edited, self.opened = {"mesh_version_id": edited["id"]}, {"mesh_version_id": opened["id"]}
        self.nerve = {"mesh_version_id": nerve["original_version"]["id"]}
        flap = browser.mesh(self.case, name="Bone flap", structure="skull", origin="simulation", plan_id=plan)
        self.flap = {"mesh_version_id": flap["original_version"]["id"]}
        aside = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 100, 0, 0, 1]  # column by column
        self.moved = self.original | {"transform": aside}

    def export(self, *items: dict[str, Any], **values: Any) -> Any:
        return export(self.browser, self.case, *items, **values)


@pytest.fixture
def models(alice, rt) -> Models:
    return Models(alice, rt)


def test_a_single_model_file_says_what_it_is(models):
    """Its name and its header are all that a file has once it is passed on."""
    expected = {
        "original": ("NP-0042 Skull.stl", "KIND=original; SOURCE=automated"),
        "edited": ("NP-0042 Skull_edited_v2.stl", "KIND=edited; SOURCE=automated"),
        "opened": ("NP-0042 Skull_simulated_v3.stl", "KIND=simulated; SOURCE=automated"),
        # A plan that moves a model simulates, as the workstation says of it. The digits say where to
        "moved": (r"NP-0042 Skull_simulated_v1_moved_\d{6}.stl", "KIND=simulated; SOURCE=automated"),
        "nerve": ("NP-0042 Facial_nerve_estimated.stl", "KIND=original; SOURCE=estimated"),
        "flap": ("NP-0042 Bone_flap_simulated_v1.stl", "KIND=simulated; SOURCE=simulation"),
    }
    for what, (name, marks) in expected.items():
        response = models.export(getattr(models, what))
        assert re.fullmatch(name, file_name_of(response))
        header = stl_header(response.content)
        assert header == f"NeurOptra, research only; SPACE=RAS; UNIT=mm; {marks}" and len(header) <= 80
    assert b"SPACE=LPS; UNIT=mm; KIND=simulated" in models.export(models.opened, space="LPS").content[:80]


def test_every_format_carries_the_marks(models):
    ply = models.export(models.opened, format="ply")
    assert file_name_of(ply) == "NP-0042 Skull_simulated_v3.ply"
    head = ply.content[: ply.content.index(b"end_header")].decode("ascii").splitlines()
    assert head[2:4] == [
        "comment NeurOptra, research only; SPACE=RAS; UNIT=mm",
        "comment KIND=simulated; SOURCE=automated; VERSION=3",
    ]

    files = archive(models.export(models.opened, models.nerve, format="obj", combined=True).content)
    lines = files["models.obj"].decode("ascii").splitlines()
    assert lines[:5] == [
        "# NeurOptra, research only; SPACE=RAS; UNIT=mm",
        "mtllib models.mtl",
        "# KIND=simulated; SOURCE=automated; VERSION=3",
        "o Skull_simulated_v3",
        "usemtl Skull_simulated_v3",
    ]
    at = lines.index("o Facial_nerve_estimated")
    assert lines[at - 1] == "# KIND=original; SOURCE=estimated"

    glb = models.export(models.opened, format="glb")
    assert file_name_of(glb) == "NP-0042 Skull_simulated_v3.glb"
    document = glb_document(glb.content)
    assert document["asset"]["extras"] == {"space": "RAS", "unit": "mm", "use": "research only"}
    node = document["nodes"][0]
    assert node["name"] == "Skull, simulated v3"
    assert node["extras"] == {"kind": "simulated", "source": "automated", "version": "3"}


def test_a_joined_file_says_when_it_mixes_original_and_simulated_surfaces(models):
    """STL and PLY hold one surface, so what was joined cannot be told apart in the file."""
    joined = models.export(models.original, models.opened, models.nerve, combined=True)
    assert re.fullmatch(r"NP-0042 models_partly_estimated_partly_simulated_\d{6}\.stl", file_name_of(joined))
    header = stl_header(joined.content)
    assert header == "research only; SPACE=RAS; UNIT=mm; KIND=original+simulated; SOURCE=estimated+"

    ply = models.export(models.original, models.opened, models.nerve, combined=True, format="ply")
    assert b"comment KIND=original+simulated; SOURCE=automated+estimated; STATE=" in ply.content[:400]

    simulated = models.export(models.opened, models.flap, combined=True)
    assert re.fullmatch(r"NP-0042 models_simulated_\d{6}\.stl", file_name_of(simulated))
    plain = models.export(models.original, models.original, combined=True)
    assert file_name_of(plain) == "NP-0042 models.stl"

    glb = models.export(models.original, models.opened, combined=True, format="glb")
    assert re.fullmatch(r"NP-0042 models_partly_simulated_\d{6}\.glb", file_name_of(glb))
    names = [node["name"] for node in glb_document(glb.content)["nodes"][:2]]
    assert names == ["Skull", "Skull, simulated v3"]


def test_the_label_survives_a_long_name_and_tells_two_states_of_a_model_apart(models):
    long = {"name": STEM + " of the left temporal lobe"}
    files = archive(models.export(models.original | long, models.opened | long).content)
    manifest = json.loads(files.pop("manifest.json"))
    first, second = (entry["files"][0] for entry in manifest["models"])
    assert first != second and len(files) == 2
    assert first == f"{STEM[:80]}.stl".replace(" ", "_")
    assert second == "Left_temporal_glioma_resection_cavity_after_second_look_with_resid_simulated_v3.stl"
    assert [entry["kind"] for entry in manifest["models"]] == ["original", "simulated"]


# ------------------------------------------------------------------ where exported voxels lie

OTHER_GRID = AFFINE + np.array([[0, 0, 0, 30.0], [0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0]])


def nifti(content: bytes, folder) -> Any:
    import nibabel

    (folder / "file.nii.gz").write_bytes(content)
    return nibabel.load(folder / "file.nii.gz")


class Registered:
    """A reference series and a second one that a registration has moved by 1, 2 and 3 mm."""

    def __init__(self, browser: Any) -> None:
        self.browser = browser
        self.case = browser.case()
        self.reference = browser.series(self.case, "T1C", frame="1.1")["id"]
        self.moved = browser.series(self.case, "T2", seed=1, frame="2.2", affine=OTHER_GRID)["id"]
        body = {"fixed_series_id": self.reference, "mode": "rigid"}
        job = browser.job(browser.post(f"/series/{self.moved}/register", body, 202).json())
        browser.patch(f"/registrations/{job['result']['registration_id']}", {"status": "accepted"})

    def mask(self, series: str, name: str = "Edema") -> dict[str, Any]:
        segmentation = self.browser.segmentation(self.case, series, name=name, structure="edema")
        return self.browser.draw(segmentation, box()).json()

    def masks(self, *segmentations: dict[str, Any], **values: Any) -> Any:
        ids = [segmentation["id"] for segmentation in segmentations]
        body = {"segmentation_ids": ids, "format": "nifti", "combined": False} | values
        return self.browser.post(f"/cases/{self.case}/exports/segmentations", body, 200)


@pytest.fixture
def registered(alice) -> Registered:
    return Registered(alice)


def test_a_mask_of_a_registered_series_says_how_to_get_to_its_model(registered, tmp_path):
    """Masks stay on the grid of their images; models lie in the case world. The way between is told."""
    browser, case = registered.browser, registered.case
    segmentation = registered.mask(registered.moved)
    job = browser.job(browser.post(f"/segmentations/{segmentation['id']}/mesh", {}, 202).json())
    mesh = browser.get(f"/meshes/{job['result']['mesh_id']}").json()

    # One file, but not one that explains itself: the list of contents comes along
    files = archive(registered.masks(segmentation).content)
    manifest = json.loads(files.pop("manifest.json"))
    [entry] = manifest["series"]
    [name] = entry["files"]
    mask = nifti(files[name], tmp_path)
    assert np.allclose(mask.affine, OTHER_GRID)  # voxel for voxel where the images are
    assert manifest["reference_series_id"] == registered.reference
    assert entry["coordinates"].startswith("The coordinates of this series. to_world_rows leads from")
    to_world = np.array(entry["to_world_rows"])
    assert np.allclose(to_world, [[1, 0, 0, 1], [0, 1, 0, 2], [0, 0, 1, 3], [0, 0, 0, 1]])

    inside = np.argwhere(np.asanyarray(mask.dataobj) > 0)
    center = (to_world @ mask.affine @ np.append(inside.mean(axis=0), 1))[:3]
    model = export(browser, case, {"mesh_version_id": mesh["current_version"]["id"]})
    points = stl_records(model.content)["corners"].reshape(-1, 3)
    assert np.allclose((points.min(axis=0) + points.max(axis=0)) / 2, center, atol=0.01)
    assert np.allclose(center - (mask.affine @ np.append(inside.mean(axis=0), 1))[:3], (1, 2, 3))


def test_masks_in_the_case_world_say_so_and_a_single_one_stays_a_file(registered, tmp_path):
    first, second = registered.mask(registered.reference), registered.mask(registered.reference, "Tumor")
    response = registered.masks(first)
    assert response.headers["content-type"] == "application/gzip"
    assert np.allclose(nifti(response.content, tmp_path).affine, AFFINE)

    files = archive(registered.masks(first, second).content)
    manifest = json.loads(files.pop("manifest.json"))
    [entry] = manifest["series"]
    assert entry["coordinates"].startswith("Case world") and len(files) == 2
    assert np.allclose(entry["to_world_rows"], np.eye(4))
    assert manifest["reference_series_id"] == registered.reference


def test_masks_of_a_series_that_is_not_aligned_promise_no_place(alice):
    case = alice.case()
    alice.series(case, "T1C", frame="1.1")
    apart = alice.series(case, "T2", seed=1, frame="2.2", affine=OTHER_GRID)["id"]
    ids = []
    for name in ("Edema", "Tumor"):
        segmentation = alice.segmentation(case, apart, name=name, structure="edema")
        ids.append(alice.draw(segmentation, box()).json()["id"])
    body = {"segmentation_ids": ids, "format": "nifti", "combined": False}
    files = archive(alice.post(f"/cases/{case}/exports/segmentations", body, 200).content)
    [entry] = json.loads(files["manifest.json"])["series"]
    assert "not aligned with the reference series" in entry["coordinates"]
    assert entry["aligned"] is False and "not confirmed" in entry["coordinates"]
    assert np.allclose(entry["to_world_rows"], np.eye(4))  # where its models are built all the same


def test_models_say_that_they_lie_in_the_case_world(registered):
    browser, case = registered.browser, registered.case
    items = [{"mesh_version_id": browser.mesh(case, name=name)["current_version"]["id"]} for name in "AB"]
    manifest = json.loads(archive(export(browser, case, *items).content)["manifest.json"])
    assert manifest["coordinate_system"] == "RAS" and manifest["unit"] == "mm"
    assert manifest["coordinates"].startswith("Case world")
    assert manifest["reference_series_id"] == registered.reference


def test_images_of_a_registered_series_come_with_their_place(registered, tmp_path):
    browser = registered.browser
    response = browser.get(f"/series/{registered.moved}/download?format=nifti")
    assert response.headers["content-type"] == "application/zip"
    files = archive(response.content)
    manifest = json.loads(files.pop("manifest.json"))
    [(name, content)] = files.items()
    assert name.endswith(".nii.gz") and np.allclose(nifti(content, tmp_path).affine, OTHER_GRID)
    [entry] = manifest["series"]
    assert entry["series_id"] == registered.moved and entry["files"] == [name]
    assert np.allclose(np.array(entry["to_world_rows"])[:3, 3], (1, 2, 3))
    assert manifest["reference_series_id"] == registered.reference
    assert "not a medical device" in manifest["notice"]
    assert archive(browser.get(f"/series/{registered.moved}/download?format=nrrd").content).keys() >= {
        "manifest.json"
    }
    # The reference series is the case world itself, and source files are what the scanner wrote
    plain = browser.get(f"/series/{registered.reference}/download?format=nifti")
    assert plain.headers["content-type"] == "application/gzip"
    original = archive(browser.get(f"/series/{registered.moved}/download?format=original").content)
    assert "manifest.json" not in original


# ------------------------------------------------------------------------------------- reports


@pytest.fixture
def planned(alice, rt) -> Planned:
    return Planned(alice, rt)


@pytest.mark.parametrize("kind", KINDS)
def test_the_doubts_about_a_plan_are_in_every_report(planned, rt, kind):
    """Like the limitations, they do not depend on the chapters that somebody chose."""
    with rt.db.write() as db:
        row = db.get(Mesh, planned.skull["id"])
        assert row is not None
        row.source_method = "estimated"
    for sections in (["stages"], ["trajectories"], ["structures", "imaging"], ["summary"]):
        text = " ".join(planned.pages(kind, sections=sections))
        assert text.count("Before you rely on this plan") == 1, sections
        assert "Estimated from an average anatomy, not seen in the images: Skull." in text
        assert "Step 3 was built on an earlier state of another step" in text
        assert "The case has no images." in text
    # They come first, before the notes of the person who made the report and before any figure
    text = " ".join(planned.pages(kind, sections=[], notes="For the tumor board."))
    assert text.count("Before you rely on this plan") == 1
    doubts = text.index("Before you rely on this plan")
    assert doubts < text.index("For the tumor board.") and doubts < text.index("75%")


def test_the_doubts_are_a_chapter_of_the_pdf(planned):
    from pypdf import PdfReader

    outline = PdfReader(io.BytesIO(planned.ask("pdf", sections=["stages"]).content)).outline
    titles = [item.title for item in outline if not isinstance(item, list)]
    assert titles[:2] == ["Before you rely on this plan", "Surgical steps"]


def test_a_long_list_of_doubts_stays_a_chapter_when_it_continues_on_the_next_page(planned, monkeypatch):
    from pypdf import PdfReader

    names = ", ".join(["Structure with a long name " * 7] * 8)
    doubts = [f"Doubt{number}: nobody has reviewed 8 structures: {names}." for number in range(5)]
    monkeypatch.setattr(content, "_checks", lambda *_: doubts)
    reader = PdfReader(io.BytesIO(planned.ask("pdf", sections=["stages"]).content))
    first, second = (page.extract_text() for page in reader.pages[:2])
    assert "Before you rely on this plan" in first and "Doubt0" in first
    assert "Doubt4" in second and "Before you rely on this plan" not in second
    chapter = reader.outline[0]
    assert chapter.title == "Before you rely on this plan"
    assert reader.get_destination_page_number(chapter) == 0


def test_a_long_list_of_doubts_continues_on_the_next_slide(planned, monkeypatch):
    """A slide has no room below its edge: what does not fit must not be lost there."""
    from pptx import Presentation

    from neuroptra.reports import deck

    names = ", ".join(["Structure with a long name"] * 8)
    doubts = [f"Doubt{number}: nobody has reviewed 8 structures: {names}." for number in range(7)]
    monkeypatch.setattr(content, "_checks", lambda *_: doubts)
    slides = Presentation(io.BytesIO(planned.ask("pptx", sections=["stages"]).content)).slides
    parts = [slide for slide in slides if slide.shapes.title.text_frame.text.startswith("Before you rely")]
    titles = [slide.shapes.title.text_frame.text for slide in parts]
    assert len(parts) > 1
    assert titles == [f"Before you rely on this plan ({n} of {len(parts)})" for n in range(1, len(parts) + 1)]
    shapes = [shape for slide in parts for shape in slide.shapes if shape.has_text_frame]
    written = " ".join(shape.text_frame.text for shape in shapes)
    assert [number for number in range(7) if f"Doubt{number}:" in written] == list(range(7))
    for slide in slides:
        for shape in slide.shapes:
            assert (shape.top + shape.height) / 12700 <= deck.HEIGHT + 0.1


def test_simulated_results_say_so_in_words_on_a_slide(planned):
    """A slide is copied into other presentations and printed in gray: color alone tells nothing."""
    pages = planned.pages("pptx", sections=["stages"])
    [bone] = [page for page in pages if "Open the skull" in page]
    assert "Opening length (simulated) | 61.4 mm" in bone
    assert "Bone thickness (original anatomy) | 7.8 mm" in bone
    [removal] = [page for page in pages if "Debulk the tumor" in page]
    assert "Resected volume (simulated) | 6.00 mL" in removal
    assert "75% resected, simulated" in removal and "Falx tumor: 8.00 mL originally, 2.00 mL left" in removal


def test_the_extent_of_resection_of_a_step_says_simulated_in_the_pdf(planned):
    text = " ".join(planned.pages("pdf", sections=["stages"]))
    assert "Falx tumor after this step: 75% resected, simulated (8.00 mL originally, 2.00 mL left)" in text


@pytest.mark.parametrize("kind", KINDS)
def test_the_picture_of_a_step_says_whether_it_shows_a_simulation(planned, kind):
    images = [
        {"stage_id": None, "caption": "Axial slice", "png": picture()},
        {"stage_id": "s1", "caption": "Anatomy", "png": picture()},
        {"stage_id": "s3", "caption": "Cavity", "png": picture()},
        {"stage_id": "s3", "caption": "", "png": picture()},
    ]
    text = " ".join(planned.pages(kind, images=images, sections=["stages"]))
    assert "Reconstruction from medical images. Anatomy" in text
    assert "Simulated surgical plan. Cavity" in text
    assert text.count("Simulated surgical plan.") == 2  # also without a caption
    assert "Simulated surgical plan. Axial slice" not in text and "images. Axial slice" not in text
    if kind == "pdf":  # a presentation shows it beside the title
        assert "Overview" in text[: text.index("Axial slice")]

    # A structure that the plan only moved is not where the images show it either
    aside = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 40, 0, 0, 1]
    planned.data["stages"][0]["objects"][1]["transform"] = aside
    planned.save()
    text = " ".join(planned.pages(kind, images=images[:2], sections=["stages"]))
    assert "Simulated surgical plan. Anatomy" in text
