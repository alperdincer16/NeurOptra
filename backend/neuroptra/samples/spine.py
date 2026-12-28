"""The spinal demonstration case: a synthetic lumbar spine with an intradural tumor at L2.

Everything is built from formulas with typical measures. Nothing here belongs to a real person.
"""

from __future__ import annotations

from dataclasses import dataclass

import numpy as np
import numpy.typing as npt
from scipy import ndimage
from scipy.interpolate import PchipInterpolator

from neuroptra.imaging.types import Affine, Mask, Progress, SampleCase, Volume
from neuroptra.samples.images import Image, ramp, sampled, texture, volume, with_noise
from neuroptra.samples.shapes import Frame, Point, Space, Values, common, rod
from neuroptra.samples.vertebrae import (
    LEVELS,
    Joint,
    column,
    disc_frame,
    endplates,
    outline,
    sacral_openings,
    sacrum,
    vertebra,
)
from neuroptra.segmentation.catalogue import level_key

SPACING = (0.7, 0.7, 1.0)
DIMS = (257, 257, 251)
ORIGIN = (-89.6, -118.0, -150.0)
JOINT_GAP = 2.0  # mm between neighboring bones

NOTES = (
    "Demonstration data, not a real patient. Do not use it for clinical decisions.\n\n"
    "Everything is synthetic: vertebrae, discs, dural sac, nerve roots, vessels and the tumor are built from "
    "formulas with typical measures of an adult, and the CT and T2 images were computed from them.\n\n"
    "Simplified: muscles, abdominal organs and ligaments appear in the images only. Parts of T12 and of the "
    "pelvis are visible in the images but have no model. The sacrum ends at the lower edge of the images.\n\n"
    "Both series share one coordinate system, as if they had already been registered."
)

Part = tuple[slice, slice, slice]
Region = npt.NDArray[np.bool_]
Line = npt.NDArray[np.float64]


def grid_affine() -> Affine:
    affine = np.diag([*SPACING, 1.0])
    affine[:3, 3] = ORIGIN
    return affine


def _axis(number: int) -> Values:
    return np.arange(DIMS[number], dtype=np.float32) * np.float32(SPACING[number]) + np.float32(
        ORIGIN[number]
    )


def _block(center: Point, half: Point) -> tuple[Part, Space]:
    """The voxels of a box, and where they are."""
    part = []
    for middle, size, start, step, count in zip(center, half, ORIGIN, SPACING, DIMS, strict=True):
        first, last = (int(np.floor((middle + sign * size - start) / step)) for sign in (-1, 1))
        part.append(slice(max(first, 0), min(last + 2, count)))
    x, y, z = (_axis(number)[one] for number, one in enumerate(part))
    return (part[0], part[1], part[2]), Space(x[:, None, None], y[None, :, None], z[None, None, :])


@dataclass(frozen=True, slots=True)
class Tube:
    """A line with a radius at every point."""

    points: Line
    radii: npt.NDArray[np.float64]

    @staticmethod
    def through(points: Line, radii: npt.ArrayLike, step: float = 0.4) -> Tube:
        """A smooth line through some points."""
        length = np.r_[0, np.cumsum(np.linalg.norm(np.diff(points, axis=0), axis=1))]
        at = np.linspace(0, length[-1], int(length[-1] / step) + 1)
        line = PchipInterpolator(length, points)(at)
        line = ndimage.gaussian_filter1d(line, 2.0 / step, axis=0, mode="nearest")
        return Tube(line, np.interp(at, length, np.asarray(radii, dtype=float)))

    def paint(self, region: Region) -> None:
        for point, radius in zip(self.points, self.radii, strict=True):
            part, at = _block(point, (radius, radius, radius))
            x, y, z = (np.float32(value) for value in point)
            region[part] |= (at.x - x) ** 2 + (at.y - y) ** 2 + (at.z - z) ** 2 < radius * radius


