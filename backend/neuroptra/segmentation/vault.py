"""The layers over the brain in a T1 image: scalp and vault of the skull.

Bone gives no signal in MR. It shows only through its neighbors: the bright fat of the scalp outside,
the dura or the brain inside. The image is unrolled along rays from the middle of the head, so that
scalp, bone and brain lie flat on top of each other. The surfaces of the bone are then the two smooth
surfaces through this unrolled image that agree best with what is seen. They have no holes, and no
position lies in two layers.
"""

from __future__ import annotations

from collections.abc import Iterable
from dataclasses import dataclass
from functools import cached_property
from typing import TYPE_CHECKING, Any

import numpy as np
import numpy.typing as npt
from scipy import ndimage

from neuroptra.imaging.geometry import Affine, apply_affine, spacing_of
from neuroptra.imaging.types import Volume
from neuroptra.segmentation.atlas import cavity_shape
from neuroptra.segmentation.fields import Bits, Field

if TYPE_CHECKING:
    from neuroptra.segmentation.mr import Head

ANGLE = 2.0  # degrees between two rays
WIDEST = 116.0  # degrees between the top of the head and the last rays
DEPTH = 0.5  # mm between two samples on a ray
INWARD, OUTWARD = -24, 72  # samples before and after the inside of the average skull
MIDDLE = np.array([0.0, -18.0, 8.0])  # where the rays start, on the template
THINNEST, THICKEST = 2.0, 17.0  # mm of bone, measured along a ray
UNUSUAL = 14.0  # mm of bone; usual are 4 to 10
DARK_FAT = 1.3  # a scalp below this brightness has little fat, or fat was suppressed; usual are two to three
AGREE = 1.0  # mm between the two readings of an image with a dark scalp
SHARP = 3.0  # mm of a voxel along a ray; compared with CT, longer ones put the bone several mm too deep
SEEN = 0.1  # a step of brightness that shows a border; compared with CT, weaker ones are often wrong
MOVED = 3.0  # mm between the skin in two images; with more in a tenth of the places the head has moved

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


@dataclass(slots=True)
class Bone:
    """Outside and inside of the bone as samples on the rays, and the steps of brightness there."""

    outer: npt.NDArray[np.intp]
    inner: npt.NDArray[np.intp]
    step_outside: Map
    step_inside: Map

    def replace(self, where: Bits, other: Bone) -> Bone:
        """Takes another answer for some of the rays."""
        return Bone(
            np.where(where, other.outer, self.outer),
            np.where(where, other.inner, self.inner),
            np.where(where, other.step_outside, self.step_outside),
            np.where(where, other.step_inside, self.step_inside),
        )


