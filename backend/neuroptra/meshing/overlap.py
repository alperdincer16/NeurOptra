"""The space that parts of a surface share.

The volume of a surface is the sum over its parts. What two solids share therefore counts twice, and so
does a solid inside of another one. Parallel rays find it: the way of a ray through both is exact, and
only what lies between the rays is estimated. Cavities count for what they are, whichever part they
belong to.

The exact union of the parts is no way to find it. Where two parts cross in many places, such as the
prongs of two combs with a few thousand triangles each, it takes more memory than a server has, and the
library then ends the whole process. It also needs to know which solid a cavity belongs to, and the
surface does not say that where parts cross.
"""

from __future__ import annotations

import math
from typing import Any

import numpy as np
import numpy.typing as npt

from neuroptra.imaging.types import MeshGeometry
from neuroptra.meshing import raster, topology

Points = npt.NDArray[np.float64]

# Rays across the longest side of what may be shared: their number is squared for the area. With the first
# one the result is less than 0.1 % off, unless what is shared is only a few rays wide.
_RAYS = (256, 128)
_PAIRS = 8_000_000  # of a ray and a triangle, for the first number that needs no more: a few seconds
_PARTS = 1000  # whose boxes are compared one by one. Of more parts, the whole surface is searched
_ROUNDING_MM = 1e-4  # parts that only touch share a layer of less than this, because corners are rounded
# Turned by 0.6 rad about two axes: a wall in line with the rays would pass whole rows of them at once
_COS, _SIN = math.cos(0.6), math.sin(0.6)
_TURNED = np.array([[_COS, -_SIN, 0.0], [_COS * _SIN, _COS * _COS, -_SIN], [_SIN * _SIN, _SIN * _COS, _COS]])


def shared_volume(geometry: MeshGeometry) -> float | None:
    """How much the volume of a closed surface counts more than once, in mm³. None if that cannot be measured.

    What two parts share counts once, what three share twice. In a surface that is inside out as a whole it is
    the same.
    """
    points, faces = np.asarray(geometry.vertices, dtype=np.float64), geometry.faces
    searched = _where_boxes_meet(points, faces)
    if searched is None:
        return 0.0
    corners = np.array(np.meshgrid(*zip(*searched, strict=True))).reshape(3, -1).T
    across = (corners @ _TURNED.T)[:, 1:]
    turned = points @ _TURNED.T
    outwards = 1 if topology.signed_volume(points, faces) > 0 else -1
    for rays in _RAYS:
        step = float(np.ptp(across, axis=0).max()) / rays
        ny, nz = (max(1, math.ceil(size / step)) for size in np.ptp(across, axis=0))
        placed = np.column_stack([turned[:, 0], (turned[:, 1:] - across.min(axis=0)) / step - 0.5])
        try:
            winding, length = raster.ways_through(placed, faces, ny, nz, _PAIRS)
        except raster.TooManyPairs:
            continue
        shared = float((np.maximum(outwards * winding - 1, 0) * length).sum()) * step * step
        return shared if shared > _ROUNDING_MM * topology.surface_area(points, faces) else 0.0
    return None


def _where_boxes_meet(points: Points, faces: npt.NDArray[Any]) -> tuple[Points, Points] | None:
    """Two corners of the box in which parts can share space, or None when the boxes around them are apart."""
    _, labels = topology.component_labels(len(points), faces)
    used = np.zeros(len(points), dtype=bool)
    used[faces.reshape(-1)] = True
    of_parts = np.flatnonzero(used)
    of_parts = of_parts[np.argsort(labels[of_parts], kind="stable")]
    first = np.flatnonzero(np.diff(labels[of_parts], prepend=-1))
    low, high = (find.reduceat(points[of_parts], first) for find in (np.minimum, np.maximum))
    if len(first) > _PARTS:
        return low.min(axis=0), high.max(axis=0)
    a, b = np.triu_indices(len(first), 1)
    start, stop = np.maximum(low[a], low[b]), np.minimum(high[a], high[b])
    meet = (start < stop).all(axis=1)
    return (start[meet].min(axis=0), stop[meet].max(axis=0)) if meet.any() else None