class _Sac:
    """The dural sac: a tube along the canal that becomes narrower and ends in the sacrum."""

    # Width and depth from T12 to S1
    SIZES = ((17.5, 14.5), (18.0, 14.8), (18.5, 14.5), (18.0, 14.0), (17.0, 13.5), (15.5, 12.0), (12.0, 9.5))

    def __init__(self, frames: list[Frame]) -> None:
        places, sizes = [], []

        def add(frame: Frame, wall: float, up: float, size: tuple[float, float]) -> None:
            places.append(frame.world((0, wall - 1.6 - size[1] / 2, up)))
            sizes.append(size)

        add(frames[0], -LEVELS[0].depth / 2, 45, self.SIZES[0])
        for index, (level, frame, size) in enumerate(zip(LEVELS, frames, self.SIZES, strict=True)):
            add(frame, -level.depth / 2, 0, size)
            if index < len(LEVELS) - 1:
                between = disc_frame(frame, frames[index + 1], index)
                other = self.SIZES[index + 1]
                size = ((size[0] + other[0]) / 2, (size[1] + other[1]) / 2)
                add(between, -(level.depth + LEVELS[index + 1].depth) / 4 - 0.6, 0, size)
        end = frames[-1].world((0, sacral_openings()[1][0][1] + 1, -38))
        places.append(end)
        sizes.append((4.0, 4.0))
        points = np.array(places)
        order = np.argsort(points[:, 2])
        self.end = float(end[2])
        self._middle = PchipInterpolator(points[order, 2], points[order, 1])
        self._size = PchipInterpolator(points[order, 2], np.array(sizes)[order])

    def at(self, z: npt.ArrayLike, u: npt.ArrayLike, v: npt.ArrayLike) -> Line:
        """Points inside: u from -1 (left wall) to 1 (right wall), v from -1 (behind) to 1."""
        height = np.maximum(np.asarray(z, dtype=float), self.end)
        width, depth = np.moveaxis(self._size(height), -1, 0)
        lean = np.sqrt(1 + self._middle(height, 1) ** 2)
        y = self._middle(height) + np.asarray(v) * depth / 2 * lean
        return np.stack(
            np.broadcast_arrays(np.asarray(u) * width / 2, y, np.asarray(z, dtype=float)), axis=-1
        )

    def across(self, space: Space) -> Space:
        """Position relative to the middle of the sac, perpendicular to its course."""
        height = np.maximum(space.z, np.float32(self.end)).astype(float)
        lean = 1 / np.sqrt(1 + self._middle(height, 1) ** 2)
        y = (space.y - self._middle(height).astype(np.float32)) * lean.astype(np.float32)
        return Space(space.x, y, space.z)

    def distance(self, space: Space) -> Values:
        height = np.maximum(space.z, np.float32(self.end)).astype(float)
        width, depth = (part.astype(np.float32) / 2 for part in np.moveaxis(self._size(height), -1, 0))
        at = self.across(space)
        ratio = ((np.abs(at.x) / width) ** 2.4 + (np.abs(at.y) / depth) ** 2.4) ** np.float32(1 / 2.4)
        return common((ratio - 1) * (width + depth) / 2, np.float32(self.end) - space.z, 2)


@dataclass(frozen=True, slots=True)
class Spine:
    """The model on the grid of the CT."""

    bones: npt.NDArray[np.uint8]  # position in LEVELS plus one, and 8 for the pelvis
    depth: Image  # distance to the surface of the closest bone, negative inside
    discs: npt.NDArray[np.uint8]  # position of the vertebra above plus one
    core: Image  # 1 in the middle of a disc, 0 at its edge
    sac: Region
    near_sac: Image  # distance to the surface of the sac
    cord: Region
    roots: Region
    tumor: Region
    vessels: Region
    frames: list[Frame]


_PELVIS = ((0, -28, -100), (91, 92, 62))