class Vault:
    """Skin, outside and inside of the skull as distances from the middle of the head, ray by ray."""

    def __init__(self, head: Head, brain: Bits) -> None:
        self.head = head
        back = np.linalg.inv(head.matrix)
        self.middle = apply_affine(back, MIDDLE[None])[0]
        rows = int(WIDEST / ANGLE)
        across = np.arange(-rows, rows + 1) * ANGLE
        u, v = np.meshgrid(across, across, indexing="ij")
        polar, turn = np.radians(np.hypot(u, v)), np.arctan2(v, u)
        ways = np.stack([np.sin(polar) * np.cos(turn), np.sin(polar) * np.sin(turn), np.cos(polar)], axis=-1)
        ways = ways @ back[:3, :3].T
        self.ways = ways / np.linalg.norm(ways, axis=-1, keepdims=True)
        # Bone is not thinner than this, and a thinner layer of voxels would have holes
        self.thinnest: Map = np.maximum(THINNEST, self._blur(head.scan.affine))
        self._unroll(brain)
        self.limit, self._skin = self._find_skin(self.values)
        self._settle()

    # The unrolled image

    def _blur(self, affine: Affine) -> Map:
        """Length of a voxel along every ray. Thick slices matter only where they lie flat on the head."""
        spacing = spacing_of(affine)
        found: Map = np.abs(self.ways @ (affine[:3, :3] / spacing)) @ spacing
        return found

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
        self.radius: Map = self.start[..., None] + np.arange(OUTWARD - INWARD) * DEPTH
        radius = self.radius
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

    def borrow(self, others: Iterable[Volume]) -> list[str]:
        """Lets other images of the same head decide where a dark scalp ends and the bone begins.

        Every ray takes the image that is sharpest along it, moved along the ray until the skin fits. What
        counts is therefore the depth under the skin, which small movements of the head do not change.
        Images whose fat is dark too, or in which the head has moved further, are left out. Returns the
        names of the images used. Where slices lie flat on the head, thick ones are of no use.
        """
        number, used = np.arange(self.values.shape[-1]), []
        sharpest = np.full(self.start.shape, np.inf)
        found = np.zeros_like(self.values)
        for other in others:
            raw, seen = self._along(np.asarray(other.data), other.affine, self.radius)
            brain = np.maximum(self.hull[..., None].astype(int) - np.arange(4, 20), 0)  # under every ray
            known = np.take_along_axis(seen, brain, axis=-1).all(axis=-1).astype(float)
            usual = np.median(np.take_along_axis(raw, brain, axis=-1), axis=-1) * known
            known = ndimage.gaussian_filter(known, 5.0)
            usual = ndimage.gaussian_filter(usual, 5.0) / np.maximum(known, 1e-3)
            values = np.where(seen, raw / np.maximum(usual, 1e-6)[..., None], 0).astype(np.float32)
            values = ndimage.gaussian_filter(values, (0.8, 0.8, 0))
            _, skin = self._find_skin(values)
            reach = np.minimum(self._skin + 3, len(number) - 1)[..., None]
            blur = self._blur(other.affine)
            covered = np.take_along_axis(seen, reach, axis=-1)[..., 0] & (known > 0.5) & (blur <= SHARP)
            clear = covered & self._counted & ~self.cut
            layer = (number < self._skin[..., None] - 2) & (number > self.hull[..., None])
            fat = np.where(layer, values, 0).max(axis=-1)
            if clear.sum() < 200 or np.median(fat[clear]) < DARK_FAT:
                continue
            apart = (skin - self._skin).astype(float)
            if np.percentile(np.abs(apart[clear]), 90) * DEPTH > MOVED:
                continue
            apart = ndimage.gaussian_filter(ndimage.median_filter(apart, 5), 1.0)
            there = np.clip(np.rint(number + apart[..., None]), 0, len(number) - 1).astype(np.intp)
            values = np.take_along_axis(values, there, axis=-1)
            better = covered & (blur < sharpest)
            found[better], sharpest[better] = values[better], blur[better]
            used.append(other.description or other.sequence)
        if used:
            self._settle(found, np.isfinite(sharpest))
        return used

    # The surfaces

    def _find_skin(self, values: Field) -> tuple[Map, npt.NDArray[np.intp]]:
        """The last place that is clearly brighter than the air, and the brightness where it ends."""

        def calm(part: npt.NDArray[Any]) -> Map:
            found: Map = ndimage.gaussian_filter(ndimage.median_filter(part.astype(float), 7), 1.5)
            return found

        air = np.minimum(calm(np.median(values[..., -14:], axis=-1)), 0.5)
        bright = calm(np.minimum(values[..., -INWARD:], 2.0).max(axis=-1))
        limit = np.maximum(air + 0.2 * (bright - air), 0.12)
        relative = (values / limit[..., None]).astype(np.float32)
        outside = np.cumsum(np.clip(relative - 1.3, 0, 1)[..., ::-1], axis=-1)[..., ::-1] * DEPTH
        step = np.minimum(relative, 2.5) / 2.5
        cost = _mean(step, 1, 4) - _mean(step, -3, 0) + 0.15 * np.minimum(outside, 8)
        return limit, trace(cost.astype(np.float32), 0.1, 1.0)

    def _settle(self, scalp: Field | None = None, covered: Bits | None = None) -> None:
        """Finds the bone. ``scalp`` is another image that shows its outside, as far as it is ``covered``."""
        number, end = np.arange(self.values.shape[-1]), self.values.shape[-1] - 1

        def ends(sample: npt.NDArray[np.intp]) -> Bits:
            found: Bits = ~np.take_along_axis(self.seen, np.minimum(sample, end)[..., None], axis=-1)[..., 0]
            return found

        def radius(sample: npt.NDArray[np.intp]) -> Map:
            found: Map = self.start + ndimage.gaussian_filter(sample.astype(float), 0.8) * DEPTH
            return found

        self.cut = ends(self._skin + 3)
        bone = self._usual_reading
        layer = (number < self._skin[..., None] - 2) & (number > bone.outer[..., None])
        self.fat: Map = np.where(layer, self.values, 0).max(axis=-1)
        sure = bone.step_outside > SEEN
        if self.brightness_of_fat() < DARK_FAT:
            bone, sure = self._decide(bone, scalp, covered)
        self.skin, self.outer = radius(self._skin), radius(bone.outer)
        self.inner = np.minimum(radius(bone.inner), self.outer - self.thinnest)
        self.bone_cut = ends(bone.outer + 2)
        self.sure_outside, self.sure_inside = sure, bone.step_inside > SEEN

    def _decide(self, bone: Bone, scalp: Field | None, covered: Bits | None) -> tuple[Bone, Bits]:
        """The bone under a scalp with little fat, and where it is certain.

        Under a bright scalp, a dark layer is bone. A scalp with little fat has dark layers itself, such
        as the galea. So the image is read in both ways. Where they differ, an image with bright fat
        decides. Without one, the bone is taken to be as thick as around the place, which is not certain.
        """
        other = self._other_reading
        sure = np.abs(bone.outer - other.outer) * DEPTH <= AGREE
        sure &= (bone.step_outside > SEEN) & (other.step_outside > SEEN)

        thick, usual = (bone.outer - bone.inner) * DEPTH, usual_thickness(self.places)
        known = sure & ~self.cut & (self.height > -5)
        near = ndimage.gaussian_filter(known.astype(float), 5.0)
        around = ndimage.gaussian_filter(np.where(known, thick / usual, 0), 5.0) / np.maximum(near, 1e-6)
        expected = np.where(near > 0.02, around, 1.0) * usual
        better = np.abs((other.outer - other.inner) * DEPTH - expected) < np.abs(thick - expected)

        def calm(where: Bits) -> Bits:
            found: Bits = ndimage.median_filter(where.astype(np.uint8), 5) > 0
            return found

        if scalp is None or covered is None:
            return bone.replace(calm(better) & ~sure, other), sure
        third = self._trace(scalp, dark_is_bone=True)
        clear = covered & (third.step_outside > SEEN)
        first, second = np.abs(bone.outer - third.outer), np.abs(other.outer - third.outer)
        better = calm(np.where(clear, second < first, better)) & ~sure
        neither = calm(clear & (np.minimum(first, second) * DEPTH > 2.0)) & clear & ~sure
        return bone.replace(better, other).replace(neither, third), sure | clear

    @cached_property
    def _usual_reading(self) -> Bone:
        return self._trace(self.values, dark_is_bone=True)

    @cached_property
    def _other_reading(self) -> Bone:
        return self._trace(self.values, dark_is_bone=False)

    def _trace(self, scalp: Field, dark_is_bone: bool) -> Bone:
        """Both surfaces of the bone, if dark layers in the scalp belong to it or if they do not."""
        values, skin = self.values, self._skin
        number = np.arange(values.shape[-1])
        usual = usual_thickness(self.places)[..., None]

        # The outside of the bone: bright scalp over something dark. The inside: dura or brain under
        # something dark. Each of them alone could follow the marrow, which is bright between the two
        # dark tables. So they are traced in turns, and the bone between them must be as thick as bone.
        # What is brighter than brain counts as soft tissue, no matter how bright. Otherwise the border
        # between fat and the temporalis muscle would look like the surface of the bone.
        clipped = np.minimum(scalp, 1.0)
        step_out = _mean(clipped, 1, 5) - _mean(clipped, -3, 0)
        if dark_is_bone:  # dark tissue further out would be the outer table
            wrong = np.where(number < skin[..., None] - 3, np.maximum(0.6 - clipped, 0), 0) * DEPTH
            wrong = np.cumsum(wrong[..., ::-1], axis=-1)[..., ::-1] - wrong
        else:  # the first bright tissue over the brain is the scalp
            wrong = np.where(number > self.hull[..., None] + 3, np.maximum(clipped - 0.45, 0), 0) * DEPTH
            wrong = np.cumsum(wrong, axis=-1) - wrong
        cost_out = 0.7 * wrong - step_out
        cost_out[~(number < skin[..., None] - 2)] = 3.0
        cost_out[..., :6] = 3.0
        clipped = np.minimum(values, 0.8)
        step_in = _mean(clipped, -3, 0) - _mean(clipped, 1, 4)
        # From the brain to the bone. Bone never lies deep inside the brain. A little is possible, because
        # what was taken for brain may contain marrow.
        gap = (number - self.hull[..., None]) * DEPTH
        cost_in = np.where(gap < 0, 0.03 * np.minimum(gap**2, 49), 0.02 * np.maximum(gap - 1.5, 0)) - step_in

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

        return Bone(
            outer,
            inner,
            np.take_along_axis(step_out, outer[..., None], axis=-1)[..., 0],
            np.take_along_axis(step_in, inner[..., None], axis=-1)[..., 0],
        )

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
        """Share of the vault over which the images end before the skin."""
        return float(self.cut[self._counted].mean())

    def brightness_of_fat(self) -> float:
        """Typical brightness of the brightest tissue under the skin; the brain has 1."""
        return float(np.median(self.fat[self._counted & ~self.cut]))

    def unusually_thick(self) -> float:
        """Share of the vault where the dark layer is thicker than bone usually is."""
        return float((self.outer - self.inner > UNUSUAL)[self._counted & ~self.cut].mean())

    def shown(self) -> float:
        """Share of the vault where the image shows both sides of the bone and leaves no doubt outside."""
        return float((self.sure_outside & self.sure_inside & ~self.cut)[self._counted].mean())

    def bounded(self) -> float:
        """Share of the vault where the image shows the skin and the border between scalp and bone."""
        return float((self.sure_outside & ~self.cut)[self._counted].mean())
