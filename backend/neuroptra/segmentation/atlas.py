"""The average head (ICBM 152, 2009c nonlinear asymmetric) and how a patient's head is laid over it.

The template gives a coordinate system: positions such as "below the foramen magnum" or "in front of
the ear" can be written down once and found in every patient. Its brain is about ten percent larger
than an average one in each direction.
"""

from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from functools import lru_cache
from importlib import resources
from typing import Any

import numpy as np
import numpy.typing as npt
import SimpleITK as sitk
from scipy import ndimage, optimize

from neuroptra.imaging.geometry import Affine, apply_affine, to_sitk
from neuroptra.segmentation.fields import (
    THREADS,
    Bits,
    Field,
    Points,
    Work,
    close_gaps,
    grow,
    largest,
    open_up,
    signed_distance,
)

LEFT, RIGHT = 0, 1
LOBES = {"frontal": (1, 2), "parietal": (3, 4), "temporal": (5, 6), "occipital": (7, 8), "insular": (9, 10)}
DEEP, CEREBELLUM = (11, 12), (13, 14)
BRAINSTEM, VENTRICLES = 15, 16

SCALE = 1.1  # size of the template relative to an average head


@dataclass(frozen=True, slots=True)
class Atlas:
    affine: Affine
    t1: npt.NDArray[np.uint8]
    t2: npt.NDArray[np.uint8]
    labels: npt.NDArray[np.uint8]


@lru_cache(maxsize=1)
def atlas() -> Atlas:
    source = resources.files("neuroptra") / "assets" / "icbm152" / "template.npz"
    with resources.as_file(source) as path, np.load(path) as stored:
        affine = np.eye(4)
        affine[:3, 3] = stored["origin"]
        return Atlas(affine, stored["t1"], stored["t2"], stored["labels"])


@dataclass(frozen=True, slots=True)
class Shape:
    """Signed distance to the inside of the template's skull."""

    values: Field
    affine: Affine

    def at(self, points: Points) -> npt.NDArray[np.float64]:
        index = apply_affine(np.linalg.inv(self.affine), points)
        found: npt.NDArray[np.float64] = ndimage.map_coordinates(
            self.values, index.T, order=1, mode="nearest", output=np.float64
        )
        return found


@lru_cache(maxsize=1)
def cavity_shape() -> Shape:
    source = atlas()
    inside = close_gaps(source.labels[::2, ::2, ::2] > 0, 12.0, 2.0)
    affine = source.affine @ np.diag([2.0, 2.0, 2.0, 1.0])
    axes = [affine[a, 3] + 2.0 * np.arange(inside.shape[a]) for a in range(3)]
    y, z = axes[1][None, :, None], axes[2][None, None, :]
    inside &= below_foramen(y, z) < 0
    return Shape(signed_distance(inside, 2.0), affine)


# ------------------------------------------------------------------------- places on the template

BASION, OPISTHION = np.array([-26.0, -62.0]), np.array([-64.0, -66.0])  # y and z on the midline


def below_foramen(y: npt.NDArray[np.float64], z: npt.NDArray[np.float64]) -> npt.NDArray[np.float64]:
    """Distance below the plane of the foramen magnum; negative above it."""
    along = (BASION - OPISTHION) / np.linalg.norm(BASION - OPISTHION)
    down = np.array([along[1], -along[0]])
    found: npt.NDArray[np.float64] = (y - BASION[0]) * down[0] + (z - BASION[1]) * down[1]
    return found


# ----------------------------------------------------------------------- laying a head over it


@dataclass(frozen=True, slots=True)
class Fit:
    to_template: Affine  # from RAS positions of the patient to those of the template
    error: float  # median distance between both skulls in mm


def _matrix(p: npt.NDArray[np.float64], center: Points, middle: Points) -> Affine:
    """Rotation, three scales and three shears about the middle of the head, then a shift."""
    a, b, c = p[3:6]
    rx = np.array([[1, 0, 0], [0, np.cos(a), -np.sin(a)], [0, np.sin(a), np.cos(a)]])
    ry = np.array([[np.cos(b), 0, np.sin(b)], [0, 1, 0], [-np.sin(b), 0, np.cos(b)]])
    rz = np.array([[np.cos(c), -np.sin(c), 0], [np.sin(c), np.cos(c), 0], [0, 0, 1]])
    stretch = np.diag(np.exp(p[6:9])) @ np.array([[1, p[9], p[10]], [0, 1, p[11]], [0, 0, 1]])
    out = np.eye(4)
    out[:3, :3] = stretch @ rz @ ry @ rx
    out[:3, 3] = middle + p[:3] - out[:3, :3] @ center
    return out