def _pelvis(space: Space, around: float) -> Values:
    """A curved plate, thick near the sacrum and thinner to the front."""
    right = space.mirrored()
    bent = Space(right.x + 0.0035 * (space.y + 38) ** 2, right.y, right.z)
    sizes = ((26 + around, 8 + around), (46 + around, 4 + around))
    return rod(bent, (54, -76, -122), (104, 14, -84), (0.15, 0, 1), sizes)


def _bones(frames: list[Frame], joints: list[Joint], uneven: Image) -> tuple[npt.NDArray[np.uint8], Image]:
    bones = np.zeros(DIMS, dtype=np.uint8)
    depth = np.full(DIMS, 60, dtype=np.float32)
    for index, (level, frame) in enumerate(zip(LEVELS, frames, strict=True)):
        if index < len(LEVELS) - 1:
            part, space = _block(frame.world((0, -24, -6)), (50, 66, 46))
            found = vertebra(space, level, frame, joints[index - 1] if index else None, joints[index])
        else:
            part, space = _block(frame.world((0, -20, -24)), (66, 62, 70))
            found = sacrum(space, frame, joints[-1])
        # Joints and all other places where bones meet get a gap of the same width
        found = np.maximum(found + uneven[part], JOINT_GAP - depth[part])
        bones[part][found < 0] = index + 1
        depth[part] = np.minimum(depth[part], found)

    # Back part of the pelvis on both sides of the sacrum
    part, space = _block(*_PELVIS)
    plate = np.maximum(_pelvis(space, 0) + uneven[part], 2.5 - depth[part])
    bones[part][plate < 0] = 8
    depth[part] = np.minimum(depth[part], plate)
    return bones, depth


def _discs(frames: list[Frame], depth: Image, uneven: Image) -> tuple[npt.NDArray[np.uint8], Image]:
    """Discs that fill the space between the endplates, apart from a thin layer of cartilage."""
    discs, core = np.zeros(DIMS, dtype=np.uint8), np.zeros(DIMS, dtype=np.float32)
    for index in range(len(LEVELS) - 1):
        upper, lower = LEVELS[index], LEVELS[index + 1]
        frame = disc_frame(frames[index], frames[index + 1], index)
        width, deep = (upper.width + lower.width) / 2 + 0.6, (upper.depth + lower.depth) / 2 + 0.8
        part, world = _block(frame.center, (width / 2 + 2, deep / 2 + 8, upper.gap / 2 + 12))
        ratio, side = outline(frame.space(world), width, deep)
        below = endplates(frames[index].space(world), upper, ratio)[1]
        above = endplates(frames[index + 1].space(world), lower, ratio)[0]
        found = common(side, 1.2 - np.minimum(below, above) - uneven[part], 1.5)
        inside = np.maximum(found, 0.9 - depth[part]) < 0
        discs[part][inside] = index + 1
        core[part][inside] = np.broadcast_to(1 - ramp(ratio, 0.45, 0.85), inside.shape)[inside]
    return discs, core


def _conus(sac: _Sac, space: Space, tip: float) -> Values:
    """The end of the spinal cord."""
    share = np.clip((78 - space.z) / np.float32(78 - tip), 0, 1)
    size = np.maximum((1 - share**1.8) ** 0.8, 0.02)
    at = sac.across(space)
    ratio = np.sqrt((at.x / (4.9 * size)) ** 2 + ((at.y - 0.4) / (4.0 * size)) ** 2)
    return np.maximum((ratio - 1) * 4 * size, np.float32(tip) - space.z)


# Heights where the nerves L1 to S2 leave the cord; the first ones do so above the images
_LEAVES_CORD = (104.0, 104.0, 104.0, 88.0, 79.0, 72.0, 65.0)


