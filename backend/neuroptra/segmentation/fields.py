"""Tools on masks and gray values that the automatic segmentation is built from.

Distances are in millimeters. A signed distance is negative inside a mask and zero on its border,
which lies halfway between the voxels.
"""

from __future__ import annotations

from collections.abc import Callable, Sequence
from concurrent.futures import ThreadPoolExecutor
from typing import Any

import numpy as np
import numpy.typing as npt
import SimpleITK as sitk
from scipy import ndimage

from neuroptra.imaging.geometry import apply_affine, bounding_box, canonicalize, spacing_of
from neuroptra.imaging.types import Affine, MaskArray, Volume

THREADS = 2
FAR = 1e6  # distance to something that does not exist

Bits = npt.NDArray[np.bool_]
Field = npt.NDArray[np.float32]
Points = npt.NDArray[np.float64]
Box = tuple[slice, slice, slice]


# ------------------------------------------------------------------------------------ distances


def signed_distance(mask: Bits, spacing: float | Sequence[float] = 1.0) -> Field:
    """Distance to the border of a mask, negative inside. The edge of the image is no border."""
    if not mask.any():
        return np.full(mask.shape, FAR, dtype=np.float32)
    if mask.all():
        return np.full(mask.shape, -FAR, dtype=np.float32)
    steps = np.broadcast_to(np.asarray(spacing, dtype=float), 3)
    image = sitk.GetImageFromArray(mask.astype(np.uint8))
    image.SetSpacing([float(step) for step in steps[::-1]])  # SimpleITK counts the axes backward
    filter_ = sitk.SignedMaurerDistanceMapImageFilter()
    filter_.SetNumberOfThreads(THREADS)
    filter_.InsideIsPositiveOff()
    filter_.SquaredDistanceOff()
    filter_.UseImageSpacingOn()
    found: Field = sitk.GetArrayFromImage(filter_.Execute(image)).astype(np.float32, copy=False)
    found -= 0.5 * float(steps.min())  # voxels at the border have the distance zero
    return found


def _near(mask: Bits, radius: int) -> npt.NDArray[np.uint8]:
    """Squared distance to the nearest voxel of a mask, in voxels. Exact up to ``radius`` (at most 15).

    Much faster than a complete distance map: every axis only looks as far as the radius.
    """
    found = np.where(mask, np.uint8(0), np.uint8(255))
    with ThreadPoolExecutor(THREADS) as pool:
        for axis in range(3):
            along = np.moveaxis(found, axis, 0)
            before = along.copy()
            reach = min(radius, len(along) - 1)

            def one(half: slice, along: Any = along, before: Any = before, reach: int = reach) -> None:
                for shift in range(1, reach + 1):
                    square = np.uint8(shift * shift)
                    beyond = np.minimum(before[:, half], np.uint8(255) - square)
                    beyond += square
                    np.minimum(along[shift:, half], beyond[:-shift], out=along[shift:, half])
                    np.minimum(along[:-shift, half], beyond[shift:], out=along[:-shift, half])

            middle = along.shape[1] // 2
            list(pool.map(one, (slice(0, middle), slice(middle, None))))
    return found


def near_border(mask: Bits, step: float, reach: float = 4.0) -> Field:
    """The signed distance up to ``reach`` on both sides of a border, and a larger value beyond."""
    radius = int(reach / step + 1.5)
    beyond = np.float32((radius + 1) ** 2)
    outside = np.sqrt(np.minimum(_near(mask, radius), beyond))
    inside = np.sqrt(np.minimum(_near(~mask, radius), beyond))
    found: Field = np.where(mask, 0.5 - inside, outside - 0.5) * np.float32(step)
    return found


