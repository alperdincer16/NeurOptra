"""The layers over the brain in a T1 image: scalp and vault of the skull.

Bone gives no signal in MR. It shows only through its neighbors: the bright fat of the scalp outside,
the dura or the brain inside. The image is unrolled along rays from the middle of the head, so that
scalp, bone and brain lie flat on top of each other. The surfaces of the bone are then the two smooth
surfaces through this unrolled image that agree best with what is seen. They have no holes, and no
position lies in two layers.
"""

from __future__ import annotations

from functools import cached_property
from typing import TYPE_CHECKING, Any

import numpy as np
import numpy.typing as npt
from scipy import ndimage

from neuroptra.imaging.geometry import apply_affine
from neuroptra.segmentation.atlas import cavity_shape
from neuroptra.segmentation.fields import Bits, Field

if TYPE_CHECKING:
    from neuroptra.segmentation.mr import Head

ANGLE = 2.0  # degrees between two rays
WIDEST = 116.0  # degrees between the top of the head and the last rays
DEPTH = 0.5  # mm between two samples on a ray
INWARD, OUTWARD = -24, 72  # samples before and after the inside of the average skull
MIDDLE = np.array([0.0, -18.0, 8.0])  # where the rays start, on the template
THICKEST = 17.0  # mm of bone, measured along a ray

Map = npt.NDArray[np.float64]  # one value per ray


def above_vault_rim(x: Field, y: Field, z: Field) -> Field:
    """Height above the lower rim of the vault on the template, in mm.

    Below it the layers do not follow each other as they do above: frontal sinus and orbits in front,
    the air cells behind the ear, neck muscles at the back. Only over the temporal lobe the rim goes
    down to the root of the zygomatic arch.
    """
    rim = np.interp(y, [-110, -80, -62, -28, -12, 12, 40, 68], [-22, -22, -14, -14, -30, -30, -14, 0])
    found: Field = (z - rim).astype(np.float32)
    return found


def usual_thickness(places: npt.NDArray[np.float64]) -> Map:
    """Thickness of the vault in mm, as three public CT scans show it at positions on the template."""
    x, y, z = np.abs(places[..., 0]), places[..., 1], places[..., 2]
    squama = np.clip((x - 50) / 10, 0, 1) * np.clip((2 - z) / 20, 0, 1)
    squama = squama * np.clip((y + 52) / 10, 0, 1) * np.clip((40 - y) / 10, 0, 1)
    found: Map = 8.5 - 4.5 * squama
    return found


def trace(cost: Field, small: float, large: float) -> npt.NDArray[np.intp]:
    """The surface with the lowest cost that is also smooth: one depth for every ray.

    ``cost`` has the depths on its last axis. ``small`` is added for every step between neighboring
    rays, ``large`` at most. The sum is minimized along eight directions over the map of rays, which
    comes close to the best surface as a whole.
    """
    depths = cost.shape[2]

    def follow(before: Field, here: Field) -> Field:
        best = before.min(axis=-1, keepdims=True)
        reached = np.broadcast_to(best + large, before.shape).copy()
        for shift in range(-2, 3):
            source = before[..., max(shift, 0) : depths + min(shift, 0)]
            target = reached[..., max(-shift, 0) : depths + min(-shift, 0)]
            np.minimum(target, source + small * abs(shift), out=target)
        found: Field = here + reached - best
        return found

    total = np.zeros_like(cost)
    for down, across in ((0, 1), (1, 0), (1, 1), (1, -1)):
        for way in (1, -1):
            here = cost[::way, ::way]
            if not down:
                here = here.swapaxes(0, 1)
            along = np.empty_like(here)
            along[0] = here[0]
            for row in range(1, len(here)):
                if not down or not across:
                    along[row] = follow(along[row - 1], here[row])
                elif across > 0:
                    along[row, 0] = here[row, 0]
                    along[row, 1:] = follow(along[row - 1, :-1], here[row, 1:])
                else:
                    along[row, -1] = here[row, -1]
                    along[row, :-1] = follow(along[row - 1, 1:], here[row, :-1])
            if not down:
                along = along.swapaxes(0, 1)
            total += along[::way, ::way]
    return np.asarray(total.argmin(axis=-1))


def _mean(values: Field, start: int, stop: int) -> Field:
    """Mean over the samples from ``start`` to ``stop`` (not included) relative to every sample."""
    count = values.shape[-1]
    sums = np.cumsum(np.pad(values, ((0, 0), (0, 0), (1, 0))), axis=-1, dtype=np.float64)
    low = np.clip(np.arange(count) + start, 0, count)
    high = np.clip(np.arange(count) + stop, 0, count)
    found: Field = ((sums[..., high] - sums[..., low]) / np.maximum(high - low, 1)).astype(np.float32)
    return found


