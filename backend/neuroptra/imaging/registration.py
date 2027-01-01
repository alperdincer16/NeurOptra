"""Aligning two scans of the same patient, with checks that say when the result cannot be trusted.

The transform is found by maximizing the mutual information of both images (Mattes estimator),
because the same tissue has different brightness on CT and on each MR sequence:

1. a coarse search over many starting poses, since the optimizer only finds a nearby optimum,
2. rigid refinement at increasing resolution,
3. optionally an affine and then a B-spline refinement.

Mutual information always finds *some* best pose, even for images of different body parts. The
reported quality therefore rests on evidence beyond the metric: a second, independent
registration with swapped roles must lead to the same transform, the heads must cover each
other, the optimum must be distinct, the mirror image must fit worse, and the transform must be
anatomically plausible.
Everything is seeded and summed in a fixed order: the same images give the same result, bit for bit.
"""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass
from typing import Any, Literal

import numpy as np
import numpy.typing as npt
import SimpleITK as sitk
from scipy import ndimage, optimize
from scipy.spatial.transform import Rotation

from neuroptra.imaging.geometry import apply_affine, bounding_box, isotropic_grid, spacing_of, to_sitk
from neuroptra.imaging.types import (
    ORIGINAL_FRAME,
    Affine,
    DataWarning,
    ImagingError,
    Progress,
    RegistrationResult,
    ScaledProgress,
    Volume,
)

ALGORITHM = {"name": "Mutual information registration", "version": "1.4"}
METRIC = "Mutual information (higher is better)"
Mode = Literal["rigid", "affine", "deformable"]

_WORK_MM = 2.0  # voxel size of the images the optimizer works on
_SAMPLES = 60_000  # per step of the optimizer
_BINS = 32

Points = npt.NDArray[np.float64]
Values = npt.NDArray[np.float32]


@dataclass(slots=True)
class _Scan:
    """One image prepared for registration: isotropic, clipped, with a mask of the patient."""

    values: Values  # 0..1
    affine: Affine
    head: npt.NDArray[np.bool_]
    image: sitk.Image
    zone: sitk.Image  # the patient and a margin around it, where the metric is sampled
    field: npt.NDArray[np.bool_]  # voxels that the original image really covers
    spacing: npt.NDArray[np.float64]  # of the original image

    @property
    def points(self) -> Points:
        """Positions of the patient's voxels in mm."""
        return apply_affine(self.affine, np.argwhere(self.head))

    @property
    def size(self) -> float:
        """Tissue volume in cubic millimeters."""
        return float(np.count_nonzero(self.head)) * float(np.prod(spacing_of(self.affine)))

    def sample(self, points: Points) -> tuple[Values, npt.NDArray[np.bool_]]:
        """Interpolated values at positions, and which positions the image covers."""
        index = apply_affine(np.linalg.inv(self.affine), points).T
        inside = np.all((index > -0.5) & (index < np.array(self.values.shape)[:, None] - 0.5), axis=0)
        found: Values = ndimage.map_coordinates(self.values, index, order=1, mode="nearest", prefilter=False)
        covered = np.zeros(len(points), dtype=bool)
        nearest = np.rint(index[:, inside]).astype(int)
        covered[inside] = self.field[tuple(nearest)]
        return found, covered


# --------------------------------------------------------------------------------- preparation


def _patient(values: npt.NDArray[Any], is_ct: bool) -> npt.NDArray[np.bool_]:
    """The largest connected body in the image, without holes."""
    if is_ct:
        body = values > -300
        body = ndimage.binary_opening(body, iterations=2)  # lets go of the table and the head rest
    else:
        smooth = ndimage.gaussian_filter(values.astype(np.float32), 1.0)
        top = float(np.percentile(smooth, 99.5))
        if top <= float(smooth.min()):
            raise ImagingError("empty_volume", "One of the images shows no contrast and cannot be aligned.")
        histogram, edges = np.histogram(np.clip(smooth, None, top), 128)
        body = smooth > 0.5 * _otsu(histogram, edges)
    labels, count = ndimage.label(body)
    if count == 0:
        raise ImagingError("empty_volume", "No tissue was found in one of the images.")
    sizes = np.bincount(labels.reshape(-1))
    sizes[0] = 0
    body = ndimage.binary_closing(np.pad(labels == int(sizes.argmax()), 3), iterations=2)[3:-3, 3:-3, 3:-3]
    for axis in range(3):  # cavities that are open at the border of the scan only
        planes = np.moveaxis(body, axis, 0)
        for plane in planes:
            plane[:] = ndimage.binary_fill_holes(plane)
    result: npt.NDArray[np.bool_] = body
    return result


def _otsu(histogram: npt.NDArray[Any], edges: npt.NDArray[Any]) -> float:
    """Threshold that separates a histogram best into two groups."""
    middle = (edges[:-1] + edges[1:]) / 2
    weight = np.cumsum(histogram)
    total = np.cumsum(histogram * middle)
    with np.errstate(divide="ignore", invalid="ignore"):
        between = (total[-1] * weight / weight[-1] - total) ** 2 / (weight * (weight[-1] - weight))
    return float(middle[int(np.nanargmax(between[:-1]))])