def _within(mask: Bits, reach: float, spacing: float | Sequence[float]) -> Bits:
    """Voxels of a mask and those whose centers lie at most ``reach`` beyond its border."""
    steps = np.broadcast_to(np.asarray(spacing, dtype=float), 3)
    limit = reach / steps[0] + 0.5 + 1e-6  # the border is half a voxel away from the centers
    if limit >= 15 or not np.allclose(steps, steps[0]):
        return np.asarray(signed_distance(mask, spacing) <= reach)
    return np.asarray(_near(mask, int(limit)) <= int(limit * limit))


def grow(mask: Bits, reach: float, spacing: float | Sequence[float] = 1.0) -> Bits:
    """All voxels within ``reach`` of a mask."""
    steps = np.broadcast_to(np.asarray(spacing, dtype=float), 3)
    box = bounding_box(mask, margin=int(np.ceil(reach / steps.min())) + 2)
    grown = np.zeros_like(mask)
    if box is not None:
        grown[box] = _within(mask[box], reach, spacing)
    return grown


def shrink(mask: Bits, reach: float, spacing: float | Sequence[float] = 1.0) -> Bits:
    """The part of a mask that is at least ``reach`` away from its border.

    The edge of the image is no border: a structure may continue there.
    """
    box = bounding_box(mask, margin=1)
    shrunk = np.zeros_like(mask)
    if box is not None:
        shrunk[box] = mask[box] & ~_within(~mask[box], reach - 1e-3, spacing)
    return shrunk


def close_gaps(mask: Bits, reach: float, spacing: float | Sequence[float] = 1.0) -> Bits:
    """Fills gaps and dents narrower than twice ``reach``."""
    steps = np.broadcast_to(np.asarray(spacing, dtype=float), 3)
    pad = [(int(np.ceil(reach / step)) + 2,) * 2 for step in steps]
    closed = ~_within(~_within(np.pad(mask, pad), reach, spacing), reach, spacing)
    core = tuple(slice(width[0], -width[0]) for width in pad)
    return closed[core] | mask


def open_up(mask: Bits, reach: float, spacing: float | Sequence[float] = 1.0) -> Bits:
    """Removes everything thinner than twice ``reach``."""
    return grow(shrink(mask, reach, spacing), reach, spacing) & mask


def fill_holes(mask: Bits) -> Bits:
    """Adds the background that a mask encloses on all sides."""
    labels, sizes = label(~mask)
    enclosed = np.ones(len(sizes), dtype=bool)
    for axis in range(3):
        for end in (0, -1):
            enclosed[np.unique(labels.take(end, axis=axis))] = False
    enclosed[0] = False
    return np.asarray(enclosed[labels] | mask)


# ----------------------------------------------------------------------------------- components

_TOUCHING = np.ones((3, 3, 3), dtype=bool)
_PORTION = 1 << 24  # voxels that are counted at once: numpy copies them, with eight bytes for each


def voxels_of(labels: npt.NDArray[np.int32], count: int) -> npt.NDArray[np.int64]:
    """How many voxels have each of the labels 0 to ``count``."""
    flat = labels.reshape(-1)
    sizes = np.zeros(count + 1, dtype=np.int64)
    for start in range(0, flat.size, _PORTION):
        sizes += np.bincount(flat[start : start + _PORTION], minlength=count + 1)
    return sizes


def label(mask: Bits, *, corners: bool = False) -> tuple[npt.NDArray[np.int32], npt.NDArray[np.int64]]:
    """Numbers the separate pieces of a mask. Also returns their sizes; entry 0 is set to zero."""
    labels, count = ndimage.label(mask, _TOUCHING if corners else None)
    sizes = voxels_of(labels, count)
    sizes[0] = 0
    return labels, sizes


def largest(mask: Bits, *, corners: bool = False) -> Bits:
    """The largest piece of a mask."""
    labels, sizes = label(mask, corners=corners)
    if sizes.max(initial=0) == 0:
        return np.zeros_like(mask)
    return np.asarray(labels == int(sizes.argmax()))


def at_least(mask: Bits, voxels: float, *, corners: bool = False) -> Bits:
    """Drops pieces with fewer voxels."""
    labels, sizes = label(mask, corners=corners)
    return np.asarray((sizes >= max(voxels, 1))[labels])


