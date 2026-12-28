"""Grid geometry shared by every reader and algorithm: orientation, comparison, resampling."""

from __future__ import annotations

from collections.abc import Sequence
from typing import Any, Literal

import nibabel as nib
import numpy as np
import numpy.typing as npt
import SimpleITK as sitk
from scipy import ndimage

from neuroptra.imaging.types import Affine

Plane = Literal["axial", "coronal", "sagittal", "oblique", "isotropic"]

LPS_TO_RAS = np.diag([-1.0, -1.0, 1.0, 1.0])
# glTF is defined as meters with +Y up and the front facing +Z, which puts the patient's right at -X
GLTF_TO_RAS = np.array(
    [[-1000.0, 0.0, 0.0, 0.0], [0.0, 0.0, 1000.0, 0.0], [0.0, 1000.0, 0.0, 0.0], [0.0, 0.0, 0.0, 1.0]]
)
RAS_TO_GLTF = np.array(
    [[-0.001, 0.0, 0.0, 0.0], [0.0, 0.0, 0.001, 0.0], [0.0, 0.001, 0.0, 0.0], [0.0, 0.0, 0.0, 1.0]]
)
_PLANES: tuple[Plane, Plane, Plane] = ("sagittal", "coronal", "axial")


def spacing_of(affine: Affine) -> npt.NDArray[np.float64]:
    return np.linalg.norm(affine[:3, :3], axis=0)


def is_usable(affine: Affine) -> bool:
    """Whether an affine from a file gives voxels a place. What is not finite or absurdly large does not:
    sizes and distances computed from it would overflow, long after the file was read."""
    return bool(np.abs(affine).max() < 1e9 and abs(np.linalg.det(affine[:3, :3])) > 1e-9)


def apply_affine(affine: Affine, points: npt.NDArray[Any]) -> npt.NDArray[np.float64]:
    """Applies a 4x4 matrix to (..., 3) points."""
    return np.asarray(points, dtype=np.float64) @ affine[:3, :3].T + affine[:3, 3]


def canonicalize(data: npt.NDArray[Any], affine: Affine) -> tuple[npt.NDArray[Any], Affine]:
    """Re-orders and flips axes so that they run closest to Right, Anterior, Superior.

    No voxel value changes and no resampling takes place; an oblique grid stays oblique.
    Further axes (time) are left alone.
    """
    orientation = nib.orientations.io_orientation(affine)
    if np.isnan(orientation).any():
        raise ValueError("The affine does not span three dimensions.")
    reordered = nib.orientations.apply_orientation(data, orientation)
    new_affine = affine @ nib.orientations.inv_ornt_aff(orientation, data.shape[:3])
    return reordered, np.asarray(new_affine, dtype=np.float64)


def slice_axis(affine: Affine) -> int | None:
    """The voxel axis with clearly thicker sampling than the other two, or None."""
    spacing = spacing_of(affine)
    order = np.argsort(spacing)
    return int(order[2]) if spacing[order[2]] > 1.5 * spacing[order[1]] else None


def plane_of(affine: Affine, axis: int | None = None) -> Plane:
    """Names the acquisition plane. ``axis`` is the slice axis when it is known."""
    axis = slice_axis(affine) if axis is None else axis
    if axis is None:
        return "isotropic"
    first, second = (affine[:3, a] for a in range(3) if a != axis)
    normal = np.cross(first, second)
    normal = np.abs(normal / np.linalg.norm(normal))
    main = int(np.argmax(normal))
    return _PLANES[main] if normal[main] > np.cos(np.radians(25)) else "oblique"


def shear_degrees(affine: Affine) -> float:
    """Largest departure from right angles between the voxel axes."""
    unit = affine[:3, :3] / spacing_of(affine)
    gram = np.abs(unit.T @ unit - np.eye(3))
    return float(np.degrees(np.arcsin(np.clip(gram.max(), 0.0, 1.0))))


def corners(dims: Sequence[int]) -> npt.NDArray[np.float64]:
    """Index coordinates of the eight outermost voxel centers."""
    last = np.asarray(dims[:3], dtype=np.float64) - 1
    return np.array([[i, j, k] for i in (0, 1) for j in (0, 1) for k in (0, 1)]) * last


