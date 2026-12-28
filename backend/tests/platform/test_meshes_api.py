"""Meshes: immutable originals, corrections, simulated steps, and tractograms."""

from __future__ import annotations

import gzip
import hashlib
import json

import numpy as np
import pytest
from fake_imaging import AFFINE, DIMS, box, cuboid, tract_file
from support import form, plan_with

from neuroptra.imaging.types import MeshGeometry
from neuroptra.meshing.codec import decode_npmg, encode_npmg
from neuroptra.services import surfaces


def geometry_of(browser, version: dict, lod: int = 0) -> MeshGeometry:
    return decode_npmg(browser.get(f"/mesh-versions/{version['id']}/geometry?lod={lod}").content)


def grid(size: int) -> MeshGeometry:
    """An open sheet with 2·size² triangles."""
    x, y = np.meshgrid(np.arange(size + 1.0), np.arange(size + 1.0), indexing="ij")
    vertices = np.stack([x, y, np.sin(x / 9) * 3], axis=-1).reshape(-1, 3).astype(np.float32)
    corner = (np.arange(size)[:, None] * (size + 1) + np.arange(size)).ravel()
    a, b, c, d = corner, corner + size + 1, corner + size + 2, corner + 1
    faces = np.concatenate([np.stack([a, b, c], 1), np.stack([a, c, d], 1)]).astype(np.uint32)
    return MeshGeometry(vertices, faces)


def npmg(vertices, faces) -> bytes:
    """The format of docs/API.md section 2, written a second time and without any checks."""

    def planes(values: np.ndarray) -> bytes:
        return values.astype("<u4").view(np.uint8).reshape(-1, 4).T.tobytes()

    vertices, faces = np.asarray(vertices, "<f4"), np.asarray(faces, "<u4")
    parts = [b"NPMG", np.array([1, len(vertices), len(faces)], "<u4").tobytes()]
    for axis in range(3):
        bits = vertices[:, axis].copy().view("<u4")
        parts.append(planes(np.diff(bits, prepend=np.uint32(0))))
    steps = np.diff(faces.ravel(), prepend=np.uint32(0)).astype(np.int32)
    parts.append(planes(((steps << 1) ^ (steps >> 31)).view(np.uint32)))
    return b"".join(parts)


@pytest.fixture
def modeled(alice):
    """A case with a segmentation, the model built from it and an empty plan."""
    case = alice.case()
    series = alice.series(case, "T1C")
    body = {"series_id": series["id"], "structures": ["tumor"]}
    job = alice.job(alice.post(f"/cases/{case}/segmentations/auto", body, 202).json())
    mesh = alice.get(f"/meshes/{job['result']['mesh_ids'][0]}").json()
    return case, mesh, alice.plan(case)


# ---------------------------------------------------------------------------------- geometry


def test_importing_a_mesh(alice):
    case = alice.case()
    shape = cuboid((0, 0, 0), (10, 20, 30))
    raw = encode_npmg(shape)
    mesh = alice.mesh(case, shape, name="Plate", structure="implant", opacity=0.5, group="Implants")
    assert (mesh["name"], mesh["origin"], mesh["opacity"], mesh["group"]) == (
        "Plate",
        "imported",
        0.5,
        "Implants",
    )
    assert mesh["source_method"] is None and mesh["review_status"] is None and mesh["outdated"] is False
    version = mesh["original_version"]
    assert version == mesh["current_version"] and version["kind"] == "original" and version["number"] == 1
    # The server measures by itself
    assert version["volume_ml"] == pytest.approx(6.0) and version["area_cm2"] == pytest.approx(22.0)
    assert version["watertight"] and version["manifold"]
    assert (version["vertex_count"], version["triangle_count"]) == (8, 12)
    assert version["bounds"] == [[0, 0, 0], [10, 20, 30]]
    assert version["sha256"] == hashlib.sha256(raw).hexdigest() and version["deviation"] is None

    response = alice.get(f"/mesh-versions/{version['id']}/geometry")
    assert response.content == raw and response.headers["content-encoding"] == "gzip"
    assert response.headers["cache-control"] == "private, no-store"
    tag = {"If-None-Match": response.headers["etag"]}
    alice.get(f"/mesh-versions/{version['id']}/geometry", 304, headers=tag)
    assert alice.get(f"/mesh-versions/{version['id']}/geometry?lod=1").content == raw  # small already
    assert [item["id"] for item in alice.get(f"/cases/{case}/meshes").json()] == [mesh["id"]]


