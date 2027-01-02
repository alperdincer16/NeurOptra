"""The space that parts of a surface share, or that one part fills twice because it runs into itself.

The sum over the parts of a surface counts twice what two solids share, and so a solid inside of another
one. What two cavities share it takes off twice. Parallel rays find both: the way of a ray through them is
exact, and only what lies between the rays is estimated. Cavities count for what they are, whichever part
they belong to.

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

from neuroptra.imaging.mesh_facing import Effort, inside_out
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
    """How much more the sum over the parts of a closed surface is than the space inside, in mm³. None if that
    cannot be measured.

    What two parts share counts once, what three share twice, and the same goes for a part that runs into
    itself. What cavities share, or have outside of the surface, makes it less. Parts that are inside out are
    turned for this, so what they take off the sum is not in the result. In a surface that is inside out as a
    whole the result is the same. It is mostly less than 0.1 % off, but more where small pieces lie far apart.
    A piece that is not as large as the distance between two rays can be missed: 1/256 of what is searched.
    """
    points, faces = np.asarray(geometry.vertices, dtype=np.float64), geometry.faces
    if topology.signed_volume(points, faces) < 0:
        faces = faces[:, ::-1]
    corners = points[faces].reshape(-1, 3)
    if found := _shared_within((corners.min(axis=0), corners.max(axis=0)), points, faces):
        return found
    # A closer look at where two parts can share something: it can be too small for the rays through the whole
    meet = _where_boxes_meet(points, faces)
    return 0.0 if meet is None else _shared_within(meet, points, faces)


def _shared_within(box: tuple[Points, Points], points: Points, faces: npt.NDArray[Any]) -> float | None:
    corners = np.array(np.meshgrid(*zip(*box, strict=True))).reshape(3, -1).T
    turned = points @ _TURNED.T
    area = (corners @ _TURNED.T)[:, 1:]
    found = _search(turned, faces, area)
    if found is not None and found[2]:  # by cavities, or by parts that are inside out
        judged = inside_out(points, np.asarray(faces, dtype=np.int64), Effort(len(faces)))
        if judged is None:
            return None
        if judged[1]:
            faces = np.where(judged[0][:, None], faces[:, ::-1], faces)
            found = _search(turned, faces, area)
    if found is None:
        return None
    shared, where, _ = found
    if where is not None:  # it can be small in there: once more, with all rays on the area that has it
        closer = _search(turned, faces, where)
        shared = closer[0] if closer else shared
    return shared


def _search(
    turned: Points, faces: npt.NDArray[Any], area: Points
) -> tuple[float, Points | None, bool] | None:
    """What rays through an area find the sum to have too much, and the area of those that find something, if
    any do. Last, whether anything is taken off that is not there."""
    low, size = area.min(axis=0), np.ptp(area, axis=0)
    for rays in _RAYS:
        step = float(size.max()) / rays
        ny, nz = (max(1, math.ceil(side / step)) for side in size)
        placed = np.column_stack([turned[:, 0], (turned[:, 1:] - low) / step - 0.5])
        try:
            ray, winding, length = raster.ways_through(placed, faces, ny, nz, _PAIRS)
        except raster.TooManyPairs:
            continue
        wrong = ((winding > 1) | (winding < 0)) & (length > _ROUNDING_MM)
        if not wrong.any():
            return 0.0, None, False
        cells = np.stack(np.divmod(ray[wrong], nz), axis=1)
        around = np.stack([cells.min(axis=0) - 1, cells.max(axis=0) + 2])
        too_often = winding[wrong] - (winding[wrong] > 0)
        return (
            float(too_often @ length[wrong]) * step * step,
            low + around * step,
            bool((too_often < 0).any()),
        )
    return None


def _where_boxes_meet(points: Points, faces: npt.NDArray[Any]) -> tuple[Points, Points] | None:
    """Two corners of the box in which parts can share space, or None when the boxes around them are apart."""
    labels = topology.part_labels(len(points), faces)
    order = np.argsort(labels, kind="stable")
    first = np.flatnonzero(np.diff(labels[order], prepend=-1))
    corners = points[faces]
    low = np.minimum.reduceat(corners.min(axis=1)[order], first)
    high = np.maximum.reduceat(corners.max(axis=1)[order], first)
    if len(first) > _PARTS:
        return low.min(axis=0), high.max(axis=0)
    a, b = np.triu_indices(len(first), 1)
    start, stop = np.maximum(low[a], low[b]), np.minimum(high[a], high[b])
    meet = (start < stop).all(axis=1)
    return (start[meet].min(axis=0), stop[meet].max(axis=0)) if meet.any() else None
