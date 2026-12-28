"""Vertebrae and sacrum built from formulas with typical measures of an adult.

Sizes of the bodies, pedicles, canal and processes follow published averages (for example Panjabi and
colleagues, Spine 1992;17:299-306), rounded. No vertebra belongs to a real person.
"""

from __future__ import annotations

from dataclasses import dataclass

import numpy as np

from neuroptra.samples.shapes import Frame, Space, Values, common, rod, union, without


@dataclass(frozen=True, slots=True)
class Level:
    """Measures in mm, angles in degrees."""

    name: str
    width: float  # of the body
    depth: float
    front: float  # height of the body in front
    back: float  # and behind
    pedicle: tuple[float, float, float]  # width, height, angle to the midline
    canal: tuple[float, float]  # width, depth
    span: float  # between the tips of the transverse processes
    spinous: tuple[float, float]  # length, height
    tilt: float  # forward, lying on the back
    gap: float  # height of the disc below
    joints: tuple[float, float]  # half distance of the facet joints below, their angle to the midline


LEVELS = (
    Level("T12", 42, 31, 25, 26, (8.0, 15.5, 4), (21.5, 17.5), 46, (22, 17), -13, 6.5, (13.0, 20)),
    Level("L1", 43, 32, 26, 27, (8.5, 15.5, 8), (23.0, 17.5), 72, (27, 20), -12, 8.0, (14.0, 26)),
    Level("L2", 44, 33, 27, 27, (9.0, 15.5, 10), (23.5, 17.0), 79, (29, 22), -9, 9.5, (15.0, 31)),
    Level("L3", 46, 34, 28, 27, (10.5, 15.0, 13), (24.0, 17.0), 88, (30, 23), -3, 10.5, (16.5, 37)),
    Level("L4", 48, 34, 28, 26, (13.0, 15.0, 17), (25.0, 17.5), 82, (28, 20), 7, 11.5, (19.5, 45)),
    Level("L5", 50, 35, 29, 24, (16.5, 14.5, 26), (27.0, 18.0), 86, (21, 15), 21, 10.5, (23.0, 52)),
    Level("S1", 51, 33, 30, 26, (20.0, 18.0, 32), (30.0, 16.0), 0, (10, 16), 38, 0, (0, 0)),
)


@dataclass(frozen=True, slots=True)
class Joint:
    """Facet joints of both sides, in the frame of the disc between two vertebrae."""

    frame: Frame
    center: tuple[float, float, float]  # of the right joint
    angle: float

    def place(self, across: float, up: float, back: float = 0) -> np.ndarray:
        """A point next to the right joint. Across leads from the upper to the lower vertebra."""
        sine, cosine = np.sin(np.deg2rad(self.angle)), np.cos(np.deg2rad(self.angle))
        x = self.center[0] + across * cosine + back * sine
        y = self.center[1] + across * sine - back * cosine
        return self.frame.world((x, y, self.center[2] + up))

    def direction(self) -> np.ndarray:
        sine, cosine = np.sin(np.deg2rad(self.angle)), np.cos(np.deg2rad(self.angle))
        return self.frame.axes @ np.array([cosine, sine, 0.0])


def column() -> tuple[list[Frame], list[Joint]]:
    """Places of the vertebrae, with the body of L3 in the origin, and the joints between them."""
    frames = {3: Frame(np.zeros(3), LEVELS[3].tilt)}
    for index in (4, 5, 6):
        above, level = LEVELS[index - 1], LEVELS[index]
        frames[index] = _next(frames[index - 1], above, level, above.gap, -1)
    for index in (2, 1, 0):
        below, level = LEVELS[index + 1], LEVELS[index]
        frames[index] = _next(frames[index + 1], below, level, level.gap, 1)
    joints = []
    for index in range(len(LEVELS) - 1):
        upper, lower = LEVELS[index], LEVELS[index + 1]
        depth = (upper.depth + lower.depth) / 2
        half, angle = upper.joints
        joints.append(
            Joint(disc_frame(frames[index], frames[index + 1], index), (half, -depth / 2 - 16.5, -2.5), angle)
        )
    return [frames[index] for index in range(len(LEVELS))], joints


def _next(frame: Frame, level: Level, other: Level, gap: float, up: int) -> Frame:
    half = (level.front + level.back) / 4
    edge = frame.world((0, 0, up * half))
    middle = Frame(edge, (frame.tilt + other.tilt) / 2).world((0, 0, up * gap))
    return Frame(Frame(middle, other.tilt).world((0, 0, up * (other.front + other.back) / 4)), other.tilt)


def disc_frame(above: Frame, below: Frame, index: int) -> Frame:
    upper, lower = LEVELS[index], LEVELS[index + 1]
    top = above.world((0, 0, -(upper.front + upper.back) / 4))
    bottom = below.world((0, 0, (lower.front + lower.back) / 4))
    return Frame((top + bottom) / 2, (above.tilt + below.tilt) / 2)