class Vault:
    """Skin, outside and inside of the skull as distances from the middle of the head, ray by ray."""

    def __init__(self, head: Head, brain: Bits, thinnest: float | None = None) -> None:
        self.head = head
        # Neither thinner than the voxels can show, nor thinner than bone is
        self.thinnest = thinnest or max(2.0, 1.2 * float(head.scan.spacing.max()))
        back = np.linalg.inv(head.matrix)
        self.middle = apply_affine(back, MIDDLE[None])[0]
        rows = int(WIDEST / ANGLE)
        across = np.arange(-rows, rows + 1) * ANGLE
        u, v = np.meshgrid(across, across, indexing="ij")
        polar, turn = np.radians(np.hypot(u, v)), np.arctan2(v, u)
        ways = np.stack([np.sin(polar) * np.cos(turn), np.sin(polar) * np.sin(turn), np.cos(polar)], axis=-1)
        ways = ways @ back[:3, :3].T
        self.ways = ways / np.linalg.norm(ways, axis=-1, keepdims=True)
        self._unroll(brain)
        self._trace()

    # The unrolled image

    def _along(
        self, data: npt.NDArray[Any], affine: npt.NDArray[np.float64], radius: Map
    ) -> tuple[Field, Bits]:
        """An image at distances from the middle, and where the image covers them."""
        back = np.linalg.inv(affine)
        start, way = apply_affine(back, self.middle[None])[0], self.ways @ back[:3, :3].T
        places = [(start[k] + way[..., k, None] * radius).astype(np.float32) for k in range(3)]
        seen = np.ones(radius.shape, dtype=bool)
        for place, size in zip(places, data.shape, strict=True):
            seen &= (place > -0.5) & (place < size - 0.5)
        values: Field = ndimage.map_coordinates(data, places, np.float32, order=1, mode="nearest")
        return values, seen

    def _unroll(self, brain: Bits) -> None:
        head, work = self.head, self.head.work
        shape = cavity_shape()
        rim = head.place.carry(shape.values, shape.affine, fill=99.0)
        far = np.broadcast_to(np.arange(30.0, 130.0, DEPTH), (*self.ways.shape[:2], 200))
        beyond = self._along(rim, work.affine, far)[0] > 0
        first = np.where(beyond.any(axis=-1), far[0, 0][beyond.argmax(axis=-1)], 80.0)
        self.start: Map = ndimage.gaussian_filter(first, 1.0) + INWARD * DEPTH
        radius = self.start[..., None] + np.arange(OUTWARD - INWARD) * DEPTH
        values, self.seen = self._along(head.scan.data, head.scan.affine, radius)
        shading = self._along(head.shading, work.affine, radius)[0]
        values = np.where(self.seen, values / shading, 0).astype(np.float32)
        self.values: Field = ndimage.gaussian_filter(values, (0.8, 0.8, 0))
        inside = self._along(brain.astype(np.float32), work.affine, radius)[0] > 0.5
        last = np.where(inside.any(axis=-1), radius.shape[-1] - 1 - inside[..., ::-1].argmax(axis=-1), 0)
        # The surface of the brain without its furrows
        self.hull: Map = ndimage.gaussian_filter(ndimage.grey_closing(last.astype(float), size=(9, 9)), 1.0)
        # Positions on the template, at the inside of the average skull
        places = self.middle + self.ways * (self.start - INWARD * DEPTH)[..., None]
        self.places = apply_affine(head.matrix, places.reshape(-1, 3)).reshape(places.shape)
        self.height = above_vault_rim(*np.moveaxis(self.places, -1, 0))

    # The surfaces

    def _trace(self) -> None:
        values, number = self.values, np.arange(self.values.shape[-1])
        usual = usual_thickness(self.places)[..., None]

        def calm(part: npt.NDArray[Any]) -> Map:
            found: Map = ndimage.gaussian_filter(ndimage.median_filter(part.astype(float), 7), 1.5)
            return found

        # The skin: the last place that is clearly brighter than the air
        air = np.minimum(calm(np.median(values[..., -14:], axis=-1)), 0.5)
        bright = calm(np.minimum(values[..., -INWARD:], 2.0).max(axis=-1))
        self.limit: Map = np.maximum(air + 0.2 * (bright - air), 0.12)
        relative = (values / self.limit[..., None]).astype(np.float32)
        outside = np.cumsum(np.clip(relative - 1.3, 0, 1)[..., ::-1], axis=-1)[..., ::-1] * DEPTH
        step = np.minimum(relative, 2.5) / 2.5
        cost = _mean(step, 1, 4) - _mean(step, -3, 0) + 0.15 * np.minimum(outside, 8)
        skin = trace(cost.astype(np.float32), 0.1, 1.0)

        # The outside of the bone: bright scalp over something dark. The inside: dura or brain under
        # something dark. Each of them alone could follow the marrow, which is bright between the two
        # dark tables. So they are traced in turns, and the bone between them must be as thick as bone.
        clipped = np.minimum(values, 1.3)
        step_out = _mean(clipped, 1, 5) - _mean(clipped, -3, 0)
        dark = np.where(number < skin[..., None] - 3, np.maximum(0.6 - clipped, 0), 0) * DEPTH
        over = np.cumsum(dark[..., ::-1], axis=-1)[..., ::-1] - dark
        cost_out = 0.7 * over - step_out
        cost_out[~(number < skin[..., None] - 2)] = 3.0
        cost_out[..., :6] = 3.0
        clipped = np.minimum(values, 0.8)
        step_in = _mean(clipped, -3, 0) - _mean(clipped, 1, 4)
        gap = (number - self.hull[..., None]) * DEPTH  # from the brain to the bone
        cost_in = np.where(gap < 0, 0.03 * np.minimum(gap**2, 9), 0.02 * np.maximum(gap - 1.5, 0)) - step_in

        def unusual(thick: npt.NDArray[Any]) -> npt.NDArray[Any]:
            found = 0.04 * np.minimum(((thick - usual) / 2.5) ** 2, 6)
            found += 0.5 * np.clip(1.8 + 2.0 * (usual - 4.0) / 4.5 - thick, 0, 2.5)
            found[(thick < 1.5) | (thick > THICKEST)] = 4.0
            return found

        away = ((number + INWARD) * DEPTH - usual) / 3
        outer = trace((cost_out + 0.02 * away**2).astype(np.float32), 0.15, 1.5)
        for _ in range(2):
            inner = trace(
                (cost_in + unusual((outer[..., None] - number) * DEPTH)).astype(np.float32), 0.15, 1.5
            )
            outer = trace(
                (cost_out + unusual((number - inner[..., None]) * DEPTH)).astype(np.float32), 0.15, 1.5
            )
        self.step_outside = np.take_along_axis(step_out, outer[..., None], axis=-1)[..., 0]
        self.step_inside = np.take_along_axis(step_in, inner[..., None], axis=-1)[..., 0]

        def radius(place: npt.NDArray[np.intp]) -> Map:
            found: Map = self.start + ndimage.gaussian_filter(place.astype(float), 0.8) * DEPTH
            return found

        self.skin, self.outer, self.inner = radius(skin), radius(outer), radius(inner)
        self.inner = np.minimum(self.inner, self.outer - self.thinnest)
        end = self.values.shape[-1] - 1
        self.cut = ~np.take_along_axis(self.seen, np.minimum(skin + 3, end)[..., None], axis=-1)[..., 0]
        self.bone_cut = ~np.take_along_axis(self.seen, np.minimum(outer + 2, end)[..., None], axis=-1)[..., 0]
        reach = (number < skin[..., None] - 2) & (number > outer[..., None])
        self.fat = np.where(reach, values, 0).max(axis=-1)

    # Back to the head

    @cached_property
    def _rays(self) -> tuple[Field, Field, Field]:
        """Distance from the middle of the head, and the place on the map of rays, for every voxel."""
        x, y, z = self.head.work.coordinates(np.eye(4))
        turn = (self.head.matrix[:3, :3]).astype(np.float32)
        away = [part - np.float32(center) for part, center in zip((x, y, z), self.middle, strict=True)]
        radius = np.sqrt(away[0] ** 2 + away[1] ** 2 + away[2] ** 2)
        there = [turn[row, 0] * away[0] + turn[row, 1] * away[1] + turn[row, 2] * away[2] for row in range(3)]
        length = np.maximum(np.sqrt(there[0] ** 2 + there[1] ** 2 + there[2] ** 2), 1e-3)
        polar = np.degrees(np.arccos(np.clip(there[2] / length, -1, 1))) / ANGLE
        flat = np.maximum(np.hypot(there[0], there[1]), 1e-3)
        half = self.outer.shape[0] // 2
        return radius, half + polar * there[0] / flat, half + polar * there[1] / flat

    def spread(self, values: npt.NDArray[Any], order: int = 1) -> Field:
        """A map of rays as a field on the working grid. Beyond the last rays it stays the same."""
        _, u, v = self._rays
        found: Field = ndimage.map_coordinates(
            values.astype(np.float32), [u, v], np.float32, order=order, mode="nearest"
        )
        return found

    def beyond(self, surface: Map) -> Field:
        """Distance from a surface along the rays, negative on the side of the brain."""
        found: Field = self._rays[0] - self.spread(surface)
        return found

    @cached_property
    def over_rim(self) -> Field:
        """Height above the lower rim of the vault, negative where the bone is not in the image."""
        height = above_vault_rim(*self.head.place.position)
        return np.where(self.spread(self.bone_cut) > 0.5, -99.0, height).astype(np.float32)

    # What the result is worth

    @property
    def _counted(self) -> Bits:
        return self.height > 5

    def missing(self) -> float:
        """Share of the vault over which the image ends before the skin."""
        return float(self.cut[self._counted].mean())

    def brightness_of_fat(self) -> float:
        """Typical brightness of the brightest tissue under the skin; the brain has 1."""
        return float(np.median(self.fat[self._counted & ~self.cut]))

    def shown(self) -> float:
        """Share of the vault where the image shows a step of brightness on both sides of the bone."""
        both = (self.step_outside > 0.3) & (self.step_inside > 0.2) & ~self.cut
        return float(both[self._counted].mean())
