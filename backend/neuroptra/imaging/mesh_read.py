"""Reading STL, OBJ, PLY and glTF surfaces into RAS millimeters.

Surface files rarely say in which coordinate system they are. 3D Slicer and most medical
software write LPS and mark it with ``SPACE=LPS`` in a header or comment; the marker is used if
present, otherwise LPS is assumed, as 3D Slicer does, and the assumption is reported.
"""

from __future__ import annotations

import re
from pathlib import Path
from typing import BinaryIO
from urllib.parse import unquote

import numpy as np
import numpy.typing as npt

from neuroptra.imaging.archive import InputFile
from neuroptra.imaging.geometry import GLTF_TO_RAS, apply_affine, world_bounds
from neuroptra.imaging.masks import display_name, stem_of
from neuroptra.imaging.mesh_facing import Effort, against_neighbors, inside_out
from neuroptra.imaging.mesh_files import (
    SPACE,
    STL_TRIANGLE,
    Kind,
    Part,
    corners_in,
    join,
    lines_of,
    mapped,
    own_points,
    read_parts,
)
from neuroptra.imaging.partners import Partners
from neuroptra.imaging.sniff import is_binary_stl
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

FARTHEST = 1e6  # mm. Beyond this, single precision places a point no better than to 0.06 mm
_BLOCK = 100_000  # triangles that are copied at once
# What sets a surface apart from a plain reconstruction of the anatomy. Said with "partly" of a file that
# holds several in one (services/exports.py)
_STATE = re.compile(r"\b(?<!not )(partly )?(estimated|edited|simulated)\b")


