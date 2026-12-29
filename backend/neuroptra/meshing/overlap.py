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

_RAYS = (256, 128)  # across the longest side of an area, so up to the square of that in all
_PAIRS = 8_000_000  # of a ray and a triangle, for the first number of rays that needs no more: a few seconds
_PARTS = 1000  # whose boxes are compared one by one. Of more parts, the whole surface is searched
_ROUNDING_MM = 1e-3  # parts that only touch share a much thinner layer, because their corners are rounded
# Turned by 0.6 rad about two axes: a wall in line with the rays would pass whole rows of them at once
_COS, _SIN = math.cos(0.6), math.sin(0.6)
_TURNED = np.array([[_COS, -_SIN, 0.0], [_COS * _SIN, _COS * _COS, -_SIN], [_SIN * _SIN, _SIN * _COS, _COS]])


def shared_volume(geometry: MeshGeometry) -> float | None:
    """How much the volume of a closed surface counts more than once, in mm³. None if that cannot be measured.

    What two parts share counts once, what three share twice. In a surface that is inside out as a whole it
    is the same. The result is mostly less than 0.1 % off, but more where small pieces lie far apart. A piece
    that is not as large as the distance between two rays can be missed: 1/256 of what is searched.
    """
    points, faces = np.asarray(geometry.vertices, dtype=np.float64), geometry.faces
    if topology.signed_volume(points, faces) < 0:
        faces = faces[:, ::-1]
    searched = _where_boxes_meet(points, faces)
    if searched is None:
        return 0.0
    corners = np.array(np.meshgrid(*zip(*searched, strict=True))).reshape(3, -1).T
    turned = points @ _TURNED.T
    found = _search(turned, faces, (corners @ _TURNED.T)[:, 1:])
    if found is None:
        return None
    shared, where = found
    if where is not None:  # it can be small in there: once more, with all rays on the area that has it
        closer = _search(turned, faces, where)
        shared = closer[0] if closer else shared
    return shared


def _search(turned: Points, faces: npt.NDArray[Any], area: Points) -> tuple[float, Points | None] | None:
    """What rays through an area find to be shared, and the area of those that find something, if any do."""
    low, size = area.min(axis=0), np.ptp(area, axis=0)
    for rays in _RAYS:
        step = float(size.max()) / rays
        ny, nz = (max(1, math.ceil(side / step)) for side in size)
        placed = np.column_stack([turned[:, 0], (turned[:, 1:] - low) / step - 0.5])
        try:
            ray, winding, length = raster.ways_through(placed, faces, ny, nz, _PAIRS)
        except raster.TooManyPairs:
            continue
        twice = (winding > 1) & (length > _ROUNDING_MM)
        if not twice.any():
            return 0.0, None
        cells = np.stack(np.divmod(ray[twice], nz), axis=1)
        around = np.stack([cells.min(axis=0) - 1, cells.max(axis=0) + 2])
        return float((winding[twice] - 1) @ length[twice]) * step * step, low + around * step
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