def _prepare(volume: Volume, step: float) -> _Scan:
    data = volume.data[..., 0] if volume.data.ndim == 4 else volume.data
    if min(data.shape) < 3:
        raise ImagingError("too_few_slices", "An image with fewer than three slices cannot be aligned.")
    is_ct = volume.modality == "CT" and volume.unit == "HU"
    values = np.nan_to_num(np.asarray(data, dtype=np.float32))
    spacing = spacing_of(volume.affine)
    # Averages what the coarser grid cannot show, instead of picking single voxels
    values = ndimage.gaussian_filter(values, np.where(spacing < step, 0.42 * step / spacing, 0.0))
    dims, grid = isotropic_grid(volume.dims, volume.affine, step)
    index = np.linalg.inv(volume.affine) @ grid
    outside = -1024.0 if is_ct else 0.0
    work = ndimage.affine_transform(
        values, index[:3, :3], index[:3, 3], output_shape=dims, order=1, mode="nearest", prefilter=False
    )
    field = _covered(dims, index, volume.dims)
    work[~field] = outside
    head = _patient(work, is_ct) & field
    box = bounding_box(head, margin=round(16 / step))
    if box is None or np.count_nonzero(head) * step**3 < 20_000:  # 20 ml
        raise ImagingError("too_little_tissue", "One of the images shows too little tissue to be aligned.")
    work, head, field = work[box], head[box], field[box]
    grid = grid.copy()
    grid[:3, 3] = apply_affine(grid, np.array([part.start for part in box], dtype=float))
    if is_ct:
        # Soft tissue spans 100 of 4000 units; it gets a fair share of the scale
        level = np.interp(work, [-1000, -200, -100, 0, 100, 300, 1500], [0, 0.08, 0.2, 0.42, 0.7, 0.8, 1])
    else:
        low, high = np.percentile(work[head], [0.5, 99.5])
        low = min(float(low), 0.0) if work.min() < 0 else 0.0
        level = np.clip((work - low) / max(float(high) - low, 1e-6), 0, 1)
    level = level.astype(np.float32)
    zone = ndimage.binary_dilation(head, iterations=max(1, round(8 / step))) & field
    return _Scan(
        level, grid, head, to_sitk(level, grid), to_sitk(zone.astype(np.uint8), grid), field, spacing
    )


def _covered(
    dims: tuple[int, int, int], index: Affine, source: tuple[int, int, int]
) -> npt.NDArray[np.bool_]:
    """Voxels of a grid whose centers lie inside the source image."""
    axes = [np.arange(n, dtype=np.float64) for n in dims]
    inside = np.ones(dims, dtype=bool)
    for row in range(3):
        place = (
            index[row, 0] * axes[0][:, None, None]
            + index[row, 1] * axes[1][None, :, None]
            + index[row, 2] * axes[2][None, None, :]
            + index[row, 3]
        )
        inside &= (place > -0.5) & (place < source[row] - 0.5)
    return inside


# --------------------------------------------------------------------------- mutual information


def _information(a: Values, b: Values) -> float:
    """Mutual information in bits of paired samples in 0..1, with linear binning."""
    if len(a) < 200:
        return 0.0
    joint = np.zeros(_BINS * _BINS)
    x, y = a * (_BINS - 1), b * (_BINS - 1)
    left, low = np.minimum(x.astype(int), _BINS - 2), np.minimum(y.astype(int), _BINS - 2)
    u, v = x - left, y - low
    for dx, wx in ((0, 1 - u), (1, u)):
        for dy, wy in ((0, 1 - v), (1, v)):
            joint += np.bincount((left + dx) * _BINS + low + dy, wx * wy, minlength=joint.size)
    table = joint.reshape(_BINS, _BINS) / joint.sum()
    expected = table.sum(axis=1, keepdims=True) * table.sum(axis=0, keepdims=True)
    filled = table > 0
    return float((table[filled] * np.log2(table[filled] / expected[filled])).sum())


@dataclass(slots=True)
class _Judge:
    """Measures how well two scans fit under a transform, on fixed sample points."""

    fixed: _Scan
    moving: _Scan
    points: Points
    values: Values

    @classmethod
    def of(cls, fixed: _Scan, moving: _Scan, count: int, offset: float = 0.5) -> _Judge:
        """Takes about ``count`` samples, evenly spread over the patient and a margin around it.

        They lie between the voxel centers. Otherwise a pose that puts both voxel grids on top of
        each other would look better than it is, because nothing is blurred by interpolation.
        """
        zone = sitk.GetArrayViewFromImage(fixed.zone).transpose(2, 1, 0) > 0
        stride = max(1, round((np.count_nonzero(zone) / count) ** (1 / 3)))
        start = int(offset * stride) % stride
        chosen = np.zeros_like(zone)
        chosen[start::stride, start::stride, start::stride] = True
        index = np.argwhere(zone & chosen).astype(np.float64)
        index += np.random.default_rng(20_240).uniform(-0.5, 0.5, index.shape)
        points = apply_affine(fixed.affine, index)
        return cls(fixed, moving, points, fixed.sample(points)[0])

    def __call__(self, matrix: Affine) -> tuple[float, float]:
        """Mutual information where both images exist, and the share of samples that has both."""
        return self.mapped(apply_affine(matrix, self.points))

    def mapped(self, points: Points) -> tuple[float, float]:
        """The same for sample points that were already moved into the moving image."""
        found, covered = self.moving.sample(points)
        return _information(self.values[covered], found[covered]), float(covered.mean())


# ------------------------------------------------------------------------------------- search