def touching(mask: Bits, seeds: Bits, *, corners: bool = False) -> Bits:
    """The pieces of a mask that contain at least one seed."""
    labels, sizes = label(mask, corners=corners)
    chosen = np.zeros(len(sizes), dtype=bool)
    chosen[np.unique(labels[seeds & mask])] = True
    chosen[0] = False
    return np.asarray(chosen[labels])


def depth_under(air: Bits, step: float) -> Field:
    """Distance from the air around the head inward, negative in the air.

    Nose, mouth, throat and ear canals are too narrow for a ball of 20 mm, the room is not.
    """
    around = ((12, 12), (12, 12), (0, 0))
    room = largest(shrink(np.pad(air, around, constant_values=True), 10.0, step))
    return signed_distance(air & grow(room, 13.0, step)[12:-12, 12:-12], step)


# ----------------------------------------------------------------------------------- gray values


def blur(values: npt.NDArray[Any], sigma: float, spacing: float | Sequence[float] = 1.0) -> Field:
    """Gaussian smoothing with a width in millimeters."""
    steps = np.broadcast_to(np.asarray(spacing, dtype=float), 3)
    smooth: Field = ndimage.gaussian_filter(values.astype(np.float32, copy=False), sigma / steps, truncate=3)
    return smooth


# ----------------------------------------------------------------------------------------- grids


class Scan:
    """One image in canonical axis order, with the way back to the order it was given in."""

    def __init__(self, volume: Volume) -> None:
        self.volume = volume
        data, self.affine = canonicalize(volume.data, volume.affine)
        self.data: npt.NDArray[Any] = data
        self.dims: tuple[int, int, int] = (data.shape[0], data.shape[1], data.shape[2])
        self.spacing = spacing_of(self.affine)

    @property
    def extent(self) -> npt.NDArray[np.float64]:
        """Edge lengths of the field of view in mm."""
        found: npt.NDArray[np.float64] = np.asarray(self.dims) * self.spacing
        return found

    def box(self, low: Points | None = None, high: Points | None = None) -> Box:
        """The voxels that cover a box in RAS, or all of them."""
        if low is None or high is None:
            return slice(0, self.dims[0]), slice(0, self.dims[1]), slice(0, self.dims[2])
        return self.covering(_corners([2, 2, 2]) * (high - low) + low)

    def covering(self, points: Points) -> Box:
        """The box of voxels around RAS positions."""
        index = apply_affine(np.linalg.inv(self.affine), points)
        start = np.clip(np.floor(index.min(axis=0)).astype(int), 0, np.array(self.dims) - 1)
        stop = np.clip(np.ceil(index.max(axis=0)).astype(int) + 1, start + 1, self.dims)
        found = [slice(int(a), int(b)) for a, b in zip(start, stop, strict=True)]
        return found[0], found[1], found[2]

    def mask(self, box: Box, bits: Bits) -> MaskArray:
        """Voxels of a box of this scan as a mask on the grid of the volume it was made from."""
        whole = np.zeros(self.volume.dims, dtype=np.uint8)
        turned, _ = canonicalize(whole, self.volume.affine)  # a view, so writing to it is enough
        turned[box] = bits
        return whole


