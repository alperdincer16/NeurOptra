"""Writes surfaces as STL, OBJ, PLY and GLB.

STL, OBJ and PLY keep millimeters and name their coordinate system (``SPACE=RAS`` or
``SPACE=LPS``), the convention 3D Slicer reads. GLB must be in meters with +Y up; it stores the
RAS millimeter coordinates unchanged below a root node that carries the conversion.

A file is passed on without the application around it. So each one says in its header that it is
for research only, and what else the caller knows about a surface, such as ``KIND=simulated``.
"""

from __future__ import annotations

import json
import re
import struct
from collections.abc import Sequence
from typing import Any, Literal

import numpy as np
import numpy.typing as npt

from neuroptra.imaging.geometry import RAS_TO_GLTF
from neuroptra.imaging.types import ImagingError, MeshGeometry
from neuroptra.meshing.topology import face_normals, vertex_normals

Format = Literal["stl", "obj", "ply", "glb"]
Space = Literal["RAS", "LPS"]
Color = str | Sequence[tuple[str, int]]  # #rrggbb, or #rrggbbaa with the opacity (see _ply for several)
Item = tuple[str, MeshGeometry, Color]  # name, geometry, color
Marks = dict[str, str]  # what a file says about a surface, the most important first
Described = tuple[str, MeshGeometry, Color, Marks]  # an item that brings marks: {"KIND": "simulated"}

USE = "research only"
PLACE = {"ALIGNED", "OUTDATED"}  # the marks that say that a surface does not fit the images


def export_mesh(items: Sequence[Item | Described], fmt: Format, space: Space) -> list[tuple[str, bytes]]:
    """File names and contents. GLB and OBJ hold all surfaces in one scene, STL and PLY one each."""
    if not items:
        raise ImagingError("nothing_to_export", "No model was selected.")
    if space not in ("RAS", "LPS"):
        raise ImagingError("bad_option", f"'{space}' is not a coordinate system for models.")
    surfaces: list[Item] = [(item[0], item[1], item[2]) for item in items]
    marks = [_marks(item[3]) if len(item) > 3 else {} for item in items]
    for name, geometry, _ in surfaces:
        if len(geometry.faces) == 0:
            raise ImagingError("empty_surface", f"'{name}' has no surface to export.")
    names = _unique([_file_name(name) for name, _, _ in surfaces])
    described = list(zip(names, surfaces, marks, strict=True))
    if fmt == "stl":
        return [(f"{n}.stl", _stl(g, space, about)) for n, (_, g, _), about in described]
    if fmt == "ply":
        return [(f"{n}.ply", _ply(g, color, space, about)) for n, (_, g, color), about in described]
    stem = names[0] if len(surfaces) == 1 else "models"
    if fmt == "obj":
        return _obj(surfaces, marks, stem, space)
    if fmt == "glb":
        return [(f"{stem}.glb", _glb(surfaces, marks))]
    raise ImagingError("bad_option", f"Models cannot be written as '{fmt}'.")


def _marks(given: Marks) -> Marks:
    """Keys and words in characters that every header can hold and no reader takes for its own."""
    marks = {}
    for key, value in given.items():
        key = re.sub(r"[^A-Za-z0-9]+", "_", str(key)).strip("_").upper()
        value = " ".join(re.sub(r"[^ -~]|[;=]", " ", str(value)).split())
        if key and value and key not in ("SPACE", "UNIT"):
            marks[key] = value
    return marks


def _head(space: Space) -> str:
    """Who wrote the file and for what, and where its numbers lie. 3D Slicer reads ``SPACE``."""
    return f"NeurOptra, {USE}; SPACE={space}; UNIT=mm"


def _line(marks: Marks) -> str:
    return "; ".join(f"{key}={value}" for key, value in marks.items())


def _file_name(name: str) -> str:
    return re.sub(r"[^A-Za-z0-9+-]+", "_", name).strip("_")[:80] or "model"


def _unique(names: list[str]) -> list[str]:
    seen: dict[str, int] = {}
    found = []
    for name in names:
        key = name.lower()
        seen[key] = seen.get(key, 0) + 1
        found.append(name if seen[key] == 1 else f"{name}_{seen[key]}")
    return found


def _rgb(color: Color) -> tuple[int, int, int]:
    if not isinstance(color, str) or not re.fullmatch(r"#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?", color):
        raise ImagingError("bad_option", "Colors must be given as #rrggbb or #rrggbbaa.")
    return int(color[1:3], 16), int(color[3:5], 16), int(color[5:7], 16)


def _opacity(color: Color) -> float:
    return round(int(color[7:9], 16) / 255, 3) if isinstance(color, str) and color[7:] else 1.0


