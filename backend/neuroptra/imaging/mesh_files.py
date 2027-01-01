"""The triangles in STL, OBJ, PLY and glTF files, in the coordinates of the file.

A file says itself how many points and triangles it holds. No memory is reserved for such a number
before it was compared with the size of the file, and reading ends at the limits below. Numbers that a
file stores as they are in memory are looked at where they lie, and text is read line by line. What
else a file carries, such as normals, colors and pictures, is not read.
"""

from __future__ import annotations

import base64
import json
import mmap
import re
import struct
from array import array
from collections.abc import Callable, Iterable, Iterator, Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, BinaryIO, Literal

import numpy as np
import numpy.typing as npt
from scipy.spatial.transform import Rotation

from neuroptra.imaging.geometry import apply_affine
from neuroptra.imaging.sniff import is_binary_stl
from neuroptra.imaging.types import ImagingError
from neuroptra.meshing.topology import compact

Kind = Literal["stl", "obj", "ply", "gltf", "glb"]
Finder = Callable[[str], Path]  # gives another file of the upload by the name that a model has for it
Points = npt.NDArray[np.float64]
Triangles = npt.NDArray[np.int64]

MOST_TRIANGLES = 8_000_000  # in a file, all its surfaces together
MOST_SURFACES = 1_000  # in a file; each of them becomes a model
_LONGEST_LINE = 1_000_000  # bytes; the header of a PLY file is no longer either
_LONGEST_JSON = 500_000_000  # bytes; a glTF file may hold its numbers as text
_MOST_VALUES = 2_000_000  # in the JSON of a glTF file, about 100 bytes of memory each
_LONGEST_NAME = 1_000  # characters; the path to another file is no longer either
SPACE = re.compile(rb"SPACE\s*=\s*(RAS|LPS)", re.IGNORECASE)  # the coordinate system, in a comment
_MARK = re.compile(rb"(KIND|SOURCE)\s*=\s*([^;\r\n]{0,100})")  # written by NeurOptra (meshing/exporters.py)


@dataclass(slots=True)
class Part:
    name: str
    vertices: Points  # other parts may use some of them
    faces: Triangles
    marks: dict[str, str] = field(default_factory=dict)  # KIND and SOURCE, if NeurOptra wrote the file


def read_parts(path: Path, kind: Kind, find: Finder) -> tuple[list[Part], bytes]:
    """The surfaces of a file, and the comment that names its coordinate system, if there is one."""
    if kind == "stl":
        return _read_stl(path)
    if kind == "obj":
        return _read_obj(path)
    if kind == "ply":
        return _read_ply(path)
    return _Gltf(path, kind, find).parts(), b""


def join(points: npt.NDArray[np.float32]) -> tuple[npt.NDArray[np.float32], Triangles]:
    """The different places among the points in their first order, and the place of each point.

    Only points with exactly the same coordinates are joined, so nothing moves.
    """
    points = np.ascontiguousarray(points + np.float32(0))  # -0.0 and 0.0 are the same place
    keys = points.view(np.dtype((np.void, 12))).reshape(-1)
    _, first, inverse = np.unique(keys, return_index=True, return_inverse=True)
    order = np.argsort(first, kind="stable")
    rank = np.empty_like(order)
    rank[order] = np.arange(order.size)
    return points[first[order]], rank[inverse]


def own_points(vertices: npt.NDArray[Any], faces: Triangles) -> tuple[npt.NDArray[Any], Triangles]:
    """The points that triangles use, and the triangles in terms of these."""
    if faces.min() < 0 or faces.max() >= len(vertices):
        raise ImagingError("damaged_file", "The surface refers to points that do not exist.")
    if faces.size < len(vertices):  # hundreds of parts may share a list that is far too long for each
        used, index = np.unique(faces, return_inverse=True)
        return vertices[used], index.reshape(-1, 3)
    return compact(vertices, faces)


def _damaged() -> ImagingError:
    return ImagingError("damaged_file", "The surface file is damaged or uses an unusual variant.")


def _check_triangles(count: int) -> None:
    if count > MOST_TRIANGLES:
        text = f"The file has more than {MOST_TRIANGLES:,} triangles. Simplify its surface first."
        raise ImagingError("too_large", text)