def test_open_surfaces_have_no_volume(alice):
    version = alice.mesh(alice.case(), grid(3))["original_version"]
    assert version["volume_ml"] is None and version["watertight"] is False and version["area_cm2"] > 0
    assert version["quality"]["boundary_edges"] == 12


def test_a_preview_for_large_models(alice):
    mesh = alice.mesh(alice.case(), grid(150))
    assert mesh["current_version"]["triangle_count"] == 45_000
    small = geometry_of(alice, mesh["current_version"], lod=1)
    assert 1000 < len(small.faces) <= surfaces.PREVIEW_TRIANGLES
    assert len(geometry_of(alice, mesh["current_version"]).faces) == 45_000


def test_damaged_uploads_are_refused(alice, bob):
    case, foreign = alice.case(), bob.case()
    path = f"/cases/{case}/meshes"
    good = {"name": "x", "structure": "tumor", "color": "#ffffff", "origin": "imported"}
    raw = encode_npmg(cuboid())
    vertices, faces = cuboid().vertices, cuboid().faces
    assert npmg(vertices, faces) == raw
    broken = vertices.copy()
    broken[0, 0] = np.nan
    huge = b"NPMG" + np.array([1, 2**32 - 1, 2**32 - 1], "<u4").tobytes()
    for content in (b"", b"NPMG", raw[:-1], raw + b"x", b"XXXX" + raw[4:], b"NPMG\2" + raw[5:], huge):
        alice.post(path, files=form(good, content), status=422)
    for content in (npmg(vertices, faces + 5), npmg(broken, faces)):
        alice.post(path, files=form(good, content), status=422)
    refusal = alice.post(path, files=form(good, npmg(np.zeros((0, 3)), np.zeros((0, 3)))), status=422)
    assert refusal.json()["code"] == "empty_mesh"
    for wrong in (
        {"color": "blue"},
        {"origin": "imaging"},
        {"name": ""},
        {"opacity": 2},
        {"parent_mesh_id": bob.mesh(foreign)["id"]},
        {"plan_id": bob.plan(foreign)["id"]},
    ):
        alice.post(path, files=form(good | wrong), status=422)
    refusal = alice.post(path, files=form(good | {"origin": "simulation"}), status=422)
    assert refusal.json()["code"] == "plan_required"
    alice.post(path, files={"meta": (None, json.dumps(good))}, status=422)
    alice.post(path, files={"geometry": ("g", raw)}, status=422)
    alice.post(path, files={"meta": (None, "{"), "geometry": ("g", raw)}, status=422)
    alice.post(path, good, 422)  # not a form
    assert alice.get(path).json() == []
    # The client may also leave out the compression
    alice.post(path, files={"meta": (None, json.dumps(good)), "geometry": ("g", raw)}, status=201)


# ----------------------------------------------------------------------------------- versions


def test_corrections_and_the_original(alice, modeled):
    case, mesh, _ = modeled
    original = mesh["original_version"]
    shape = geometry_of(alice, original)
    shape.vertices[:, 0] *= 1.1
    corrected = alice.mesh_version(mesh, shape, label="Wider")
    assert (corrected["kind"], corrected["number"], corrected["label"]) == ("edited", 2, "Wider")
    assert corrected["parent_version_id"] == original["id"] and corrected["plan_id"] is None
    assert corrected["deviation"]["max_mm"] > 0
    state = alice.get(f"/meshes/{mesh['id']}").json()
    assert state["original_version"] == original and state["current_version"]["id"] == corrected["id"]
    assert state["version_count"] == 2 and state["name"] == mesh["name"]
    assert alice.get(f"/mesh-versions/{original['id']}/geometry").status_code == 200

    # The same geometry again is not stored twice
    again = alice.mesh_version(mesh, shape, 200, label="Another name")
    assert again == corrected
    restored = alice.post(f"/meshes/{mesh['id']}/restore", {"version_id": original["id"]}, 200).json()
    assert restored["current_version"]["id"] == original["id"] and restored["version_count"] == 2
    alice.mesh_version(mesh, shape, 200)  # sending the correction again makes it current again
    assert alice.get(f"/meshes/{mesh['id']}").json()["current_version"]["id"] == corrected["id"]
    listed = alice.get(f"/meshes/{mesh['id']}/versions").json()
    assert [item["number"] for item in listed] == [2, 1]
    assert [action for action in alice.audit(case) if action.startswith("mesh.")] == [
        "mesh.edited",
        "mesh.restored",
        "mesh.restored",
    ]