def _points(geometry: MeshGeometry, space: Space) -> npt.NDArray[np.float32]:
    """Vertices in the requested system. RAS to LPS is a half turn, so triangles keep their winding."""
    if space == "RAS":
        return geometry.vertices.astype(np.float32, copy=False)
    return geometry.vertices * np.array([-1, -1, 1], dtype=np.float32) + np.float32(0)


def _stl(geometry: MeshGeometry, space: Space, marks: Marks) -> bytes:
    points = _points(geometry, space)
    record = np.zeros(
        len(geometry.faces), dtype=[("normal", "<f4", 3), ("corners", "<f4", (3, 3)), ("extra", "<u2")]
    )
    # The format asks for normals of length one. A triangle without area has none: 0 0 0
    normals = face_normals(points, geometry.faces)
    lengths = np.linalg.norm(normals, axis=1, keepdims=True)
    record["normal"] = np.divide(normals, lengths, out=np.zeros_like(normals), where=lengths > 0)
    record["corners"] = points[geometry.faces]
    header = _stl_header(space, marks).encode("ascii")
    return header.ljust(80, b" ") + struct.pack("<I", len(record)) + record.tobytes()


def _stl_header(space: Space, marks: Marks) -> str:
    """As many whole marks as fit into 80 bytes. What says that a surface is in the wrong place is left out
    last. Beside it or for an estimate, the name of the program makes room for the kind and for how the
    surface was made, and the unit for the kind and for an estimate. What the file is for makes room for an
    estimate alone, and so do all kinds but one.

    It must not begin with "solid", which would mark a text file.
    """
    whole = _head(space)
    short = whole.partition(", ")[2]
    bare = short.partition("; ")[2]
    shorter = [short, short.removesuffix("; UNIT=mm"), bare, bare.removesuffix("; UNIT=mm")]
    estimate = "estimated" in marks.get("SOURCE", "")
    heads = [whole, *shorter] if PLACE & marks.keys() or estimate else [whole]

    def worth(one: tuple[str, Marks]) -> tuple[bool, ...]:
        head, kept = one
        return "KIND" in kept, estimate and "SOURCE" in kept, USE in head, "UNIT" in head, "SOURCE" in kept

    def best(brief: bool) -> tuple[str, Marks]:
        fitting = [(head, _that_fit(marks, 80 - len(head), brief)) for head in heads]
        return max(fitting, key=worth)  # the first of those that are worth the same

    head, kept = best(brief=False)
    if estimate and "SOURCE" not in kept:
        head, kept = best(brief=True)
    return head + "".join(f"; {key}={kept[key]}" for key in marks if key in kept)


def _that_fit(marks: Marks, room: int, brief: bool) -> Marks:
    """The marks that fit into so many bytes. One that names several things ("automated+estimated") can still
    name one of them and say that there are more: "estimated+". That is the one which people must not take
    for the others. ``brief`` does so also where all of them would fit."""
    kept: Marks = {}
    for key in sorted(marks, key=lambda key: key not in PLACE):
        named = marks[key].split("+")
        one = next((word for word in ("estimated", "unknown", "simulated") if word in named), named[0])
        for words in (marks[key], f"{one}+")[brief:] if len(named) > 1 else (marks[key],):
            if (size := len(f"; {key}={words}")) <= room:
                room -= size
                kept[key] = words
                break
    return kept


def _ply(geometry: MeshGeometry, color: Color, space: Space, marks: Marks) -> bytes:
    """A surface that was joined from several has the color of each part, with the number of its vertices."""
    parts = [(color, len(geometry.vertices))] if isinstance(color, str) else color
    vertices = np.zeros(len(geometry.vertices), dtype=[("p", "<f4", 3), ("n", "<f4", 3), ("c", "u1", 3)])
    points = _points(geometry, space)
    vertices["p"] = points
    vertices["n"] = vertex_normals(points, geometry.faces)
    vertices["c"] = np.repeat([_rgb(part) for part, _ in parts], [count for _, count in parts], axis=0)
    faces = np.zeros(len(geometry.faces), dtype=[("n", "u1"), ("v", "<i4", 3)])
    faces["n"], faces["v"] = 3, geometry.faces
    lines = [
        "ply",
        "format binary_little_endian 1.0",
        f"comment {_head(space)}",
        *([f"comment {_line(marks)}"] if marks else []),
        f"element vertex {len(vertices)}",
        *(f"property float {name}" for name in ("x", "y", "z", "nx", "ny", "nz")),
        *(f"property uchar {name}" for name in ("red", "green", "blue")),
        f"element face {len(faces)}",
        "property list uchar int vertex_indices",
        "end_header",
        "",
    ]
    return "\n".join(lines).encode("ascii") + vertices.tobytes() + faces.tobytes()