def _check_points(count: int) -> None:
    most = 3 * MOST_TRIANGLES  # many files repeat the corners of every triangle
    if count > most:
        text = f"The file has more than {most:,} points. Simplify its surface first."
        raise ImagingError("too_large", text)


def _check_surfaces(count: int) -> None:
    if count > MOST_SURFACES:
        text = f"The file has more than {MOST_SURFACES:,} separate surfaces. Join some, or split the file."
        raise ImagingError("too_large", text)


def _check_pieces(count: int) -> None:
    if count > _MOST_VALUES:
        text = "The model consists of too many pieces. Export only the surfaces that you need."
        raise ImagingError("too_large", text)


def mapped(path: Path) -> mmap.mmap:
    """The bytes of a file without loading them: only what is looked at is read."""
    with path.open("rb") as handle:
        return mmap.mmap(handle.fileno(), 0, access=mmap.ACCESS_READ)


def rows_of(
    data: memoryview, kind: np.dtype[Any], width: int, count: int, begin: int, step: int
) -> npt.NDArray[Any]:
    """Rows of numbers where they lie in a file, each one ``step`` bytes behind the one before.

    That all of them do lie there has to be checked here. NumPy takes an empty piece of a file for one of
    any length and counts wrong with very large numbers. It would then show the memory of the server.
    """
    size = width * kind.itemsize
    if any(type(number) is not int for number in (count, begin, step)):
        raise _damaged()
    if min(count, begin) < 0 or step < size or (count and begin + (count - 1) * step + size > len(data)):
        raise _damaged()
    if not count:
        return np.empty((0, width), kind)
    return np.ndarray((count, width), kind, data, begin, (step, kind.itemsize))


def lines_of(handle: BinaryIO) -> Iterator[bytes]:
    while line := handle.readline(_LONGEST_LINE + 1):
        if len(line) > _LONGEST_LINE:
            raise _damaged()
        yield line


def _marks_in(comment: bytes) -> dict[str, str]:
    return {key.decode(): value.decode("latin-1") for key, value in _MARK.findall(comment)}


def _rows_of_three(values: array[Any], kind: type[Any]) -> npt.NDArray[Any]:
    return np.frombuffer(values, kind).reshape(-1, 3)


def _cut(polygon: Sequence[int]) -> Iterable[int]:
    """The corners of the triangles around the first corner of a polygon, one after the other."""
    if len(polygon) == 3:
        return polygon
    return (n for k in range(1, len(polygon) - 1) for n in (polygon[0], polygon[k], polygon[k + 1]))


# -------------------------------------------------------------------------------------- STL

STL_TRIANGLE = np.dtype([("normal", "<f4", 3), ("corners", "<f4", (3, 3)), ("extra", "<u2")])
_CORNER = re.compile(rb"vertex(?<!\Svertex)\s+(\S{1,64})\s+(\S{1,64})\s+(\S{1,64})(?!\S)")


def corners_in(path: Path) -> Iterator[tuple[bytes, ...]]:
    """The three numbers of each corner in an STL file of text."""
    return (corner.groups() for corner in _CORNER.finditer(mapped(path)))