def test_a_surgical_step_never_becomes_the_anatomy(alice, modeled):
    _, mesh, plan = modeled
    step = cuboid((0, 0, 0), (3, 3, 3))
    simulated = alice.mesh_version(mesh, step, kind="simulated", plan_id=plan["id"], label="Resection")
    assert simulated["kind"] == "simulated" and simulated["plan_id"] == plan["id"]
    assert simulated["deviation"] is None
    state = alice.get(f"/meshes/{mesh['id']}").json()
    assert state["current_version"] == mesh["original_version"] and state["version_count"] == 2
    refusal = alice.post(f"/meshes/{mesh['id']}/restore", {"version_id": simulated["id"]}, 409)
    assert refusal.json()["code"] == "simulated_version"
    # Not even as a "correction" with the same triangles: that becomes a version of its own
    correction = alice.mesh_version(mesh, step, 201)
    assert correction["id"] != simulated["id"] and correction["kind"] == "edited"
    assert alice.mesh_version(mesh, step, 200, kind="simulated", plan_id=plan["id"])["id"] == simulated["id"]
    refusal = alice.post(
        f"/meshes/{mesh['id']}/versions",
        files=form({"kind": "simulated", "label": "x", "parent_version_id": simulated["id"]}),
        status=422,
    )
    assert refusal.json()["code"] == "plan_required"


def test_wrong_versions(alice, modeled):
    case, mesh, _ = modeled
    other = alice.mesh(case)
    path = f"/meshes/{mesh['id']}/versions"
    foreign = {"kind": "edited", "label": "x", "parent_version_id": other["original_version"]["id"]}
    alice.post(path, files=form(foreign), status=422)
    alice.post(path, files=form(foreign | {"kind": "original"}), status=422)
    body = {"version_id": other["original_version"]["id"]}
    alice.post(f"/meshes/{mesh['id']}/restore", body, 422)


def test_objects_of_a_plan(alice, modeled):
    case, mesh, plan = modeled
    flap = alice.mesh(
        case,
        name="Bone flap",
        origin="simulation",
        plan_id=plan["id"],
        parent_mesh_id=mesh["id"],
        label="Cut",
    )
    assert flap["original_version"]["kind"] == "simulated" and flap["parent_mesh_id"] == mesh["id"]
    assert [item["id"] for item in alice.get(f"/cases/{case}/meshes").json()] == [mesh["id"]]
    with_plan = alice.get(f"/cases/{case}/meshes?plan_id={plan['id']}").json()
    assert {item["id"] for item in with_plan} == {mesh["id"], flap["id"]}
    alice.get(f"/cases/{case}/meshes?plan_id=missing", 404)
    assert alice.get(f"/cases/{case}").json()["counts"]["meshes"] == 1  # only the anatomy


def test_editing_and_deleting(alice, bob, modeled):
    case, mesh, plan = modeled
    path = f"/meshes/{mesh['id']}"
    changed = alice.patch(path, {"name": "Lesion", "color": "#010203", "opacity": 0.3}).json()
    assert (changed["name"], changed["color"], changed["opacity"]) == ("Lesion", "#010203", 0.3)
    assert changed["current_version"] == mesh["current_version"]
    alice.patch(path, {"color": None}, 422)
    alice.share(case, bob, "edit")
    assert bob.delete(path, 403).json()["code"] == "owner_only"
    bob.delete(f"/meshes/{alice.mesh(case)['id']}")  # an imported one is not the reconstruction
    alice.delete(path)
    alice.get(path, 404)
    assert alice.get(f"/cases/{case}/meshes").json() == []
    # Plans that show it still work
    assert geometry_of(alice, mesh["original_version"]).faces.shape == (12, 3)
    assert alice.get(f"/plans/{plan['id']}").status_code == 200


# ------------------------------------------------------------------------------------- masks