def _pose(parameters: npt.NDArray[np.float64], center: Points, target: Points) -> Affine:
    """Rotation (degrees) about ``center``, then a shift from there to ``target`` and beyond."""
    matrix = np.eye(4)
    matrix[:3, :3] = Rotation.from_euler("xyz", parameters[:3], degrees=True).as_matrix()
    matrix[:3, 3] = target + parameters[3:] - matrix[:3, :3] @ center
    return matrix


def _search(small: _Scan, large: _Scan, second: bool, thorough: bool = False) -> Affine:
    """The most promising starting pose, from the smaller to the larger scan.

    The scanner's own placement is one candidate; the others put the smaller patient volume at
    different heights of the larger one, each with several head positions. The second search uses
    other samples and other starting poses, so that it is an independent opinion.

    The thorough search also varies the place from back to front and follows more candidates, but
    not more than two at one place. Thin slabs of a large body part need it.
    """
    judge = _Judge.of(small, large, 6_000, 0.0 if second else 0.5)
    center, target = small.points.mean(axis=0), large.points.mean(axis=0)
    bottom, top = np.percentile(large.points[:, 2], [0.5, 99.5])
    low, high = np.percentile(small.points[:, 2], [0.5, 99.5]) - center[2]
    room = np.array([bottom - low, top - high]) - target[2]  # both ends flush
    reach = max(45.0, 0.5 * (high - low))
    step = 18.0 if second else 22.0
    lifts = np.arange(room.min() - reach, room.max() + reach, step) + (step / 2 if second else 0.0)
    depths = [0.0]
    if thorough:
        depths = [-37.5, -12.5, 12.5, 37.5] if second else [-50.0, -25.0, 0.0, 25.0, 50.0]

    def cost(parameters: npt.NDArray[np.float64], base: Points) -> float:
        information, share = judge(_pose(parameters, center, base))
        # Information from a sliver of the images is worth little
        return -information * min(1.0, share / 0.6)

    angle = 12.0 if second else 15.0
    grid = np.array(list(np.ndindex(3, 3, 3)), dtype=float) - 1
    turns = [angle * turn for turn in grid[np.argsort(np.abs(grid).sum(axis=1), kind="stable")]]
    # The width of a body part is centered in most scans, its height is not
    places = [(center, 0.0, 0.0), *((target, depth, lift) for lift in lifts.tolist() for depth in depths)]
    starts: list[tuple[float, npt.NDArray[np.float64], Points]] = []
    for base, depth, lift in places:
        here = [np.concatenate([turn, [0.0, depth, lift]]) for turn in turns]
        found_here = [(cost(parameters, base), parameters, base) for parameters in here]
        starts += sorted(found_here, key=lambda item: item[0])[:2] if thorough else found_here
    starts.sort(key=lambda item: item[0])

    def improve(start: npt.NDArray[np.float64], base: Points, size: float, steps: int) -> Any:
        simplex = np.vstack([start, start + size * np.diag([8.0, 8, 8, 10, 10, 10])])
        options = {"initial_simplex": simplex, "maxfev": steps, "xatol": 0.2, "fatol": 1e-4}
        return optimize.minimize(cost, start, args=(base,), method="Nelder-Mead", options=options)

    # Many candidates get a short run, the best of them a long one
    many, few = (40, 8) if thorough else (8, 3)
    short = [(improve(parameters, base, 1.0, 80), base) for _, parameters, base in starts[:many]]
    short.sort(key=lambda item: float(item[0].fun))
    long = [(improve(found.x, base, 0.5, 180), base) for found, base in short[:few]]
    found, base = min(long, key=lambda item: float(item[0].fun))
    return _pose(found.x, center, base)


def _mirrored(scan: _Scan) -> _Scan:
    """The same scan with its sides swapped. The search does not mind where the mirror stands."""
    values, head, field = scan.values[::-1].copy(), scan.head[::-1].copy(), scan.field[::-1].copy()
    zone = sitk.GetArrayViewFromImage(scan.zone).transpose(2, 1, 0)[::-1].copy()
    grid = scan.affine
    return _Scan(values, grid, head, to_sitk(values, grid), to_sitk(zone, grid), field, scan.spacing)


def _cut_out(scan: _Scan, points: Points, margin: float) -> _Scan:
    """The part of a scan around some positions, for example the head of a whole-body scan."""
    index = apply_affine(np.linalg.inv(scan.affine), points)
    pad = margin / float(spacing_of(scan.affine)[0])
    shape = np.array(scan.values.shape)
    low = np.clip(np.floor(index.min(axis=0) - pad), 0, shape - 8).astype(int)
    high = np.clip(np.ceil(index.max(axis=0) + pad) + 1, low + 8, shape).astype(int)
    box = tuple(slice(int(a), int(b)) for a, b in zip(low, high, strict=True))
    if np.prod(high - low) > 0.8 * np.prod(shape):
        return scan
    grid = scan.affine.copy()
    grid[:3, 3] = apply_affine(grid, low.astype(float))
    values, head, field = scan.values[box], scan.head[box], scan.field[box]
    zone = sitk.GetArrayViewFromImage(scan.zone).transpose(2, 1, 0)[box]
    return _Scan(values, grid, head, to_sitk(values, grid), to_sitk(zone, grid), field, scan.spacing)


# ---------------------------------------------------------------------------------- refinement


