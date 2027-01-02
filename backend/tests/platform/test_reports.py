"""Reports: the PDF and the slides say what is in the stored plan, and how reliable it is."""

from __future__ import annotations

import base64
import io
import re
import struct
import zlib
from typing import Any

import numpy as np
import pytest
from fake_imaging import MeshGeometry, cuboid
from PIL import Image
from pptx import Presentation
from pypdf import PdfReader
from support import plan_with

from neuroptra.models import Mesh, MeshVersion
from neuroptra.reports import content, pictures
from neuroptra.services.wording import NOTICE

IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]
KINDS = {"pdf": "report", "pptx": "presentation"}


def picture(size: tuple[int, int] = (64, 40), color: str = "navy", kind: str = "PNG") -> str:
    output = io.BytesIO()
    Image.new("RGB", size, color).save(output, kind)
    return base64.b64encode(output.getvalue()).decode()


def operation(type_: str, label: str, params: dict, metrics: list[dict], changes: list[dict]) -> dict:
    values = [{"basis": "simulated", "unit": "mm"} | metric for metric in metrics]
    return {"id": label, "type": type_, "label": label, "at": "2026-05-04T10:00:00Z", "params": params} | {
        "metrics": values,
        "changes": changes,
    }


def measurement(id_: str, label: str, value: float, unit: str, basis: str, *versions: str) -> dict:
    return {
        "id": id_,
        "type": "distance",
        "label": label,
        "points": [[0, 0, 0], [1, 2, 3]],
        "value": value,
        "unit": unit,
        "basis": basis,
        "source": "model" if versions else "image",
        "mesh_version_ids": list(versions),
        "created_at": "2026-05-04T10:00:00Z",
    }