def _read_stl(path: Path) -> tuple[list[Part], bytes]:
    """STL has no list of points; it repeats the corners of every triangle."""
    with path.open("rb") as handle:
        head = handle.read(4096)
    if is_binary_stl(path, head):  # the number of triangles goes with the size of the file
        comment, count = head[:80], int.from_bytes(head[80:84], "little")
        _check_triangles(count)
        corners = np.fromfile(path, STL_TRIANGLE, count, offset=84)["corners"].reshape(-1, 3)
    else:
        comment, numbers = head.splitlines()[0], array("f")
        for corner in corners_in(path):
            numbers.extend(map(float, corner))
            _check_triangles(len(numbers) // 9)
        if not numbers or len(numbers) % 9:
            raise ImagingError("damaged_file", "The STL file is incomplete.")
        corners = _rows_of_three(numbers, np.float32)
    places, index = join(corners.astype(np.float32))
    return [Part("", places.astype(np.float64), index.reshape(-1, 3), _marks_in(comment))], comment


# -------------------------------------------------------------------------------------- OBJ


def _read_obj(path: Path) -> tuple[list[Part], bytes]:
    points, corners = array("d"), array("q")
    parts: list[tuple[str, dict[str, str], int]] = [("", {}, 0)]  # name, marks, where its corners begin
    space: re.Match[bytes] | None = None
    said: dict[str, str] = {}  # marks in the comments since the last triangle: they are about the next ones
    with path.open("rb") as handle:
        for line in lines_of(handle):
            numbers, _, comment = line.partition(b"#")  # a comment can follow the numbers of a line
            word, *rest = numbers.split() or [b""]
            if word == b"v":
                points.extend((float(rest[0]), float(rest[1]), float(rest[2])))
                _check_points(len(points) // 3)
            elif word == b"f":
                known = len(points) // 3  # negative numbers count back from the latest point
                polygon = [int(corner.split(b"/", 1)[0]) for corner in rest]
                if 0 in polygon:  # the first point has the number 1
                    raise _damaged()
                corners.extend(_cut([n - 1 if n > 0 else known + n for n in polygon]))
                _check_triangles(len(corners) // 3)
                if said:
                    parts[-1][1].update(said)
                    said = {}
            elif word in (b"o", b"g"):
                name = b" ".join(line.split()[1:]).decode("utf-8", "replace")[:_LONGEST_NAME]
                if parts[-1][2] == len(corners):  # no triangle belongs to the name before
                    above = parts.pop()[0]
                    if name.lower() in ("", "default"):  # the group of an object that has a name
                        name = above or name
                parts.append((name, {}, len(corners)))
                _check_surfaces(len(parts))
            if b"=" in comment:
                space = space or SPACE.search(comment)
                said |= _marks_in(comment)
    vertices, faces = _rows_of_three(points, np.float64), _rows_of_three(corners, np.int64)
    begins = [begin // 3 for _, _, begin in parts]
    found = [
        Part(name, vertices, faces[begin:end], marks)
        for (name, marks, _), begin, end in zip(parts, begins, [*begins[1:], len(faces)], strict=True)
        if begin < end
    ]
    return found, space.group() if space else b""


# -------------------------------------------------------------------------------------- PLY

_PLY_TYPES = {
    **{"char": "i1", "int8": "i1", "uchar": "u1", "uint8": "u1"},
    **{"short": "i2", "int16": "i2", "ushort": "u2", "uint16": "u2"},
    **{"int": "i4", "int32": "i4", "uint": "u4", "uint32": "u4", "int64": "i8", "uint64": "u8"},
    **{"float": "f4", "float32": "f4", "double": "f8", "float64": "f8"},
}


@dataclass(slots=True)
class _Table:
    """A PLY file consists of tables. Some columns hold lists, such as the corners of a polygon."""

    count: int  # rows that the file announces
    # Name and type of each column, and for lists the type of the number in front: how long the list is
    columns: list[tuple[str, np.dtype[Any], np.dtype[Any] | None]]

    @property
    def lists(self) -> list[str]:
        return [name for name, _, length in self.columns if length is not None]


def _read_ply(path: Path) -> tuple[list[Part], bytes]:
    with path.open("rb") as handle:
        is_text, tables, comment = _ply_header(handle)
        if "vertex" not in tables or tables["vertex"].lists:
            raise _damaged()
        if "face" not in tables or not tables["face"].count:
            raise ImagingError("not_a_surface", "The file holds points without a surface.")
        corners = next(
            name
            for name in ("vertex_indices", "vertex_index", *tables["face"].lists)
            if name in tables["face"].lists
        )
        if any(name == corners and kind.kind == "f" for name, kind, _ in tables["face"].columns):
            raise _damaged()  # fractions as the numbers of points
        _check_triangles(tables["face"].count)
        _check_points(sum(table.count for title, table in tables.items() if title != "face"))
        read = _ply_text if is_text else _ply_binary
        vertices, faces = read(handle, tables, corners)
    return [Part("", vertices, faces, _marks_in(comment))], comment


def _ply_header(handle: BinaryIO) -> tuple[bool, dict[str, _Table], bytes]:
    """Whether the numbers are text, the tables in their order, and all else, which can only be comments."""
    order, tables, comments = "", dict[str, _Table](), list[bytes]()
    for line in lines_of(handle):
        words = line.decode("latin-1").split()
        match words:
            case ["end_header"] if order:
                return order == "=", tables, b"".join(comments)
            case ["format", form, *_]:
                order = {"ascii": "=", "binary_little_endian": "<", "binary_big_endian": ">"}[form]
            case ["element", name, count] if name not in tables and int(count) >= 0:
                tables[name] = table = _Table(int(count), [])
            case ["property", "list", length, kind, name] if tables:
                types = np.dtype(order + _PLY_TYPES[kind]), np.dtype(order + _PLY_TYPES[length])
                table.columns.append((name, *types))
            case ["property", kind, name] if tables:
                table.columns.append((name, np.dtype(order + _PLY_TYPES[kind]), None))
            case ["end_header" | "format" | "element" | "property", *_]:
                break
            case _:
                comments.append(line)
        if handle.tell() > _LONGEST_LINE:
            break
    raise _damaged()


def _ply_text(handle: BinaryIO, tables: dict[str, _Table], wanted: str) -> tuple[Points, Triangles]:
    points, corners = array("d"), array("q")
    rows = (line.split() for line in lines_of(handle) if not line.isspace())
    for title, table in tables.items():
        names = [name for name, _, _ in table.columns]
        x, y, z = map(names.index, "xyz") if title == "vertex" else (0, 0, 0)
        lists = table.lists
        for _ in range(table.count):
            if (row := next(rows, None)) is None:
                raise ImagingError("damaged_file", "The PLY file is incomplete.")
            width = len(names)  # how many words the row must have
            if lists:
                width = 0
                for name, _, listed in table.columns:
                    length = int(row[width]) if listed else 0
                    if title == "face" and name == wanted:
                        corners.extend(_cut([int(row[width + 1 + n]) for n in range(length)]))
                        _check_triangles(len(corners) // 3)
                    width += 1 + length
            if width != len(row):
                raise _damaged()
            if title == "vertex":
                points.extend((float(row[x]), float(row[y]), float(row[z])))
    if next(rows, None) is not None:  # there is more than the header says, so some of it was left out
        raise _damaged()
    return _rows_of_three(points, np.float64), _rows_of_three(corners, np.int64)


def _ply_binary(handle: BinaryIO, tables: dict[str, _Table], wanted: str) -> tuple[Points, Triangles]:
    place = handle.tell()
    data = mapped(Path(handle.name))
    vertices, faces = np.zeros((0, 3)), np.zeros((0, 3), dtype=np.int64)
    for title, table in tables.items():
        rows = _ply_rows(data, place, table)
        if rows is None:
            corners, place = _ply_walk(data, place, table, wanted if title == "face" else "")
            if title == "face":
                faces = _rows_of_three(corners, np.int64)
            continue
        place += rows.nbytes
        if title == "vertex":
            vertices = np.stack([rows[axis] for axis in "xyz"], axis=1).astype(np.float64)
        elif title == "face":
            polygons = rows[wanted]
            _check_triangles(len(polygons) * max(polygons.shape[1] - 2, 0))
            first = np.broadcast_to(polygons[:, :1], polygons[:, 1:-1].shape)
            faces = np.stack([first, polygons[:, 1:-1], polygons[:, 2:]], axis=2).reshape(-1, 3)
    if place != len(data):
        raise _damaged()
    return vertices, faces.astype(np.int64)


def _ply_rows(data: mmap.mmap, place: int, table: _Table) -> npt.NDArray[Any] | None:
    """The rows of a table, if all lists in it are as long as in the first row: 3 for triangles."""
    row: list[Any] = []
    end = place
    for name, kind, length in table.columns:
        size = 1
        if length is None:
            row.append((name, kind))
        else:
            size = _length(data, end, length) if table.count else 0
            row += [(f"{name} length", length), (name, kind, (size,))]
            end += length.itemsize
        end += size * kind.itemsize
    if table.lists and place + (end - place) * table.count > len(data):
        return None  # other lists may be shorter
    rows = np.ndarray(table.count, np.dtype(row), data, place)  # refused if the file is too short for them
    lengths = [rows[f"{name} length"] for name in table.lists]
    return rows if all((length == length[:1]).all() for length in lengths) else None


def _length(data: mmap.mmap, place: int, kind: np.dtype[Any]) -> int:
    """The number at the beginning of a list, which says how long it is."""
    length = int(np.ndarray((), kind, data, place))
    if length < 0:  # would stand for all that follows
        raise _damaged()
    return length


def _ply_walk(data: mmap.mmap, place: int, table: _Table, wanted: str) -> tuple[array[int], int]:
    """The triangles of a table with lists of different lengths, row by row, and where the table ends."""
    corners = array("q")
    for _ in range(table.count):
        for name, kind, length in table.columns:
            size = 1
            if length is not None:
                size = _length(data, place, length)
                place += length.itemsize
                polygon = np.ndarray(size, kind, data, place)
                if name == wanted:
                    _check_triangles(size)
                    corners.extend(_cut(polygon.tolist()))
                    _check_triangles(len(corners) // 3)
            place += size * kind.itemsize
    return corners, place


# ------------------------------------------------------------------------------------- glTF

_GLTF_TYPES = {5120: "<i1", 5121: "<u1", 5122: "<i2", 5123: "<u2", 5125: "<u4", 5126: "<f4"}
_TRIANGLES, _STRIP, _FAN = 4, 5, 6  # how the corners of a shape follow each other


class _Gltf:
    """The shapes of a glTF model, each where the scene shows it.

    The model is described in JSON. Its numbers lie in buffers: in other files, in the second part of a
    GLB file, or as text in the JSON.
    """

    def __init__(self, path: Path, kind: Kind, find: Finder) -> None:
        data = mapped(path)
        self._binary = memoryview(b"")
        begin, length = 0, len(data)
        if kind == "glb":
            _, version, _, length, chunk = struct.unpack_from("<4sIII4s", data)
            begin, end = 20, 20 + length
            if version != 2 or chunk != b"JSON" or end > len(data):
                raise _damaged()
            if len(data) >= end + 8:
                size, chunk = struct.unpack_from("<I4s", data, end)
                if chunk == b"BIN\0":
                    self._binary = memoryview(data)[end + 8 : end + 8 + size]
        self._model = self._description(data, begin, length)
        if any("compression" in name for name in self._model.get("extensionsRequired", [])):
            text = "The model is compressed in a way that cannot be read here. Export it without compression."
            raise ImagingError("unsupported_encoding", text)
        names = {entry["uri"] for entry in self._model.get("buffers", []) if "uri" in entry}
        files = [name for name in names if not name.startswith("data:")]
        if any(len(name) > _LONGEST_NAME for name in files):
            raise _damaged()
        self._files = {name: find(name) for name in files}  # all belong to the model, even if not needed
        self._buffers: dict[int, memoryview] = {}
        self._count = 0  # triangles so far

    @staticmethod
    def _description(data: mmap.mmap, begin: int, length: int) -> dict[str, Any]:
        if length > _LONGEST_JSON:
            raise ImagingError("too_large", "The file is too long to be read as text. Export it as GLB.")
        text = data[begin : begin + length]
        _check_pieces(sum(text.count(mark) for mark in (b",", b"[", b"{")))
        model: dict[str, Any] = json.loads(text)
        return model

    def _entry(self, table: str, number: int) -> dict[str, Any]:
        if number < 0:  # would count from the end
            raise _damaged()
        entry: dict[str, Any] = self._model[table][number]
        return entry

    def parts(self) -> list[Part]:
        found = []
        seen = shown = 0
        for node, place in self._nodes():
            mesh = self._entry("meshes", node["mesh"])
            seen += len(mesh["primitives"])
            _check_pieces(seen)
            for number, shape in enumerate(mesh["primitives"]):
                if shape.get("mode", _TRIANGLES) < _TRIANGLES:  # points and lines are no surface
                    continue
                shown += 1
                _check_surfaces(shown)
                faces = self._faces(shape)
                if not faces.size:
                    continue
                vertices, faces = self._points(shape["attributes"]["POSITION"], faces)
                if np.linalg.det(place[:3, :3]) < 0:  # a mirror image would show its inside
                    faces = faces[:, ::-1]
                name = _text(mesh.get("name")) or _text(node.get("name"))
                part = Part(name, apply_affine(place, vertices), faces, _marks(node.get("extras")))
                found.append((node["mesh"], number, part))
        return [part for _, _, part in sorted(found, key=lambda item: item[:2])]  # as in the file

    def _nodes(self) -> Iterator[tuple[dict[str, Any], npt.NDArray[np.float64]]]:
        """The nodes of the scene that show a mesh, and where they do."""
        scene = self._entry("scenes", self._model.get("scene", 0)) if self._model.get("scenes") else {}
        waiting = [(number, np.eye(4)) for number in reversed(scene.get("nodes", []))]
        seen = set()
        while waiting:
            number, place = waiting.pop()
            if number in seen:  # a node is in one place only. Going around in a circle would not end
                continue
            seen.add(number)
            node = self._entry("nodes", number)
            place = place @ _transform(node)
            waiting += [(child, place) for child in reversed(node.get("children", []))]
            if "mesh" in node:
                yield node, place

    def _faces(self, shape: dict[str, Any]) -> Triangles:
        mode = shape.get("mode", _TRIANGLES)
        if mode not in (_TRIANGLES, _STRIP, _FAN):
            raise _damaged()
        listed = "indices" in shape
        rows = self._rows(shape["indices"], 1) if listed else self._rows(shape["attributes"]["POSITION"], 3)
        self._count += len(rows) // 3 if mode == _TRIANGLES else max(len(rows) - 2, 0)
        _check_triangles(self._count)
        # Fractions as the numbers of points are refused
        corners = rows[:, 0].astype(np.int64, casting="safe") if listed else np.arange(len(rows))
        if mode == _TRIANGLES:
            return corners.reshape(-1, 3)
        first, second, third = corners[:-2], corners[1:-1], corners[2:]
        if mode == _FAN:
            first = np.broadcast_to(corners[:1], third.shape)
        else:  # every other triangle of a strip has its corners in the opposite order
            turned = np.arange(len(third)) % 2 == 1
            second, third = np.where(turned, third, second), np.where(turned, second, third)
        return np.stack([first, second, third], axis=1)

    def _points(self, number: int, faces: Triangles) -> tuple[Points, Triangles]:
        """The points that triangles use, and the triangles in terms of these."""
        rows, faces = own_points(self._rows(number, 3), faces)
        points = rows.astype(np.float64)
        if rows.dtype.kind != "f" and self._entry("accessors", number).get("normalized"):
            points = np.maximum(points / np.iinfo(rows.dtype).max, -1.0)  # integers that stand for -1 to 1
        return points, faces

    def _rows(self, number: int, width: int) -> npt.NDArray[Any]:
        """A table of the model where it lies in its buffer. One that is longer than that is refused."""
        table = self._entry("accessors", number)
        if table["type"] != {1: "SCALAR", 3: "VEC3"}[width] or "bufferView" not in table or "sparse" in table:
            raise _damaged()
        view = self._entry("bufferViews", table["bufferView"])
        begin, length = view.get("byteOffset", 0), view["byteLength"]
        if min(begin, length) < 0:  # would count from the end
            raise _damaged()
        data = self._buffer(view["buffer"])[begin : begin + length]
        kind = np.dtype(_GLTF_TYPES[table["componentType"]])
        step = view.get("byteStride") or width * kind.itemsize
        return rows_of(data, kind, width, table["count"], table.get("byteOffset", 0), step)

    def _buffer(self, number: int) -> memoryview:
        if number not in self._buffers:
            name = self._entry("buffers", number).get("uri")
            if name is None:
                self._buffers[number] = self._binary
            elif name in self._files:
                self._buffers[number] = memoryview(mapped(self._files[name]))
            else:
                self._buffers[number] = memoryview(base64.b64decode(name.partition("base64,")[2]))
        return self._buffers[number]


def _transform(node: dict[str, Any]) -> npt.NDArray[np.float64]:
    if "matrix" in node:
        return np.array(node["matrix"], dtype=np.float64).reshape(4, 4).T  # it is given column by column
    place = np.eye(4)
    if any(turn := node.get("rotation", ())):  # some programs write four zeros for none
        place[:3, :3] = Rotation.from_quat(turn).as_matrix()
    place[:3, :3] *= np.array(node.get("scale", (1, 1, 1)), dtype=np.float64)
    place[:3, 3] = node.get("translation", (0, 0, 0))
    return place


def _text(value: Any) -> str:
    """A name from JSON, which can be of any length and hold halves of characters."""
    return value[:_LONGEST_NAME].encode("utf-8", "replace").decode() if isinstance(value, str) else ""


def _marks(extras: Any) -> dict[str, str]:
    """What NeurOptra says about a model that it exports. In other formats the same stands in a comment."""
    if not isinstance(extras, dict):
        return {}
    return {key.upper(): text for key in ("kind", "source") if (text := _text(extras.get(key)))}
