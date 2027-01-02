"""Surface files and tractograms: damaged, hostile or inside out ones, and how files are recognized."""

from __future__ import annotations

import base64
import json
import os
import re
import signal
import struct
import time
import tracemalloc
import zipfile
from collections.abc import Callable, Sequence
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import nibabel as nib
import numpy as np
import pytest
import trimesh
from imaging_helpers import codes, ingest
from nibabel.streamlines import Field, TckFile, Tractogram, TrkFile

from neuroptra.imaging.sniff import sniff
from neuroptra.imaging.types import IngestResult, MeshGeometry
from neuroptra.meshing.exporters import export_mesh
from neuroptra.meshing.topology import measure, signed_volume

READERS = "neuroptra.imaging.mesh_files"
TRACTS = "neuroptra.imaging.tract_read"
DAMAGED = "The surface file is damaged or uses an unusual variant."
MEGABYTE = 1_000_000


def _ball(radius: float = 30.0, center: Sequence[float] = (0, 0, 0), detail: int = 2) -> trimesh.Trimesh:
    ball = trimesh.creation.icosphere(subdivisions=detail, radius=radius)
    ball.apply_translation(center)
    return ball


def _turned(mesh: trimesh.Trimesh) -> trimesh.Trimesh:
    return trimesh.Trimesh(mesh.vertices, mesh.faces[:, ::-1], process=False)


def _write(path: Path, *parts: trimesh.Trimesh) -> Path:
    """One surface of several parts, with the triangles as they are."""
    path.parent.mkdir(parents=True, exist_ok=True)
    offsets = np.cumsum([0, *(len(part.vertices) for part in parts)])
    vertices = np.concatenate([part.vertices for part in parts])
    faces = np.concatenate([part.faces + offset for part, offset in zip(parts, offsets, strict=False)])
    path.write_bytes(_exported(trimesh.Trimesh(vertices, faces, process=False), path.suffix[1:]))
    return path


def _exported(mesh: trimesh.Trimesh, kind: str) -> bytes:
    content = mesh.export(file_type=kind)
    return content.encode() if isinstance(content, str) else bytes(content)


def _nifti(path: Path) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    data = (np.random.default_rng(1).random((12, 12, 12)) * 100).astype(np.int16)
    nib.save(nib.Nifti1Image(data, np.eye(4)), path)
    return path


def _peak(action: Callable[[], Any]) -> tuple[Any, int]:
    """What a function returns, and the most memory it held at one time."""
    tracemalloc.start()
    try:
        return action(), tracemalloc.get_traced_memory()[1]
    finally:
        tracemalloc.stop()


def _reason(result: IngestResult) -> str:
    """Why the only file of an import was refused."""
    assert not result.meshes and not result.tractograms
    [(_, reason)] = result.rejected
    return reason


def _apart(action: Callable[[], str]) -> str:
    """What a function returns in a process of its own, or the signal that ended this process."""
    answer, reply = os.pipe()
    if not (child := os.fork()):
        signal.alarm(60)
        try:
            said = action()
        except BaseException as problem:
            said = repr(problem)
        os.write(reply, said.encode())
        os._exit(0)
    os.close(reply)
    with os.fdopen(answer, "rb") as handle:
        said = handle.read().decode()
    _, status = os.waitpid(child, 0)
    return signal.Signals(os.WTERMSIG(status)).name if os.WIFSIGNALED(status) else said


class Model:
    """A glTF model written by hand, so that a test can state in it whatever it wants."""

    def __init__(self, nodes: list[dict[str, Any]] | None = None, **more: Any) -> None:
        self.data = bytearray()
        self.tree: dict[str, Any] = {"asset": {"version": "2.0"}, "scenes": [{"nodes": [0]}]}
        self.tree |= {"nodes": nodes or [{"mesh": 0}], "meshes": [], "accessors": [], "bufferViews": []}
        self.tree |= more

    def table(self, values: np.ndarray, **more: Any) -> int:
        """Adds numbers to the buffer and describes them. ``more`` replaces parts of the description."""
        kind = {"f4": 5126, "u4": 5125, "u2": 5123, "i2": 5122, "u1": 5121}[values.dtype.str[1:]]
        view = {"buffer": 0, "byteOffset": len(self.data), "byteLength": values.nbytes}
        self.tree["bufferViews"].append(view)
        form = "VEC3" if values.ndim == 2 else "SCALAR"
        number = len(self.tree["accessors"])
        described = {"bufferView": number, "componentType": kind, "count": len(values), "type": form}
        self.tree["accessors"].append(described | more)
        self.data += values.tobytes() + bytes(-values.nbytes % 4)
        return number

    def add(self, points: np.ndarray, corners: np.ndarray | None = None, mode: int = 4, **more: Any) -> Model:
        """Adds a mesh of one shape."""
        shape: dict[str, Any] = {"attributes": {"POSITION": self.table(points, **more)}, "mode": mode}
        if corners is not None:
            shape["indices"] = self.table(corners)
        self.tree["meshes"].append({"primitives": [shape]})
        return self

    def save(self, path: Path, apart: bool = False) -> Path:
        path.parent.mkdir(parents=True, exist_ok=True)
        buffer: dict[str, Any] = {"byteLength": len(self.data)}
        if apart:
            buffer["uri"] = "model%20data.bin"
            (path.parent / "model data.bin").write_bytes(self.data)
        elif path.suffix == ".gltf":
            text = base64.b64encode(self.data).decode()
            buffer["uri"] = f"data:application/octet-stream;base64,{text}"
        text = json.dumps({"buffers": [buffer]} | self.tree).encode()
        if path.suffix == ".gltf":
            path.write_bytes(text)
            return path
        text += b" " * (-len(text) % 4)
        chunks = struct.pack("<I4s", len(text), b"JSON") + text
        chunks += struct.pack("<I4s", len(self.data), b"BIN\0") + self.data
        path.write_bytes(struct.pack("<4sII", b"glTF", 2, 12 + len(chunks)) + chunks)
        return path


def _points(mesh: trimesh.Trimesh) -> np.ndarray:
    return mesh.vertices.astype("<f4")


def _corners(mesh: trimesh.Trimesh) -> np.ndarray:
    return mesh.faces.astype("<u4").reshape(-1)


# --------------------------------------------------------------- numbers that a file announces


def _hollow(
    path: Path, count: Any = 900_000, size: int = 0, corners: Sequence[int] = (), **view: Any
) -> Path:
    """A glTF model that finds its points in a buffer of zeros, wherever ``view`` says."""
    model = Model()
    shape: dict[str, Any] = {"attributes": {"POSITION": 0}}
    model.tree["meshes"].append({"primitives": [shape]})
    points = {"bufferView": 0, "componentType": 5126, "count": count, "type": "VEC3"}
    model.tree["accessors"].append(points)
    model.tree["bufferViews"].append({"buffer": 0, "byteLength": 12 * MEGABYTE} | view)
    model.data += bytes(size)
    if corners:
        shape["indices"] = model.table(np.array(corners, dtype="<u4"))
    return model.save(path)