class Work:
    """Part of a scan on a cubic grid that runs along the axes of the scan."""

    def __init__(self, dims: tuple[int, int, int], affine: Affine, step: float) -> None:
        self.dims, self.affine, self.step = dims, affine, step

    @classmethod
    def around(cls, scan: Scan, box: Box, step: float) -> Work:
        """A grid over a box of voxels of the scan. Slanted slices get a grid with right angles."""
        u, _, vt = np.linalg.svd(scan.affine[:3, :3] / scan.spacing)
        turn = u @ vt
        starts = np.array([part.start for part in box])
        sizes = np.array([part.stop - part.start for part in box])
        # The outer faces of the voxels, seen along the axes of the new grid
        ends = apply_affine(scan.affine, _corners([2, 2, 2]) * sizes + starts - 0.5) @ turn
        low, high = ends.min(axis=0), ends.max(axis=0)
        dims = np.maximum(np.rint((high - low) / step).astype(int), 1)
        affine = np.eye(4)
        affine[:3, :3] = turn * step
        affine[:3, 3] = turn @ ((low + high) / 2 - (dims - 1) / 2 * step)
        return cls((int(dims[0]), int(dims[1]), int(dims[2])), affine, step)

    def points(self, index: npt.NDArray[Any]) -> Points:
        """RAS positions of voxels."""
        return apply_affine(self.affine, index)

    def index(self, points: npt.NDArray[Any]) -> Points:
        """Voxel coordinates of RAS positions."""
        return apply_affine(np.linalg.inv(self.affine), points)

    def sample(self, data: npt.NDArray[Any], affine: Affine, *, fill: float, order: int = 1) -> Field:
        """An image on this grid. Finer images are averaged first, so that nothing falls between."""
        spacing = spacing_of(affine)
        matrix = np.linalg.inv(affine) @ self.affine
        # Only the part of the image that this grid covers is read
        there = apply_affine(matrix, _corners(self.dims))
        margin = np.ceil(2 * self.step / spacing).astype(int) + 2
        size = np.asarray(data.shape[:3])
        low = np.clip(np.floor(there.min(axis=0)).astype(int) - margin, 0, size - 1)
        high = np.clip(np.ceil(there.max(axis=0)).astype(int) + margin + 1, low + 1, size)
        part = data[tuple(slice(int(a), int(b)) for a, b in zip(low, high, strict=True))]
        factor = np.minimum(np.maximum(np.floor(self.step / spacing + 1e-3).astype(int), 1), part.shape)
        if order and (factor > 1).any():
            values = _block_means(part, factor)
        else:
            factor = np.ones(3, dtype=int)
            values = part.astype(np.float32, copy=False)
        if order:
            coarser = spacing * factor
            sigma = 0.42 * np.sqrt(np.maximum(self.step**2 - coarser**2, 0)) / coarser
            if sigma.max() > 0.15:
                values = ndimage.gaussian_filter(values, sigma, truncate=3)
        blocks = np.diag([*factor, 1.0])  # from the averaged image to the image itself
        blocks[:3, 3] = low + (factor - 1) / 2
        result = _linear(values, np.linalg.inv(blocks) @ matrix, self.dims, order)
        result[~self.within(affine, data.shape)] = fill
        return result

    def within(self, affine: Affine, dims: Sequence[int]) -> Bits:
        """Voxels of this grid that lie inside another one."""
        matrix = np.linalg.inv(affine) @ self.affine
        inside = np.ones(self.dims, dtype=bool)
        axes = np.ogrid[: self.dims[0], : self.dims[1], : self.dims[2]]
        for row in range(3):
            place = sum(matrix[row, axis] * axes[axis] for axis in range(3)) + matrix[row, 3]
            inside &= (place > -0.501) & (place < dims[row] - 0.499)
        return inside

    def coordinates(self, matrix: Affine) -> tuple[Field, Field, Field]:
        """Every voxel's position after a transform of RAS positions, one array per axis."""
        total = matrix @ self.affine
        i, j, k = np.ogrid[: self.dims[0], : self.dims[1], : self.dims[2]]
        x, y, z = (
            (total[row, 0] * i + total[row, 1] * j + total[row, 2] * k + total[row, 3]).astype(np.float32)
            for row in range(3)
        )
        return x, y, z


def _corners(dims: Sequence[int]) -> Points:
    """Index coordinates of the outermost voxels."""
    ends: Points = np.array([[i, j, k] for i in (0, 1) for j in (0, 1) for k in (0, 1)]) * (
        np.asarray(dims, dtype=np.float64) - 1
    )
    return ends