def _method(fixed: _Scan, shrink: int, samples: int = _SAMPLES) -> sitk.ImageRegistrationMethod:
    voxels = np.count_nonzero(sitk.GetArrayViewFromImage(fixed.zone)) / shrink**3
    share = float(np.clip(samples / voxels, 0.02, 0.6))
    method = sitk.ImageRegistrationMethod()
    # Several threads add up the metric in changing order. The optimizer magnifies the rounding: two
    # runs on the same CT and MR ended up to 0.4 mm apart, one "good" and the other "review".
    method.SetNumberOfWorkUnits(1)
    method.SetMetricAsMattesMutualInformation(48)
    method.SetMetricFixedMask(fixed.zone)
    method.SetMetricSamplingStrategy(method.RANDOM)
    method.SetMetricSamplingPercentage(share, 20_240)  # fixed seed
    method.SetInterpolator(sitk.sitkLinear)
    return method


def _as_itk(matrix: Affine, center: Points, rigid: bool) -> sitk.Transform:
    transform: Any = sitk.VersorRigid3DTransform() if rigid else sitk.AffineTransform(3)
    transform.SetCenter([float(v) for v in center])
    transform.SetMatrix(
        [float(v) for v in matrix[:3, :3].reshape(-1)], 1e-6
    ) if rigid else transform.SetMatrix([float(v) for v in matrix[:3, :3].reshape(-1)])
    transform.SetTranslation([float(v) for v in matrix[:3, 3] + matrix[:3, :3] @ center - center])
    return transform


def _as_matrix(transform: Any) -> Affine:
    matrix = np.eye(4)
    linear = np.array(transform.GetMatrix()).reshape(3, 3)
    center, shift = np.array(transform.GetCenter()), np.array(transform.GetTranslation())
    matrix[:3, :3] = linear
    matrix[:3, 3] = shift + center - linear @ center
    return matrix


_STEP_MM = 1.5  # the first step of the optimizer, for each time that the image was shrunk
_SIZES = (0.8, 1.25)  # further than any change of size that is accepted (_SCALE)
_CLEARLY_LESS = 0.98  # of the similarity. A smaller loss says little, the optimizer measures on other samples


def _refine(
    fixed: _Scan, moving: _Scan, start: Affine, rigid: bool, report: Callable[[float], None]
) -> Affine:
    """Climbs to the optimum of the mutual information next to ``start``.

    With sizes to change, a first step can leave that optimum behind for good. Smaller ones stay near it.
    If they leave it as well, ``start`` is the better position, with the size as it was.
    """
    found = _climb(fixed, moving, start, rigid, _STEP_MM, report)
    if rigid or not _ran_away(judge := _Judge.of(fixed, moving, 20_000), start, found):
        return found
    found = _climb(fixed, moving, start, rigid, _STEP_MM / 3, lambda done: report(1.0))
    return start if judge(found)[0] < _CLEARLY_LESS * judge(start)[0] else found


def _ran_away(judge: _Judge, start: Affine, found: Affine) -> bool:
    sizes = np.linalg.svd(found[:3, :3], compute_uv=False)
    return bool(sizes.max() > _SIZES[1] or sizes.min() < _SIZES[0] or judge(found)[0] < judge(start)[0])


def _climb(
    fixed: _Scan,
    moving: _Scan,
    start: Affine,
    rigid: bool,
    step_mm: float,
    report: Callable[[float], None],
) -> Affine:
    transform = _as_itk(start, fixed.points.mean(axis=0), rigid)
    levels = ((3, 3.0), (2, 1.5), (1, 0.0)) if rigid else ((2, 1.5), (1, 0.0))
    for number, (shrink, sigma) in enumerate(levels):
        report(number / len(levels))
        method = _method(fixed, shrink)
        method.SetShrinkFactorsPerLevel([shrink])
        method.SetSmoothingSigmasPerLevel([sigma])
        method.SmoothingSigmasAreSpecifiedInPhysicalUnitsOn()
        method.SetOptimizerAsRegularStepGradientDescent(
            learningRate=step_mm * shrink,
            minStep=0.004 * shrink,
            numberOfIterations=120,
            relaxationFactor=0.6,
            gradientMagnitudeTolerance=1e-7,
        )
        method.SetOptimizerScalesFromPhysicalShift()
        method.SetInitialTransform(transform, inPlace=True)
        method.Execute(fixed.image, moving.image)
    return _as_matrix(transform)


# ------------------------------------------------------------------------------- deformation


@dataclass(slots=True)
class _Warp:
    """An affine transform followed (from the fixed side: preceded) by a B-spline displacement."""

    matrix: Affine
    spline: sitk.BSplineTransform | None = None

    def __call__(self, points: Points) -> Points:
        """Positions in the moving image for positions in the fixed image."""
        moved = points if self.spline is None else points + self.displacement(points)
        return apply_affine(self.matrix, moved)

    def displacement(self, points: Points) -> Points:
        assert self.spline is not None
        return _spline_displacement(self.spline, points)


def _spline_displacement(spline: sitk.BSplineTransform, points: Points) -> Points:
    """Displacement of many points at once from the control grid (cubic B-spline)."""
    found = np.zeros_like(points)
    for axis, image in enumerate(spline.GetCoefficientImages()):
        coefficients = sitk.GetArrayViewFromImage(image).transpose(2, 1, 0)
        origin, spacing = np.array(image.GetOrigin()), np.array(image.GetSpacing())
        direction = np.array(image.GetDirection()).reshape(3, 3)
        index = ((points - origin) @ direction / spacing).T
        found[:, axis] = ndimage.map_coordinates(
            coefficients, index, order=3, mode="constant", cval=0.0, prefilter=False
        )
    return found