def _roots(sac: _Sac, frames: list[Frame], tumor: Tumor) -> list[Tube]:
    """Nerve roots from the conus through the sac to their openings, and the filum in the middle.

    In the sac they lie next to each other along its back wall. The next one to leave is on the side.
    """
    tubes = []
    for number, start in enumerate(_LEAVES_CORD, start=1):
        for side in (1.0, -1.0):
            sacral = number >= len(LEVELS) - 1
            frame = frames[min(number, len(LEVELS) - 1)]
            opening = sacral_openings()[number - 6] if sacral else None
            leave = float(frame.world((0, 0, 9 if opening is None else opening[0][2] + 16))[2])
            z = np.linspace(start, leave, int((start - leave) / 3) + 2)
            angle = np.deg2rad(40 - 0.59 * (z - leave))  # 0 is the side, -90 the back
            angle += 0.04 * np.sin(z / 11 + 2.1 * number + side)
            from_axis = 0.78 - 0.25 * np.exp(-(start - z) / 5) * (start < 100)
            inner = tumor.around(sac.at(z, side * from_axis * np.cos(angle), from_axis * np.sin(angle)), 0.8)
            thick = 0.82 if number in (4, 5, 6) else 0.78
            if opening is None:
                outer, radii = _foramen(number)
            else:
                begin, ahead, _ = opening
                along = np.subtract(ahead, begin)
                outer = np.array([begin + share * along for share in (0.05, 0.45, 0.95, 1.25)])
                radii = [2.0, 2.8, 2.0, 1.7]
            beyond = np.array([frame.world(point * [side, 1, 1]) for point in outer])
            tubes.append(Tube.through(np.vstack([inner, beyond]), [*[thick] * len(z), *radii]))
    z = np.arange(56.0, sac.end + 4, -3.0)
    tubes.append(Tube.through(sac.at(z, 0 * z, -0.15 + 0 * z), np.full(len(z), 0.82)))
    return tubes


def _foramen(number: int) -> tuple[Line, list[float]]:
    """Course of a lumbar nerve below its pedicle, in the frame of the vertebra. Right side."""
    level = LEVELS[number]
    wall, half = -level.depth / 2, level.canal[0] / 2
    width, height, _ = level.pedicle
    below = level.back / 2 - 2.0 - height  # lower edge of the pedicle
    points = [
        (half - 2.6, wall - 6.5, below + 7),
        (half + 0.5, wall - 6.5, below - 3.0),
        (half + 0.55 * width, wall - 6.5, below - 5.5),
        (half + width + 4, wall - 3.5, below - 10),
        (half + width + 10, wall + 3, below - 19),
        (half + width + 14, wall + 8, below - 29),
    ]
    return np.array(points), [1.7, 2.1, 3.0, 2.3, 2.0, 1.7]


@dataclass(frozen=True, slots=True)
class Tumor:
    center: npt.NDArray[np.float64]
    half: tuple[float, float, float]

    def distance(self, space: Space) -> Values:
        parts = zip((space.x, space.y, space.z), self.center, self.half, strict=True)
        x, y, z = ((values - np.float32(middle)) / np.float32(size) for values, middle, size in parts)
        return (np.sqrt(x * x + y * y + z * z) - 1) * np.float32(min(self.half))

    def around(self, line: Line, radius: float) -> Line:
        """A line that is pushed aside by the tumor."""
        offset = (line - self.center) / np.add(self.half, (radius, radius, radius + 5))
        room = np.sqrt(np.clip(1 - offset[:, 2] ** 2, 0, None))
        away = np.hypot(offset[:, 0], offset[:, 1])
        push = np.where(away < room, room / np.maximum(away, 0.05), 1.0)
        moved = line.copy()
        moved[:, :2] = self.center[:2] + (line[:, :2] - self.center[:2]) * push[:, None]
        return moved