def fit_cavity(work: Work, distance: Field, unseen: Field, center: Points) -> Fit:
    """Lays the inside of a skull over that of the template.

    Both are compared as distances from the inner table, inside and outside of it, so that size,
    position and direction follow from whatever part of the skull is in the image. ``unseen`` is the
    distance to the nearest place without a measurement.
    """
    shape = cavity_shape()
    near = np.flatnonzero((np.abs(distance) < 16) & (np.abs(distance) < unseen))  # what lies closer is seen
    chosen = np.random.default_rng(152).choice(near, size=min(4000, near.size), replace=False)
    all_places = work.points(np.stack(np.unravel_index(chosen, work.dims), axis=1))
    all_targets = distance.reshape(-1)[chosen].astype(np.float64)
    middle = np.array([0.0, -20.0, 5.0])
    # What is known about heads keeps the solution reasonable where the image shows only a part
    spread = np.array([40, 40, 40, 0.4, 0.2, 0.2, 0.12, 0.12, 0.12, 0.06, 0.06, 0.06])
    typical = np.zeros(12)
    typical[6:9] = np.log(SCALE)

    def improve(start: npt.NDArray[np.float64], count: int, steps: int) -> Any:
        places, target = all_places[:count], all_targets[:count]
        weight = np.sqrt(len(places)) * 0.5

        def misfit(p: npt.NDArray[np.float64]) -> npt.NDArray[np.float64]:
            size = np.exp(p[6:9].mean())
            found = shape.at(apply_affine(_matrix(p, center, middle), places)) / size - target
            return np.concatenate([found, weight * (p - typical) / spread])

        return optimize.least_squares(
            misfit, start, loss="soft_l1", f_scale=3.0, x_scale=spread, max_nfev=steps, xtol=1e-4, ftol=1e-4
        )

    # A few places tell which way the head is tilted, many of them where exactly it lies
    best = None
    for pitch in (0.0, -0.4, 0.4):
        start = typical.copy()
        start[3] = pitch
        found = improve(start, 500, 25)
        if best is None or found.cost < 0.98 * best.cost:
            best = found
    assert best is not None
    best = improve(best.x, len(all_places), 25)
    return Fit(_matrix(best.x, center, middle), float(np.median(np.abs(best.fun[: len(all_places)]))))


# ------------------------------------------------------------------------- maps of the template


@lru_cache(maxsize=4)
def distance_to(*labels: int) -> Shape:
    """Signed distance to a set of labels, at every place of the template."""
    source = atlas()
    return Shape(signed_distance(np.isin(source.labels, labels)), source.affine)


@lru_cache(maxsize=1)
def distance_to_cisterns() -> Shape:
    """Distance to the fluid around the brain, as opposed to the fluid in the ventricles."""
    source = atlas()
    inside = ndimage.zoom(cavity_shape().values, 2, order=1, grid_mode=True, mode="nearest")
    inside = inside[tuple(slice(0, n) for n in source.labels.shape)] < -1.0
    # Thin sheets without a label, such as the septum between the lateral ventricles, are no cisterns
    return Shape(signed_distance(largest(open_up(inside & (source.labels == 0), 1.2))), source.affine)


@lru_cache(maxsize=1)
def territories() -> npt.NDArray[np.uint8]:
    """The labels of the brain, spread to the voxels between and around them.

    So the cortex of a patient gets a label where the average head has a sulcus.
    """
    labels = np.where(atlas().labels == VENTRICLES, 0, atlas().labels)
    nearest = ndimage.distance_transform_edt(labels == 0, return_distances=False, return_indices=True)
    found: npt.NDArray[np.uint8] = labels[tuple(nearest)]
    return found