class Planned:
    """A case with a tumor and a skull, and a plan that opens one and debulks the other."""

    def __init__(self, browser: Any, rt: Any, **values: Any) -> None:
        self.browser = browser
        details = {"case_identifier": "A-17", "name": "Falx meningioma", "contains_phi": True}
        self.case = browser.case(**(details | values))
        tumor = browser.mesh(self.case, cuboid((0, 0, 0), (20, 20, 20)), name="Falx tumor", structure="tumor")
        skull = browser.mesh(self.case, cuboid((0, 0, 0), (50, 60, 70)), name="Skull", structure="skull")
        self.tumor, self.skull = tumor, skull
        with rt.db.write() as db:  # as if they came from images
            for mesh in (tumor, skull):
                row = db.get(Mesh, mesh["id"])
                assert row is not None
                row.origin, row.source_method = "imaging", "manual"
        self.plan = browser.plan(self.case, name="Interhemispheric approach", approach="Midline, prone")
        self.rest = browser.mesh_version(
            tumor, cuboid((0, 0, 0), (20, 20, 5)), kind="simulated", plan_id=self.plan["id"]
        )["id"]
        self.opened = browser.mesh_version(
            skull, cuboid((0, 0, 0), (50, 60, 69)), kind="simulated", plan_id=self.plan["id"]
        )["id"]
        self.data = self._data()
        self.save()

    def _placed(self, tumor: str, skull: str) -> list[dict]:
        pairs = ((self.tumor["id"], tumor), (self.skull["id"], skull))
        same = {"visible": True, "transform": IDENTITY}
        return [{"mesh_id": mesh, "version_id": version} | same for mesh, version in pairs]

    def _data(self) -> dict:
        tumor, skull = (mesh["original_version"]["id"] for mesh in (self.tumor, self.skull))
        size = measurement("m1", "Largest diameter", 34.64, "mm", "original", tumor)
        edge = measurement("m2", "Edge to the midline", 12.21, "mm", "simulated", self.opened)
        path = {
            "id": "t1",
            "name": "To the tumor center",
            "purpose": "surgical",
            "points": [[10, 10, 80], [10, 10, 10]],
            "visible": True,
            "preferred": True,
            "corridor": {"shape": "cylinder", "entry_radius_mm": 9, "target_radius_mm": 9},
            "implant": None,
            "notes": "",
        }
        opening = operation(
            "craniotomy",
            "Open the skull",
            {"meshId": self.skull["id"], "kerfMm": 2, "burrHoles": [{}, {}], "burrDiameterMm": 14},
            [
                {"label": "Opening length", "value": 61.4},
                {"label": "Bone thickness", "value": 7.77, "basis": "original"},
            ],
            [{"mesh_id": self.skull["id"], "before_version_id": skull, "after_version_id": self.opened}],
        )
        debulking = operation(
            "resect",
            "Debulk the tumor",
            {"meshId": self.tumor["id"], "method": "debulk", "rimMm": 3},
            [{"label": "Resected volume", "value": 6, "unit": "mL"}],
            [{"mesh_id": self.tumor["id"], "before_version_id": tumor, "after_version_id": self.rest}],
        )
        stages = [
            {"id": "s1", "name": "Anatomy", "kind": "initial", "updated_at": "1", "measurements": [size]}
            | {"objects": self._placed(tumor, skull)},
            {"id": "s2", "name": "Bone work", "kind": "craniotomy", "updated_at": "2"}
            | {"based_on": {"stage_id": "s1", "updated_at": "1"}, "notes": "Two burr holes beside the sinus."}
            | {"objects": self._placed(tumor, self.opened), "operations": [opening], "trajectories": [path]}
            | {"measurements": [size, edge]},
            {"id": "s3", "name": "Tumor removal", "kind": "resection", "updated_at": "3"}
            | {"based_on": {"stage_id": "s2", "updated_at": "0"}}  # older than the step before is now
            | {"objects": self._placed(self.rest, self.opened), "operations": [debulking]}
            | {"measurements": [size, edge], "trajectories": [path]},
        ]
        return plan_with(*stages, critical_mesh_ids=[self.tumor["id"]])

    def left(self, geometry: Any, *, older: bool = False, **tissue: Any) -> str:
        """Another surface that an operation left of the tumor, with what the workstation says of it."""
        record = {"scale": 1, "tumors": [self.tumor["id"]], "other": False} | tissue
        meta = {"kind": "simulated", "plan_id": self.plan["id"], "tissue": None if older else record}
        return self.browser.mesh_version(self.tumor, geometry, **meta)["id"]

    def save(self) -> None:
        whole = plan_with(*self.data["stages"], critical_mesh_ids=self.data["critical_mesh_ids"])
        body = {"revision": self.plan["revision"], "data": whole, "is_preferred": True}
        self.plan = self.browser.put(f"/plans/{self.plan['id']}", body, 200).json()

    def ask(self, kind: str, status: int = 200, browser: Any = None, **values: Any) -> Any:
        body = {"images": [], "sections": []} | values
        return (browser or self.browser).post(f"/plans/{self.plan['id']}/{KINDS[kind]}", body, status)

    def pages(self, kind: str, **values: Any) -> list[str]:
        """The text of every page or slide, with single blanks."""
        file = io.BytesIO(self.ask(kind, **values).content)
        if kind == "pdf":
            texts = [page.extract_text() for page in PdfReader(file).pages]
        else:
            texts = ["\n".join(slide_texts(slide)) for slide in Presentation(file).slides]
        return [re.sub(r"\s+", " ", text) for text in texts]


def slide_texts(slide: Any) -> list[str]:
    found = []
    for shape in slide.shapes:
        if shape.has_text_frame:
            found.append(shape.text_frame.text)
        if shape.has_table:
            found += [" | ".join(cell.text for cell in row.cells) for row in shape.table.rows]
    return found


@pytest.fixture
def planned(alice, rt) -> Planned:
    return Planned(alice, rt)


# ------------------------------------------------------------------------------ what it says


