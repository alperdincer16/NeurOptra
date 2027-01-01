"""Connectivity and basic measures of triangle meshes, vectorized."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

import manifold3d
import numpy as np
import numpy.typing as npt
from scipy import sparse
from scipy.sparse import csgraph

from neuroptra.imaging.types import MeshGeometry, MeshMetrics

Vertices = npt.NDArray[Any]
Faces = npt.NDArray[Any]
# Older versions of the library report problems through the status only
_ManifoldError: type[Exception] = getattr(manifold3d, "ManifoldError", RuntimeError)


def as_geometry(vertices: Vertices, faces: Faces) -> MeshGeometry:
    return MeshGeometry(
        np.ascontiguousarray(vertices, dtype=np.float32), np.ascontiguousarray(faces, dtype=np.uint32)
    )


def face_normals(vertices: Vertices, faces: Faces) -> npt.NDArray[np.float64]:
    """Normals with the length of twice the triangle's area."""
    v = np.asarray(vertices, dtype=np.float64)
    return np.cross(v[faces[:, 1]] - v[faces[:, 0]], v[faces[:, 2]] - v[faces[:, 0]])


def vertex_normals(vertices: Vertices, faces: Faces) -> npt.NDArray[np.float64]:
    """Unit normals, averaged over the adjacent triangles by area."""
    normals = face_normals(vertices, faces)
    total = np.zeros((len(vertices), 3))
    for corner in range(3):
        for axis in range(3):
            total[:, axis] += np.bincount(faces[:, corner], normals[:, axis], len(vertices))
    return total / np.maximum(np.linalg.norm(total, axis=1, keepdims=True), 1e-30)


def signed_volume(vertices: Vertices, faces: Faces) -> float:
    v = np.asarray(vertices, dtype=np.float64)
    if len(faces) == 0:
        return 0.0
    v = v - v[faces[0, 0]]  # keeps the terms small and the sum accurate
    a, b, c = v[faces[:, 0]], v[faces[:, 1]], v[faces[:, 2]]
    return float(np.einsum("ij,ij->", np.cross(a, b), c) / 6.0)


def surface_area(vertices: Vertices, faces: Faces) -> float:
    return float(np.linalg.norm(face_normals(vertices, faces), axis=1).sum() / 2.0)


def component_labels(vertex_count: int, faces: Faces) -> tuple[int, npt.NDArray[np.int32]]:
    """Connected components of the vertices that belong to triangles (others get their own)."""
    if len(faces) == 0:
        return 0, np.zeros(vertex_count, dtype=np.int32)
    rows = np.concatenate([faces[:, 0], faces[:, 1]]).astype(np.int64)
    columns = np.concatenate([faces[:, 1], faces[:, 2]]).astype(np.int64)
    graph = sparse.coo_matrix(
        (np.ones(len(rows), dtype=np.uint8), (rows, columns)), shape=(vertex_count, vertex_count)
    )
    count, labels = csgraph.connected_components(graph, directed=False)
    return int(count), labels