def lay_over(shape: Shape, work: Work, to_template: Affine) -> Field:
    """A map of the template on the grid of a patient, for an affine transform."""
    matrix = np.linalg.inv(shape.affine) @ to_template @ work.affine
    found: Field = ndimage.affine_transform(
        shape.values,
        matrix[:3, :3],
        offset=matrix[:3, 3],
        output_shape=work.dims,
        order=1,
        mode="nearest",
        prefilter=False,
    )
    return found


# ---------------------------------------------------------------------- comparing gray values


class Placement:
    """Where every voxel of a patient's grid lies on the template."""

    def __init__(self, work: Work, matrix: Affine, shift: npt.NDArray[np.float32] | None = None) -> None:
        """``matrix`` leads from RAS positions of the patient to those of the template. ``shift`` holds
        a displacement in mm for every voxel, (3, ...), which is added before."""
        self.work, self.matrix = work, matrix
        place = np.stack(work.coordinates(np.eye(4) if shift is not None else matrix))
        if shift is not None:
            place += shift
            place = np.einsum("rc,c...->r...", matrix[:3, :3].astype(np.float32), place)
            place += matrix[:3, 3].astype(np.float32).reshape(3, 1, 1, 1)
        self.position: npt.NDArray[np.float32] = place  # in mm on the template, (3, ...)

    def carry(
        self,
        values: npt.NDArray[Any],
        affine: Affine,
        *,
        order: int = 1,
        fill: float = 0.0,
        only: npt.NDArray[np.intp] | None = None,
    ) -> Field:
        """A map of the template on the grid of the patient, or at the voxels ``only`` (flat indices)."""
        step, origin = np.diag(affine)[:3], affine[:3, 3]  # maps of the template run along the axes
        place = self.position.reshape(3, -1)
        count = place.shape[1] if only is None else len(only)
        result = np.empty(count, dtype=np.float32)

        def one(part: slice) -> None:
            chosen = place[:, part] if only is None else place[:, only[part]]
            index = [(chosen[a] - np.float32(origin[a])) / np.float32(step[a]) for a in range(3)]
            ndimage.map_coordinates(
                values, index, output=result[part], order=order, mode="constant", cval=fill, prefilter=False
            )

        size = 1_000_000
        with ThreadPoolExecutor(THREADS) as pool:
            list(pool.map(one, (slice(start, start + size) for start in range(0, count, size))))
        return result if only is not None else result.reshape(self.work.dims)


def _smoothed(template: npt.NDArray[np.uint8], sigma: float) -> sitk.Image:
    """An image of the template at 2 mm."""
    values = ndimage.gaussian_filter(template.astype(np.float32), sigma)[::2, ::2, ::2]
    return to_sitk(values, atlas().affine @ np.diag([2.0, 2.0, 2.0, 1.0]))


def _metric(zone: sitk.Image, samples: float) -> sitk.ImageRegistrationMethod:
    """Mutual information, which allows the same tissue to be bright in one image and dark in the other."""
    voxels = np.count_nonzero(sitk.GetArrayViewFromImage(zone))
    method = sitk.ImageRegistrationMethod()
    method.SetNumberOfThreads(THREADS)
    method.SetMetricAsMattesMutualInformation(40)
    method.SetMetricFixedMask(zone)
    method.SetMetricSamplingStrategy(method.RANDOM)
    method.SetMetricSamplingPercentage(float(np.clip(samples / max(voxels, 1), 0.02, 1.0)), 20_240)
    method.SetInterpolator(sitk.sitkLinear)
    return method


def _to_matrix(transform: Any) -> Affine:
    matrix = np.eye(4)
    linear = np.array(transform.GetMatrix()).reshape(3, 3)
    center, shift = np.array(transform.GetCenter()), np.array(transform.GetTranslation())
    matrix[:3, :3] = linear
    matrix[:3, 3] = shift + center - linear @ center
    return matrix