def _to_ras(
    parts: list[Part], kind: Kind, comment: bytes, options: IngestOptions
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
    match = SPACE.search(comment)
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


def _distinct(faces: npt.NDArray[np.int64]) -> npt.NDArray[np.int64]:
    """The triangles with three different corners. A surface without any is refused."""
    found = faces[(faces != np.roll(faces, 1, axis=1)).all(axis=1)]
    if not found.size:
        raise ImagingError("empty_surface", "The surface has no usable triangle.")
    return found


def _turned(geometry: MeshGeometry, chosen: npt.NDArray[np.bool_]) -> MeshGeometry:
    faces = geometry.faces.copy()
    faces[chosen] = faces[chosen, ::-1]
    return MeshGeometry(geometry.vertices, faces)


def _checked(
    part: Part, matrix: npt.NDArray[np.float64], effort: Effort
) -> tuple[MeshGeometry, list[DataWarning]]:
    """Converts one surface and repairs what can be repaired without guessing."""
    warnings: list[DataWarning] = []
    vertices, faces = own_points(part.vertices, _distinct(part.faces))
    with np.errstate(over="ignore", invalid="ignore"):
        world = apply_affine(matrix, vertices)
    if not (np.abs(world) <= FARTHEST).all():  # what is not a number is not within this either
        raise ImagingError(
            "damaged_file",
            "The surface has points without a usable position, or more than a kilometer away. Check the file "
            "and the unit chosen for the import.",
        )
    geometry = as_geometry(world, faces)
    metrics = measure(geometry)
    if metrics.boundary_edges:
        # Many programs repeat a point for every triangle or for every normal, which looks like a gap.
        # Surfaces without a gap keep their points: two parts of them may touch each other on purpose
        places, index = join(geometry.vertices)
        welded = as_geometry(*compact(places, _distinct(index[geometry.faces.astype(np.int64)])))
        found = measure(welded)
        if found.boundary_edges < metrics.boundary_edges:
            geometry, metrics = welded, found
    if metrics.extra["misoriented_edges"]:
        chosen = against_neighbors(len(geometry.vertices), geometry.faces.astype(np.int64))
        if chosen.any():
            geometry = _turned(geometry, chosen)
            metrics = measure(geometry)
            text = "Triangles that faced different ways were turned around."
            warnings.append(DataWarning("winding_repaired", "info", text))
    judged = inside_out(geometry.vertices, geometry.faces.astype(np.int64), effort)
    if judged is None:
        text = (
            "Some closed parts of the surface face inward. There are too many to find out which are "
            "cavities, so its volume may be wrong."
        )
        warnings.append(DataWarning("facing_unknown", "warning", text))
        judged = np.full(len(geometry.faces), metrics.extra.get("inside_out", False)), 1
    chosen, parts = judged
    if chosen.any():
        geometry = _turned(geometry, chosen)
        text = f"{parts:,} closed parts of the surface faced inward and were turned around."
        if chosen.all():
            text = "The surface faced inward and was turned around."
        elif parts == 1:
            text = "One closed part of the surface faced inward and was turned around."
        warnings.append(DataWarning("inside_out", "info", text))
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


def _state_in(name: str) -> dict[str, str]:
    """The words of ``_STATE`` in a name, each as it is said there."""
    plain = re.sub(r"[^a-z]+", " ", name.lower())
    return {word: f"{some}{word}" for some, word in _STATE.findall(plain)}


def _state_of(marks: dict[str, str], name: str) -> dict[str, str]:
    """The same from the marks in the header of a file that NeurOptra has written, and from its name.

    The header of an STL file is short. With several kinds of surfaces it does not say how they were made,
    and only the name tells that some are estimated.
    """
    found = _state_in(name)
    for key, word in (("SOURCE", "estimated"), ("KIND", "edited"), ("KIND", "simulated")):
        named = [part.strip() for part in marks.get(key, "").split("+")]  # "estimated+" is one of several
        if word in named:
            found[word] = word if len(named) == 1 else f"partly {word}"
    return found


def read_meshes(
    item: InputFile,
    kind: Kind,
    partners: Partners,
    options: IngestOptions,
    references: list[GridReference],
) -> tuple[list[ImportedMesh], set[Path]]:
    """All surfaces of a file, and the other files it needed."""
    used: set[Path] = set()

    def find(name: str) -> Path:
        path = partners.named(item, unquote(name)).path
        used.add(path)
        return path

    try:
        parts, comment = read_parts(item.path, kind, find)
    except ImagingError:
        raise
    except MemoryError as problem:
        raise ImagingError("too_large", "The surface file is too large to be opened here.") from problem
    except Exception as problem:  # malformed text or binary data
        raise ImagingError(
            "damaged_file", "The surface file is damaged or uses an unusual variant."
        ) from problem
    if not parts:
        raise ImagingError("empty_surface", "The file holds no surface.")
    matrix, assumed = _to_ras(parts, kind, comment, options)
    stem, effort = stem_of(item.name), Effort(sum(len(part.faces) for part in parts))
    found: list[ImportedMesh] = []
    for number, part in enumerate(parts, start=1):
        geometry, warnings = _checked(part, matrix, effort)
        if _outside(geometry, references):
            warnings.append(
                DataWarning(
                    "mesh_outside_images",
                    "warning",
                    "The model lies outside the images of this case. Its coordinate system, unit or patient "
                    "may be wrong.",
                )
            )
        # A file with one surface is mostly called like it, and the name in it often says nothing: "mesh_0"
        named = len(parts) > 1 or structure_from_name(stem) == "custom" != structure_from_name(part.name)
        text = part.name if named and part.name else stem
        sources = [word.strip() for word in part.marks.get("SOURCE", "").split("+")]
        several = "+" in part.marks.get("KIND", "") or len(sources) > 1
        if "unknown" in sources or (several and sources == [""] and "partly" not in text.lower()):
            warnings.append(
                DataWarning(
                    "sources_unknown",
                    "warning",
                    "The file joins several surfaces and does not say how all of them were made. Some may be "
                    "estimated."
                    if several
                    else "It is not known how this surface was made. It may be estimated.",
                )
            )
        structure = structure_from_name(text)
        name = display_name(text, structure, options.deidentify, "Imported model")
        # A name without its free text would no longer say that a surface is not the anatomy in the images
        said, state = _state_in(name), _state_of(part.marks, text)
        name += "".join(f", {state[word]}" for word in state if word not in said)
        if len(parts) > 1 and any(mesh.name == name for mesh in found):
            name = f"{name} {number}"
        found.append(ImportedMesh(name, geometry, item.path, [*assumed, *warnings], structure))
    return found, used


def _space(text: bytes) -> bytes:
    """The coordinate system that a comment names. Nothing else of the comment is passed on."""
    match = SPACE.search(text)
    return b"SPACE=" + match.group(1).upper() if match else b""


def scrub_mesh(path: Path, kind: Kind, meshes: list[ImportedMesh], target: Path) -> None:
    """Writes a copy of an imported file that holds only what was read of it: the points and triangles, which
    surface they belong to, and the coordinate system. Words can stand anywhere else, even in a list of
    numbers. PLY and glTF files are written anew from the imported geometry."""
    if kind in ("ply", "gltf", "glb"):
        from neuroptra.meshing.exporters import export_mesh

        items = [(mesh.name, mesh.geometry, "#c8c8c8") for mesh in meshes]
        target.write_bytes(export_mesh(items, "ply" if kind == "ply" else "glb", "RAS")[0][1])
        return
    with path.open("rb") as source, target.open("wb") as copy:
        if kind == "stl":
            _scrub_stl(path, source.read(4096), copy)
        else:
            _scrub_obj(source, copy)


def _scrub_stl(path: Path, head: bytes, copy: BinaryIO) -> None:
    if is_binary_stl(path, head):
        copy.write(_space(head[:80]).ljust(80, b"\0") + head[80:84])
        data = np.frombuffer(mapped(path), STL_TRIANGLE, int.from_bytes(head[80:84], "little"), 84)
        for begin in range(0, len(data), _BLOCK):
            triangles = np.zeros_like(data[begin : begin + _BLOCK])  # without normals and other values
            triangles["corners"] = data["corners"][begin : begin + _BLOCK]
            copy.write(triangles.tobytes())
        return
    copy.write(b"solid " + _space(head.splitlines()[0]) + b"\n")
    for number, corner in enumerate(corners_in(path)):
        if number % 3 == 0:
            copy.write(b"facet normal 0 0 0\nouter loop\n")
        copy.write(b"vertex " + b" ".join(corner) + b"\n")
        if number % 3 == 2:
            copy.write(b"endloop\nendfacet\n")
    copy.write(b"endsolid\n")


def _scrub_obj(source: BinaryIO, copy: BinaryIO) -> None:
    objects = 0
    for line in lines_of(source):
        numbers, _, comment = line.partition(b"#")
        word, *rest = numbers.split() or [b""]
        if word in (b"o", b"g"):  # keep the objects apart, but not their names
            objects += 1
            copy.write(word + b" model_%d\n" % objects)
        elif word == b"v":
            copy.write(b" ".join([word, *rest[:3]]) + b"\n")
        elif word == b"f":
            copy.write(b" ".join([word, *(corner.split(b"/", 1)[0] for corner in rest)]) + b"\n")
        if space := _space(comment):
            copy.write(b"# " + space + b"\n")