def outline(space: Space, width: float, depth: float) -> tuple[Values, Values]:
    """The kidney shape of a vertebral body from above: relative distance from the axis, and in mm."""
    x = np.abs(space.x)
    y = space.y - 1.6 * np.exp(-((x / 9) ** 2)) * np.clip(-space.y / 6, 0, 1)
    power = 2.5 + 0.7 * np.clip(-y / 6, 0, 1)
    ratio = ((2 * x / np.float32(width)) ** power + (2 * np.abs(y) / np.float32(depth)) ** power) ** (
        1 / power
    )
    away = np.sqrt(space.x**2 + space.y**2)
    return ratio, np.where(ratio < 0.05, -np.float32(depth / 2), away * (1 - 1 / np.maximum(ratio, 0.05)))


def endplates(space: Space, level: Level, ratio: Values) -> tuple[Values, Values]:
    """Distance above the hollow upper end of a body, and below its lower end."""
    height = level.back + (level.front - level.back) * (space.y / np.float32(level.depth) + 0.5)
    hollow = np.clip(1.05 - ratio**2, 0, 1) ** 1.2
    return space.z - height / 2 + 1.3 * hollow, -space.z - height / 2 + 2.0 * hollow


def body(space: Space, level: Level) -> Values:
    height = level.back + (level.front - level.back) * (space.y / np.float32(level.depth) + 0.5)
    waist = 1 - 0.10 * np.clip(1 - (2 * space.z / height) ** 2, 0, 1)
    slim = Space(space.x / waist, space.y / (0.35 + 0.65 * waist), space.z)
    ratio, side = outline(slim, level.width, level.depth)
    cover = np.maximum(*endplates(space, level, ratio))
    vein = rod(
        space, (0, -level.depth / 2 - 2, 0), (0, -level.depth / 2 + 7, 0), (1, 0, 0), ((3, 2.2), (1, 0.8))
    )
    return without(common(side, cover, 1.8), vein, 1.0)


def canal(space: Space, level: Level, margin: float = 0) -> Values:
    """The canal of a vertebra: wide in front, narrower between the laminae."""
    width, depth = level.canal
    front = -level.depth / 2 + 1.0
    share = np.clip((front - space.y) / np.float32(depth + 1), 0, 1)
    half = np.float32(width / 2) * (1 - 0.55 * share**2.2)
    middle = front - (depth + 1) / 2
    return (
        common(np.abs(space.x) - half, np.abs(space.y - np.float32(middle)) - np.float32((depth + 1) / 2), 5)
        - margin
    )


def _spinous_process(space: Space, level: Level, root: float, height: float) -> Values:
    """A vertical blade, thicker along its lower and its back edge, that leans down a little."""
    length, tall = level.spinous
    share = np.clip((root - space.y) / np.float32(length), 0, 1)
    z = space.z - np.float32(height) + 2.5 * share**2
    half = np.float32(tall / 2) * (0.90 + 0.12 * share)
    corner = np.float32(min(5.5, tall / 2 - 1))
    y = np.abs(space.y - np.float32(root - length / 2)) - (np.float32(length / 2) - corner)
    up = np.abs(z) - (half - corner)
    edge = np.sqrt(np.maximum(y, 0) ** 2 + np.maximum(up, 0) ** 2) + np.minimum(np.maximum(y, up), 0) - corner
    low = np.clip(-z / half, 0, 1)
    thick = 2.5 + 1.3 * np.clip((share - 0.72) / 0.28, 0, 1) + 0.9 * low
    return common(edge, np.abs(space.x) - thick, 3.0)


def vertebra(world: Space, level: Level, frame: Frame, above: Joint | None, below: Joint) -> Values:
    """Body and arch of a lumbar vertebra."""
    space = frame.space(world)
    right = space.mirrored()
    wall = -level.depth / 2
    canal_width, canal_depth = level.canal
    width, height, angle = level.pedicle
    middle = level.back / 2 - 2.0 - height / 2  # height of the pedicles
    lean = np.tan(np.deg2rad(angle))
    side = canal_width / 2 + width / 2

    shape = body(space, level)
    pedicle = rod(
        right,
        (side - 4 * lean, wall + 5, middle),
        (side + 11 * lean, wall - 11, middle - 1),
        (1, 0, 0),
        ((width / 2, height / 2), (width / 2, height / 2 - 0.5)),
    )
    shape = union(shape, pedicle, 3.5)

    back = wall - canal_depth
    lamina = rod(
        right,
        (canal_width / 2 + 2, wall - 13.5, middle - 7),
        (-1, back - 4.0, middle - 12.5),
        (0, 0.30, 1),
        ((9.6, 3.6), (9.8, 3.7)),
    )
    arch = lamina

    # Lower articular processes: from the lamina down to the joint
    tip, neck = frame.local(below.place(-5.2, -2.5, 1.0)), (canal_width / 2 + 2, wall - 15.0, middle - 5)
    across = below.direction() @ frame.axes
    lower = rod(right, neck, tip, across, ((4.4, 7.6), (4.5, 7.4)))
    arch = union(arch, lower, 6.0)
    arch = union(arch, _spinous_process(space, level, back - 3, middle - 11.5), 5.0)

    if above is not None:
        # Upper articular processes with the small bump behind them
        top = frame.local(above.place(6.0, 0.5, -0.5))
        across = above.direction() @ frame.axes
        upper = rod(
            right, (side + 1 + 8 * lean, wall - 11, middle - 2), top, across, ((5.2, 7.0), (4.8, 7.0))
        )
        bump = frame.local(above.place(7.5, -4.0, 5.5))
        low, high = bump - np.array([0, 0, 2]), bump + np.array([0, 0, 2])
        upper = union(upper, rod(right, low, high, (1, 0, 0), ((3, 3), (3, 3))), 5.0)
        arch = union(arch, upper, 3.0)

    if level.span:
        start = (side + 1 + 7 * lean, wall - 8.5, middle - 0.5)
        stout = 1.35 if level.name == "L5" else 1.0
        end_point = (level.span / 2 - 3, wall - 13.5, middle + (4.5 if level.name == "L5" else 2.0))
        process = rod(
            right, start, end_point, (0, 1, 0), ((4.0 * stout, 6.6 * stout), (2.3 * stout, 5.0 * stout))
        )
        arch = union(arch, process, 4.5)

    shape = union(shape, arch, 3.0)
    return without(shape, canal(space, level), 1.5)