def grid_distance_mm(dims: Sequence[int], a: Affine, b: Affine) -> float:
    """Largest displacement of a corner voxel between two affines of the same matrix size."""
    points = corners(dims)
    return float(np.linalg.norm(apply_affine(a, points) - apply_affine(b, points), axis=1).max())


def same_grid(
    dims_a: Sequence[int], a: Affine, dims_b: Sequence[int], b: Affine, tolerance_voxels: float = 0.1
) -> bool:
    if tuple(dims_a[:3]) != tuple(dims_b[:3]):
        return False
    return grid_distance_mm(dims_a, a, b) <= tolerance_voxels * float(spacing_of(a).min())


def resample(
    data: npt.NDArray[Any],
    affine: Affine,
    dims: Sequence[int],
    target: Affine,
    *,
    order: int = 1,
    fill: float = 0.0,
    dtype: npt.DTypeLike = None,
) -> npt.NDArray[Any]:
    """Samples ``data`` on another grid. ``target`` maps the new voxels to the same RAS space.

    Values are interpolated between the centers of voxels and not beyond the outermost ones. With
    ``order`` 0 the nearest voxel is taken, and each one reaches half its width around its center: a
    mask that ends with its grid would otherwise lose that rim, or a whole slice to a rounding error.
    """
    matrix = np.linalg.inv(affine) @ target
    output = np.dtype(dtype) if dtype is not None else (np.dtype(np.float32) if order else data.dtype)
    source = data if order == 0 else data.astype(np.float32, copy=False)
    result: npt.NDArray[Any] = ndimage.affine_transform(
        source,
        matrix[:3, :3],
        offset=matrix[:3, 3],
        output_shape=tuple(int(n) for n in dims[:3]),
        output=output,
        order=order,
        mode="constant" if order else "grid-constant",
        cval=fill,
        prefilter=order > 1,
    )
    return result


def isotropic_grid(
    dims: Sequence[int], affine: Affine, spacing: float
) -> tuple[tuple[int, int, int], Affine]:
    """A grid with the same orientation and extent but cubic voxels. Needs orthogonal axes."""
    old = spacing_of(affine)
    extent = np.asarray(dims[:3]) * old
    count = np.maximum(np.ceil(extent / spacing - 1e-6).astype(int), 1)
    direction = affine[:3, :3] / old
    grid = np.eye(4)
    grid[:3, :3] = direction * spacing
    # Keep the center of the field of view in place
    center = apply_affine(affine, (np.asarray(dims[:3]) - 1) / 2)
    grid[:3, 3] = center - grid[:3, :3] @ ((count - 1) / 2)
    return (int(count[0]), int(count[1]), int(count[2])), grid


def world_bounds(dims: Sequence[int], affine: Affine) -> tuple[npt.NDArray[Any], npt.NDArray[Any]]:
    points = apply_affine(affine, corners(dims))
    return points.min(axis=0), points.max(axis=0)


def to_sitk(data: npt.NDArray[Any], affine: Affine) -> sitk.Image:
    """Wraps an array for SimpleITK. Its physical space is our RAS, consistently for all images."""
    spacing = spacing_of(affine)
    image = sitk.GetImageFromArray(np.ascontiguousarray(np.transpose(data, (2, 1, 0))))
    image.SetSpacing([float(s) for s in spacing])
    image.SetDirection([float(v) for v in (affine[:3, :3] / spacing).reshape(-1)])
    image.SetOrigin([float(v) for v in affine[:3, 3]])
    return image


def from_sitk(image: sitk.Image) -> tuple[npt.NDArray[Any], Affine]:
    affine = np.eye(4)
    affine[:3, :3] = np.array(image.GetDirection()).reshape(3, 3) * np.array(image.GetSpacing())
    affine[:3, 3] = image.GetOrigin()
    return np.transpose(sitk.GetArrayFromImage(image), (2, 1, 0)), affine


def bounding_box(mask: npt.NDArray[Any], margin: int = 0) -> tuple[slice, slice, slice] | None:
    """Smallest index box around the non-zero voxels, clipped to the array."""
    found = []
    for axis in range(3):
        others = tuple(a for a in range(3) if a != axis)
        present = np.flatnonzero(mask.any(axis=others))
        if present.size == 0:
            return None
        found.append(
            slice(max(int(present[0]) - margin, 0), min(int(present[-1]) + margin + 1, mask.shape[axis]))
        )
    return found[0], found[1], found[2]
