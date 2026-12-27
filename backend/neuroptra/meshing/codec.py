"""Lossless binary encodings of meshes (NPMG) and streamlines (NPST), see docs/API.md section 2.

Float positions are treated as bit patterns, so what comes out is exactly what went in.
Delta coding and byte shuffling only make the bytes friendlier to gzip.
"""

from __future__ import annotations

import struct
from typing import Any

import numpy as np
import numpy.typing as npt

from neuroptra.imaging.types import ImagingError, MeshGeometry

_MESH_HEADER = struct.Struct("<4sIII")
_LINES_HEADER = struct.Struct("<4sIII")
_VERSION = 1
MAX_ELEMENTS = 100_000_000  # refuses absurd headers before any memory is allocated


def _shuffle(words: npt.NDArray[np.uint32]) -> bytes:
    """Splits 32-bit words into four byte planes, least significant first."""
    planes: bytes = words.astype("<u4", copy=False).view(np.uint8).reshape(-1, 4).T.tobytes()
    return planes


def _unshuffle(raw: memoryview, count: int) -> npt.NDArray[np.uint32]:
    planes = np.frombuffer(raw, dtype=np.uint8).reshape(4, count)
    return np.ascontiguousarray(planes.T).view("<u4").reshape(count).astype(np.uint32, copy=False)


def _delta(words: npt.NDArray[np.uint32]) -> npt.NDArray[np.uint32]:
    delta = words.copy()
    delta[1:] -= words[:-1]  # wraps around, as specified
    return delta


def _undelta(delta: npt.NDArray[np.uint32]) -> npt.NDArray[np.uint32]:
    return np.cumsum(delta, dtype=np.uint32)


def check_geometry(geometry: MeshGeometry) -> None:
    """Rejects geometry no consumer could handle: wrong shapes, non-finite or dangling data."""
    vertices, faces = geometry.vertices, geometry.faces
    if vertices.ndim != 2 or vertices.shape[1] != 3 or faces.ndim != 2 or faces.shape[1] != 3:
        raise ImagingError("bad_mesh", "The mesh data has an unexpected layout.")
    if not np.isfinite(vertices).all():
        raise ImagingError("bad_mesh", "The mesh contains vertices without a valid position.")
    if faces.size and int(faces.max()) >= len(vertices):
        raise ImagingError("bad_mesh", "The mesh refers to vertices that do not exist.")


def encode_npmg(geometry: MeshGeometry) -> bytes:
    """Encodes a mesh. The SHA-256 of the result identifies the geometry."""
    vertices = np.ascontiguousarray(geometry.vertices, dtype=np.float32)
    faces = np.ascontiguousarray(geometry.faces, dtype=np.uint32)
    check_geometry(MeshGeometry(vertices, faces))
    parts = [_MESH_HEADER.pack(b"NPMG", _VERSION, len(vertices), len(faces))]
    bits = vertices.astype("<f4", copy=False).view("<u4")
    parts.extend(_shuffle(_delta(bits[:, component].copy())) for component in range(3))
    delta = _delta(faces.reshape(-1).copy())
    signed = delta.view(np.int32)
    zigzag = (delta << np.uint32(1)) ^ (signed >> 31).view(np.uint32)
    parts.append(_shuffle(zigzag))
    return b"".join(parts)


def decode_npmg(raw: bytes) -> MeshGeometry:
    """Decodes and validates a mesh, including one that came from an untrusted client."""
    if len(raw) < _MESH_HEADER.size:
        raise ImagingError("bad_mesh", "The mesh data is truncated.")
    magic, version, vertex_count, face_count = _MESH_HEADER.unpack_from(raw)
    if magic != b"NPMG" or version != _VERSION:
        raise ImagingError("bad_mesh", "The mesh data is not in the expected format.")
    if vertex_count > MAX_ELEMENTS or face_count > MAX_ELEMENTS:
        raise ImagingError("bad_mesh", "The mesh is too large.")
    expected = _MESH_HEADER.size + 12 * vertex_count + 12 * face_count
    if len(raw) != expected:
        raise ImagingError("bad_mesh", f"Expected {expected} bytes of mesh data but received {len(raw)}.")
    view = memoryview(raw)[_MESH_HEADER.size :]
    bits = np.empty((vertex_count, 3), dtype=np.uint32)
    for component in range(3):
        start = 4 * vertex_count * component
        bits[:, component] = _undelta(_unshuffle(view[start : start + 4 * vertex_count], vertex_count))
    zigzag = _unshuffle(view[12 * vertex_count :], 3 * face_count)
    delta = (zigzag >> np.uint32(1)) ^ (np.uint32(0) - (zigzag & np.uint32(1)))
    geometry = MeshGeometry(bits.view(np.float32), _undelta(delta).reshape(-1, 3))
    check_geometry(geometry)
    return geometry


def encode_npst(offsets: npt.NDArray[Any], points: npt.NDArray[Any]) -> bytes:
    """Encodes streamlines: ``offsets`` has one entry more than there are streamlines."""
    starts = np.ascontiguousarray(offsets, dtype="<u4")
    xyz = np.ascontiguousarray(points, dtype="<f4").reshape(-1, 3)
    if starts.ndim != 1 or starts.size == 0 or starts[0] != 0 or starts[-1] != len(xyz):
        raise ImagingError("bad_streamlines", "The streamline offsets do not match the points.")
    if np.any(np.diff(starts.astype(np.int64)) < 0):
        raise ImagingError("bad_streamlines", "The streamline offsets are not in ascending order.")
    header = _LINES_HEADER.pack(b"NPST", _VERSION, starts.size - 1, len(xyz))
    return header + starts.tobytes() + xyz.tobytes()


def decode_npst(raw: bytes) -> tuple[npt.NDArray[np.uint32], npt.NDArray[np.float32]]:
    """Inverse of :func:`encode_npst`."""
    if len(raw) < _LINES_HEADER.size:
        raise ImagingError("bad_streamlines", "The streamline data is truncated.")
    magic, version, line_count, point_count = _LINES_HEADER.unpack_from(raw)
    if magic != b"NPST" or version != _VERSION:
        raise ImagingError("bad_streamlines", "The streamline data is not in the expected format.")
    split = _LINES_HEADER.size + 4 * (line_count + 1)
    if len(raw) != split + 12 * point_count:
        raise ImagingError("bad_streamlines", "The streamline data has an unexpected length.")
    offsets = np.frombuffer(raw, dtype="<u4", count=line_count + 1, offset=_LINES_HEADER.size)
    points = np.frombuffer(raw, dtype="<f4", count=3 * point_count, offset=split).reshape(-1, 3)
    return offsets.astype(np.uint32), points.astype(np.float32)