def _deform(
    fixed: _Scan, moving: _Scan, matrix: Affine, report: Callable[[float], None]
) -> sitk.BSplineTransform:
    """A smooth displacement (control points about 30 mm apart) on top of an affine transform."""
    extent = np.array(fixed.image.GetSize()) * np.array(fixed.image.GetSpacing())
    mesh = [int(n) for n in np.maximum(np.rint(extent / 60.0), 2)]
    spline = sitk.BSplineTransformInitializer(fixed.image, mesh, 3)
    affine: Any = _as_itk(matrix, fixed.points.mean(axis=0), rigid=False)
    # Finer images would cost ten times as much and gain nothing at this distance of control points
    method = _method(fixed, 2, 20_000)
    method.SetMovingInitialTransform(affine)
    method.SetInitialTransformAsBSpline(spline, inPlace=True, scaleFactors=[1, 2])
    method.SetShrinkFactorsPerLevel([2, 2])
    method.SetSmoothingSigmasPerLevel([2.0, 0.0])
    method.SmoothingSigmasAreSpecifiedInPhysicalUnitsOn()
    method.SetOptimizerAsLBFGS2(numberOfIterations=12, solutionAccuracy=1e-4, deltaConvergenceTolerance=1e-4)
    steps = [0]

    def tick() -> None:
        steps[0] += 1
        report(min(0.95, steps[0] / 24))

    method.AddCommand(sitk.sitkIterationEvent, tick)
    method.Execute(fixed.image, moving.image)
    return spline


# ------------------------------------------------------------------------------------ evidence


@dataclass(slots=True)
class _Evidence:
    """Everything the verdict rests on."""

    before: float
    after: float
    overlap: float  # of the smaller patient volume that both images show at the same place
    outline: float  # Dice of the patient outlines where both images exist
    contrast: float  # relative loss of mutual information when the pose is disturbed
    mirrored: float  # mutual information of the mirror image at its own best pose, relative
    consistency: float | None  # mm between the results of both directions


def _agreement(fixed: _Scan, moving: _Scan, warp: _Warp) -> tuple[float, float]:
    """Overlap and outline agreement of the two patients."""
    index = np.argwhere(fixed.field)[::3]
    points = apply_affine(fixed.affine, index)
    there = apply_affine(np.linalg.inv(moving.affine), warp(points))
    cell = np.rint(there).astype(int)
    seen = np.all((cell >= 0) & (cell < np.array(moving.head.shape)), axis=1)
    own = fixed.head[tuple(index.T)]
    covered, other = np.zeros(len(index), dtype=bool), np.zeros(len(index), dtype=bool)
    covered[seen] = moving.field[tuple(cell[seen].T)]
    other[seen] = moving.head[tuple(cell[seen].T)]
    both = float(np.count_nonzero(own & other))
    scale = 3 * abs(np.linalg.det(fixed.affine[:3, :3]))
    smaller = min(
        np.count_nonzero(own) * scale,
        np.count_nonzero(moving.head) * abs(np.linalg.det(moving.affine[:3, :3])),
    )
    common = np.count_nonzero(own & covered) + np.count_nonzero(other & covered)
    return min(1.0, both * scale / max(smaller, 1.0)), 2 * both / max(common, 1)


def _contrast(judge: _Judge, matrix: Affine, center: Points) -> float:
    """How much worse the images fit when they are moved by 5 mm or turned by 5 degrees."""
    best = judge(matrix)[0]
    if best <= 0:
        return 0.0
    around = []
    for axis in range(6):
        for sign in (-1, 1):
            change = np.zeros(6)
            change[axis] = 5.0 * sign
            around.append(judge(matrix @ _pose(change, center, center))[0])
    return float(1.0 - np.mean(around) / best)


# -------------------------------------------------------------------------------- the verdict

# Limits for (good, usable). Between the two a person has to look closely; beyond the second the
# result is rejected. They were set with public scans of five persons and checked with the heads of
# four others, see docs/validation/imaging.md.
_OVERLAP = (0.6, 0.2)
_OUTLINE = (0.8, 0.6)
_CONTRAST = (0.15, 0.10)
_CONSISTENCY = (1.5, 4.0)  # mm
_MIRRORED = (0.97, 1.03)
_ROTATION = (35.0, 60.0)  # degrees
_SCALE = (0.07, 0.15)  # deviation of the size from 1
_SAME_FRAME = 10.0  # mm that a patient moves within one examination
_VOLUME_CHANGE = (0.4, 0.1)  # smallest local volume ratio of a deformation
# Results for slices 12 mm apart contradicted others by up to 3 mm although all other checks were
# passed. With slices up to 6.6 mm apart, such results agreed within 1.4 mm
_SLICE_DISTANCE = 8.0  # mm
# An indistinct optimum may have a harmless reason, such as thick slices. Then these checks have to
# support it. None of 114 right pairs of real scans was indistinct, most pairs of different persons are
_SUPPORT = {
    "Left and right": "the mirror image fits about as well",
    "Both directions": "a second registration ends elsewhere",
}


