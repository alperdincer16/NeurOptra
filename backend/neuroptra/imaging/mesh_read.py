"""Reading STL, OBJ, PLY and glTF surfaces into RAS millimeters.

Surface files rarely say in which coordinate system they are. 3D Slicer and most medical
software write LPS and mark it with ``SPACE=LPS`` in a header or comment; the marker is used if
present, otherwise LPS is assumed, as 3D Slicer does, and the assumption is reported.
"""

from __future__ import annotations

import io
import re
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Literal
from urllib.parse import unquote

import numpy as np
import numpy.typing as npt

from neuroptra.imaging.archive import InputFile
from neuroptra.imaging.geometry import GLTF_TO_RAS, apply_affine, world_bounds
from neuroptra.imaging.masks import display_name, stem_of
from neuroptra.imaging.partners import Partners
from neuroptra.imaging.types import (
    DataWarning,
    GridReference,
    ImagingError,
    ImportedMesh,
    IngestOptions,
    MeshGeometry,
)
from neuroptra.meshing.topology import as_geometry, compact, measure
from neuroptra.segmentation.catalogue import structure_from_name

Kind = Literal["stl", "obj", "ply", "gltf", "glb"]
MOST_TRIANGLES = 8_000_000

_SPACE = re.compile(rb"SPACE\s*=\s*(RAS|LPS)", re.IGNORECASE)


@dataclass(slots=True)
class _Part:
    name: str
    vertices: npt.NDArray[np.float64]
    faces: npt.NDArray[np.int64]


def _join(points: npt.NDArray[np.float32]) -> tuple[npt.NDArray[np.float32], npt.NDArray[np.int64]]:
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


def _weld(corners: npt.NDArray[np.float32]) -> tuple[npt.NDArray[np.float64], npt.NDArray[np.int64]]:
    """Vertices and triangles from a list that repeats the corners of every triangle."""
    places, index = _join(corners)
    return places.astype(np.float64), index.reshape(-1, 3)


def _read_stl(path: Path) -> tuple[list[_Part], bytes]:
    raw = path.read_bytes()
    count = int.from_bytes(raw[80:84], "little")
    if (
        len(raw) >= 84 + 50 * count
        and count > 0
        and not (raw[:5].lower() == b"solid" and b"facet" in raw[:1000])
    ):
        record = np.dtype([("normal", "<f4", 3), ("corners", "<f4", (3, 3)), ("extra", "<u2")])
        triangles = np.frombuffer(raw, dtype=record, count=count, offset=84)
        return [_Part("", *_weld(triangles["corners"].reshape(-1, 3).astype(np.float32)))], raw[:80]
    numbers = re.findall(rb"vertex\s+(\S+)\s+(\S+)\s+(\S+)", raw)
    if not numbers or len(numbers) % 3:
        raise ImagingError("damaged_file", "The STL file is incomplete.")
    corners = np.array(numbers, dtype="S32").astype(np.float32)
    return [_Part("", *_weld(corners))], raw.splitlines()[0]


def _read_obj(path: Path) -> tuple[list[_Part], bytes]:
    vertices: list[tuple[float, float, float]] = []
    parts: list[tuple[str, list[tuple[int, int, int]]]] = [("", [])]
    comments = []
    with path.open("rb") as handle:
        for line in handle:
            if line.startswith(b"v "):
                fields = line.split()
                vertices.append((float(fields[1]), float(fields[2]), float(fields[3])))
            elif line.startswith(b"f "):
                corners = [int(corner.split(b"/", 1)[0]) for corner in line.split()[1:]]
                index = [corner - 1 if corner > 0 else len(vertices) + corner for corner in corners]
                parts[-1][1].extend((index[0], index[n], index[n + 1]) for n in range(1, len(index) - 1))
            elif line.startswith((b"o ", b"g ")):
                name = line[2:].strip().decode("utf-8", "replace")
                if parts[-1][1]:
                    parts.append((name, []))
                else:
                    parts[-1] = (name, parts[-1][1])
            elif line.startswith(b"#"):
                comments.append(line)
    points = np.array(vertices, dtype=np.float64).reshape(-1, 3)
    found = [_Part(name, points, np.array(faces, dtype=np.int64)) for name, faces in parts if faces]
    return found, b"".join(comments[:50])


