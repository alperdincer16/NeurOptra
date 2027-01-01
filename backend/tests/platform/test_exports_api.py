"""Exports: correct files that say where their content comes from, and all of them audited."""

from __future__ import annotations

import csv
import io
import json
import struct
import zipfile

import numpy as np
import pytest
from fake_imaging import AFFINE, box, cuboid, image_file, mask_file
from support import plan_with


def archive(content: bytes) -> dict[str, bytes]:
    with zipfile.ZipFile(io.BytesIO(content)) as file:
        assert file.testzip() is None
        return {name: file.read(name) for name in file.namelist()}


def stl_points(content: bytes) -> np.ndarray:
    count = struct.unpack("<I", content[80:84])[0]
    kind = np.dtype([("normal", "<f4", 3), ("points", "<f4", (3, 3)), ("extra", "<u2")])
    return np.frombuffer(content[84:], kind, count)["points"].reshape(-1, 3)


def export(browser, case: str, *items, status: int = 200, **values):
    body = {"items": list(items), "format": "stl", "space": "RAS", "combined": False} | values
    return browser.post(f"/cases/{case}/exports/models", body, status)


# ------------------------------------------------------------------------------------ models


def test_one_model_is_one_file(alice):
    case = alice.case(case_identifier="MRN 1/2")
    version = alice.mesh(case, cuboid((1, 2, 3), (4, 6, 8)), name="Tumör links")["current_version"]
    item = {"mesh_version_id": version["id"]}
    response = export(alice, case, item)
    disposition = response.headers["content-disposition"]
    assert disposition.startswith("attachment;") and ".stl" in disposition and "/" not in disposition
    assert response.headers["content-type"] == "model/stl"
    assert response.headers["cache-control"] == "private, no-store"
    points = stl_points(response.content)
    assert points.min(axis=0).tolist() == [1, 2, 3] and points.max(axis=0).tolist() == [4, 6, 8]
    assert b"SPACE=RAS" in response.content[:80]

    response = export(alice, case, item, space="LPS")
    points = stl_points(response.content)
    assert points.min(axis=0).tolist() == [-4, -6, 3] and points.max(axis=0).tolist() == [-1, -2, 8]
    assert b"SPACE=LPS" in response.content[:80]
    assert alice.audit(case).count("export.models") == 2


def test_several_models_come_with_a_manifest(alice):
    case = alice.case()
    tumor, bone = alice.mesh(case, name="Tumor"), alice.mesh(case, cuboid((0, 0, 0), (1, 2, 3)), name="Bone")
    plan = alice.plan(case)
    step = alice.mesh_version(tumor, cuboid((0, 0, 0), (2, 2, 2)), kind="simulated", plan_id=plan["id"])
    shift = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 100, 0, 0, 1]  # column by column
    items = [
        {"mesh_version_id": step["id"], "name": "Rest"},
        {"mesh_version_id": bone["original_version"]["id"], "transform": shift, "name": "Rest"},
    ]
    response = export(alice, case, *items)
    assert response.headers["content-type"] == "application/zip"
    files = archive(response.content)
    manifest = json.loads(files.pop("manifest.json"))
    assert len(files) == 2 and "not a medical device" in manifest["notice"]
    first, second = manifest["models"]
    assert first["kind"] == "simulated" and second["kind"] == "simulated"  # the plan has moved it
    assert first["stored_kind"] == "simulated" and second["stored_kind"] == "original"
    assert second["volume_ml"] == pytest.approx(0.006)
    assert set(first["files"] + second["files"]) == set(files) and manifest["unit"] == "mm"
    moved = stl_points(files[second["files"][0]])
    assert moved.min(axis=0).tolist() == [100, 0, 0] and moved.max(axis=0).tolist() == [101, 2, 3]

    [entry] = alice.get(f"/cases/{case}/audit?action=export.models").json()["items"]
    detail = {"format": "stl", "coordinates": "RAS", "models": 2, "simulated": 2}
    assert entry["detail"] == detail


@pytest.mark.parametrize("kind", ["stl", "obj", "ply", "glb"])
def test_formats(alice, kind):
    case = alice.case()
    meshes = [alice.mesh(case, name=name) for name in ("A", "B")]
    items = [{"mesh_version_id": mesh["original_version"]["id"], "color": "#ff0000"} for mesh in meshes]
    single = export(alice, case, items[0], format=kind)
    assert len(single.content) > 100
    combined = export(alice, case, *items, format=kind, combined=True)
    if kind == "glb":
        assert combined.content[:4] == b"glTF"
        length = struct.unpack("<I", combined.content[12:16])[0]
        document = json.loads(combined.content[20 : 20 + length])
        assert {node.get("name") for node in document["nodes"]} >= {"A", "B"}
    if kind == "stl":
        assert len(stl_points(combined.content)) == 2 * 36


def test_a_mirrored_model_is_not_inside_out(alice):
    case = alice.case()
    mesh = alice.mesh(case, cuboid((0, 0, 0), (10, 10, 10)))
    mirror = [-1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]
    item = {"mesh_version_id": mesh["original_version"]["id"], "transform": mirror}
    a, b, c = stl_points(export(alice, case, item).content).reshape(-1, 3, 3).transpose(1, 0, 2)
    volume = np.einsum("ij,ij->i", a, np.cross(b, c)).sum() / 6
    assert volume == pytest.approx(1000)