@pytest.mark.parametrize("kind", KINDS)
def test_the_whole_plan_is_in_the_report(planned, kind):
    response = planned.ask(kind)
    assert (
        response.headers["content-type"]
        == {
            "pdf": "application/pdf",
            "pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        }[kind]
    )
    disposition = response.headers["content-disposition"]
    assert disposition.startswith("attachment;") and f"A-17 Interhemispheric approach.{kind}" in disposition
    assert response.headers["cache-control"] == "private, no-store"

    text = " ".join(planned.pages(kind))
    for expected in (
        "Interhemispheric approach",
        "Preferred plan",
        "Falx meningioma",
        "Midline, prone",
        "Two burr holes beside the sinus.",
        "Bone work",
        "Open the skull",
        "Burr holes",
        "14 mm",
        "61.4 mm",
        "Debulk the tumor",
        "6.00 mL",
        "To the tumor center",
        "70.0 mm",
        "diameter 18 mm",
        "Critical structure",
        "Manual",
        "Limitations",
    ):
        assert expected in text, expected
    assert planned.browser.audit(planned.case).count(f"export.{KINDS[kind]}") == 2


@pytest.mark.parametrize("kind", KINDS)
def test_every_page_says_that_it_is_not_for_patient_care(planned, kind):
    pages = planned.pages(kind, sections=[])
    assert len(pages) > 2
    for number, page in enumerate(pages, 1):
        assert NOTICE in page
        assert "Contains patient data" in page
        assert str(number) in page


def test_a_case_without_patient_data_is_not_marked(alice, rt):
    planned = Planned(alice, rt, contains_phi=False)
    for kind in KINDS:
        assert "Contains patient data" not in " ".join(planned.pages(kind))


def test_original_and_simulated_measurements_are_separate(planned):
    """A reader must never take a value of the simulation for one of the patient."""
    text = " ".join(planned.pages("pdf", sections=["measurements"]))
    text = text[text.index("Measurements Original anatomy") :]  # the word also appears in the limitations
    original, simulated = text.split("Simulated Measured on the model", 1)
    assert "Largest diameter" in original and "34.6 mm" in original and "Edge to the midline" not in original
    assert "Edge to the midline" in simulated and "12.2 mm" in simulated
    assert "Largest diameter" not in simulated

    pages = planned.pages("pptx", sections=["measurements"])
    [original] = [page for page in pages if "Measurements: original anatomy" in page]
    [simulated] = [page for page in pages if "Measurements: simulated" in page]
    assert "Largest diameter" in original and "Edge to the midline" not in original
    assert "Edge to the midline" in simulated and "Largest diameter" not in simulated
    assert "do not describe the patient" in simulated
    # Copied from step to step, but one measurement: it belongs to the step it was taken in
    assert "1 Anatomy" in original and "2 Bone work" in simulated


@pytest.mark.parametrize("kind", KINDS)
def test_results_of_an_operation_say_when_they_are_not_simulated(planned, kind):
    assert "Bone thickness (original anatomy)" in " ".join(planned.pages(kind, sections=["stages"]))


@pytest.mark.parametrize("kind", KINDS)
def test_the_extent_of_resection_comes_from_the_models(planned, kind):
    text = " ".join(planned.pages(kind))
    assert "75%" in text and "8.00 mL originally, 2.00 mL left" in text
    assert "Not a prediction of the surgical result" in text


def test_the_extent_of_resection_is_that_of_the_tumor_as_it_was_reconstructed(planned):
    """An older plan can have it resized in its first step. What surgery left of it was made in that size."""
    twice = [2.0, *IDENTITY[1:]]
    rest = planned.left(cuboid((0, 0, 0), (40, 20, 5)), scale=2)
    first, second, third = planned.data["stages"]
    for stage in (first, second):
        stage["objects"][0]["transform"] = twice
    third["objects"][0]["version_id"] = third["operations"][0]["changes"][0]["after_version_id"] = rest
    third["based_on"]["updated_at"] = second["updated_at"]
    planned.save()
    text = " ".join(planned.pages("pdf"))
    assert "75%" in text
    assert "8.00 mL originally, 2.00 mL left, in its size before it was resized by hand" in text
    assert "16.00 mL" not in text

    # Put back to its own size in a later step: nothing was removed, and nothing is said to be.
    second["objects"][0]["transform"] = third["objects"][0]["transform"] = IDENTITY
    third["objects"][0]["version_id"] = planned.tumor["original_version"]["id"]
    planned.save()
    assert "left" not in " ".join(planned.pages("pdf", sections=["stages"])).split("Tumor removal", 1)[1]


def test_the_extent_of_resection_goes_by_the_size_in_which_the_tumor_was_operated_on(planned):
    """The surface that an operation left says it. What the steps show, or no longer show, changes nothing."""
    before = planned.tumor["original_version"]["id"]
    twice = [2.0, *IDENTITY[1:]]
    first, second, third = planned.data["stages"]

    def said() -> str:
        planned.save()
        return " ".join(planned.pages("pdf", sections=["summary", "stages"]))

    # Twice as large in the first step, back in its own size in the second one, resected in the third.
    first["objects"][0]["transform"] = twice
    assert "75%" in (text := said()) and "8.00 mL originally, 2.00 mL left)" in text

    # Made larger before the operation: 2 of 16 mL are left, which is 1 of 8. Also when no step shows that
    # size any more, because it was deleted or changed, or when the surface was put into an earlier step.
    third["objects"][0]["version_id"] = planned.left(cuboid((0, 0, 0), (20, 20, 5)), scale=2)
    for size in (twice, IDENTITY, [3.0, *IDENTITY[1:]]):
        first["objects"][0]["transform"] = IDENTITY
        second["objects"][0]["transform"] = size
        assert "88%" in (text := said()) and "8.00 mL originally, 1.00 mL left, in its size before" in text
    second["objects"][0] |= {"version_id": third["objects"][0]["version_id"], "transform": IDENTITY}
    bone_work = said().split("Two burr holes beside the sinus.", 1)[1].split("Tumor removal", 1)[0]
    assert "88% resected, simulated (8.00 mL originally, 1.00 mL left, in its size before" in bone_work

    # No operation has touched it, whatever size the steps show.
    second["objects"][0]["version_id"] = before
    third["operations"] = []
    first["objects"][0]["transform"] = twice
    third["objects"][0] |= {"version_id": before, "transform": [1.5, *IDENTITY[1:]]}
    assert "mL originally" not in said()


@pytest.mark.parametrize(
    ("tissue", "reason"),
    [
        (None, "the surface was stored before NeurOptra recorded what it is made of"),
        ({"scale": None}, "parts that overlap or have different sizes were joined"),
        ({"other": True}, "another structure was joined with it"),
        ({"tumors": []}, "it was not marked as a tumor when it was operated on"),
    ],
    ids=["older", "sizes", "other", "unmarked"],
)
def test_no_extent_of_resection_is_given_when_the_surface_does_not_tell_it(planned, tissue, reason):
    """The volume that it started with is still known, and the reason is said wherever the figure would be."""
    left = planned.left(cuboid((0, 0, 0), (20, 20, 4)), **(tissue or {"older": True}))
    planned.data["stages"][2]["objects"][0]["version_id"] = left
    planned.save()
    for kind in KINDS:
        text = " ".join(planned.pages(kind))
        assert "% resected" not in text and "mL left" not in text
        assert f"8.00 mL originally, what is left is not known: {reason}" in text
        assert "xtent of resection not known" in text
        sentence = "The residual volume and the extent of resection of Falx tumor are not known"
        assert f"{sentence}: {reason}." in text


def test_the_extent_of_resection_is_never_rounded_to_all_or_nothing():
    assert content.Resection("T", 10.0, 0.0).extent == "100%"
    assert content.Resection("T", 10.0, 0.004).extent == "> 99%"
    assert content.Resection("T", 10.0, 10.0).extent == "0%"
    assert content.Resection("T", 10.0, 9.999).extent == "< 1%"
    assert content.Resection("T", 10.0, 10.5).extent == "0%"
    assert content.Resection("T", 10.0, 3.3).extent == "67%"


def test_a_removed_piece_counts_until_it_is_taken_out(planned):
    browser, plan = planned.browser, planned.plan["id"]
    piece = browser.mesh(
        planned.case,
        cuboid((0, 0, 5), (20, 20, 20)),
        name="Falx tumor, piece",
        structure="tumor",
        origin="simulation",
        plan_id=plan,
        parent_mesh_id=planned.tumor["id"],
        tissue={"scale": 1, "tumors": [planned.tumor["id"]], "other": False}
        | {"pieces": [[planned.tumor["id"], "cut.1"]]},
    )
    placed = {"mesh_id": piece["id"], "version_id": piece["original_version"]["id"], "transform": IDENTITY}
    last = planned.data["stages"][-1]
    rest = planned.left(cuboid((0, 0, 0), (20, 20, 5)), pieces=[[planned.tumor["id"], "cut.0"]])
    last["objects"][0]["version_id"] = rest
    last["objects"].append(placed | {"visible": True})
    planned.save()
    assert "8.00 mL left" not in " ".join(planned.pages("pdf"))  # nothing is gone, so there is no result
    last["objects"][-1]["visible"] = False
    planned.save()
    assert "75%" in " ".join(planned.pages("pdf"))


@pytest.mark.parametrize("kind", KINDS)
def test_doubts_are_listed_before_anything_else(planned, rt, kind):
    with rt.db.write() as db:
        row = db.get(Mesh, planned.skull["id"])
        assert row is not None
        row.source_method = "estimated"
    text = " ".join(planned.pages(kind))
    assert "Before you rely on this plan" in text
    assert "Step 3 was built on an earlier state of another step" in text and "Out of date" in text
    assert "Estimated from an average anatomy, not seen in the images: Skull." in text
    assert "The case has no images." in text
    assert text.index("Before you rely on this plan") < text.index("Two burr holes beside the sinus.")


def test_an_open_surface_has_no_volume(planned, rt):
    with rt.db.write() as db:
        for version_id in (planned.tumor["original_version"]["id"], planned.rest):
            row = db.get(MeshVersion, version_id)
            assert row is not None
            row.volume_ml, row.quality = None, row.quality | {"boundary_edges": 4}
    text = " ".join(planned.pages("pdf"))
    assert "Open surface" in text and "% resected" not in text and "Extent of resection" not in text


def test_a_closed_surface_without_a_volume_is_not_called_open(planned):
    # Two boxes that share an edge, where four triangles meet
    one, other = cuboid((0, 0, 0), (10, 10, 10)), cuboid((10, 10, 0), (20, 20, 10))
    corners = np.concatenate([one.vertices, other.vertices])
    points, index = np.unique(corners, axis=0, return_inverse=True)
    faces = index.reshape(-1)[np.concatenate([one.faces, other.faces + len(one.vertices)])]
    joined = MeshGeometry(points, faces.astype(np.uint32))
    boxes = planned.browser.mesh(planned.case, joined, name="Two boxes", structure="other")
    version = boxes["original_version"]
    assert version["volume_ml"] is None and version["quality"]["boundary_edges"] == 0
    for stage in planned.data["stages"]:
        placed = {"mesh_id": boxes["id"], "version_id": version["id"], "transform": IDENTITY}
        stage["objects"].append(placed | {"visible": True})
    planned.save()
    text = " ".join(planned.pages("pdf"))
    assert "No volume, parts share edges" in text and "Open surface" not in text
    table = planned.browser.get(f"/plans/{planned.plan['id']}/measurements.csv").text
    assert "Two boxes: Volume (no volume, parts share edges)" in table and "open surface" not in table


# --------------------------------------------------------------------------------- the request


@pytest.mark.parametrize("kind", KINDS)
def test_sections_can_be_chosen_but_not_the_limitations(planned, kind):
    text = " ".join(planned.pages(kind, sections=["trajectories"]))
    assert "To the tumor center" in text and "must not be used to diagnose" in text
    assert "Open the skull" not in text and "Largest diameter" not in text
    everything = " ".join(planned.pages(kind, sections=[], notes="For the tumor board."))
    assert "For the tumor board." in everything
    without = " ".join(planned.pages(kind, sections=["summary"], notes="For the tumor board."))
    assert "For the tumor board." not in without
    error = planned.ask(kind, 422, sections=["summary", "prognosis"]).json()
    assert "prognosis" in error["detail"] and "trajectories" in error["detail"]


@pytest.mark.parametrize("kind", KINDS)
def test_the_unit_of_volumes_is_explained_whatever_was_chosen(planned, kind):
    text = " ".join(planned.pages(kind, sections=["stages"]))
    assert "6.00 mL" in text and "Volumes are in mL; 1 mL = 1 cm³." in text


@pytest.mark.parametrize("kind", KINDS)
def test_pictures_appear_with_their_step(planned, kind):
    images = [
        {"stage_id": None, "caption": "Everything", "png": picture()},
        {"stage_id": "s2", "caption": "Bone flap\nlifted", "png": "data:image/png;base64," + picture()},
        {"stage_id": "s2", "caption": "From above", "png": picture((40, 64), "gray", "JPEG")},
        {"stage_id": "deleted", "caption": "Step that is gone", "png": picture(kind="WEBP")},
    ]
    response = planned.ask(kind, images=images, sections=["stages"])
    if kind == "pdf":
        pages = PdfReader(io.BytesIO(response.content)).pages
        assert sum(len(page.images) for page in pages) == 4
        text = " ".join(page.extract_text() for page in pages)
        assert text.index("Bone work") < text.index("Bone flap lifted") < text.index("Tumor removal")
    else:
        slides = Presentation(io.BytesIO(response.content)).slides
        shown = [(slide, shape) for slide in slides for shape in slide.shapes if shape.shape_type == 13]
        assert len(shown) == 4
        names = [shape._element.nvPicPr.cNvPr.get("descr") for _, shape in shown]
        assert names == ["Everything", "Step that is gone", "Bone flap lifted", "From above"]
        assert "Bone work" in slide_texts(shown[2][0])
        text = " ".join(" ".join(slide_texts(slide)) for slide in slides)
    assert all(words in text for words in ("Everything", "From above", "Step that is gone"))


def bomb(side: int) -> str:
    """A PNG that claims to be huge."""

    def chunk(name: bytes, data: bytes) -> bytes:
        return struct.pack(">I", len(data)) + name + data + struct.pack(">I", zlib.crc32(name + data))

    header = chunk(b"IHDR", struct.pack(">IIBBBBB", side, side, 8, 2, 0, 0, 0))
    body = chunk(b"IDAT", zlib.compress(b"\0" * 1000)) + chunk(b"IEND", b"")
    return base64.b64encode(b"\x89PNG\r\n\x1a\n" + header + body).decode()


@pytest.mark.parametrize(
    "content",
    [
        "not base64!",
        "",
        base64.b64encode(b"<svg onload='alert(1)'/>").decode(),
        picture(kind="GIF"),
        picture()[:60],
        bomb(9000),
        bomb(60000),
    ],
    ids=["text", "nothing", "svg", "gif", "torn", "large", "huge"],
)
def test_bad_pictures_are_refused_with_their_number(planned, content):
    images = [{"png": picture()}, {"png": content}]
    error = planned.ask("pdf", 422, images=images).json()
    assert error["code"] == "bad_picture" and "Picture 2" in error["detail"]
    assert error["errors"][0]["field"] == "images.1.png"


def test_the_amount_of_pictures_is_limited(planned, monkeypatch):
    assert planned.ask("pdf", 422, images=[{"png": picture()}] * 41).json()["errors"][0]["field"] == "images"
    monkeypatch.setattr(pictures, "MAX_BYTES", 300)
    assert "in total" in planned.ask("pptx", 413, images=[{"png": picture()}] * 9).json()["detail"]


def test_a_picture_carries_nothing_but_its_pixels():
    source = Image.new("RGB", (3000, 1500), "teal")
    output = io.BytesIO()
    exif = Image.Exif()
    exif[0x010E] = "Jane Doe, born 1950"
    source.save(output, "JPEG", exif=exif, comment=b"Jane Doe")
    wanted = content_of(output.getvalue())
    [(_, result)] = pictures.read([wanted])
    assert b"Jane" in output.getvalue() and b"Jane" not in result.data
    assert (result.width, result.height) == (2400, 1200)


def content_of(data: bytes) -> Any:
    from neuroptra.schemas.plans import ReportImage

    return ReportImage(png=base64.b64encode(data).decode(), caption=" one\n line ")


# ---------------------------------------------------------------------------- unusual content


@pytest.mark.parametrize("kind", KINDS)
def test_a_plan_without_steps(alice, kind):
    plan = alice.plan(alice.case(case_identifier="E-1", name="Empty"), name="Nothing yet")
    response = alice.post(f"/plans/{plan['id']}/{KINDS[kind]}", {"images": [], "sections": []}, 200)
    if kind == "pptx":
        slides = list(Presentation(io.BytesIO(response.content)).slides)
        assert [slide.shapes.title.text_frame.text for slide in slides] == [
            "Nothing yet",
            "Before you rely on this plan",
            "Limitations",
        ]
    else:
        text = " ".join(page.extract_text() for page in PdfReader(io.BytesIO(response.content)).pages)
        assert "This plan has no steps yet." in text and "The case has no models yet." in text


@pytest.mark.parametrize("kind", KINDS)
def test_a_plan_without_steps_can_have_pictures(alice, kind):
    """They follow the heading of the summary directly, which wants to stay with them."""
    plan = alice.plan(alice.case(case_identifier="E-1", name="Empty"), name="Nothing yet")
    body = {"images": [{"png": picture(), "caption": "Axial slice"}], "sections": []}
    content = alice.post(f"/plans/{plan['id']}/{KINDS[kind]}", body, 200).content
    if kind == "pdf":
        text = " ".join(page.extract_text() for page in PdfReader(io.BytesIO(content)).pages)
        assert "This plan has no steps yet." in text and "Axial slice" in text


@pytest.mark.parametrize("kind", KINDS)
def test_text_is_shown_as_it_was_written(planned, kind):
    stage = planned.data["stages"][1]
    stage["name"] = "<b>Bone</b> & <font size=90> &amp; {x}"
    stage["notes"] = "First line\x0bsecond line\x07\r\n\r\n<para>third</para> µm ≤ 5° Ωmega Łódź"
    planned.save()
    text = " ".join(planned.pages(kind))
    assert "<b>Bone</b> & <font size=90> &amp; {x}" in text
    assert "First line second line" in text and "<para>third</para> µm ≤ 5° Ωmega Łódź" in text
    assert "\ufffd" not in text


def test_characters_that_the_font_does_not_have_leave_a_visible_mark(planned):
    planned.data["stages"][1]["notes"] = "Approach 開頭術 discussed"
    planned.save()
    text = " ".join(planned.pages("pdf"))
    assert "Approach \ufffd\ufffd\ufffd discussed" in text
    assert "\ufffd stands for a character that this document cannot show." in text
    assert "Approach 開頭術 discussed" in " ".join(planned.pages("pptx"))


@pytest.mark.parametrize("kind", KINDS)
def test_awkward_content_does_not_break_the_layout(planned, kind):
    word = "Kraniotomie" * 18
    prose = "Many words about a single step of the operation. " * 380
    first, second, third = planned.data["stages"]
    second["name"], second["notes"], third["notes"] = word, prose, word * 20
    second["operations"][0]["metrics"] *= 45
    second["operations"] *= 4
    third["annotations"] = [{"id": str(n), "text": word, "point": [0, 0, 0]} for n in range(12)]
    extra = [measurement(f"x{n}", f"{n} {word}", n, "mm", "original") for n in range(60)]
    first["measurements"] += extra
    planned.save()
    planned.browser.patch(f"/cases/{planned.case}", {"name": word[:200], "pathology": word[:200]})
    images = [{"stage_id": "s2", "caption": word, "png": picture((900, 30))}] * 2
    images += [{"stage_id": "s2", "caption": prose[:490], "png": picture((30, 900))}] * 3
    pages = planned.pages(kind, images=images, notes=prose)
    assert len(pages) > 12 and all(NOTICE in page for page in pages)
    # Everything is there: one value of each measurement, on some page
    text = " ".join(pages)
    assert all(f"{n}.0 mm" in text for n in range(60))


def test_slides_do_not_overflow(planned):
    """Estimated with the same metrics; tables that are too long continue on another slide."""
    from neuroptra.reports import deck

    planned.data["stages"][0]["measurements"] += [
        measurement(
            f"x{n}", f"Distance number {n} with a long description of what it is", n, "mm", "original"
        )
        for n in range(40)
    ]
    planned.save()
    slides = Presentation(io.BytesIO(planned.ask("pptx").content)).slides
    parts = [s for s in slides if s.shapes.title.text_frame.text.startswith("Measurements: original")]
    titles = [slide.shapes.title.text_frame.text for slide in parts]
    assert titles == [
        f"Measurements: original anatomy ({n} of {len(parts)})" for n in range(1, len(parts) + 1)
    ]
    counts = [len(shape.table.rows) - 1 for slide in parts for shape in slide.shapes if shape.has_table]
    assert sum(counts) == 41 and max(counts) <= 10  # two lines each
    for slide in slides:
        for shape in slide.shapes:
            assert shape.left >= 0 and shape.top >= 0
            assert (shape.left + shape.width) / 12700 <= deck.WIDTH + 0.1
            assert (shape.top + shape.height) / 12700 <= deck.HEIGHT + 0.1


@pytest.mark.parametrize("kind", KINDS)
def test_pictures_of_another_revision_are_refused(planned, kind):
    shown = planned.plan["revision"]
    planned.ask(kind, revision=shown)
    planned.save()
    error = planned.ask(kind, 409, revision=shown).json()
    assert error["code"] == "revision_conflict" and error["current_revision"] == shown + 1
    assert "saved again while its pictures were being made" in error["detail"]
    planned.ask(kind, revision=shown + 1)
    planned.ask(kind)  # whoever does not say what the pictures show gets the plan as it is


def test_readers_may_make_reports_and_strangers_may_not(planned, world, bob):
    planned.browser.share(planned.case, bob, "view")
    assert planned.ask("pdf", browser=bob).content.startswith(b"%PDF")
    stranger = world.person("stranger")
    for kind in KINDS:
        planned.ask(kind, 404, browser=stranger)