def _vessels(frames: list[Frame]) -> list[Tube]:
    """Aorta and vena cava in front of the spine, and where they divide."""

    def path(*stops: tuple[int, float, float, float]) -> Line:
        """Stops: vertebra, x, distance in front of its body, height."""
        return np.array([frames[n].world((x, LEVELS[n].depth / 2 + ahead, z)) for n, x, ahead, z in stops])

    aorta = path((0, -7, 14, 12), (1, -8, 13, 0), (2, -8, 12.5, 0), (3, -6, 12.5, 0), (4, -3, 12.5, 0))
    fork = path((4, -3, 12.5, 2), (4, -3, 12, -8))
    left = path((5, -19, 10, 4), (5, -33, 4, -14), (6, -46, 2, -2), (6, -56, 4, -22))
    right = path((5, 14, 12, 4), (5, 30, 8, -14), (6, 45, 4, -2), (6, 56, 6, -22))
    cava = path((0, 17, 15, 12), (1, 16, 13, 0), (2, 15, 11.5, 0), (3, 14, 11, 0), (4, 13, 10.5, 0))
    meet = path((4, 13, 10.5, -4), (5, 11, 9.5, 8))
    down_right = path((5, 24, 4, -8), (6, 40, -6, 0), (6, 50, -6, -20))
    down_left = path((5, -6, 7.5, -5), (5, -24, 2, -20), (6, -42, -7, -4), (6, -52, -5, -24))
    return [
        Tube.through(aorta, [8.6, 8.4, 8.0, 7.6, 7.3]),
        Tube.through(np.vstack([fork, left]), [7.2, 6.0, 5.0, 4.8, 4.5, 4.3]),
        Tube.through(np.vstack([fork, right]), [7.2, 6.0, 5.0, 4.8, 4.5, 4.3]),
        Tube.through(cava, [9.0, 8.8, 8.6, 8.4, 8.2]),
        Tube.through(np.vstack([meet, down_right]), [8.0, 7.2, 5.8, 5.4, 5.2]),
        Tube.through(np.vstack([meet, down_left]), [8.0, 7.0, 5.6, 5.4, 5.2, 5.0]),
    ]


def build_model(progress: Progress) -> Spine:
    frames, joints = column()
    progress.report(0.05, "Building the vertebrae")
    uneven = 0.4 * texture(DIMS, (8, 8, 6), 1)
    bones, depth = _bones(frames, joints, uneven)
    progress.report(0.35, "Building discs, nerves and vessels")
    discs, core = _discs(frames, depth, uneven)

    sac = _Sac(frames)
    part, space = _block((0, -40, -25), (40, 60, 130))
    near = np.full(DIMS, 60, dtype=np.float32)
    near[part] = np.broadcast_to(sac.distance(space), near[part].shape)
    clear = (depth > 0.8) & (ndimage.distance_transform_edt(discs == 0, sampling=SPACING) > 0.7)
    inside = (near < 0) & clear

    middle = sac.at(36.0, 0.10, 0.06)
    tumor = Tumor(middle, (5.3, 4.7, 10.5))
    lesion, cord = np.zeros(DIMS, dtype=bool), np.zeros(DIMS, dtype=bool)
    lesion[part] = tumor.distance(space) + 0.35 * texture(DIMS, (4, 4, 3), 2)[part] < 0
    cord[part] = np.broadcast_to(_conus(sac, space, 54.0) < 0, cord[part].shape)
    roots = np.zeros(DIMS, dtype=bool)
    for tube in _roots(sac, frames, tumor):
        tube.paint(roots)
    lesion &= inside & (near < -0.7)
    cord &= inside & ~lesion
    # Inside the sac the nerves keep off its wall; outside of it they keep off the bone
    roots &= (depth > 0.7) & (discs == 0) & ~lesion & ~cord

    vessels = np.zeros(DIMS, dtype=bool)
    for tube in _vessels(frames):
        tube.paint(vessels)
    vessels &= (depth > 1.0) & (discs == 0) & ~roots
    return Spine(bones, depth, discs, core, inside, near, cord, roots, lesion, vessels, frames)


_BUILT = (
    "Built from formulas with typical measures for this demonstration. No algorithm found it in the images."
)