def align(work: Work, values: Field, head: Bits, template: npt.NDArray[np.uint8]) -> tuple[Affine, float]:
    """The affine transform to the template with the highest mutual information.

    Starts from the top and the middle of the head, tilted forward, straight and tilted backward.
    """
    moving, fixed = _smoothed(template, 1.0), to_sitk(values, work.affine)
    zone = to_sitk(grow(head, 8.0, work.step).astype(np.uint8), work.affine)
    places = work.points(np.argwhere(head))
    top = float(np.percentile(places[:, 2], 99.7))
    upper = places[places[:, 2] > top - 130]
    middle = np.array([np.median(upper[:, 0]), (upper[:, 1].min() + upper[:, 1].max()) / 2, top - 75.0])
    target = np.array([0.0, -20.0, 95.0 - 75.0 * SCALE])

    best: tuple[float, Any] | None = None
    for pitch in (0.0, -0.3, 0.3):
        start = sitk.Similarity3DTransform()
        start.SetCenter([float(v) for v in middle])
        start.SetRotation((1.0, 0.0, 0.0), pitch)
        start.SetScale(SCALE)
        start.SetTranslation([float(v) for v in target - middle])
        method = _metric(zone, 15_000)
        method.SetShrinkFactorsPerLevel([2])
        method.SetSmoothingSigmasPerLevel([4.0])
        method.SmoothingSigmasAreSpecifiedInPhysicalUnitsOn()
        method.SetOptimizerAsRegularStepGradientDescent(6.0, 0.1, 60, 0.6, 1e-7)
        method.SetOptimizerScalesFromPhysicalShift()
        method.SetInitialTransform(start, inPlace=True)
        method.Execute(fixed, moving)
        found = method.GetMetricValue()
        if best is None or found < best[0]:
            best = found, start
    assert best is not None
    matrix = _to_matrix(best[1])
    affine = sitk.AffineTransform(3)
    affine.SetCenter([float(v) for v in middle])
    affine.SetMatrix([float(v) for v in matrix[:3, :3].reshape(-1)])
    affine.SetTranslation([float(v) for v in matrix[:3, 3] + matrix[:3, :3] @ middle - middle])
    for shrink, sigma in ((2, 2.0), (1, 0.0)):
        method = _metric(zone, 40_000)
        method.SetShrinkFactorsPerLevel([shrink])
        method.SetSmoothingSigmasPerLevel([sigma])
        method.SmoothingSigmasAreSpecifiedInPhysicalUnitsOn()
        method.SetOptimizerAsRegularStepGradientDescent(2.0 * shrink, 0.01 * shrink, 100, 0.6, 1e-7)
        method.SetOptimizerScalesFromPhysicalShift()
        method.SetInitialTransform(affine, inPlace=True)
        method.Execute(fixed, moving)
    return _to_matrix(affine), -float(method.GetMetricValue())


def bend(
    work: Work,
    values: Field,
    zone: Bits,
    template: npt.NDArray[np.uint8],
    matrix: Affine,
    distance: float = 70.0,
    share: float = 0.7,
) -> tuple[npt.NDArray[np.float32], float]:
    """A smooth displacement on top of the affine transform, on the grid of the patient in mm.

    ``zone`` is where the images are compared. The control points are far apart and only a share of
    the displacement is used, so that a tumor cannot pull healthy structures toward itself.
    """
    affine = sitk.AffineTransform(3)
    affine.SetMatrix([float(v) for v in matrix[:3, :3].reshape(-1)])
    affine.SetTranslation([float(v) for v in matrix[:3, 3]])
    fixed = to_sitk(values, work.affine)
    mesh = [int(n) for n in np.maximum(np.rint(np.array(work.dims) * work.step / distance), 2)]
    spline = sitk.BSplineTransformInitializer(fixed, mesh, 3)
    method = _metric(to_sitk(zone.astype(np.uint8), work.affine), 60_000)
    method.SetMovingInitialTransform(affine)
    method.SetInitialTransform(spline, inPlace=True)
    method.SetShrinkFactorsPerLevel([1])
    method.SetSmoothingSigmasPerLevel([0.0])
    method.SetOptimizerAsLBFGS2(numberOfIterations=20, solutionAccuracy=1e-4, deltaConvergenceTolerance=1e-5)
    method.Execute(fixed, _smoothed(template, 0.8))
    to_field = sitk.TransformToDisplacementFieldFilter()
    to_field.SetNumberOfThreads(THREADS)
    to_field.SetReferenceImage(fixed)
    # The transform runs along the axes of space, so the vectors need no rotation
    field = sitk.GetArrayFromImage(to_field.Execute(spline)).astype(np.float32)
    return share * np.moveaxis(field.transpose(2, 1, 0, 3), -1, 0), -float(method.GetMetricValue())