@dataclass(slots=True)
class _Verdict:
    checks: list[tuple[str, bool, str]]
    failed: bool = False

    def add(self, name: str, value: float, limits: tuple[float, float], detail: str) -> None:
        """Checks a value where more is better if the first limit is the larger one."""
        good, usable = limits
        sign = 1.0 if good >= usable else -1.0
        self.checks.append((name, bool(sign * value >= sign * good), detail))
        self.failed |= not sign * value >= sign * usable

    def look_for_a_chance_fit(self) -> None:
        """Rejects an indistinct result unless both of the other independent checks support it."""
        doubts = {name for name, passed, _ in self.checks if not passed}
        against = [text for name, text in _SUPPORT.items() if name in doubts]
        if "Distinct optimum" not in doubts or not against:
            return
        self.failed = True
        text = (
            f"The best position is not distinct, and {' and '.join(against)}. This is typical of scans "
            "that show different persons or have too little in common."
        )
        self.checks.append(("Chance fit", False, text))

    @property
    def quality(self) -> Literal["good", "review", "failed"]:
        if self.failed:
            return "failed"
        return "good" if all(passed for _, passed, _ in self.checks) else "review"


def _about_sides(mirrored: float) -> str:
    worse = round(100 * (1 - mirrored))
    if mirrored <= _MIRRORED[0]:
        return f"The mirror image of the scan fits {worse}% worse, so both scans agree on left and right."
    fit = f"only {worse}% worse" if worse > 0 else "just as well" if worse == 0 else f"{-worse}% better"
    return (
        f"The mirror image of the scan fits {fit}. Left and right may be swapped in one of the files, "
        "or the scans show different persons. Check on which side a known finding lies."
    )


def _judge_result(
    evidence: _Evidence, matrix: Affine, fixed: Volume, moving: Volume, center: Points, mode: Mode
) -> _Verdict:
    """Turns the evidence into checks a user can follow. ``matrix`` maps fixed to moving."""
    verdict = _Verdict([])
    verdict.add(
        "Same region",
        evidence.overlap,
        _OVERLAP,
        f"{100 * evidence.overlap:.0f}% of the tissue in the smaller scan is found in the other one.",
    )
    verdict.add(
        "Outlines",
        evidence.outline,
        _OUTLINE,
        f"The body outlines agree by {100 * evidence.outline:.0f}% (Dice) where both scans have images.",
    )
    verdict.add(
        "Distinct optimum",
        evidence.contrast,
        _CONTRAST,
        f"Moving the images apart by 5 mm or 5 degrees lowers their similarity by "
        f"{100 * evidence.contrast:.0f}%. Scans of one person usually lose 15% or more.",
    )
    verdict.add("Left and right", evidence.mirrored, _MIRRORED, _about_sides(evidence.mirrored))
    if evidence.consistency is not None:
        verdict.add(
            "Both directions",
            evidence.consistency,
            _CONSISTENCY,
            "A second registration in the opposite direction with other starting positions ends "
            f"{evidence.consistency:.1f} mm away on average.",
        )
    verdict.checks.append(
        (
            "Similarity",
            bool(evidence.after >= evidence.before),
            f"The mutual information went from {evidence.before:.2f} to {evidence.after:.2f}."
            if evidence.after != evidence.before
            else "The images were aligned already. No position with a higher similarity was found.",
        )
    )
    rotation = matrix[:3, :3]
    left, scale, right = np.linalg.svd(rotation)
    turn = float(np.degrees(Rotation.from_matrix(left @ right).magnitude()))
    verdict.add(
        "Rotation", turn, _ROTATION, f"The scan is turned by {turn:.1f} degrees against the reference."
    )
    if mode != "rigid":
        off = float(np.abs(scale - 1).max())
        verdict.add(
            "Size",
            off,
            _SCALE,
            f"The size is changed by up to {100 * off:.1f}%. The same head should keep its size within "
            "a few percent; more points to a wrong match or a wrong voxel size.",
        )
    if not fixed.known_frames.isdisjoint(moving.known_frames):
        shift = float(np.linalg.norm(apply_affine(matrix, center) - center))
        verdict.checks.append(
            (
                "Same examination",
                bool(shift <= _SAME_FRAME),
                f"Both series share a coordinate system and were already aligned by the scanner. This "
                f"registration moves the patient by {shift:.1f} mm.",
            )
        )
    apart = max(float(spacing_of(volume.affine).max()) for volume in (fixed, moving))
    if apart > _SLICE_DISTANCE:
        verdict.checks.append(
            (
                "Slice distance",
                False,
                f"The slices of one scan are {apart:.0f} mm apart. The position may be wrong by several "
                "millimeters even if all other checks are passed.",
            )
        )
    verdict.look_for_a_chance_fit()
    return verdict


# --------------------------------------------------------------------------------- the pipeline


def _mean_pose(a: Affine, b: Affine, center: Points, rigid: bool) -> Affine:
    """Halfway between two similar transforms, compared at ``center``."""
    matrix = np.eye(4)
    if rigid:
        matrix[:3, :3] = Rotation.from_matrix(np.stack([a[:3, :3], b[:3, :3]])).mean().as_matrix()
    else:
        matrix[:3, :3] = (a[:3, :3] + b[:3, :3]) / 2
    middle = (apply_affine(a, center) + apply_affine(b, center)) / 2
    matrix[:3, 3] = middle - matrix[:3, :3] @ center
    return matrix