def part_labels(vertex_count: int, faces: Faces) -> npt.NDArray[np.int32]:
    """The part of each triangle of a closed surface. An edge joins two triangles, a common point does not:
    solids that only share a corner are parts of their own."""
    f = np.asarray(faces, dtype=np.int64)
    start, end = f.reshape(-1), f[:, [1, 2, 0]].reshape(-1)
    order = np.argsort(np.minimum(start, end) * vertex_count + np.maximum(start, end), kind="stable")
    one, other = (order // 3).reshape(-1, 2).T  # two triangles lie at each edge
    graph = sparse.coo_matrix((np.ones(len(one), dtype=np.uint8), (one, other)), shape=(len(f), len(f)))
    labels: npt.NDArray[np.int32] = csgraph.connected_components(graph, directed=False)[1]
    return labels


@dataclass(slots=True)
class EdgeReport:
    edges: int
    boundary: int
    non_manifold: int
    misoriented: int  # two triangles that disagree on the direction


def edge_report(vertex_count: int, faces: Faces) -> EdgeReport:
    f = np.asarray(faces, dtype=np.int64)
    start = f.reshape(-1)
    end = f[:, [1, 2, 0]].reshape(-1)
    key = np.minimum(start, end) * max(vertex_count, 1) + np.maximum(start, end)
    order = np.argsort(key, kind="stable")
    key = key[order]
    sign = np.where(start < end, 1, -1)[order]
    first = np.flatnonzero(np.r_[True, key[1:] != key[:-1]]) if key.size else np.zeros(0, dtype=np.int64)
    counts = np.diff(np.r_[first, key.size])
    balance = np.add.reduceat(sign, first) if key.size else np.zeros(0, dtype=np.int64)
    return EdgeReport(
        edges=len(counts),
        boundary=int((counts == 1).sum()),
        non_manifold=int((counts > 2).sum()),
        misoriented=int(((counts == 2) & (balance != 0)).sum()),
    )


def degenerate_faces(vertices: Vertices, faces: Faces) -> npt.NDArray[np.bool_]:
    """Triangles without area: repeated corners, coinciding or collinear points."""
    f = np.asarray(faces)
    repeated = (f[:, 0] == f[:, 1]) | (f[:, 1] == f[:, 2]) | (f[:, 2] == f[:, 0])
    v = np.asarray(vertices, dtype=np.float64)
    longest = np.zeros(len(f))
    for a, b in ((0, 1), (1, 2), (2, 0)):
        longest = np.maximum(longest, np.linalg.norm(v[f[:, a]] - v[f[:, b]], axis=1))
    height = np.linalg.norm(face_normals(v, f), axis=1) / np.maximum(longest, 1e-30)
    return repeated | (height <= 1e-6 * np.maximum(longest, 1e-6))


def measure(geometry: MeshGeometry) -> MeshMetrics:
    """All metrics of a mesh, taken from its indexed triangles as they are."""
    vertices, faces = geometry.vertices, geometry.faces
    if len(faces) == 0:
        zero = (0.0, 0.0, 0.0)
        return MeshMetrics(len(vertices), 0, None, 0.0, False, False, (zero, zero), 0, 0, 0, 0)
    used = np.zeros(len(vertices), dtype=bool)
    used[faces.reshape(-1)] = True
    edges = edge_report(len(vertices), faces)
    count, _ = component_labels(len(vertices), faces)
    components = count - int((~used).sum())
    watertight = edges.boundary == 0 and edges.non_manifold == 0
    manifold = edges.non_manifold == 0 and edges.misoriented == 0
    closed = watertight and manifold
    volume = signed_volume(vertices, faces) if closed else None
    low, high = vertices[used].min(axis=0).tolist(), vertices[used].max(axis=0).tolist()
    extra: dict[str, Any] = {"misoriented_edges": edges.misoriented}
    if closed:
        euler = int(used.sum()) - edges.edges + len(faces)
        extra["genus"] = components - euler // 2
        extra["inside_out"] = bool(volume is not None and volume < 0)
    return MeshMetrics(
        vertex_count=len(vertices),
        triangle_count=len(faces),
        volume_mm3=None if volume is None else abs(volume),
        area_mm2=surface_area(vertices, faces),
        watertight=watertight,
        manifold=manifold,
        bounds=((low[0], low[1], low[2]), (high[0], high[1], high[2])),
        components=components,
        boundary_edges=edges.boundary,
        non_manifold_edges=edges.non_manifold,
        degenerate_triangles=int(degenerate_faces(vertices, faces).sum()),
        extra=extra,
    )


def to_manifold(vertices: Vertices, faces: Faces) -> manifold3d.Manifold | None:
    """The mesh as a Manifold solid, or None when it is not a closed, oriented 2-manifold."""
    try:
        solid = manifold3d.Manifold(
            manifold3d.Mesh64(
                np.ascontiguousarray(vertices, dtype=np.float64), np.ascontiguousarray(faces, dtype=np.uint64)
            )
        )
        if solid.status() != manifold3d.Error.NoError or solid.is_empty():
            return None
    except (_ManifoldError, RuntimeError, ValueError):
        return None
    return solid


def from_manifold(solid: manifold3d.Manifold) -> tuple[npt.NDArray[np.float64], npt.NDArray[np.int64]]:
    mesh = solid.to_mesh64()
    return (
        np.array(mesh.vert_properties[:, :3], dtype=np.float64),
        np.array(mesh.tri_verts, dtype=np.int64),
    )


def is_solid(geometry: MeshGeometry) -> bool:
    """Closed, manifold and outward oriented: usable in Boolean operations."""
    solid = to_manifold(geometry.vertices, geometry.faces)
    return solid is not None and solid.volume() > 0


def compact(vertices: Vertices, faces: Faces) -> tuple[Vertices, Faces]:
    """Drops vertices no triangle uses."""
    used = np.zeros(len(vertices), dtype=bool)
    used[np.asarray(faces).reshape(-1)] = True
    renumber = np.cumsum(used) - 1
    return vertices[used], renumber[faces]