def _masks(spine: Spine) -> list[tuple[int, Mask]]:
    masks = []

    def add(region: Region, name: str, structure: str, *limitations: str) -> None:
        mask = Mask(region.astype(np.uint8), name, structure, "imported", limitations=[_BUILT, *limitations])
        masks.append((0, mask))

    for index, level in enumerate(LEVELS):
        if level.name in {"T12", "S1"}:
            continue
        add(spine.bones == index + 1, f"{level.name} vertebra", level_key(level.name))
    add(spine.bones == len(LEVELS), "Sacrum", "sacrum", "Cut off flat at the lower edge of the images.")
    add(spine.discs > 1, "Discs L1/2 to L5/S1", "discs")
    add(
        spine.sac,
        "Dural sac",
        "spinal_canal",
        "Includes the spinal cord, the nerve roots and the tumor. The bony canal is wider.",
    )
    add(spine.cord, "Conus medullaris", "spinal_cord", "Cut off flat at the upper edge of the images.")
    add(
        spine.roots,
        "Nerve roots and cauda equina",
        "nerve_roots",
        "Real nerve roots are more numerous. Their course outside the spine is cut short.",
    )
    add(spine.tumor, "Intradural tumor", "spinal_tumor")
    add(spine.vessels, "Aorta, vena cava and iliac vessels", "spinal_vessels", "Smaller vessels are missing.")
    return masks


# Soft tissue that only appears in the images: number in FAT ... GAS, CT in HU, brightness in T2
FAT, SKIN, MUSCLE, LIGAMENT, BETWEEN, KIDNEY, BOWEL, GAS = range(1, 9)
_SOFT = {
    FAT: (-100.0, 0.80),
    SKIN: (40.0, 0.35),
    MUSCLE: (58.0, 0.22),
    LIGAMENT: (62.0, 0.10),
    BETWEEN: (15.0, 0.42),  # ligaments between the spinous processes, with fat
    KIDNEY: (33.0, 0.70),
    BOWEL: (26.0, 0.45),
    GAS: (-850.0, 0.03),
}


def _oval(x: Values, y: Values, half: tuple[Values, Values]) -> Region:
    inside: Region = np.abs(x / half[0]) ** 2.4 + np.abs(y / half[1]) ** 2.4 < 1
    return inside