def _read_ply(path: Path) -> tuple[list[_Part], bytes]:
    import trimesh

    raw = path.read_bytes()
    header = raw[: raw.find(b"end_header") + 1]
    loaded = trimesh.load(io.BytesIO(raw), file_type="ply", process=False)
    if not isinstance(loaded, trimesh.Trimesh):
        raise ImagingError("not_a_surface", "The file holds points without a surface.")
    comments = b"\n".join(line for line in header.splitlines() if line.startswith(b"comment"))
    return [_Part("", np.asarray(loaded.vertices, float), np.asarray(loaded.faces, np.int64))], comments


class _UploadedFiles:
    """Gives the glTF reader the files of the upload that the model names, and nothing else."""

    def __init__(self, item: InputFile, partners: Partners) -> None:
        self._item, self._partners = item, partners
        self.used: set[Path] = set()

    def get(self, name: str) -> bytes:
        if name == "model.gltf":  # asked for in place of a model that the reader does not understand
            raise ImagingError("damaged_file", "The surface file is damaged or uses an unusual variant.")
        path = self._partners.named(self._item, unquote(name)).path
        self.used.add(path)
        return path.read_bytes()

    __getitem__ = get

    def namespaced(self, namespace: str) -> _UploadedFiles:
        return self


def _read_gltf(item: InputFile, kind: Kind, resolver: _UploadedFiles) -> list[_Part]:
    import trimesh

    with item.path.open("rb") as handle:
        # Only the shape is imported, so a missing picture for its surface does no harm
        scene = trimesh.load(
            handle, file_type=kind, resolver=resolver, process=False, force="scene", skip_materials=True
        )
    parts = []
    order = {name: number for number, name in enumerate(scene.geometry)}  # as in the file
    for node in sorted(scene.graph.nodes_geometry, key=lambda node: (order[scene.graph[node][1]], str(node))):
        transform, name = scene.graph[node]
        geometry = scene.geometry[name]
        if not isinstance(geometry, trimesh.Trimesh):
            continue
        faces = np.asarray(geometry.faces, dtype=np.int64)
        if np.linalg.det(transform[:3, :3]) < 0:
            faces = faces[:, ::-1]
        parts.append(_Part(str(name), apply_affine(transform, geometry.vertices), faces))
    return parts


def _to_ras(
    parts: list[_Part], kind: Kind, comment: bytes, options: IngestOptions
) -> tuple[npt.NDArray[np.float64], list[DataWarning]]:
    """The matrix from file coordinates to RAS mm and what had to be assumed."""
    warnings: list[DataWarning] = []
    if kind in ("gltf", "glb"):
        extent = max(float(np.ptp(part.vertices, axis=0).max()) for part in parts)
        if extent <= 3.0:
            text = (
                "The model was read as the format prescribes: in meters, with the head up and the face to +Z."
            )
            warnings.append(DataWarning("gltf_orientation", "info", text))
            return GLTF_TO_RAS, warnings
        warnings.append(
            DataWarning(
                "gltf_unit",
                "warning",
                "The model would be several meters large in the unit of its format, so its numbers were "
                "taken as millimeters. Check size and position against the images.",
            )
        )
        scale = 1.0
    else:
        scale = {"mm": 1.0, "cm": 10.0, "m": 1000.0}[options.mesh_unit]
    match = _SPACE.search(comment)
    stated = match.group(1).decode().upper() if match else None
    if options.mesh_space != "auto":
        space = options.mesh_space
        if stated and stated != space:
            warnings.append(
                DataWarning(
                    "mesh_space_conflict",
                    "warning",
                    f"The file says that its coordinates are {stated}, but {space} was chosen and used.",
                )
            )
    elif stated:
        space = stated
    else:
        space = "LPS"
        warnings.append(
            DataWarning(
                "mesh_space_assumed",
                "warning",
                "The file does not name its coordinate system. LPS was assumed, as 3D Slicer does. If the "
                "model appears turned by 180 degrees, import it again as RAS.",
            )
        )
    signs = (1.0, 1.0) if space == "RAS" else (-1.0, -1.0)
    return np.diag([signs[0] * scale, signs[1] * scale, scale, 1.0]), warnings