def _back_of_sacrum(share: Values | float) -> tuple[Values, Values]:
    """Front and depth of the fused bodies of the sacrum, from their top (0) to the third segment (1)."""
    level = LEVELS[-1]
    front = level.depth / 2 - 9 * np.sin(np.pi * 0.85 * np.minimum(share, 1.15))
    return front, level.depth - 18 * np.asarray(share) ** 0.7


def sacrum(world: Space, frame: Frame, above: Joint) -> Values:
    """The upper three segments of the sacrum, fused, with the openings for its nerves."""
    space = frame.space(world)
    right = space.mirrored()
    level = LEVELS[-1]
    share = np.clip((15 - space.z) / 70, 0, 1.3)
    front, depth = _back_of_sacrum(share)
    line = front - depth  # back of the bodies

    # The bodies become smaller downward; their front is hollow
    middle = Space(space.x, space.y - front + depth / 2, space.z)
    ratio, side = outline(middle, level.width - 26 * share, depth)
    shape = common(side, endplates(space, level, ratio)[0], 1.8)

    # Side parts: a thick curved sheet that ends at the joints with the pelvis
    away = np.clip((right.x - 18) / 38, 0, 1.1)
    bend = front - depth / 2 - 1 - 17 * away**1.6 * (1 - 0.5 * share)
    thick = (27 - 13 * share) * (1 - 0.12 * away)
    edge = 57 - 3 * share - 30 * np.clip(share - 0.5, 0, 1) ** 1.2
    sheet = common(right.x - edge, np.abs(space.y - bend) - thick / 2, 9)
    shape = union(shape, common(sheet, space.z - 11 + 10 * away**1.4, 7), 5)

    # The canal is covered by the fused laminae
    cover = np.sqrt((space.x / (25 - 9 * share)) ** 2 + ((space.y - line + 6) / (15 - 5 * share)) ** 2)
    shape = union(shape, common((cover - 1) * (13 - 4 * share), space.z - 4, 4), 6)
    for down, back in ((-7, 21), (-31, 17), (-55, 13)):
        wall = -float(np.subtract(*_back_of_sacrum((15 - down) / 70)[::-1]))
        start, end = (0, wall - back + 6, down + 4), (0, wall - back - 3, down - 3)
        shape = union(shape, rod(space, start, end, (1, 0, 0), ((4, 9), (3, 6))), 5)

    process = rod(
        right,
        (24, -24, 0),
        frame.local(above.place(6.0, 0.0, -0.5)),
        above.direction() @ frame.axes,
        ((6, 8.5), (5, 7.5)),
    )
    shape = union(shape, process, 5)

    # Triangular canal, and the openings of the first two sacral nerves to the front and to the back
    half, deep = np.float32(15.5) - 7 * share, np.float32(15) - 6 * share
    behind = np.clip((line - space.y) / deep, 0, 1)
    walls = np.abs(space.x) - half * (1 - 0.6 * behind**1.8)
    shape = without(shape, common(walls, np.abs(space.y - line - 0.5 + deep / 2) - deep / 2, 4), 1.5)
    for start, ahead, back_end in sacral_openings():
        shape = without(shape, rod(right, start, ahead, (1, 0, 0), ((4.5, 4.5), (7.5, 6.5))), 2.5)
        shape = without(shape, rod(right, start, back_end, (1, 0, 0), ((3.5, 3.5), (3.8, 4.2))), 2.0)
    return shape


def sacral_openings() -> list[tuple[tuple[float, float, float], ...]]:
    """For the first two sacral nerves: start in the canal, end in front, end behind. Right side."""
    found = []
    for down in (-17, -41):
        share = (15 - down) / 70
        front, depth = _back_of_sacrum(share)
        wall = float(front - depth)
        found.append(
            (
                (13 - 4 * share, wall - 5, down + 3),
                (22 - 3 * share, wall + 27, down - 7),
                (18 - 3 * share, wall - 28, down),
            )
        )
    return found