def _soft_tissue(spine: Spine) -> npt.NDArray[np.uint8]:
    """Simplified surroundings of the spine; 0 is the air behind the back."""
    x, y, z = _axis(0)[:, None, None], _axis(1)[None, :, None], _axis(2)[None, None, :]
    walls = np.array(
        [f.world((0, -level.depth / 2, 0)) for f, level in zip(spine.frames, LEVELS, strict=True)]
    )
    walls = np.vstack([spine.frames[-1].world((0, -4, -50)), walls[::-1]])
    course = PchipInterpolator(walls[:, 2], walls[:, 1])(_axis(2)).astype(np.float32)[None, None, :]
    waves = 2.0 * texture((*DIMS[:2], 1), (18, 18, 0), 3) + 1.5 * texture((1, 1, DIMS[2]), (0, 0, 14), 4)

    def along(*stops: tuple[float, float]) -> Values:
        """A value that changes with the height."""
        heights, values = zip(*sorted(stops), strict=True)
        return PchipInterpolator(heights, values)(np.clip(_axis(2), heights[0], heights[-1])).astype(
            np.float32
        )

    back = -101 + 0.0021 * x**2 + 0.4 * waves
    tissue = np.where(y < back, 0, FAT).astype(np.uint8)
    tissue = np.broadcast_to(tissue, DIMS).copy()
    tissue[np.broadcast_to((y >= back) & (y < back + 2.2), DIMS)] = SKIN

    side = np.abs(x)
    # Middle to the side and behind the wall, and half sizes
    long_back = (34, along((-150, 40), (-95, 42), (-60, 39), (0, 38)))
    long_back_half = (30, along((-150, 7), (-95, 11), (-50, 17), (90, 16)))
    deep_back = (14, along((-150, 25), (-112, 28), (-80, 36), (0, 35)))
    deep_back_half = (12, along((-150, 8), (-95, 11), (-50, 14), (90, 13)))
    psoas = (
        along((90, 25), (36, 32), (0, 37), (-38, 41), (-75, 47), (-110, 57), (-150, 66)),
        -along((90, 9), (0, 9), (-38, 11), (-75, 20), (-110, 40), (-150, 72)),
    )
    psoas_half = (
        along((90, 5), (36, 10), (0, 14), (-38, 17), (-75, 19), (-150, 17)),
        along((90, 7), (36, 12), (0, 16), (-38, 19), (-75, 19), (-150, 15)),
    )
    quadratus = (61, 11)
    quadratus_half = (
        along((90, 9), (40, 15), (-45, 16), (-62, 1)),
        along((90, 5), (40, 8), (-45, 8), (-62, 1)),
    )
    muscles = (
        (long_back, long_back_half),
        (deep_back, deep_back_half),
        (psoas, psoas_half),
        (quadratus, quadratus_half),
    )
    streaks = texture(DIMS, (2.2, 2.2, 9), 5)
    for (out, behind), half in muscles:
        region = _oval(side - out + 0.6 * waves, y - course + behind + 0.6 * waves, half)
        tissue[region & (streaks < 1.7)] = MUSCLE
    seam = np.abs(side - 23 - 0.25 * (y - course + 40) - 1.5 * waves) < 0.8  # between the back muscles
    tissue[seam & (tissue == MUSCLE) & (y < course - 22)] = FAT
    part, space = _block(*_PELVIS)
    region = tissue[part]
    region[(_pelvis(space, 12) < 0) & (region == FAT) & (streaks[part] < 1.7)] = MUSCLE

    rng = np.random.default_rng(6)
    for center_x, center_z in ((-68.0, 55.0), (66.0, 46.0)):
        place = np.sqrt(
            ((x - center_x) / 23) ** 2 + ((y - course - 6) / 26) ** 2 + ((z - center_z) / 52) ** 2
        )
        hilum = np.sqrt(
            ((x - center_x * 0.86) / 10) ** 2 + ((y - course - 8) / 9) ** 2 + ((z - center_z) / 24) ** 2
        )
        tissue[(place + 0.03 * waves < 1) & (hilum > 1)] = KIDNEY
    for _ in range(16):
        center = rng.uniform([-80, 52, -140], [80, 68, 95])
        half = rng.uniform(13, 20, 3)
        part, space = _block(center, half)
        parts = zip((space.x, space.y, space.z), center, half, strict=True)
        away = np.sqrt(sum(((values - middle) / size) ** 2 for values, middle, size in parts))
        region = tissue[part]
        region[away < 1] = BOWEL
        region[(away < 0.8) & (space.y > center[1] + rng.uniform(-4, 12))] = GAS

    # Between the spinous processes, as far back as their tips
    tips = [
        frame.world((0, -level.depth / 2 - level.canal[1] - 3 - level.spinous[0], -9))
        for frame, level in zip(spine.frames, LEVELS, strict=True)
    ]
    edge = PchipInterpolator(*np.array([(z, y) for _, y, z in tips[::-1]]).T, extrapolate=True)(_axis(2))
    between = (side < 2.0) & (y < course - 21) & (y > edge.astype(np.float32) + 1) & (z > tips[-1][2])
    tissue[np.broadcast_to(between, DIMS) & (streaks < 0.9)] = BETWEEN
    # Yellow ligament: between the laminae, close to the sac but behind a layer of fat
    yellow = (spine.near_sac > 1.4) & (spine.near_sac < 5.5) & (spine.depth < 3.5) & (y < course - 9)
    tissue[(spine.near_sac < 5.5) & (y < course)] = FAT
    tissue[yellow] = LIGAMENT
    return tissue


def _dense_part(spine: Spine) -> Image:
    """0 in the bodies, 1 in the arches, which have a thicker shell of compact bone."""
    share = np.full(DIMS, 0.35, dtype=np.float32)
    for index, (level, frame) in enumerate(zip(LEVELS[:-1], spine.frames, strict=False)):
        part, world = _block(frame.world((0, -24, -6)), (50, 66, 46))
        inside = spine.bones[part] == index + 1
        found = np.broadcast_to(
            ramp(-frame.space(world).y, level.depth / 2 - 2, level.depth / 2 + 5), inside.shape
        )
        share[part][inside] = found[inside]
    return share