def _block_means(data: npt.NDArray[Any], factor: npt.NDArray[np.int64]) -> Field:
    """Averages over blocks of voxels. An incomplete block at the end is left out."""
    whole = np.array(data.shape) // factor * factor
    image = sitk.GetImageFromArray(np.asarray(data[: whole[0], : whole[1], : whole[2]]))
    shrink = sitk.BinShrinkImageFilter()
    shrink.SetNumberOfThreads(THREADS)
    shrink.SetShrinkFactors([int(f) for f in factor[::-1]])  # SimpleITK counts the axes backward
    found: Field = sitk.GetArrayFromImage(shrink.Execute(sitk.Cast(image, sitk.sitkFloat32)))
    return found


def _linear(values: Field, matrix: Affine, dims: Sequence[int], order: int = 1) -> Field:
    """Interpolates at ``matrix @ index`` for every index of a new grid. Beyond the edge it repeats."""
    skew = np.abs(matrix[:3, :3] - np.diag(np.diag(matrix[:3, :3]))) @ np.asarray(dims, dtype=float)
    if skew.max() > 0.02:
        result: Field = ndimage.affine_transform(
            values,
            matrix[:3, :3],
            offset=matrix[:3, 3],
            output_shape=tuple(dims),
            order=order,
            mode="nearest",
            prefilter=False,
        )
        return result
    # Both grids run in parallel, so one axis can be done after the other. Shrinking ones come first.
    for axis in sorted(range(3), key=lambda a: dims[a] / values.shape[a]):
        last = values.shape[axis] - 1
        place = np.clip(matrix[axis, axis] * np.arange(dims[axis]) + matrix[axis, 3], 0, last)
        if order == 0:
            values = values.take(np.rint(place).astype(int), axis=axis)
            continue
        low = np.minimum(np.floor(place).astype(int), max(last - 1, 0))
        weight = (place - low).astype(np.float32).reshape([-1 if a == axis else 1 for a in range(3)])
        first = values.take(low, axis=axis)
        if weight.any():
            first = first + weight * (values.take(np.minimum(low + 1, last), axis=axis) - first)
        values = first
    return values


def nearest(work: Work, scan: Scan, box: Box, labels: npt.NDArray[Any]) -> npt.NDArray[Any]:
    """The label of the closest voxel of the working grid, for every voxel in a box of the scan."""
    corner = np.eye(4)
    corner[:3, 3] = [part.start for part in box]
    matrix = np.linalg.inv(work.affine) @ scan.affine @ corner
    return np.asarray(_linear(labels, matrix, [part.stop - part.start for part in box], 0))


def refine(
    work: Work,
    scan: Scan,
    near: Bits,
    fields: Sequence[Field],
    decide: Callable[..., Bits],
) -> tuple[Box, Bits] | None:
    """Decides for every voxel of the scan whether it belongs to a structure.

    ``near`` marks where on the working grid the structure can be. ``decide`` gets the gray values of
    the scan and the values of the fields at the same places, slab by slab to save memory.
    """
    part = bounding_box(near, margin=2)
    if part is None:
        return None
    index = _corners([2, 2, 2]) * [p.stop - p.start - 1 for p in part] + [p.start for p in part]
    box = scan.covering(work.points(index))
    size = [p.stop - p.start for p in box]
    result = np.zeros(size, dtype=bool)
    corner = np.eye(4)
    to_work = np.linalg.inv(work.affine) @ scan.affine

    def one(start: int) -> None:
        stop = min(start + 24, size[0])
        shift = corner.copy()
        shift[:3, 3] = [box[0].start + start, box[1].start, box[2].start]
        dims = [stop - start, size[1], size[2]]
        values = [_linear(field, to_work @ shift, dims) for field in fields]
        gray = scan.data[box[0].start + start : box[0].start + stop, box[1], box[2]]
        result[start:stop] = decide(gray, *values)

    with ThreadPoolExecutor(THREADS) as pool:
        list(pool.map(one, range(0, size[0], 24)))
    return box, result