def _checked(part: _Part, matrix: npt.NDArray[np.float64]) -> tuple[MeshGeometry, list[DataWarning]]:
    """Converts one surface and repairs what can be repaired without guessing."""
    warnings: list[DataWarning] = []
    faces, vertices = part.faces, part.vertices
    if faces.size == 0 or faces.min() < 0 or faces.max() >= len(vertices):
        raise ImagingError("damaged_file", "The surface refers to points that do not exist.")
    if len(faces) > MOST_TRIANGLES:
        raise ImagingError("too_large", f"The surface has more than {MOST_TRIANGLES:,} triangles.")
    finite = np.isfinite(vertices).all(axis=1)[faces].all(axis=1)
    distinct = (faces[:, 0] != faces[:, 1]) & (faces[:, 1] != faces[:, 2]) & (faces[:, 2] != faces[:, 0])
    faces = faces[finite & distinct]
    if faces.size == 0:
        raise ImagingError("empty_surface", "The surface has no usable triangle.")
    world = apply_affine(matrix, np.where(np.isfinite(vertices), vertices, 0.0)).astype(np.float32)
    geometry = as_geometry(*compact(world, faces))
    metrics = measure(geometry)
    if metrics.boundary_edges:
        # Many programs repeat a point for every triangle or for every normal, which looks like a gap.
        # Surfaces without a gap keep their points: two parts of them may touch each other on purpose
        places, index = _join(geometry.vertices)
        joined = index[geometry.faces.astype(np.int64)]
        whole = (joined != np.roll(joined, 1, axis=1)).all(axis=1)
        welded = as_geometry(*compact(places, joined[whole]))
        found = measure(welded)
        if found.boundary_edges < metrics.boundary_edges:
            geometry, metrics = welded, found
    if metrics.extra.get("misoriented_edges"):
        import trimesh

        mesh = trimesh.Trimesh(geometry.vertices, geometry.faces.astype(np.int64), process=False)
        trimesh.repair.fix_winding(mesh)
        geometry = MeshGeometry(geometry.vertices, np.asarray(mesh.faces, dtype=np.uint32))
        metrics = measure(geometry)
        warnings.append(
            DataWarning("winding_repaired", "info", "Triangles that faced different ways were turned around.")
        )
    if metrics.extra.get("inside_out"):
        geometry = MeshGeometry(geometry.vertices, geometry.faces[:, ::-1].copy())
        warnings.append(DataWarning("inside_out", "info", "The surface faced inward and was turned around."))
    if metrics.boundary_edges:
        warnings.append(
            DataWarning(
                "open_surface",
                "warning",
                f"The surface is not closed ({metrics.boundary_edges} open edges). It has no volume and "
                "cannot be cut or turned into a mask.",
            )
        )
    elif not metrics.manifold:
        unclear = metrics.non_manifold_edges + metrics.extra["misoriented_edges"]
        warnings.append(
            DataWarning(
                "not_manifold",
                "warning",
                f"The surface has no gaps, but its inside is not clear at {unclear} edges, for example where "
                "two parts touch. It has no volume and cannot be turned into a mask until it is repaired.",
            )
        )
    size = float(np.ptp(geometry.vertices, axis=0).max())
    if size > 1200 or size < 1:
        warnings.append(
            DataWarning(
                "implausible_size",
                "warning",
                f"The model measures {size:.4g} mm. Check the unit chosen for the import.",
            )
        )
    return geometry, warnings