def _images(spine: Spine, progress: Progress) -> list[Volume]:
    tissue = _soft_tissue(spine)
    progress.report(0.6, "Computing the CT")
    ct, t2 = np.full(DIMS, -1000, dtype=np.float32), np.full(DIMS, 0.02, dtype=np.float32)
    for number, (density, brightness) in _SOFT.items():
        region = tissue == number
        ct[region], t2[region] = density, brightness

    disc = spine.discs > 0
    nucleus = np.array([0, 0.95, 1.0, 1.0, 0.85, 0.42, 0.75], dtype=np.float32)[spine.discs[disc]]
    ct[disc] = 92 - 20 * spine.core[disc]
    t2[disc] = 0.15 + (nucleus - 0.15) * spine.core[disc]
    pattern = texture(DIMS, (2, 2, 1.4), 7)
    for region, density, brightness in (
        (spine.vessels, 44.0, 0.06),
        (spine.near_sac < 0, 9.0, 1.40),
        (spine.cord, 36.0, 0.50),
        (spine.roots, 33.0, 0.42),
    ):
        ct[region], t2[region] = density, brightness
    ct[spine.tumor] = 43
    t2[spine.tumor] = (0.80 + 0.10 * pattern)[spine.tumor]

    # Bone: a shell of compact bone around fine trabeculae
    bone = spine.bones > 0
    dense = _dense_part(spine)[bone]
    fibers = texture(DIMS, (0.8, 0.8, 2.0), 8)[bone]
    inside = 1 - ramp(-spine.depth[bone], 0.7 + 0.9 * dense, 1.5 + 0.9 * dense)
    ct[bone] = inside * (800 + 330 * dense) + (1 - inside) * (170 + 170 * dense + 38 * fibers)
    t2[bone] = inside * 0.06 + (1 - inside) * (0.50 + 0.04 * fibers)

    ct = ndimage.gaussian_filter(ct, (0.55, 0.55, 0.4)) + 13 * texture(DIMS, (0.6, 0.6, 0.4), 9)
    data = np.rint(np.clip(ct, -1024, 3071)).astype(np.int16)
    home = grid_affine()
    volumes = [
        volume("spine", data, home, "CT (synthetic)", "CT", "visit", unit="HU", window=(300.0, 1500.0))
    ]

    progress.report(0.8, "Computing the T2 images")
    grid = np.diag([3.8, 0.7, 0.7, 1.0])
    grid[:3, 3] = [-38.0, ORIGIN[1], ORIGIN[2]]
    dims = (21, DIMS[1], 357)
    thick = ndimage.uniform_filter1d(ndimage.gaussian_filter(t2, (0, 0.5, 0.3)), 5, axis=0)
    seen = sampled(thick, home, dims, grid, 0.02)
    seen *= np.exp(-(_axis(1)[None, :, None] + 40) / 260)  # the coil lies behind the back
    data = with_noise(seen, 0.025, 10, 500.0)
    volumes.append(volume("spine", data, grid, "T2 (synthetic)", "T2", "visit", acquisition_plane="sagittal"))
    return volumes


def build(progress: Progress) -> SampleCase:
    spine = build_model(progress)
    progress.report(0.5, "Computing the images")
    volumes = _images(spine, progress)
    masks = _masks(spine)
    progress.report(1.0, "The sample case is complete")
    return SampleCase(
        case_identifier="SAMPLE-SPINE",
        name="Intradural tumor at L2 (demonstration)",
        pathology="Intradural extramedullary tumor at L2, synthetic",
        region="spine_lumbar",
        procedure="Laminectomy at L2 and tumor resection",
        notes=NOTES,
        volumes=volumes,
        masks=masks,
        tractograms=[],
    )
