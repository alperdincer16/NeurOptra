"""Smooth shapes described by formulas, for the synthetic anatomy of the demonstration cases.

A shape is an array of approximate distances in mm to its surface, negative inside.
"""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass

import numpy as np
import numpy.typing as npt

Values = npt.NDArray[np.float32]
Point = Sequence[float] | npt.NDArray[np.float64]


@dataclass(frozen=True, slots=True)
class Space:
    """Coordinates of the voxels of a block in mm: any shapes that numpy can broadcast."""

    x: Values
    y: Values
    z: Values

    def mirrored(self) -> Space:
        """Both sides look like the right one."""
        return Space(np.abs(self.x), self.y, self.z)


@dataclass(frozen=True, slots=True)
class Frame:
    """Coordinates of one vertebra or disc: x to the right, y to its front, z to its top."""

    center: npt.NDArray[np.float64]
    tilt: float  # forward, in degrees

    @property
    def axes(self) -> npt.NDArray[np.float64]:
        """The directions of x, y and z as columns."""
        sine, cosine = np.sin(np.deg2rad(self.tilt)), np.cos(np.deg2rad(self.tilt))
        return np.array([[1, 0, 0], [0, cosine, sine], [0, -sine, cosine]])

    def space(self, world: Space) -> Space:
        (_, front, up), (_, cy, cz) = self.axes.T, self.center
        y, z = world.y - np.float32(cy), world.z - np.float32(cz)
        return Space(
            world.x - np.float32(self.center[0]),
            y * np.float32(front[1]) + z * np.float32(front[2]),
            y * np.float32(up[1]) + z * np.float32(up[2]),
        )

    def local(self, point: Point) -> npt.NDArray[np.float64]:
        found: npt.NDArray[np.float64] = (np.asarray(point, dtype=float) - self.center) @ self.axes
        return found

    def world(self, point: Point) -> npt.NDArray[np.float64]:
        found: npt.NDArray[np.float64] = self.center + self.axes @ np.asarray(point, dtype=float)
        return found


def union(first: Values, second: Values, blend: float) -> Values:
    """Both shapes, with a rounded transition as wide as ``blend``."""
    share = np.clip(0.5 + 0.5 * (second - first) / np.float32(blend), 0, 1)
    joined: Values = second + (first - second) * share - np.float32(blend) * share * (1 - share)
    return joined


def common(first: Values, second: Values, blend: float) -> Values:
    """What lies in both shapes, with a rounded edge."""
    return -union(-first, -second, blend)


def without(first: Values, second: Values, blend: float) -> Values:
    """The first shape without the second."""
    return -union(-first, second, blend)


def rod(
    space: Space,
    start: Point,
    end: Point,
    across: Point,
    sizes: tuple[tuple[float, float], tuple[float, float]],
) -> Values:
    """A tapering rod with rounded ends and an elliptical section.

    ``sizes`` are the half widths along ``across`` and perpendicular to it, at the start and at the end.
    """
    begin, finish = np.asarray(start, dtype=float), np.asarray(end, dtype=float)
    length = float(np.linalg.norm(finish - begin))
    axis = (finish - begin) / length
    first = np.asarray(across, dtype=float)
    first = first - axis * (first @ axis)
    first /= np.linalg.norm(first)
    second = np.cross(axis, first)

    def part(direction: npt.NDArray[np.float64]) -> Values:
        weight = direction.astype(np.float32)
        x, y, z = (np.float32(value) for value in begin)
        return (space.x - x) * weight[0] + ((space.y - y) * weight[1] + (space.z - z) * weight[2])

    along = part(axis)
    share = np.clip(along / np.float32(length), 0, 1)
    beyond = along - share * np.float32(length)
    (a0, b0), (a1, b1) = sizes
    a, b = a0 + np.float32(a1 - a0) * share, b0 + np.float32(b1 - b0) * share
    c = (a + b) / 2
    p, q, r = part(first) / a, part(second) / b, beyond / c
    near = np.sqrt(p * p + q * q + r * r)
    slope = np.sqrt((p / a) ** 2 + (q / b) ** 2 + (r / c) ** 2)
    found: Values = near * (near - 1) / np.maximum(slope, 1e-6)
    return np.where(near < 0.05, -np.minimum(a, b), found)