def _fit_of_the_mirror_image(
    fixed: _Scan, moving: _Scan, judge: _Judge, thorough: bool, progress: Progress
) -> float:
    """Mutual information after registering the moving scan with its sides swapped.

    A head is almost symmetric. If one of the files names the wrong side, both scans still fit
    well, and nothing else in the evidence shows it. The true sides fit better, though: vessels,
    folds, ventricles and lesions differ from side to side.
    """
    other = _mirrored(moving)
    progress.report(0.0, "Comparing left and right")
    pose = _refine(
        fixed,
        other,
        _search(fixed, other, False, thorough),
        True,
        lambda done: progress.report(0.4 + 0.6 * done, "Comparing left and right"),
    )
    return _Judge(fixed, other, judge.points, judge.values)(pose)[0]


def _register_twice(
    small: _Scan, large: _Scan, rigid: bool, thorough: bool, progress: Progress
) -> tuple[list[Affine], list[Affine]]:
    """Two independent registrations of the smaller to the larger scan.

    The second list holds the same poses before any change of size.
    """
    results: list[Affine] = []
    turned: list[Affine] = []
    for second in (False, True):
        window = ScaledProgress(progress, 0.5 * second, 0.5 + 0.5 * second)
        window.report(0.0, "Checking the result" if second else "Searching for the position")
        pose = _search(small, large, second, thorough)
        # The first run refines in one direction, the second in the other
        near = _cut_out(large, apply_affine(pose, small.points), 30.0)
        a, b = (near, small) if second else (small, near)
        pose = np.linalg.inv(pose) if second else pose
        stages = (True,) if rigid else (True, False)
        for number, only_turned in enumerate(stages):
            part = ScaledProgress(
                window, 0.5 + 0.5 * number / len(stages), 0.5 + 0.5 * (number + 1) / len(stages)
            )
            stage = "Checking the result" if second else "Refining the position"
            pose = _refine(
                a, b, pose, only_turned, lambda done, part=part, stage=stage: part.report(done, stage)
            )
            if only_turned:
                turned.append(np.linalg.inv(pose) if second else pose)
        results.append(np.linalg.inv(pose) if second else pose)
    return results, turned


def register(fixed: Volume, moving: Volume, mode: Mode, progress: Progress) -> RegistrationResult:
    """Finds where the moving image lies in the fixed one.

    ``matrix`` maps moving RAS to fixed RAS. In the deformable mode it is the affine part, and
    ``resampled`` holds the deformed moving image on the grid of the fixed one, unless the checks failed.
    """
    if mode not in ("rigid", "affine", "deformable"):
        raise ImagingError("bad_option", "The registration must be rigid, affine or deformable.")
    share = 0.4 if mode == "deformable" else 0.95
    progress.report(0.0, "Preparing the images")
    one = _prepare(fixed, _WORK_MM)
    progress.report(0.06 * share, "Preparing the images")
    other = _prepare(moving, _WORK_MM)
    # The smaller scan provides the samples, because all of it can be expected in the larger one
    swapped = one.size > other.size
    small, large = (other, one) if swapped else (one, other)
    points, center = small.points, small.points.mean(axis=0)

    for thorough in (False, True):
        part = (0.62, 0.86) if thorough else (0.12, 0.62)
        window = ScaledProgress(progress, part[0] * share, part[1] * share)
        results, turned = _register_twice(small, large, mode == "rigid", thorough, window)
        apart = apply_affine(results[0], points) - apply_affine(results[1], points)
        consistency = float(np.linalg.norm(apart, axis=1).mean())
        if consistency < _CONSISTENCY[1]:
            break
    near = _cut_out(large, apply_affine(results[0], points), 30.0)
    judge = _Judge.of(small, near, 40_000)
    # Judging in the full image: the placement at the start may lie outside the cut-out
    before = _Judge(small, large, judge.points, judge.values)(np.eye(4))[0]
    if consistency < _CONSISTENCY[1]:
        results.append(_mean_pose(results[0], results[1], center, mode == "rigid"))
    pose = max(results, key=lambda candidate: judge(candidate)[0])
    if before >= judge(pose)[0]:  # the images were aligned already, and nothing better was found
        pose = np.eye(4)
    after = max(before, judge(pose)[0])
    window = ScaledProgress(progress, 0.86 * share, share)
    mirrored = _fit_of_the_mirror_image(small, near, judge, thorough, window)
    mirrored /= max(1e-6, before, *(judge(candidate)[0] for candidate in turned))
    evidence = _Evidence(before, after, 0.0, 0.0, _contrast(judge, pose, center), mirrored, consistency)
    evidence.overlap, evidence.outline = _agreement(small, near, _Warp(pose))
    to_moving = np.linalg.inv(pose) if swapped else pose
    middle = apply_affine(pose, center) if swapped else center
    verdict = _judge_result(evidence, to_moving, fixed, moving, middle, mode)
    resampled = None
    if mode == "deformable" and not verdict.failed:
        resampled = _deformable(fixed, moving, one, other, to_moving, evidence, verdict, progress, share)
    progress.report(1.0, "Registration finished")
    matrix = np.linalg.inv(to_moving)
    return RegistrationResult(
        matrix,
        METRIC,
        evidence.before,
        evidence.after,
        evidence.consistency,
        evidence.overlap,
        verdict.quality,
        verdict.checks,
        resampled,
    )