def _obj(items: list[Item], marks: list[Marks], stem: str, space: Space) -> list[tuple[str, bytes]]:
    lines = [f"# {_head(space)}", f"mtllib {stem}.mtl"]
    materials = ["# NeurOptra materials"]
    offset = 1
    names = _unique([_file_name(name) for name, _, _ in items])
    chunks = []
    for label, (_, geometry, color), about in zip(names, items, marks, strict=True):
        lines += [*([f"# {_line(about)}"] if about else []), f"o {label}", f"usemtl {label}"]
        points, faces = _points(geometry, space), geometry.faces.astype(np.int64) + offset
        # Nine digits give back every single-precision number exactly
        lines += [f"v {x:.9g} {y:.9g} {z:.9g}" for x, y, z in points.astype(np.float64).tolist()]
        lines += [f"f {a} {b} {c}" for a, b, c in faces.tolist()]
        chunks.append("\n".join(lines))
        lines = []
        offset += len(points)
        red, green, blue = (value / 255 for value in _rgb(color))
        materials += [
            f"newmtl {label}",
            f"Kd {red:.4f} {green:.4f} {blue:.4f}",
            "Ka 0 0 0",
            f"d {_opacity(color):g}",
            "",
        ]
    return [
        (f"{stem}.obj", ("\n".join(chunks) + "\n").encode("ascii")),
        (f"{stem}.mtl", ("\n".join(materials) + "\n").encode("ascii")),
    ]


def _linear(value: int) -> float:
    """glTF colors are linear, screen colors are not."""
    share = value / 255
    return share / 12.92 if share <= 0.04045 else ((share + 0.055) / 1.055) ** 2.4


def _glb(items: list[Item], marks: list[Marks]) -> bytes:
    buffer = bytearray()
    views: list[dict[str, Any]] = []
    accessors: list[dict[str, Any]] = []
    materials, meshes, nodes = [], [], []

    def add(data: npt.NDArray[Any], kind: str, component: int, target: int, bounds: bool = False) -> int:
        while len(buffer) % 4:
            buffer.append(0)
        raw = data.tobytes()
        views.append({"buffer": 0, "byteOffset": len(buffer), "byteLength": len(raw), "target": target})
        buffer.extend(raw)
        accessor: dict[str, Any] = {
            "bufferView": len(views) - 1,
            "componentType": component,
            "count": len(data) if kind != "SCALAR" else data.size,
            "type": kind,
        }
        if bounds:
            accessor["min"] = [float(v) for v in data.min(axis=0)]
            accessor["max"] = [float(v) for v in data.max(axis=0)]
        accessors.append(accessor)
        return len(accessors) - 1

    for number, (name, geometry, color) in enumerate(items):
        points = geometry.vertices.astype("<f4")
        position = add(points, "VEC3", 5126, 34962, bounds=True)
        normal = add(vertex_normals(points, geometry.faces).astype("<f4"), "VEC3", 5126, 34962)
        index = add(geometry.faces.astype("<u4").reshape(-1), "SCALAR", 5125, 34963)
        red, green, blue = (_linear(value) for value in _rgb(color))
        opacity = _opacity(color)
        materials.append(
            {
                "name": name,
                "pbrMetallicRoughness": {
                    "baseColorFactor": [round(red, 5), round(green, 5), round(blue, 5), opacity],
                    "metallicFactor": 0.0,
                    "roughnessFactor": 0.7,
                },
            }
            | ({"alphaMode": "BLEND"} if opacity < 1 else {})
        )
        primitive = {
            "attributes": {"POSITION": position, "NORMAL": normal},
            "indices": index,
            "material": number,
        }
        meshes.append({"name": name, "primitives": [primitive]})
        about = {key.lower(): value for key, value in marks[number].items()}
        nodes.append({"name": name, "mesh": number} | ({"extras": about} if about else {}))
    root = {
        "name": "RAS millimeters to glTF",
        "matrix": [float(v) for v in RAS_TO_GLTF.T.reshape(-1)],  # column-major
        "children": list(range(len(items))),
    }
    document = {
        "asset": {
            "version": "2.0",
            "generator": "NeurOptra",
            "extras": {"space": "RAS", "unit": "mm", "use": USE},
        },
        "scene": 0,
        "scenes": [{"nodes": [len(items)]}],
        "nodes": [*nodes, root],
        "meshes": meshes,
        "materials": materials,
        "accessors": accessors,
        "bufferViews": views,
        "buffers": [{"byteLength": len(buffer)}],
    }
    text = json.dumps(document, separators=(",", ":"), ensure_ascii=True).encode("ascii")
    text += b" " * (-len(text) % 4)
    buffer.extend(b"\0" * (-len(buffer) % 4))
    total = 12 + 8 + len(text) + 8 + len(buffer)
    return (
        struct.pack("<4sII", b"glTF", 2, total)
        + struct.pack("<I4s", len(text), b"JSON")
        + text
        + struct.pack("<I4s", len(buffer), b"BIN\0")
        + bytes(buffer)
    )