def _outside(geometry: MeshGeometry, references: list[GridReference]) -> bool:
    """Whether a surface lies completely beside every known series."""
    low, high = geometry.vertices.min(axis=0), geometry.vertices.max(axis=0)
    for reference in references:
        first, last = world_bounds(reference.dims, reference.affine)
        if (low <= last).all() and (high >= first).all():
            return False
    return bool(references)


def read_meshes(
    item: InputFile,
    kind: Kind,
    partners: Partners,
    options: IngestOptions,
    references: list[GridReference],
) -> tuple[list[ImportedMesh], set[Path]]:
    """All surfaces of a file, and the other files it needed."""
    resolver = _UploadedFiles(item, partners)
    comment = b""
    try:
        if kind == "stl":
            parts, comment = _read_stl(item.path)
        elif kind == "obj":
            parts, comment = _read_obj(item.path)
        elif kind == "ply":
            parts, comment = _read_ply(item.path)
        else:
            parts = _read_gltf(item, kind, resolver)
    except ImagingError:
        raise
    except Exception as problem:  # malformed text or binary data
        raise ImagingError(
            "damaged_file", "The surface file is damaged or uses an unusual variant."
        ) from problem
    if not parts:
        raise ImagingError("empty_surface", "The file holds no surface.")
    matrix, assumed = _to_ras(parts, kind, comment, options)
    stem = stem_of(item.name)
    found = []
    for number, part in enumerate(parts, start=1):
        geometry, warnings = _checked(part, matrix)
        if _outside(geometry, references):
            warnings.append(
                DataWarning(
                    "mesh_outside_images",
                    "warning",
                    "The model lies outside the images of this case. Its coordinate system, unit or patient "
                    "may be wrong.",
                )
            )
        text = part.name if len(parts) > 1 and part.name else stem
        name = display_name(text, structure_from_name(text), options.deidentify, "Imported model")
        if len(parts) > 1 and any(mesh.name == name for mesh in found):
            name = f"{name} {number}"
        found.append(ImportedMesh(name, geometry, item.path, [*assumed, *warnings]))
    return found, resolver.used


def scrub_mesh(path: Path, kind: Kind, meshes: list[ImportedMesh], target: Path) -> None:
    """Writes a copy without names and comments. The numbers stay as they are, except in glTF
    files, which are written anew from the imported geometry."""
    raw = path.read_bytes()
    match = _SPACE.search(raw[:4096])
    space: Any = match.group(0) if match else b""
    if kind == "stl" and not (raw[:5].lower() == b"solid" and b"facet" in raw[:1000]):
        target.write_bytes(space.ljust(80, b"\0") + raw[80:])
    elif kind == "stl":
        text = re.sub(rb"(?mi)^\s*(end)?solid.*$", lambda m: (m.group(1) or b"") + b"solid " + space, raw)
        target.write_bytes(text)
    elif kind == "obj":
        lines = [b"# " + space + b"\n"] if space else []
        objects = 0
        for line in raw.splitlines(keepends=True):
            if line.startswith((b"o ", b"g ")):  # keep the objects apart, but not their names
                objects += 1
                lines.append(line[:2] + f"model_{objects}\n".encode())
            elif not line.startswith((b"#", b"mtllib", b"usemtl")):
                lines.append(line)
        target.write_bytes(b"".join(lines))
    elif kind == "ply":
        end = raw.index(b"end_header")
        lines = [line for line in raw[:end].splitlines() if not line.startswith((b"comment", b"obj_info"))]
        if space:
            lines.insert(2, b"comment " + space)
        target.write_bytes(b"\n".join(lines) + b"\n" + raw[end:])
    else:
        from neuroptra.meshing.exporters import export_mesh

        items = [(mesh.name, mesh.geometry, "#c8c8c8") for mesh in meshes]
        target.write_bytes(export_mesh(items, "glb", "RAS")[0][1])