def _deformable(
    fixed: Volume,
    moving: Volume,
    one: _Scan,
    other: _Scan,
    matrix: Affine,
    evidence: _Evidence,
    verdict: _Verdict,
    progress: Progress,
    start: float,
) -> Volume | None:
    """Adds a B-spline deformation in both directions, checks it, and applies the forward one if it passed."""
    a = _cut_out(one, apply_affine(np.linalg.inv(matrix), other.points), 20.0)
    b = _cut_out(other, apply_affine(matrix, a.points), 30.0)
    warps = []
    for number, (target, source, first) in enumerate(((a, b, matrix), (b, a, np.linalg.inv(matrix)))):
        part = ScaledProgress(progress, start + 0.25 * number, start + 0.25 * (number + 1))
        stage = "Checking the deformation" if number else "Fitting the deformation"
        spline = _deform(target, source, first, lambda done, part=part, stage=stage: part.report(done, stage))
        warps.append(_Warp(first, spline))
    points = a.points[:: max(1, len(a.points) // 60_000)]
    there = warps[0](points)
    inside = b.sample(there)[1]
    distance = np.linalg.norm(warps[1](there[inside]) - points[inside], axis=1)
    evidence.consistency = float(distance.mean())
    judge = _Judge.of(a, b, 40_000)
    linear = judge(matrix)[0]
    evidence.after = judge.mapped(warps[0](judge.points))[0]
    size = np.linalg.norm(warps[0].displacement(points), axis=1)
    ratio = _volume_ratio(warps[0], points)

    verdict.checks = [item for item in verdict.checks if item[0] not in ("Both directions", "Similarity")]
    verdict.add(
        "Both directions",
        evidence.consistency,
        _CONSISTENCY,
        "Deforming the images onto each other in the opposite direction ends "
        f"{evidence.consistency:.1f} mm away on average.",
    )
    better = evidence.after > linear
    verdict.checks.append(
        (
            "Similarity",
            bool(better),
            f"The mutual information went from {evidence.before:.2f} to {linear:.2f} with the affine "
            f"alignment and to {evidence.after:.2f} with the deformation."
            + ("" if better else " The deformation does not help here; use the affine alignment."),
        )
    )
    verdict.add(
        "No folding",
        float(ratio.min()),
        _VOLUME_CHANGE,
        f"The deformation moves tissue by {np.percentile(size, 95):.1f} mm at most in 95% of the head and "
        f"changes local volumes by factors of {ratio.min():.2f} to {ratio.max():.2f}.",
    )
    verdict.look_for_a_chance_fit()
    if verdict.failed:
        return None
    progress.report(start + 0.5, "Deforming the images")
    return _apply(fixed, moving, warps[0], ScaledProgress(progress, start + 0.5, 1.0))


def _volume_ratio(warp: _Warp, points: Points) -> npt.NDArray[np.float64]:
    """Determinant of the deformation gradient, by central differences."""
    step = 1.0
    columns = []
    for axis in range(3):
        offset = np.zeros(3)
        offset[axis] = step
        change = warp.displacement(points + offset) - warp.displacement(points - offset)
        columns.append(change / (2 * step) + offset / step)
    ratio: npt.NDArray[np.float64] = np.linalg.det(np.stack(columns, axis=-1))
    return ratio


def _apply(fixed: Volume, moving: Volume, warp: _Warp, progress: Progress) -> Volume:
    """The moving image on the grid of the fixed one."""
    data = moving.data[..., 0] if moving.data.ndim == 4 else moving.data
    outside = -1024.0 if moving.modality == "CT" and moving.unit == "HU" else 0.0
    source = np.asarray(data, dtype=np.float32)
    back = np.linalg.inv(moving.affine)
    result = np.empty(fixed.dims, dtype=np.float32)
    plane = np.stack(np.meshgrid(*[np.arange(n) for n in fixed.dims[:2]], indexing="ij"), axis=-1)
    index = np.concatenate([plane.reshape(-1, 2), np.zeros((plane[..., 0].size, 1))], axis=1).astype(float)
    for k in range(fixed.dims[2]):
        if k % 16 == 0:
            progress.report(k / fixed.dims[2], "Deforming the images")
        index[:, 2] = k
        place = apply_affine(back, warp(apply_affine(fixed.affine, index)))
        result[:, :, k] = ndimage.map_coordinates(
            source, place.T, order=1, mode="constant", cval=outside, prefilter=False
        ).reshape(fixed.dims[:2])
    if data.dtype.kind in "iu":
        limits = np.iinfo(data.dtype)
        result = np.clip(np.rint(result), limits.min, limits.max).astype(data.dtype)
    name = moving.description or moving.sequence
    return Volume(
        result,
        fixed.affine.copy(),
        moving.modality,
        moving.sequence,
        moving.sequence_source,
        description=f"{name} (deformed)",
        unit=moving.unit,
        source_format="derived",
        window=moving.window,
        frame_of_reference_uid=fixed.frame_of_reference_uid,
        study_uid=moving.study_uid,
        acquisition_plane=fixed.acquisition_plane,
        # It lies where the fixed series does, and nobody knows more about that place than its file says
        metadata={"derived_by": ALGORITHM, "interpolation": "linear"}
        | {
            key: value
            for key, value in fixed.metadata.items()
            if key in (ORIGINAL_FRAME, "orientation_source")
        },
        warnings=[
            DataWarning(
                "deformed",
                "warning",
                "This image was bent to fit another scan. Distances, volumes and gray values measured in it "
                "are not those of the original.",
            ),
            *(item for item in fixed.warnings if item.code in ("no_orientation", "no_position")),
        ],
        deidentified=moving.deidentified,
    )