def test_no_reader_leaves_the_file(tmp_path: Path) -> None:
    """The memory behind it holds the data of other cases, or ends there, and the process with it.

    An empty piece of a file was taken for one of any length. A model that was not copied to its end has
    such pieces. Small models find memory of the process there and hide the fault, so these are large.
    """
    ball = _ball(detail=7)
    skull = MeshGeometry(ball.vertices.astype(np.float32), ball.faces.astype(np.uint32))
    [(_, whole)] = export_mesh([("Skull", skull, "#ffffff")], "glb", "RAS")
    text = 20 + int.from_bytes(whole[12:16], "little")
    files = {"whole.glb": whole, "no numbers.glb": whole[:text], "cut.glb": whole[: len(whole) * 2 // 5]}
    for name, content in files.items():
        (tmp_path / name).write_bytes(content)
    _hollow(tmp_path / "view at the end.glb", size=900, byteOffset=900)
    _hollow(tmp_path / "view behind the end.glb", size=900, byteOffset=4096)
    _hollow(tmp_path / "view without length.glb", size=900, byteLength=0)
    # The place of the last point is a number of more than 64 bits
    far = {"size": 900, "corners": [0, 1, 2**31], "byteLength": 900}
    _hollow(tmp_path / "many points.glb", 2**58 + 1, **far, byteStride=64)
    _hollow(tmp_path / "large steps.glb", 2**32 + 1, **far, byteStride=2**32)
    for name, address in (("empty", ";base64,"), ("text", ",%00%00%00")):
        path = _hollow(tmp_path / f"{name} address.gltf")
        path.write_text(path.read_text().replace(";base64,", address))
    apart = _hollow(tmp_path / "short file.gltf", byteOffset=100)
    apart.write_text(re.sub(r"data:[^\"]*", "numbers.bin", apart.read_text()))
    (tmp_path / "numbers.bin").write_bytes(bytes(100))

    def said(path: Path) -> str:
        paths = [path, tmp_path / "numbers.bin"] if path == apart else [path]
        result = ingest(paths, tmp_path / "work" / path.stem)
        return "read" if result.meshes else dict(result.rejected)[path.name]

    paths = sorted(path for path in tmp_path.iterdir() if path.suffix in (".glb", ".gltf"))
    found = {path.name: _apart(lambda path=path: said(path)) for path in paths}
    assert found == {path.name: "read" if path.name == "whole.glb" else DAMAGED for path in paths}


@pytest.mark.parametrize(
    "more",
    [
        {"byteOffset": 36},  # three points right behind the data: a model made of the server's memory
        {"byteOffset": 24},
        {"byteOffset": -12},
        {"byteLength": -1},
        {"byteOffset": 0.0},
        {"byteOffset": True},
        {"byteStride": 13},
        {"byteStride": -12},
    ],
)
def test_places_outside_of_the_data_are_refused(tmp_path: Path, more: dict[str, Any]) -> None:
    path = _hollow(tmp_path / "a.glb", 3, **{"size": 36, "byteLength": 36} | more)
    assert _reason(ingest([path], tmp_path / "work")) == DAMAGED


@pytest.mark.parametrize("count", [-1, 3.0, "3", True, None, [3], 2**64])
def test_a_count_must_be_a_whole_number(tmp_path: Path, count: Any) -> None:
    path = _hollow(tmp_path / "a.glb", count, size=36, byteLength=36)
    assert _reason(ingest([path], tmp_path / "work")) == DAMAGED


@pytest.mark.parametrize(
    "fault", ["no data", "too little data", "far behind the data", "rows on top of others"]
)
def test_a_gltf_model_gets_no_memory_for_points_it_does_not_hold(tmp_path: Path, fault: str) -> None:
    """The two empty lists are what makes a reader that trusts the number reserve memory for it."""
    model = Model(buffers=[], bufferViews=[], accessors=[])
    shape = {"attributes": {"POSITION": 0}}
    model.tree["meshes"].append({"primitives": [shape]})
    points = {"componentType": 5126, "count": MEGABYTE, "type": "VEC3"}
    if fault != "no data":
        view = {"buffer": 0, "byteLength": 1200}
        del model.tree["buffers"]
        model.data += bytes(1200)
        model.tree["bufferViews"].append(view)
        points["bufferView"] = 0
        if fault == "far behind the data":
            points |= {"count": 3, "byteOffset": 2**40}
        elif fault == "rows on top of others":
            view["byteStride"] = 1
    model.tree["accessors"].append(points)
    path = model.save(tmp_path / "model.gltf")
    assert path.stat().st_size < 3000
    result, peak = _peak(lambda: ingest([path], tmp_path / "work"))
    assert _reason(result) == DAMAGED
    assert peak < MEGABYTE


def test_a_mesh_counts_each_time_a_gltf_model_shows_it(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A small file can show one mesh thousands of times, and each time it becomes a model."""
    ball = _ball(detail=1)  # 80 triangles
    for shown in (12, 13):
        nodes = [{"children": list(range(1, shown + 1))}, *[{"mesh": 0}] * shown]
        Model(nodes).add(_points(ball), _corners(ball)).save(tmp_path / f"{shown}.glb")
    monkeypatch.setattr(f"{READERS}.MOST_TRIANGLES", 1000)
    result = ingest([tmp_path / "12.glb"], tmp_path / "a")
    assert len(result.meshes) == 12 and not result.rejected
    result = ingest([tmp_path / "13.glb"], tmp_path / "b")
    assert _reason(result) == "The file has more than 1,000 triangles. Simplify its surface first."
    monkeypatch.setattr(f"{READERS}.MOST_SURFACES", 10)
    result = ingest([tmp_path / "12.glb"], tmp_path / "c")
    assert "more than 10 separate surfaces" in _reason(result)


BROKEN = "v this is no number\nvertex this is none\n"
PLY = "ply\nformat ascii 1.0\nelement vertex {}\nproperty float x\nproperty float y\nproperty float z\n"
PLY += "element face {}\nproperty list uchar int vertex_indices\nend_header\n"
CORNERS = "v 0 0 0\nv 9 0 0\nv 0 9 0\n"
LONG = {  # what a file holds before its last lines, and the limit that it reaches there
    "points.obj": ("v 1 2 3\n" * 4000, "3,000 points"),
    "triangles.obj": (CORNERS + "f 1 2 3\n" * 1500, "1,000 triangles"),
    "polygon.obj": (CORNERS + "f" + " 1 2 3" * 500 + "\n", "1,000 triangles"),
    "names.obj": (CORNERS + "g a\nf 1 2 3\n" * 60, "50 separate surfaces"),
    "triangles.stl": ("solid\nfacet normal 0 0 1\n" + "vertex 1 2 3\n" * 4000, "1,000 triangles"),
    "points.ply": (PLY.format(4000, 1), "3,000 points"),
    "triangles.ply": (PLY.format(3, 4000), "1,000 triangles"),
}


@pytest.mark.parametrize("name", LONG)
def test_reading_ends_at_the_limits(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, name: str) -> None:
    """The last lines are nonsense. A reader that comes that far would call the file damaged."""
    monkeypatch.setattr(f"{READERS}.MOST_TRIANGLES", 1000)
    monkeypatch.setattr(f"{READERS}.MOST_SURFACES", 50)
    content, limit = LONG[name]
    (tmp_path / name).write_text(content + BROKEN)
    assert f"The file has more than {limit}." in _reason(ingest([tmp_path / name], tmp_path / "work"))


@pytest.mark.parametrize("kind", ["obj", "ply", "stl"])
def test_text_takes_little_more_memory_than_its_numbers(tmp_path: Path, kind: str) -> None:
    """Lists of numbers, one object for each, took up to 190 times the size of the file."""
    if kind == "obj":
        content = "v 0 0 0\nv 9 0 0\nv 0 9 0\n" + "v 1 2 3\n" * 100_000 + "f 1 2 3\n"
    elif kind == "ply":  # rows of a table that says nothing about the surface
        content = PLY.format(3, 1).replace(
            "end_header", "element more 400000\nproperty uchar more\nend_header"
        )
        content += "0 0 0\n9 0 0\n0 9 0\n3 0 1 2\n" + "0\n" * 400_000
    else:
        content = "solid\nfacet normal 0 0 1\n" + "vertex 0 0 0\nvertex 9 0 0\nvertex 0 9 0\n" * 20_000
    (tmp_path / f"a.{kind}").write_text(content)
    result, peak = _peak(lambda: ingest([tmp_path / f"a.{kind}"], tmp_path / "work"))
    assert len(result.meshes) == 1
    assert peak < 10 * len(content)


# ------------------------------------------------------------------- everything that is read


def _same(mesh: MeshGeometry, expected: trimesh.Trimesh) -> bool:
    """Whether two surfaces have the same triangles at the same places, facing the same way."""
    lists = []
    for vertices, faces in ((mesh.vertices, mesh.faces), (expected.vertices, expected.faces)):
        corners = np.asarray(vertices, dtype=float)[np.asarray(faces)].round(3) + 0.0
        begin = [min(range(3), key=lambda n, c=triangle: tuple(c[n])) for triangle in corners]
        lists.append(
            sorted(tuple(np.roll(c, -n, axis=0).reshape(-1)) for c, n in zip(corners, begin, strict=True))
        )
    return len(lists[0]) == len(lists[1]) and np.allclose(lists[0], lists[1], atol=2e-3)


@pytest.mark.parametrize("name", ["a.glb", "a.gltf", "apart/a.gltf"])
@pytest.mark.parametrize("form", ["list", "strip", "fan", "no list", "short", "whole numbers", "interleaved"])
def test_gltf_shapes_of_every_form_are_read(tmp_path: Path, name: str, form: str) -> None:
    """Triangles in a fan were left out without a word, and whole numbers gave 32,767 times the size."""
    ball = _ball()
    points, corners, model = _points(ball), _corners(ball), Model()
    if form in ("strip", "fan"):  # a tetrahedron, turned around one of its corners, needs its base as well
        points = np.array([[0, 0, 0], [40, 0, 0], [0, 40, 0], [0, 0, 40]], dtype="<f4")
        ball = trimesh.Trimesh(points, [[0, 2, 1], [0, 3, 2], [0, 1, 3], [1, 2, 3]], process=False)
        if form == "strip":
            model.add(points, np.array([0, 2, 1, 3, 0, 2], dtype="<u4"), mode=5)
        else:
            model.add(points, np.array([0, 2, 1, 3, 2], dtype="<u4"), mode=6)
            model.tree["meshes"][0]["primitives"].append(
                {"attributes": {"POSITION": 0}, "indices": model.table(np.array([1, 2, 3], dtype="<u4"))}
            )
    elif form == "no list":
        model.add(points[corners])
    elif form == "short":
        model.add(points, corners.astype("<u2"))
    elif form == "whole numbers":
        model.tree["nodes"][0]["scale"] = [30, 30, 30]
        model.add((ball.vertices / 30 * 32767).round().astype("<i2"), corners, normalized=True)
        ball.vertices = (ball.vertices / 30 * 32767).round() / 32767 * 30
    elif form == "interleaved":
        model.add(np.concatenate([points, points[::-1]], axis=1).reshape(-1, 3), corners, count=len(points))
        model.tree["bufferViews"][0]["byteStride"] = 24
    else:
        model.add(points, corners)
    path = model.save(tmp_path / "in" / name, apart="/" in name)
    result = ingest(sorted(path.parent.iterdir()), tmp_path / "work", mesh_space="RAS")
    assert not result.rejected  # the file with the numbers belongs to the model
    if form == "fan":  # of two shapes, each a surface with a rim
        assert [len(mesh.geometry.faces) for mesh in result.meshes] == [3, 1]
        corners_found = np.concatenate([m.geometry.vertices[m.geometry.faces] for m in result.meshes])
        joined = MeshGeometry(corners_found.reshape(-1, 3), np.arange(12).reshape(-1, 3))
        assert _same(joined, ball)
        return
    [mesh] = result.meshes
    assert _same(mesh.geometry, ball)


def test_gltf_shapes_stand_where_the_scene_shows_them(tmp_path: Path) -> None:
    ball = _ball(10, (3, 4, 5), 1)
    half = np.sqrt(0.5)
    model = Model(
        [
            {"children": [2, 1], "translation": [10, 20, 30], "rotation": [0, 0, half, half]},  # 90 degrees
            {"mesh": 1, "name": "Tumor", "scale": [1, 1, -1]},  # a mirror image, which must face outward
            {"mesh": 0, "matrix": [2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 2, 0, 7, 0, 0, 1]},
            {"mesh": 0},  # not in the scene
        ]
    )
    model.add(_points(ball), _corners(ball)).add(_points(ball), _corners(ball))
    model.tree["meshes"][0]["name"] = "Skull\ud800"  # half a character, which no database takes
    path = model.save(tmp_path / "a.glb")
    first, second = ingest([path], tmp_path / "work", mesh_space="RAS", deidentify=False).meshes
    assert (first.name, second.name) == ("Skull?", "Tumor")
    turn = np.array([[0, -1, 0], [1, 0, 0], [0, 0, 1]])
    for mesh, places, faces in (
        (first, ball.vertices * 2 + [7, 0, 0], ball.faces),
        (second, ball.vertices * [1, 1, -1], ball.faces[:, ::-1]),
    ):
        assert _same(mesh.geometry, trimesh.Trimesh(places @ turn.T + [10, 20, 30], faces, process=False))
        assert not mesh.warnings or codes(mesh.warnings) == {"gltf_unit"}


def test_a_compressed_gltf_model_is_refused_with_advice(tmp_path: Path) -> None:
    model = Model(extensionsRequired=["KHR_draco_mesh_compression"]).add(_points(_ball()))
    reason = _reason(ingest([model.save(tmp_path / "a.glb")], tmp_path / "work"))
    assert "compressed" in reason and "Export it without compression." in reason


def test_the_numbers_of_a_gltf_model_are_not_taken_for_a_model(tmp_path: Path) -> None:
    """By chance the size of a small file can go with the number at the place where STL has its own."""
    ball = _ball(detail=1)
    corners, points = ball.faces.astype("<u4"), _points(ball)
    size = corners.nbytes
    turns = [np.roll(corners, turn, axis=0) for turn in range(len(corners))]
    corners = next(c for c in turns if 84 + 50 * c[6, 2] <= size <= 84 + 50 * c[6, 2] + 512)
    tree = Model().add(points, corners.reshape(-1)).tree
    tree["buffers"] = [{"uri": "points.bin", "byteLength": points.nbytes}]
    tree["buffers"].append({"uri": "corners.bin", "byteLength": size})
    tree["bufferViews"][1] = {"buffer": 1, "byteLength": size}
    (tmp_path / "points.bin").write_bytes(points.tobytes())
    (tmp_path / "corners.bin").write_bytes(corners.tobytes())
    (tmp_path / "model.gltf").write_text(json.dumps(tree))
    assert sniff(tmp_path / "corners.bin") == "unknown"
    result = ingest(sorted(tmp_path.iterdir()), tmp_path / "work", mesh_space="RAS")
    [mesh] = result.meshes
    assert not result.rejected and _same(mesh.geometry, ball)


@pytest.mark.parametrize("order", ["<", ">"])
def test_ply_polygons_of_different_lengths_are_read(tmp_path: Path, order: str) -> None:
    """A box of four squares and four triangles, with values behind each polygon and tables around it."""
    corners = np.array([(x, y, z) for z in (0, 10) for x, y in ((0, 0), (20, 0), (20, 30), (0, 30))])
    polygons = [
        (0, 1, 5, 4),
        (1, 2, 6, 5),
        (2, 3, 7, 6),
        (3, 0, 4, 7),
        (0, 2, 1),
        (0, 3, 2),
        (4, 5, 6),
        (4, 6, 7),
    ]
    word = "little" if order == "<" else "big"
    head = f"ply\nformat binary_{word}_endian 1.0\ncomment SPACE=RAS\nelement camera 2\nproperty short a\n"
    head += "element vertex 8\nproperty uchar red\nproperty double x\nproperty double y\nproperty double z\n"
    head += "element face 8\nproperty list uchar float texcoord\nproperty list ushort uint vertex_indices\n"
    head += "property uchar more\nelement edge 1\nproperty int a\nend_header\n"
    body = struct.pack(f"{order}2h", 1, 2)
    body += b"".join(struct.pack(f"{order}B3d", 7, *corner) for corner in corners)
    for number, polygon in enumerate(polygons):
        extra = [0.5] * (number % 3)
        body += struct.pack(f"{order}B{len(extra)}f", len(extra), *extra)
        body += struct.pack(f"{order}H{len(polygon)}IB", len(polygon), *polygon, 9)
    (tmp_path / "box.ply").write_bytes(head.encode() + body + struct.pack(f"{order}i", 3))
    [mesh] = ingest([tmp_path / "box.ply"], tmp_path / "work").meshes
    assert not mesh.warnings and len(mesh.geometry.faces) == 12
    assert measure(mesh.geometry).volume_mm3 == pytest.approx(6000)
    (tmp_path / "cut.ply").write_bytes(head.encode() + body[:-30])
    assert _reason(ingest([tmp_path / "cut.ply"], tmp_path / "again")) == DAMAGED


@pytest.mark.parametrize("encoding", ["ascii", "binary"])
def test_a_ply_file_ends_where_its_header_says(tmp_path: Path, encoding: str) -> None:
    """With fewer triangles announced than there are, half a surface would pass for the whole."""
    text = encoding == "ascii"
    raw = _ball(detail=1).export(file_type="ply", encoding=encoding if text else "binary_little_endian")
    table = b"element group 2\nproperty list uchar uchar members\nend_header\n"
    rows = b"\n3 7 8 9\n1 7\n" if text else b"\3\7\x08\x09\1\7"  # lists of different lengths, and no faces
    more = raw.replace(b"end_header\n", table) + rows
    for name, content, whole in (
        ("whole", raw, True),
        ("fewer", raw.replace(b"element face 80", b"element face 40"), False),
        ("words", raw + b"\nMustermann", False),
        ("another table", more, True),
        ("another table and words", more + b"Mustermann", False),
        ("cut", more[:-4], False),
    ):
        (tmp_path / f"{name}.ply").write_bytes(content)
        result = ingest([tmp_path / f"{name}.ply"], tmp_path / name)
        assert [len(mesh.geometry.faces) for mesh in result.meshes] == [80] * whole, name
        assert len(result.rejected) == (not whole)


def test_a_list_of_negative_length_is_refused(tmp_path: Path) -> None:
    """It stood for all that follows, and each number of that became an object of its own."""
    head = PLY.format(3, 2).replace("ascii", "binary_little_endian").replace("list uchar", "list char")
    rows = np.array([[0, 0, 0], [9, 0, 0], [0, 9, 0]], dtype="<f4").tobytes()
    rows += struct.pack("<b3ib", 3, 0, 1, 2, -1)
    (tmp_path / "a.ply").write_bytes(head.encode() + rows + bytes(2 * MEGABYTE))
    result, peak = _peak(lambda: ingest([tmp_path / "a.ply"], tmp_path / "work"))
    assert _reason(result) == DAMAGED and peak < MEGABYTE


@pytest.mark.parametrize(
    ("old", "new"),
    [
        ("9 0 0\n", "9 0 0 Mustermann\n"),
        ("3 0 1 2\n", "3 0 1 2 Mustermann\n"),
        ("3 0 1 2\n", "2 0 1 2\n"),
        ("3 0 1 2\n", "-1 0 1 2\n"),
        ("list uchar int", "list uchar float"),
    ],
)
def test_a_row_of_a_ply_file_holds_what_the_header_says(tmp_path: Path, old: str, new: str) -> None:
    """More than that was passed over, and words stayed in the cleaned copy."""
    text = PLY.format(3, 1) + ROWS
    (tmp_path / "good.ply").write_text(text)
    (tmp_path / "bad.ply").write_text(text.replace(old, new))
    result = ingest([tmp_path / "good.ply", tmp_path / "bad.ply"], tmp_path / "work")
    assert len(result.meshes) == 1 and result.rejected == [("bad.ply", DAMAGED)]


def test_obj_lines_are_told_apart_by_their_first_word(tmp_path: Path) -> None:
    """Points on lines with tabs were left out, which moved the corners of all triangles."""
    text = "# SPACE=RAS\no\tLeft side\nv\t0 0 0\nv 20 0 0\n  v 0 30 0\nv 0 0 10\nvn 0 0 1\n"
    text += "f\t-4//1 -2//1 -3//1\nf 1 2 4\nf 2 3 4\n f 3 1 4\n"
    (tmp_path / "a.obj").write_text(text)
    [mesh] = ingest([tmp_path / "a.obj"], tmp_path / "work").meshes
    assert not mesh.warnings and measure(mesh.geometry).volume_mm3 == pytest.approx(1000)


def test_corners_of_an_obj_file_are_counted_from_one(tmp_path: Path) -> None:
    """The number 0 stood for the next point, which made another surface."""
    (tmp_path / "a.obj").write_text(CORNERS + "f 0 1 2\nv 0 0 9\n")
    assert _reason(ingest([tmp_path / "a.obj"], tmp_path / "work")) == DAMAGED


def test_names_without_triangles_take_little_time(tmp_path: Path) -> None:
    """The comments before them were joined to one text, anew for each name."""
    (tmp_path / "a.obj").write_text(CORNERS + "# a comment\ng a\n" * 150_000 + "f 1 2 3\n")
    start = time.process_time()
    assert len(ingest([tmp_path / "a.obj"], tmp_path / "work").meshes) == 1
    assert time.process_time() - start < 2


def test_shapes_that_are_no_surface_count_as_well(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """A small file can show thousands of points and lines in thousands of places."""
    shown = 101
    model = Model([{"mesh": 0}] * shown, scenes=[{"nodes": list(range(shown))}])
    model.tree["meshes"].append({"primitives": [{"attributes": {"POSITION": 0}, "mode": 0}] * 100})
    model.save(tmp_path / "a.glb")
    monkeypatch.setattr(f"{READERS}._MOST_VALUES", 10_000)
    assert "too many pieces" in _reason(ingest([tmp_path / "a.glb"], tmp_path / "work"))


def test_only_text_is_a_name_in_a_gltf_model(tmp_path: Path) -> None:
    ball = _ball()
    nodes = [{"mesh": 0, "name": "Tumor", "extras": {"kind": ["simulated"], "source": 5}}, {"mesh": 1}]
    model = Model(nodes, scenes=[{"nodes": [0, 1]}])
    model.add(_points(ball), _corners(ball)).add(_points(ball), _corners(ball))
    model.tree["meshes"][0]["name"] = list(range(1000))
    path = model.save(tmp_path / "Ventricles.glb")
    assert [mesh.name for mesh in ingest([path], tmp_path / "work").meshes] == ["Tumor", "Ventricles"]


def test_a_gltf_node_turned_by_four_zeros_is_not_turned(tmp_path: Path) -> None:
    ball = _ball()
    path = Model([{"mesh": 0, "rotation": [0, 0, 0, 0]}]).add(_points(ball), _corners(ball))
    [mesh] = ingest([path.save(tmp_path / "a.glb")], tmp_path / "work", mesh_space="RAS").meshes
    assert _same(mesh.geometry, ball)


# --------------------------------------------------------------------- which way parts face


@pytest.mark.parametrize("kind", ["obj", "stl", "ply", "glb"])
def test_a_part_that_is_inside_out_is_turned_by_itself(tmp_path: Path, kind: str) -> None:
    """Its volume was subtracted from that of the other part."""
    good, other = _ball(30, (0, 0, 0)), _ball(20, (80, 0, 0))
    path = _write(tmp_path / f"a.{kind}", good, _turned(other))
    [mesh] = ingest([path], tmp_path / "work", mesh_space="RAS").meshes
    assert _same(mesh.geometry, trimesh.util.concatenate([good, other]))
    assert measure(mesh.geometry).volume_mm3 == pytest.approx(good.volume + other.volume, rel=1e-4)
    [said] = [warning.message for warning in mesh.warnings if warning.code == "inside_out"]
    assert said == "One closed part of the surface faced inward and was turned around."


def test_a_cavity_stays_a_cavity(tmp_path: Path) -> None:
    body, cavity, island = _ball(40), _turned(_ball(25)), _ball(8, (3, 0, 0))
    volume = body.volume + cavity.volume + island.volume  # that of the cavity is negative
    path = _write(tmp_path / "a.obj", body, cavity, island)
    [mesh] = ingest([path], tmp_path / "a", mesh_space="RAS").meshes
    assert "inside_out" not in codes(mesh.warnings)
    assert measure(mesh.geometry).volume_mm3 == pytest.approx(volume, rel=1e-4)
    # Beside others, a body that is inside out is turned with its cavity and what lies in that
    beside = _ball(10, (90, 0, 0))
    path = _write(tmp_path / "b.obj", beside, _turned(body), _turned(cavity), _turned(island))
    [mesh] = ingest([path], tmp_path / "b", mesh_space="RAS").meshes
    assert _same(mesh.geometry, trimesh.util.concatenate([beside, body, cavity, island]))
    [said] = [warning.message for warning in mesh.warnings if warning.code == "inside_out"]
    assert said == "2 closed parts of the surface faced inward and were turned around."
    # The same body alone, stored with an island that is right
    path = _write(tmp_path / "c.obj", _turned(body), _turned(cavity), island)
    [mesh] = ingest([path], tmp_path / "c", mesh_space="RAS").meshes
    assert _same(mesh.geometry, trimesh.util.concatenate([body, cavity, island]))


def test_a_cavity_in_a_surface_with_a_rim_stays_one(tmp_path: Path) -> None:
    """A skull that ends with the images has no volume, but what lies in the bone is known."""
    skull = _ball(60)
    skull.update_faces(skull.triangles_center[:, 2] > -40)
    cavity, beside = _turned(_ball(10, (20, 0, 10))), _turned(_ball(10, (100, 0, 0)))
    path = _write(tmp_path / "a.obj", skull, cavity, beside)
    [mesh] = ingest([path], tmp_path / "work", mesh_space="RAS").meshes
    assert codes(mesh.warnings) == {"open_surface", "inside_out"}
    assert _same(mesh.geometry, trimesh.util.concatenate([skull, cavity, _turned(beside)]))


def _box(size: float, corner: Sequence[float]) -> trimesh.Trimesh:
    box = trimesh.creation.box(extents=(size, size, size))
    box.apply_translation(np.add(corner, size / 2))
    return box


TOUCHING = {  # two closed parts, and how many points they share
    "balls in a point": (_ball(20), _ball(10, (30, 0, 0)), 1),
    "boxes in a corner": (_box(20, (0, 0, 0)), _box(10, (20, 20, 20)), 1),
    "boxes along an edge": (_box(20, (0, 0, 0)), _box(20, (20, 20, 0)), 2),
    "boxes along a side": (_box(20, (0, 0, 0)), _box(20, (20, 0, 0)), 4),
}


@pytest.mark.parametrize("name", TOUCHING)
def test_parts_that_touch_are_turned_one_by_one(tmp_path: Path, name: str) -> None:
    """An STL file has no list of points. A point that two parts share made them a single one."""
    good, other, shared = TOUCHING[name]
    both = trimesh.util.concatenate([good, other])
    for folder, second, notes in (("a", _turned(other), {"inside_out"}), ("b", other, set())):
        path = _write(tmp_path / folder / "a.stl", good, second)
        [mesh] = ingest([path], tmp_path / folder / "work", mesh_space="RAS").meshes
        assert len(mesh.geometry.vertices) == len(both.vertices) - shared
        assert _same(mesh.geometry, both)
        volume = signed_volume(mesh.geometry.vertices, mesh.geometry.faces)
        assert volume == pytest.approx(good.volume + other.volume, rel=1e-4)
        unclear = {"not_manifold"} if shared > 1 else set()  # at the edges that both have
        assert codes(mesh.warnings) == notes | unclear


def test_a_cavity_that_touches_the_surface_around_it_stays_one(tmp_path: Path) -> None:
    body, cavity = _ball(20), _turned(_ball(10, (10, 0, 0)))
    [mesh] = ingest([_write(tmp_path / "a.stl", body, cavity)], tmp_path / "w", mesh_space="RAS").meshes
    assert len(mesh.geometry.vertices) == len(body.vertices) + len(cavity.vertices) - 1
    assert _same(mesh.geometry, trimesh.util.concatenate([body, cavity])) and not mesh.warnings


def _cubes(filled: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """The surface around the filled cells of a grid, of which the outermost ones must be empty."""
    size, step = np.array(filled.shape) + 1, np.eye(3, dtype=int)
    faces = []
    for axis in range(3):
        beside = np.roll(filled, -1, axis=axis)
        for cells, outward in ((filled & ~beside, True), (~filled & beside, False)):
            a = np.argwhere(cells) + step[axis]
            b, c = a + step[(axis + 1) % 3], a + step[(axis + 2) % 3]
            corners = [np.ravel_multi_index(point.T, size) for point in (a, b, b + c - a, c)]
            for numbers in ((0, 1, 2), (0, 2, 3)):
                triangles = np.stack([corners[number] for number in numbers], axis=1)
                faces.append(triangles if outward else triangles[:, ::-1])
    return np.indices(size).reshape(3, -1).T.astype(np.float32), np.concatenate(faces)


def test_a_correct_surface_is_never_turned() -> None:
    """Around random cubes a surface touches itself along edges and in corners, and holds cavities."""
    from neuroptra.imaging.mesh_facing import Effort, inside_out

    rng, most = np.random.default_rng(5), 0
    for _ in range(20):
        filled = np.pad(rng.random((6, 6, 6)) < 0.5, 1)
        vertices, faces = _cubes(filled)
        assert signed_volume(vertices, faces) == pytest.approx(filled.sum())
        for triangles, wrong in ((faces, False), (faces[:, ::-1], True)):
            found = inside_out(vertices, triangles, Effort(len(triangles)))
            assert found is not None and (found[0] == wrong).all()
            most = max(most, found[1])
    assert most > 1  # several of these surfaces consist of more than one part


def test_parts_in_a_row_do_not_slow_the_import_down(tmp_path: Path) -> None:
    """A line through one of them meets all others. The limit was one for each surface, not for a file."""
    thin = np.array([[0, 0, 0], [0, 100, 0], [0, 0, 100], [0.004, 30, 30]])
    inward = np.array([[1, 2, 3], [1, 4, 2], [2, 4, 3], [3, 4, 1]])
    count = 2000
    vertices = (thin + np.arange(count)[:, None, None] * [0.01, 0, 0]).reshape(-1, 3)
    faces = (inward + 4 * np.arange(count)[:, None, None]).reshape(-1, 3)
    ball = _turned(_ball())
    lines = ["# SPACE=RAS", *(f"v {x:.4g} {y:g} {z:g}" for x, y, z in vertices)]
    lines += [f"v {x} {y} {z}" for x, y, z in ball.vertices]
    for name in ("one", "two"):
        lines += [f"o {name}", *(f"f {a} {b} {c}" for a, b, c in faces)]
    lines += ["o ball", *(f"f {a} {b} {c}" for a, b, c in ball.faces + 1 + len(vertices))]
    (tmp_path / "a.obj").write_text("\n".join(lines))
    start = time.process_time()
    *rows, single = ingest([tmp_path / "a.obj"], tmp_path / "work").meshes
    assert time.process_time() - start < 10
    for mesh in rows:  # nothing tells which of them are cavities, so the volume decides for all together
        said = {warning.code: warning.message for warning in mesh.warnings}
        assert said["facing_unknown"].endswith("so its volume may be wrong.")
        assert said["inside_out"] == "The surface faced inward and was turned around."
        assert signed_volume(mesh.geometry.vertices, mesh.geometry.faces) > 0
    assert _same(single.geometry, _ball()) and codes(single.warnings) == {"inside_out"}


def test_one_wrong_triangle_does_not_turn_all_others(tmp_path: Path) -> None:
    """The repair took the triangle that it started from for the right one. A surface with a rim then
    faced inward for good, because it has no volume to tell by."""
    dome = _ball(30, detail=1)
    dome.update_faces(dome.triangles_center[:, 2] > 0)
    lines = ["# SPACE=RAS", *(f"v {x} {y} {z}" for x, y, z in dome.vertices)]
    for wrong in range(len(dome.faces)):
        faces = dome.faces + 1
        faces[wrong] = faces[wrong, ::-1]
        lines += [f"o dome {wrong}", *(f"f {a} {b} {c}" for a, b, c in faces)]
    (tmp_path / "a.obj").write_text("\n".join(lines))
    meshes = ingest([tmp_path / "a.obj"], tmp_path / "work").meshes
    assert len(meshes) == 36
    for mesh in meshes:
        assert _same(mesh.geometry, dome) and codes(mesh.warnings) == {"winding_repaired", "open_surface"}


# ------------------------------------------------------------------- the cleaned copies of files


def test_empty_lines_do_not_slow_the_import_down(tmp_path: Path) -> None:
    """The time for the cleaned copy grew with the square of their number."""
    text = _exported(_ball(detail=1), "stl_ascii").decode()
    begin = text.index("endfacet") + len("endfacet")
    (tmp_path / "a.stl").write_text(text[:begin] + "\n" * 40_000 + text[begin:])
    start = time.process_time()
    [mesh] = ingest([tmp_path / "a.stl"], tmp_path / "work", deidentify=True).meshes
    assert time.process_time() - start < 2
    assert len(mesh.geometry.faces) == 80


FACET = "facet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 9 0 0\nvertex 0 9 0\nendloop\nendfacet\n"
ROWS = "0 0 0\n9 0 0\n0 9 0\n3 0 1 2\n"  # of the same triangle in a PLY file
NAMED = {
    "names.stl": f"solid Max Mustermann SPACE=RAS\n{FACET}endsolid Max Mustermann\n",
    "blanks.stl": f"  Solid Mustermann SPACE=RAS\r\n{FACET}\t endsolid\tMustermann",
    "old line ends.stl": f"solid Mustermann SPACE=RAS\n{FACET}endsolid Mustermann\n".replace("\n", "\r"),
    "one line.stl": f"solid Mustermann SPACE=RAS\n{FACET}endsolidMustermann".replace("\n", " "),
    "other lines.stl": f"solid SPACE=RAS\n; Mustermann\n{FACET}# Mustermann\nendsolid\n",
    "inner words.stl": "solid SPACE=RAS\n"
    + FACET.replace("0 0 1", "0 0 1 Mustermann").replace("loop", "loop Mustermann")
    + "endsolid\n",
    "binary.stl": b"Mustermann SPACE=RAS".ljust(80)  # the normal can hold a word, too
    + struct.pack("<I12s9fH", 1, b"Mustermann", 0, 0, 0, 9, 0, 0, 0, 9, 0, 0)
    + b"Mustermann",
    "names.obj": "# Mustermann\nmtllib Mustermann.mtl\no\tMustermann\nv 0 0 0\nv 9 0 0\nv 0 9 0\n"
    " g Mustermann\nusemtl Mustermann\n# SPACE=RAS\nf 1 2 3\n",
    "comments.obj": "  # Mustermann\nv 0 0 0 # Mustermann\nv 9 0 0# Mustermann\nv 0 9 0\n"
    "f 1 2 3 # Mustermann SPACE=RAS\n",
    "inner words.obj": "# SPACE=RAS\nv 0 0 0\nv 9 0 0 Mustermann\nv 0 9 0\nvn Max Mustermann\n"
    "vt Mustermann\nl Mustermann\np Mustermann\nf 1/Mustermann 2//Mustermann 3\n",
    "comments.ply": PLY.format(3, 1).replace("element", "comment Mustermann SPACE=RAS\nelement", 1) + ROWS,
    "other lines.ply": PLY.format(3, 1).replace(
        "element", "  comment Mustermann\nauthor Mustermann\nobj_info Mustermann SPACE=RAS\nelement", 1
    )
    + ROWS,
    "names of tables.ply": PLY.format(3, 1)
    .replace("1.0\n", "1.0 Mustermann\ncomment SPACE=RAS\n")
    .replace("element face", "property float Mustermann\nelement Mustermann 0\nelement face")
    + ROWS.replace(" 0\n", " 0 5\n"),
}


@pytest.mark.parametrize("name", NAMED)
def test_a_cleaned_copy_keeps_the_numbers_and_no_name(tmp_path: Path, name: str) -> None:
    """The copy must also lie where the file does. In both a comment names the coordinate system."""
    content = NAMED[name]
    (tmp_path / name).write_bytes(content if isinstance(content, bytes) else content.encode())
    [mesh] = ingest([tmp_path / name], tmp_path / "work").meshes
    copy = mesh.source_file.read_bytes()
    assert b"mustermann" not in copy.lower() and b"SPACE=RAS" in copy
    [again] = ingest([mesh.source_file], tmp_path / "again").meshes
    assert codes(again.warnings) == codes(mesh.warnings) == {"open_surface"}
    for found in (mesh, again):
        assert np.array_equal(found.geometry.vertices, [[0, 0, 0], [9, 0, 0], [0, 9, 0]])


@pytest.mark.parametrize("name", ["a.trk", "a.tck"])
def test_the_cleaned_copy_of_a_tractogram_holds_no_name(tmp_path: Path, name: str) -> None:
    raw = bytearray(_tracts(tmp_path / name, _lines(5), command_history="tckgen Mustermann.mif"))
    if name == "a.trk":  # names of values, reserved text, and what follows the last streamline
        for begin in (38, 240, 504):
            raw[begin : begin + 10] = b"Mustermann"
        raw += b"Mustermann"
    (tmp_path / name).write_bytes(raw)
    [found] = ingest([tmp_path / name], tmp_path / "work").tractograms
    assert b"Mustermann" in raw and b"mustermann" not in found.source_file.read_bytes().lower()
    [again] = ingest([found.source_file], tmp_path / "again").tractograms
    assert np.abs(again.points - np.concatenate(_lines(5))).max() < 1e-4


# ------------------------------------------------------------- surfaces that NeurOptra exported


@pytest.mark.parametrize("deidentify", [True, False])
@pytest.mark.parametrize("fmt", ["stl", "obj", "ply", "glb"])
def test_a_simulated_surface_still_says_so_after_a_round_trip(
    tmp_path: Path, fmt: str, deidentify: bool
) -> None:
    """Without the free text of its name nothing else told it from the anatomy in the images."""
    ball = _ball()
    geometry = MeshGeometry(ball.vertices.astype(np.float32), ball.faces.astype(np.uint32))
    items = [
        (
            "Skull of Mustermann, simulated v3",
            geometry,
            "#ff0000",
            {"KIND": "simulated", "SOURCE": "automated"},
        ),
        ("Tumor", geometry, "#ff0000", {"KIND": "original", "SOURCE": "estimated"}),
        ("Ventricles", geometry, "#ff0000", {"KIND": "original", "SOURCE": "automated"}),
        ("Brainstem", geometry, "#ff0000", {"KIND": "original+edited", "SOURCE": "manual"}),
    ]
    for name, content in export_mesh(items, fmt, "RAS"):  # type: ignore[arg-type]
        (tmp_path / name).write_bytes(content)
    paths = [path for path in sorted(tmp_path.iterdir()) if path.suffix != ".mtl"]
    names = {mesh.name for mesh in ingest(paths, tmp_path / "work", deidentify=deidentify).meshes}
    assert {"Tumor, estimated", "Ventricles", "Brainstem, partly edited"} < names
    [skull] = [name for name in names if "Skull" in name]
    assert skull.count("simulated") == 1
    assert (skull == "Skull, simulated") is deidentify


ORIGINS = {  # kind and source of each surface in a file, and what its name must say then
    "partly estimated": [("original", "automated"), ("original", "estimated")],
    "partly estimated, partly simulated": [("simulated", "automated"), ("original", "estimated")],
    "partly estimated, partly edited, partly simulated": [("edited", "manual"), ("simulated", "estimated")],
    "estimated, partly edited": [("original", "estimated"), ("edited", "estimated")],
}


@pytest.mark.parametrize("said", ORIGINS)
@pytest.mark.parametrize("fmt", ["stl", "ply"])
def test_a_joined_file_still_says_what_it_holds(tmp_path: Path, fmt: str, said: str) -> None:
    """The header of an STL file has no room for all of it. The name of the file has, and was dropped."""
    from neuroptra.services import exports
    from neuroptra.services.provenance import Provenance
    from neuroptra.services.values import IDENTITY

    models = [
        exports._Model(
            name="Tumor",
            color="#ffffff",
            transform=IDENTITY,
            mesh=SimpleNamespace(origin="imaging"),  # type: ignore[arg-type]
            version=SimpleNamespace(kind=kind, number=1, sha256=f"{number}"),  # type: ignore[arg-type]
            blob=None,  # type: ignore[arg-type]
            provenance=Provenance(method=source, aligned=True, outdated=False),
        )
        for number, (kind, source) in enumerate(ORIGINS[said])
    ]
    ball = _ball()
    geometry = MeshGeometry(ball.vertices.astype(np.float32), ball.faces.astype(np.uint32))
    item = (f"models{exports._label(models)}", geometry, "#ffffff", exports._marks(models))
    [(name, content)] = export_mesh([item], fmt, "RAS")  # type: ignore[list-item,arg-type]
    (tmp_path / name).write_bytes(content)
    [mesh] = ingest([tmp_path / name], tmp_path / "a", deidentify=True).meshes
    assert mesh.name == f"Imported model, {said}" and not mesh.warnings
    [mesh] = ingest([tmp_path / name], tmp_path / "b", deidentify=False).meshes
    assert mesh.name.startswith(f"models {said.replace(',', '')}") and mesh.name.count("estimated") == 1
    # Under another name the header is all there is. What it leaves out is not passed over in silence
    path = (tmp_path / name).rename(tmp_path / f"Skull.{fmt}")
    [mesh] = ingest([path], tmp_path / "c", deidentify=True).meshes
    assert mesh.structure == "skull" and mesh.name.startswith("Skull, ")
    if "estimated" not in mesh.name:
        assert fmt == "stl" and codes(mesh.warnings) == {"sources_unknown"}
    else:
        assert mesh.name == f"Skull, {said}" and not mesh.warnings


@pytest.mark.parametrize("fmt", ["stl", "ply", "obj", "glb"])
def test_an_estimate_that_a_person_has_edited_comes_back_as_an_estimate(tmp_path: Path, fmt: str) -> None:
    """It was "partly estimated", as if the rest of it came from the images."""
    from neuroptra.services import exports
    from neuroptra.services.provenance import Edited, Provenance
    from neuroptra.services.values import IDENTITY

    model = exports._Model(
        name="Dura mater",
        color="#ffffff",
        transform=IDENTITY,
        mesh=SimpleNamespace(origin="imaging"),  # type: ignore[arg-type]
        version=SimpleNamespace(kind="original", number=1, sha256="1"),  # type: ignore[arg-type]
        blob=None,  # type: ignore[arg-type]
        provenance=Provenance("estimated", aligned=True, outdated=False, edited=Edited("estimated", 0.39)),
    )
    ball = _ball()
    geometry = MeshGeometry(ball.vertices.astype(np.float32), ball.faces.astype(np.uint32))
    item = (f"Dura mater{exports._label([model])}", geometry, "#ffffff", exports._marks([model]))
    files = export_mesh([item], fmt, "RAS")  # type: ignore[list-item,arg-type]
    for name, content in files:
        (tmp_path / name).write_bytes(content)
    path = tmp_path / next(name for name, _ in files if name.endswith(fmt))
    assert [mesh.name for mesh in ingest([path], tmp_path / "a").meshes] == ["Dura mater, estimated, edited"]
    # Under another name, the header still says that it is an estimate
    path = path.rename(tmp_path / f"model.{fmt}")
    [mesh] = ingest([path], tmp_path / "b").meshes
    assert ", estimated" in mesh.name and "partly" not in mesh.name


def test_words_of_a_name_are_not_taken_for_more_than_they_say(tmp_path: Path) -> None:
    ball = _ball(detail=1)
    names = ["unedited skull", "Skull, not estimated", "Skull_ESTIMATED", "Skull"]
    for name in names:
        _write(tmp_path / f"{name}.stl", ball)
    result = ingest([tmp_path / f"{name}.stl" for name in names], tmp_path / "work", deidentify=True)
    assert [mesh.name for mesh in result.meshes] == ["Skull", "Skull 2", "Skull, estimated", "Skull 3"]


def test_a_mark_in_an_obj_file_is_about_the_triangles_behind_it(tmp_path: Path) -> None:
    text = f"{CORNERS}# KIND=simulated\nf 1 2 3\no Tumor\n# SOURCE=estimated\nf 1 2 3\n"
    text += "# KIND=edited\ng nothing\no Skull\nf 1 2 3\ng Ventricles\nf 1 2 3\n"
    (tmp_path / "a.obj").write_text(text)
    names = [mesh.name for mesh in ingest([tmp_path / "a.obj"], tmp_path / "work").meshes]
    assert names == ["Imported model, simulated", "Tumor, estimated", "Skull, edited", "Ventricles"]


# ------------------------------------------------------------------- points without a position


TETRAHEDRON = "v 0 0 0\nv {} 0 0\nv 0 10 0\nv 0 0 10\n{}f 1 3 2\nf 1 2 4\nf 2 3 4\nf 3 1 4\n"


@pytest.mark.parametrize("fault", ["1e39", "nan", "inf", "-1e300", "2000000", "scale"])
def test_a_surface_without_usable_positions_is_refused_alone(tmp_path: Path, fault: str) -> None:
    """In single precision 1e39 is infinite. Storing such a surface ended the whole import."""
    ball = _ball()
    if fault == "scale":
        bad = Model([{"mesh": 0, "scale": [1e30, 1, 1]}]).add(_points(ball), _corners(ball))
        path = bad.save(tmp_path / "bad.glb")
    else:
        path = tmp_path / "bad.obj"
        path.write_text(TETRAHEDRON.format(fault, ""))
    good = _write(tmp_path / "good.stl", ball)
    result = ingest([path, good, _nifti(tmp_path / "t1.nii.gz")], tmp_path / "work", mesh_space="RAS")
    [mesh], [_], [(name, reason)] = result.meshes, result.volumes, result.rejected
    assert _same(mesh.geometry, ball) and name == path.name
    assert reason.startswith("The surface has points without a usable position, or more than a kilometer")


def test_points_that_no_triangle_uses_do_no_harm(tmp_path: Path) -> None:
    (tmp_path / "a.obj").write_text(TETRAHEDRON.format(10, "v nan nan nan\nv 1e39 0 0\n"))
    [mesh] = ingest([tmp_path / "a.obj"], tmp_path / "work").meshes
    assert len(mesh.geometry.vertices) == 4 and "implausible_size" not in codes(mesh.warnings)


def test_a_surface_at_a_single_place_is_empty(tmp_path: Path) -> None:
    (tmp_path / "a.obj").write_text("v 1 2 3\n" * 3 + "f 1 2 3\n")
    reason = _reason(ingest([tmp_path / "a.obj"], tmp_path / "work"))
    assert reason == "The surface has no usable triangle."


# ------------------------------------------------------------------------ recognizing files


@pytest.mark.parametrize("packed", [False, True])
@pytest.mark.parametrize("name", ["notes.json", "model.gltf", "whatever.json", "t1.json"])
def test_a_deeply_nested_file_costs_only_itself(tmp_path: Path, name: str, packed: bool) -> None:
    """Its error ended the import, and with it that of the images beside it."""
    begin = {"whatever.json": '{"asset": {"version": "2.0"}, "x": ', "t1.json": '{"EchoTime": '}
    files = [_nifti(tmp_path / "in" / "t1.nii.gz"), tmp_path / "in" / name]
    files[1].write_text(begin.get(name, '{"asset": ') + "[" * 200_000)
    if packed:
        with zipfile.ZipFile(tmp_path / "all.zip", "w", zipfile.ZIP_DEFLATED) as archive:
            for path in files:
                archive.write(path, path.name)
        files = [tmp_path / "all.zip"]
    result = ingest(files, tmp_path / "work")
    assert len(result.volumes) == 1 and not result.meshes
    if name in ("model.gltf", "whatever.json"):  # by its name or its first words a model
        [(label, reason)] = result.rejected
        assert label.endswith(name) and reason == DAMAGED


def test_a_file_is_recognized_by_its_beginning(tmp_path: Path) -> None:
    path = tmp_path / "model.json"
    path.write_text('{"asset": {"version": "2.0"}, "x": [' + "0," * MEGABYTE + "0]}")
    kind, peak = _peak(lambda: sniff(path))
    assert kind == "gltf" and peak < 100_000
    (tmp_path / "notes.json").write_text('{"asset": "a pump", "price": 3}')
    assert sniff(tmp_path / "notes.json") == "junk"


def test_a_description_of_an_image_is_used_only_if_it_can_be_opened(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    path = tmp_path / "t1.json"
    for text, kind in (
        ('{"EchoTime": 0.003, "Modality": "MR"}', "sidecar"),
        ('\ufeff{"EchoTime": 0.003}', "sidecar"),
        ('{"EchoTime": 0.003', "sidecar"),  # broken, so the image is imported without it
        ('{"EchoTime": ' + "[" * 200_000 + "]" * 200_000 + "}", "junk"),
    ):
        path.write_text(text, encoding="utf-8")
        assert sniff(path) == kind, text[:40]
    path.write_text('{"EchoTime": 0.003, "more": "' + " " * 5000 + '"}')
    assert sniff(path) == "sidecar"
    monkeypatch.setattr("neuroptra.imaging.sniff._LONGEST_SIDECAR", 5000)
    assert sniff(path) == "junk"


def test_an_stl_file_may_hold_numbers_that_are_almost_zero(tmp_path: Path) -> None:
    raw = bytearray(_exported(_ball(detail=1), "stl"))
    raw[96:100] = struct.pack("<f", 1e-40)
    for name in ("a.stl", "b.STL"):
        (tmp_path / name).write_bytes(raw)
    result = ingest([tmp_path / "a.stl", tmp_path / "b.STL"], tmp_path / "work")
    assert [len(mesh.geometry.faces) for mesh in result.meshes] == [80, 80] and not result.rejected


# ------------------------------------------------------------------------------ tractograms


def _lines(count: int, points: int = 20) -> list[np.ndarray]:
    rng = np.random.default_rng(4)
    return [rng.normal(20, 10, (points + n % 5, 3)).astype(np.float32) for n in range(count)]


def _tracts(path: Path, lines: list[np.ndarray], command_history: str = "", **more: Any) -> bytes:
    tractogram = Tractogram(lines, affine_to_rasmm=np.eye(4), **more)
    if path.suffix == ".tck":  # its header names the command that made the file
        TckFile(tractogram, {"command_history": command_history or "tckgen"}).save(str(path))
    else:
        affine = np.array([[-2, 0, 0.1, 90], [0, 1.9, 0.3, -126], [0.1, -0.3, 2.4, -72], [0, 0, 0, 1]])
        header = {
            Field.VOXEL_TO_RASMM: affine.astype(np.float32),
            Field.VOXEL_SIZES: np.linalg.norm(affine[:3, :3], axis=0),
            Field.DIMENSIONS: (91, 109, 91),
            Field.VOXEL_ORDER: b"LAS",
        }
        TrkFile(tractogram, header).save(str(path))
    return path.read_bytes()


@pytest.mark.parametrize("deidentify", [False, True])
@pytest.mark.parametrize("name", ["a.trk", "a.tck"])
def test_streamlines_are_read_beyond_the_header(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, name: str, deidentify: bool
) -> None:
    """Only the beginning of a file is read for its header, and that can end within a streamline."""
    lines = _lines(200)
    more = {}
    if name == "a.trk":  # values for each point and each streamline
        more["data_per_point"] = {"fa": [np.ones((len(line), 2), dtype=np.float32) for line in lines]}
        more["data_per_streamline"] = {"weight": np.ones((len(lines), 1), dtype=np.float32)}
    _tracts(tmp_path / name, lines, **more)
    for limit in (1001, 5000, MEGABYTE):
        monkeypatch.setattr(f"{TRACTS}._LONGEST_HEADER", limit, raising=False)
        monkeypatch.setattr(f"{TRACTS}._BLOCK", limit, raising=False)
        [found] = ingest([tmp_path / name], tmp_path / f"{limit}", deidentify=deidentify).tractograms
        assert found.offsets.tolist() == [0, *np.cumsum([len(line) for line in lines])]
        assert np.abs(found.points - np.concatenate(lines)).max() < 1e-4
        assert not found.warnings
        [copy] = ingest([found.source_file], tmp_path / f"{limit}" / "copy").tractograms
        assert np.abs(copy.points - found.points).max() < 1e-4


@pytest.mark.parametrize("name", ["a.trk", "a.tck"])
def test_large_tractograms_are_refused_before_they_are_loaded(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, name: str
) -> None:
    raw = _tracts(tmp_path / name, _lines(4000))
    monkeypatch.setattr(f"{TRACTS}._LONGEST_HEADER", 4000, raising=False)
    monkeypatch.setattr(f"{TRACTS}.MOST_LINES", 100, raising=False)
    monkeypatch.setattr(f"{TRACTS}.MOST_POINTS", 1000)
    result, peak = _peak(lambda: ingest([tmp_path / name], tmp_path / "work"))
    assert _reason(result) == "The tractogram has too many points to be shown. Reduce it first."
    assert peak < len(raw) // 4
    monkeypatch.setattr(f"{TRACTS}.MOST_POINTS", MEGABYTE)  # too many streamlines
    assert "too many points" in _reason(ingest([tmp_path / name], tmp_path / "again"))


@pytest.mark.parametrize("fault", ["negative", "too many", "cut", "negative values"])
def test_a_trk_file_that_counts_wrong_is_refused(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, fault: str
) -> None:
    monkeypatch.setattr(f"{TRACTS}._LONGEST_HEADER", 4000, raising=False)
    raw = bytearray(_tracts(tmp_path / "a.trk", _lines(50)))
    if fault == "negative values":
        raw[36:38] = struct.pack("<h", -3)  # values that follow each point: a point would take no space
    elif fault == "cut":
        del raw[-7:]
    else:
        raw[1000:1004] = struct.pack("<i", -5 if fault == "negative" else 2**31 - 1)
    (tmp_path / "a.trk").write_bytes(bytes(raw))
    result, peak = _peak(lambda: ingest([tmp_path / "a.trk"], tmp_path / "work"))
    assert _reason(result) == "The tractogram is damaged or incomplete."
    assert peak < 200_000


def test_a_tck_header_without_end_is_not_read_to_the_end(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(f"{TRACTS}._LONGEST_HEADER", 4000, raising=False)
    text = "mrtrix tracks\ndatatype: Float32LE\n" + "".join(f"{n:06x}: 1\n" for n in range(30_000))
    (tmp_path / "a.tck").write_text(text)
    result, peak = _peak(lambda: ingest([tmp_path / "a.tck"], tmp_path / "work"))
    assert _reason(result) == "The tractogram is damaged or incomplete."
    assert peak < len(text)


@pytest.mark.parametrize("name", ["a.trk", "a.tck"])
def test_streamlines_without_a_course_are_left_out_and_counted(tmp_path: Path, name: str) -> None:
    good, lines = _lines(4), []
    for line, value in zip(good, (np.nan, np.inf, 1e30, None), strict=True):
        broken = line.copy()
        if value is not None:
            broken[3, 1] = value
        lines += [line, broken if value is not None else line[:1]]
    _tracts(tmp_path / name, lines)
    [found] = ingest([tmp_path / name], tmp_path / "work").tractograms
    assert found.offsets.tolist() == [0, *np.cumsum([len(line) for line in good])]
    assert np.abs(found.points - np.concatenate(good)).max() < 1e-4
    [said] = [warning.message for warning in found.warnings]
    assert said == "4 streamlines without a usable course were left out."
    _tracts(tmp_path / name, [line[:1] for line in good])
    reason = _reason(ingest([tmp_path / name], tmp_path / "again"))
    assert reason == "The file holds no streamline with a usable course."


def test_the_readers_have_no_pattern_that_tries_every_run_of_spaces() -> None:
    """``^\\s*`` starts anew at each empty line and runs to the last one."""
    from neuroptra.imaging import mesh_files, mesh_read, sniff, tract_read

    for module in (mesh_files, mesh_read, sniff, tract_read):
        source = Path(str(module.__file__)).read_text(encoding="utf-8")
        assert not re.search(r"\^\\s[*+]", source), module.__name__


def test_nested_parts_are_judged_like_their_solid_angles() -> None:
    """The count along a line must agree with the angle under which a point sees a surface."""
    from neuroptra.imaging import mesh_facing

    rng = np.random.default_rng(11)
    for _ in range(20):
        balls = [_ball(rng.choice([4, 9, 20, 40]), rng.uniform(-25, 25, 3), 1) for _ in range(5)]
        parts = [_turned(ball) if rng.random() < 0.5 else ball for ball in balls]
        vertices = np.concatenate([part.vertices for part in parts]).astype(np.float32)
        faces = np.concatenate([part.faces + 42 * n for n, part in enumerate(parts)]).astype(np.int64)
        part, closed = mesh_facing._parts(len(vertices), faces)
        assert len(closed) == 5 and closed.all()
        points, owner = mesh_facing._samples(vertices, faces, part, closed)
        effort = mesh_facing.Effort(len(faces))
        found = mesh_facing._windings(points, owner, vertices, faces, part, effort)
        a, b, c = (vertices[faces[:, n]].astype(float)[None] - points[:, None] for n in range(3))
        la, lb, lc = (np.linalg.norm(side, axis=2) for side in (a, b, c))
        below = la * lb * lc + (a * b).sum(2) * lc + (b * c).sum(2) * la + (c * a).sum(2) * lb
        angles = np.arctan2(np.einsum("ijk,ijk->ij", a, np.cross(b, c)), below) / (2 * np.pi)
        expected = np.where(owner[:, None] == part, 0, angles).sum(axis=1)
        assert np.abs(found - expected).max() < 1e-3
        assert signed_volume(vertices, faces) == pytest.approx(sum(p.volume for p in parts), rel=1e-4, abs=1)