def test_a_mesh_becomes_a_mask(alice, modeled):
    case, mesh, plan = modeled
    series = alice.get(f"/cases/{case}/series").json()[0]
    low, high = (
        AFFINE[:3, :3] @ (1.5, 1.5, 0.5) + AFFINE[:3, 3],
        AFFINE[:3, :3] @ (5.5, 4.5, 3.5) + AFFINE[:3, 3],
    )
    shape = alice.mesh(case, cuboid(low, high))
    body = {"series_id": series["id"], "name": "From a model"}
    made = alice.post(f"/meshes/{shape['id']}/voxelize", body, 201).json()
    assert made["method"] == "imported" and made["name"] == "From a model" and made["mesh_id"] is None
    content = alice.get(f"/segmentations/{made['id']}/mask").content
    assert np.array_equal(np.frombuffer(content, np.uint8).reshape(DIMS, order="F"), box())

    simulated = alice.mesh_version(mesh, cuboid(low, high), kind="simulated", plan_id=plan["id"])
    body["version_id"] = simulated["id"]
    made = alice.post(f"/meshes/{mesh['id']}/voxelize", body, 201).json()
    assert "simulated surface" in made["limitations"][0]
    far = alice.mesh(case, cuboid((900, 900, 900), (910, 910, 910)))
    refusal = alice.post(f"/meshes/{far['id']}/voxelize", {"series_id": series["id"], "name": "x"}, 422)
    assert refusal.json()["code"] == "empty_mask"


# ------------------------------------------------------------------------------- tractograms


def test_tractograms(alice):
    case = alice.case()
    job = alice.upload(case, {"left cst.npz": tract_file(50)})
    [tract] = alice.get(f"/cases/{case}/tractograms").json()
    assert [tract["id"]] == job["result"]["tractogram_ids"]
    assert (tract["name"], tract["streamline_count"], tract["point_count"]) == ("left cst", 50, 150)
    assert tract["length_mm"]["min"] == pytest.approx(2 * np.sqrt(27))

    response = alice.get(f"/tractograms/{tract['id']}/geometry")
    assert response.headers["x-streamlines-total"] == "50"
    header = np.frombuffer(response.content[4:16], "<u4")
    assert response.content[:4] == b"NPST" and header.tolist() == [1, 50, 150]
    offsets = np.frombuffer(response.content[16 : 16 + 51 * 4], "<u4")
    points = np.frombuffer(response.content[16 + 51 * 4 :], "<f4").reshape(-1, 3)
    assert offsets.tolist() == list(range(0, 151, 3)) and points[4].tolist() == [12, 13, 14]

    fewer = alice.get(f"/tractograms/{tract['id']}/geometry?max_streamlines=10")
    assert np.frombuffer(fewer.content[8:12], "<u4")[0] == 10
    assert fewer.headers["x-streamlines-total"] == "50" and fewer.headers["content-encoding"] == "gzip"
    tag = {"If-None-Match": fewer.headers["etag"]}
    alice.get(f"/tractograms/{tract['id']}/geometry?max_streamlines=10", 304, headers=tag)
    alice.get(f"/tractograms/{tract['id']}/geometry?max_streamlines=11", 200, headers=tag)
    alice.get(f"/tractograms/{tract['id']}/geometry?max_streamlines=0", 422)

    changed = alice.patch(f"/tractograms/{tract['id']}", {"name": "CST", "color": "#00ff00"}).json()
    assert (changed["name"], changed["color"]) == ("CST", "#00ff00")
    alice.delete(f"/tractograms/{tract['id']}")
    assert alice.get(f"/cases/{case}/tractograms").json() == []


def test_a_plan_keeps_the_geometry_it_shows(alice, modeled):
    """Two plans can show the same simulated surface. It goes with the last of them."""
    case, mesh, first = modeled
    second = alice.plan(case, name="Plan B")
    step = cuboid((0, 0, 0), (4, 4, 4))
    version = alice.mesh_version(mesh, step, kind="simulated", plan_id=first["id"])
    assert alice.mesh_version(mesh, step, 200, kind="simulated", plan_id=second["id"])["id"] == version["id"]
    stage = {
        "id": "s",
        "name": "S",
        "objects": [{"mesh_id": mesh["id"], "version_id": version["id"], "visible": True}],
    }
    for plan in (first, second):
        body = {"revision": 1, "data": plan_with(stage)}
        alice.put(f"/plans/{plan['id']}", body, 200)
    alice.delete(f"/plans/{first['id']}?revision=2")
    assert len(gzip.compress(alice.get(f"/mesh-versions/{version['id']}/geometry").content)) > 0
    alice.delete(f"/plans/{second['id']}?revision=2")
    alice.get(f"/mesh-versions/{version['id']}/geometry", 404)
    assert alice.get(f"/meshes/{mesh['id']}").json()["version_count"] == 1