def test_what_cannot_be_exported(alice, bob):
    case, foreign = alice.case(), bob.case()
    mine, theirs = alice.mesh(case)["original_version"], bob.mesh(foreign)["original_version"]
    assert export(alice, case, {"mesh_version_id": theirs["id"]}, status=404)
    flat = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1]
    perspective = [1, 0, 0, 1, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]
    for wrong in (flat, perspective, [1, 2, 3]):
        export(alice, case, {"mesh_version_id": mine["id"], "transform": wrong}, status=422)
    export(alice, case, status=422)
    export(alice, case, {"mesh_version_id": mine["id"]}, format="step", status=422)


# ----------------------------------------------------------------------------- segmentations


@pytest.fixture
def segmented(alice):
    case = alice.case()
    files = {"t1.npz": image_file("T1"), "tumor.npz": mask_file(), "edema.npz": mask_file(structure="edema")}
    result = alice.upload(case, files)["result"]
    return case, result["segmentation_ids"]


def test_masks_as_nifti(alice, segmented, tmp_path):
    import nibabel

    case, ids = segmented
    body = {"segmentation_ids": ids[:1], "format": "nifti", "combined": False}
    response = alice.post(f"/cases/{case}/exports/segmentations", body, 200)
    (tmp_path / "a.nii.gz").write_bytes(response.content)
    image = nibabel.load(tmp_path / "a.nii.gz")
    assert np.array_equal(np.asanyarray(image.dataobj) != 0, box() != 0)
    assert np.allclose(image.affine, AFFINE)

    body["segmentation_ids"] = ids
    files = archive(alice.post(f"/cases/{case}/exports/segmentations", body, 200).content)
    manifest = json.loads(files["manifest.json"])
    listed = manifest["series"][0]["segmentations"]
    assert {item["structure"] for item in listed} == {"tumor", "edema"}
    assert {item["method"] for item in listed} == {"imported"} and listed[0]["review_status"] == "unreviewed"
    assert len(files) == 3
    foreign = body | {"segmentation_ids": [*ids, "missing"]}
    alice.post(f"/cases/{case}/exports/segmentations", foreign, 404)
    assert alice.audit(case).count("export.segmentations") == 2


# ------------------------------------------------------------------------------ measurements


def test_measurements_tell_original_from_simulated(alice):
    case = alice.case()
    mesh = alice.mesh(case, name="Tumor")
    common = {"source": "mesh", "created_at": "2026-05-01T10:00:00Z", "points": [[1, 2, 3], [4, 5, 6.126]]}
    distance = common | {
        "id": "m1",
        "type": "distance",
        "label": '=HYPERLINK("https://evil")',
        "value": 12.34567,
        "unit": "mm",
        "basis": "original",
        "mesh_version_ids": [mesh["original_version"]["id"]],
    }
    angle = common | {"id": "m2", "type": "angle", "label": "@angle", "value": -7.5, "unit": "°"}
    operation = {
        "id": "o1",
        "type": "resection",
        "label": "Resection",
        "metrics": [{"key": "removed", "label": "Removed", "value": 4.2, "unit": "mL", "basis": "simulated"}],
    }
    shown = {"objects": [{"mesh_id": mesh["id"], "version_id": mesh["original_version"]["id"]}]}
    stages = [
        shown | {"id": "s1", "name": "Initial", "kind": "initial", "measurements": [distance]},
        shown
        | {"id": "s2", "name": "+Step", "kind": "resection", "measurements": [distance, angle]}
        | {"operations": [operation]},
    ]
    plan = alice.plan(case, plan_with(*stages), name="-Plan")
    response = alice.get(f"/plans/{plan['id']}/measurements.csv")
    assert response.headers["content-type"].startswith("text/csv")
    table = csv.DictReader(io.StringIO(response.content.decode("utf-8-sig")))
    rows = [row for row in table if row["Kind"] != "Surface"]
    assert [row["Anatomy"] for row in rows] == ["Original", "Simulated", "Simulated"]
    first, second, third = rows
    assert first["Label"] == '\'=HYPERLINK("https://evil")' and second["Label"] == "'@angle"
    assert first["Plan"] == "'-Plan" and second["Step"] == "'+Step"
    assert first["Value"] == "12.3457" and second["Value"] == "-7.5"  # numbers stay numbers
    assert first["Structures"] == "Tumor" and first["Step number"] == "1"
    assert first["Points (x y z in mm; x right, y anterior, z superior)"].endswith("4.00 5.00 6.13")
    assert third["Kind"] == "Result of an operation" and third["Label"] == "Resection: Removed"
    assert "export.measurements" in alice.audit(case)


# -------------------------------------------------------------------------- pictures, videos


def test_pictures_made_in_the_browser_are_recorded(alice):
    case = alice.case()
    detail = {"format": "png", "width": 1920, "height": 1080, "note": "Erika Mustermann", "view": "Erika"}
    alice.post(f"/cases/{case}/exports/log", {"kind": "screenshot", "detail": detail}, 204)
    alice.post(f"/cases/{case}/exports/log", {"kind": "video"}, 204)
    alice.post(f"/cases/{case}/exports/log", {"kind": "hologram"}, 422)
    entries = alice.get(f"/cases/{case}/audit?action=export").json()["items"]
    assert [entry["action"] for entry in entries] == ["export.video", "export.screenshot"]
    assert entries[1]["detail"] == {"format": "png", "width": 1920, "height": 1080}
