"""Builds the bundled head model from the public ICBM 152 average head. For developers only.

    python scripts/build_assets.py --source DIR [--download] [--out neuroptra/assets]

DIR holds the 1 mm files of TemplateFlow's ``tpl-MNI152NLin2009cAsym`` (``--download`` fetches
them, about 65 MB). Two files are written:

``icbm152/template.npz``
    T1, T2 and a label map of the brain (lobes, deep nuclei, cerebellum, brainstem, ventricles).
    This is the atlas for the automatic segmentation of MR images.
``cranial/head.npz``
    One label map with every structure of the cranial demonstration case, and the centerlines of
    its vessels and optic nerves.

How the demonstration head comes about, from most to least evidence in the template:

* Brain, cerebellum, brainstem and ventricles follow the template's label maps and tissue borders.
* Skin, inner table and thickness of the skull vault, temporalis muscle and the air-filled or dense
  parts of the skull base are measured in the T1, T2 and proton density images.
* Marrow-filled and thin bones, which the average image blurs, are completed with simple shapes.
* The dura is a shell on the inner table. Arteries are centerlines through the real cisterns and
  sulci, venous sinuses run along the inner table, the optic nerves connect globe and chiasm.
* Tumor and edema are invented.
"""

from __future__ import annotations

import argparse
import sys
import urllib.request
from collections.abc import Callable, Iterable, Sequence
from itertools import pairwise
from pathlib import Path
from typing import Any

import nibabel as nib
import numpy as np
from matplotlib.path import Path as Polygon
from scipy import ndimage as nd
from scipy.spatial import cKDTree
from skimage.graph import MCP_Geometric

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from neuroptra.samples.head import HEAD_LABELS

BASE = "https://templateflow.s3.amazonaws.com/tpl-MNI152NLin2009cAsym/"
PREFIX = "tpl-MNI152NLin2009cAsym_res-01_"
FILES = {
    "T1w": "T1w.nii.gz",
    "T2w": "T2w.nii.gz",
    "PD": "PD.nii.gz",
    "brain": "desc-brain_mask.nii.gz",
    "gray": "label-GM_probseg.nii.gz",
    "white": "label-WM_probseg.nii.gz",
    "aseg": "seg-aseg_dseg.nii.gz",
    "cortex": "seg-aparcaseg_dseg.nii.gz",
}
ORIGIN = np.array([-96.0, -132.0, -78.0])  # RAS position of voxel (0, 0, 0); 1 mm voxels
TUMOR = np.array([31.0, 36.0, 27.0])

Array = np.ndarray
Vec = tuple[float, float, float]
SIX = nd.generate_binary_structure(3, 1)
ALL = nd.generate_binary_structure(3, 3)

# Cortical regions of each lobe, numbers of the Desikan-Killiany atlas
LOBES = {
    1: (28, 27, 3, 18, 20, 19, 12, 14, 24, 17, 32, 26, 2),  # frontal, with the anterior cingulum
    2: (29, 8, 31, 22, 25, 23, 10),  # parietal
    3: (30, 15, 9, 1, 7, 34, 6, 33, 16),  # temporal
    4: (11, 13, 5, 21),  # occipital
    5: (35,),  # insular
}


# ------------------------------------------------------------------------------ small helpers


def signed(mask: Array) -> Array:
    """Distance to the border of a mask in mm, negative inside."""
    distance = nd.distance_transform_edt(~mask) - nd.distance_transform_edt(mask)
    return (distance - np.where(mask, -0.5, 0.5)).astype(np.float32)


def closing(mask: Array, radius: float) -> Array:
    pad = int(radius) + 2
    grown = signed(np.pad(mask, pad)) <= radius
    core = (slice(pad, -pad),) * mask.ndim
    return (signed(~grown) > radius)[core]


def opening(mask: Array, radius: float) -> Array:
    return signed(signed(mask) <= -radius) <= radius


def largest(mask: Array, count: int = 1) -> Array:
    labels, _ = nd.label(mask)
    sizes = np.bincount(labels.reshape(-1))
    sizes[0] = 0
    return np.isin(labels, np.argsort(-sizes)[:count])


def smooth(mask: Array, sigma: float) -> Array:
    return nd.gaussian_filter(signed(mask), sigma) < 0


def grow(mask: Array, structure: Array = SIX) -> Array:
    return nd.binary_dilation(mask, structure)


def noise(shape: Sequence[int], scale: float, seed: int) -> Array:
    values = np.random.default_rng(seed).normal(size=shape).astype(np.float32)
    values = nd.gaussian_filter(values, scale, mode="wrap")
    return values / values.std()


def capsule(p: Array, a: Vec, b: Vec, ra: float, rb: float, scale: Vec = (1, 1, 1)) -> Array:
    """Signed distance to a tapered capsule, optionally stretched along the axes."""
    s = np.array(scale, np.float32)
    start, end = np.array(a, np.float32) / s, np.array(b, np.float32) / s
    q, d = p / s, end - start
    t = np.clip(((q - start) @ d) / max(float(d @ d), 1e-6), 0, 1)
    distance = np.linalg.norm(q - start - t[..., None] * d, axis=-1) - (ra + (rb - ra) * t)
    return distance * s.min()


def blend(a: Array, b: Array, radius: float) -> Array:
    """Smooth union of two signed distances."""
    h = np.clip(0.5 + 0.5 * (b - a) / radius, 0, 1)
    return b + (a - b) * h - radius * h * (1 - h)


def chain(
    p: Array, points: Sequence[Vec], radii: Sequence[float], scale: Vec = (1, 1, 1), k: float = 2
) -> Array:
    """Capsules from point to point, blended into each other."""
    parts = [
        capsule(p, points[i], points[i + 1], radii[i], radii[i + 1], scale) for i in range(len(points) - 1)
    ]
    result = parts[0]
    for part in parts[1:]:
        result = blend(result, part, k)
    return result


def ellipsoid(p: Array, center: Vec, radii: Vec) -> Array:
    r = np.array(radii, np.float32)
    return (np.linalg.norm((p - np.array(center, np.float32)) / r, axis=-1) - 1) * r.min()


def sample(volume: Array, positions: Array) -> Array:
    """Values of a volume at RAS positions."""
    return nd.map_coordinates(volume, (positions - ORIGIN).T, order=1, mode="nearest")


# ------------------------------------------------------------------------------- the template


class Template:
    def __init__(self, source: Path) -> None:
        def load(key: str) -> Array:
            path = next(iter(sorted(source.glob(f"*{FILES[key]}"))), None)
            if path is None:
                raise SystemExit(f"{FILES[key]} is missing in {source}. Use --download to fetch it.")
            image = nib.load(path)
            if not np.allclose(image.affine[:3, 3], ORIGIN) or image.shape != (193, 229, 193):
                raise SystemExit(f"{path.name} does not have the expected grid.")
            return np.asarray(image.dataobj)

        self.brain = load("brain") > 0

        def normal(key: str) -> Array:
            values = load(key).astype(np.float32)
            return values / float(np.percentile(values[self.brain], 50))

        self.t1, self.t2, self.pd = normal("T1w"), normal("T2w"), normal("PD")
        self.bright = np.maximum(self.t1, self.pd)  # bone and air are dark in both
        self.gray, self.white = load("gray").astype(np.float32), load("white").astype(np.float32)
        self.aseg, self.cortex = load("aseg").astype(int), load("cortex").astype(int)
        axes = [np.arange(n, dtype=np.float32) + o for n, o in zip(self.brain.shape, ORIGIN, strict=True)]
        self.p = np.stack(np.meshgrid(*axes, indexing="ij"), axis=-1)
        self.half = self.p.copy()  # mirrored coordinates, for shapes that exist on both sides
        self.half[..., 0] = np.abs(self.half[..., 0])


def brain_labels(t: Template) -> Array:
    """1-10 lobes (left odd, right even), 11/12 deep, 13/14 cerebellum, 15 brainstem, 16 ventricles."""
    aseg, tissue = t.aseg, t.gray + t.white > 0.5
    lobe = np.zeros(aseg.shape, np.uint8)
    for number, regions in LOBES.items():
        for region in regions:
            lobe[t.cortex == 1000 + region] = 2 * number - 1
            lobe[t.cortex == 2000 + region] = 2 * number
    out = lobe.copy()
    deep = {10: 11, 11: 11, 12: 11, 13: 11, 17: 5, 18: 5, 26: 11, 28: 11}
    deep |= {49: 12, 50: 12, 51: 12, 52: 12, 53: 6, 54: 6, 58: 12, 60: 12}
    for source, target in deep.items():
        out[aseg == source] = target
    callosum = np.isin(aseg, (192, 251, 252, 253, 254, 255))
    out[callosum] = np.where(t.p[..., 0][callosum] > 0, 12, 11)
    for regions, side in (((2, 77, 78), 1), ((41, 79), 0)):  # white matter goes to the nearest lobe
        white = np.isin(aseg, regions)
        own = (lobe > 0) & (lobe % 2 == side)
        nearest = nd.distance_transform_edt(~own, return_distances=False, return_indices=True)
        out[white] = lobe[tuple(nearest)][white]
    cerebellum = np.isin(aseg, (7, 8, 46, 47, 180))
    out[cerebellum] = np.where(np.isin(aseg[cerebellum], (46, 47)), 14, 13)
    out[aseg == 16] = 15
    ventricles = np.isin(aseg, (4, 5, 14, 15, 43, 44, 31, 63, 72))
    distance, nearest = nd.distance_transform_edt(out == 0, return_indices=True)
    full = np.where(distance < 2.5, out[tuple(nearest)], 0).astype(np.uint8)
    full[~tissue & ~callosum] = 0
    full[ventricles] = 16
    for group in (range(1, 13), (13, 14), (15,)):
        part = np.isin(full, tuple(group))
        full[part & ~largest(part)] = 0
    return full


# ---------------------------------------------------------------------------------- the skull


class Skull:
    """Skin, inner surface, vault and base of the skull."""

    def __init__(self, t: Template) -> None:
        self.t = t
        self.inner = self._inner_surface()  # signed distance, negative inside the skull
        self.skin = self._skin()
        self.outer = self._vault()
        self.skin_distance = signed(self.skin)
        self.bone, self.orbit, self.air = self._bone()

    def _inner_surface(self) -> Array:
        """Grows from the brain up to the dark bone, with room for dura and fluid everywhere."""
        t = self.t
        seed = closing(t.brain, 3)
        space = nd.binary_dilation(seed, iterations=5, mask=(t.bright > 0.42) | seed)
        space = closing(opening(space, 2.5) | seed, 3)
        found = nd.gaussian_filter(signed(space), 1.0)
        tissue = largest((t.gray + t.white > 0.5) & t.brain)
        room = nd.gaussian_filter(signed(closing(tissue, 3)), 1.2) - 3.4
        found = nd.gaussian_filter(signed(np.minimum(found, room) < 0), 2.2)
        return nd.gaussian_filter(signed(np.minimum(found, room + 0.3) < 0), 0.8)

    def _skin(self) -> Array:
        t, (y, z) = self.t, (self.t.p[..., 1], self.t.p[..., 2])
        head = nd.binary_opening((t.t1 > 0.36) | (t.pd > 0.33), iterations=2)
        head = largest(nd.binary_fill_holes(head) | (self.inner < 4))
        # The field of view cuts off the tip of the nose, so it gets a rounded one
        nose = chain(t.p, [(0, 66, -20), (0, 71, -45), (0, 73, -68), (0, 70, -90)], [9, 13, 20.5, 20], k=8)
        head &= (y < 77) | (nose < 0) | (z > -33)
        for axis in range(3):
            planes = [nd.binary_fill_holes(plane) for plane in np.moveaxis(head, axis, 0)]
            head = np.moveaxis(np.stack(planes), 0, axis)
        return nd.gaussian_filter(signed(largest(opening(head, 1.5))), 1.3) < 0

    def _vault(self) -> Array:
        """Outer surface of the vault from the width of the dark band between brain and scalp."""
        t, inner = self.t, self.inner
        slope = np.stack(np.gradient(nd.gaussian_filter(inner, 2.0)), axis=-1)
        slope /= np.maximum(np.linalg.norm(slope, axis=-1, keepdims=True), 1e-6)
        index = np.argwhere(np.abs(inner) < 0.6)[::7]
        normal = slope[tuple(index.T)]
        start = index - inner[tuple(index.T)][:, None] * normal
        steps = np.arange(0, 26, 0.5)
        rays = (start[:, None] + steps[None, :, None] * normal[:, None]).reshape(-1, 3).T

        def along(volume: Array) -> Array:
            return nd.map_coordinates(volume, rays, order=1, mode="nearest").reshape(len(index), -1)

        number = np.arange(len(steps))[None]
        outside = along(nd.binary_opening(self.skin).astype(np.float32)) < 0.5
        end = np.where(outside.any(axis=1), outside.argmax(axis=1), len(steps) - 1)
        # From the bright fat of the scalp back to the last dark sample
        fat = np.where((number < end[:, None]) & (steps[None] > 3.5), along(t.t1), 0).argmax(axis=1)
        dark = (along(t.bright) < 0.45) & (number <= fat[:, None])
        last = np.where(dark, number, -1).max(axis=1)
        thickness = np.where(last >= 0, steps[np.maximum(last, 0)] + 0.25, np.nan)

        position = start + ORIGIN
        x, y, z = np.abs(position[:, 0]), position[:, 1], position[:, 2]
        lateral = normal[:, 0] * np.sign(position[:, 0]) > 0.75
        vault = (z > -18) | ((y < 30) & (z > -36) & (x > 45) & lateral)
        vault |= (y < -62) & (z > -54) & (normal[:, 1] < -0.3)
        vault &= normal[:, 2] > -0.4
        good = vault & np.isfinite(thickness) & (thickness < 12) & (thickness > 1)
        known = thickness[good]
        tree = cKDTree(position[good])
        median = np.median(known[tree.query(position[good], k=80)[1]], axis=1)
        known = np.where(np.abs(known - median) > 1.5, median, known)
        distance, near = tree.query(position[vault], k=160)
        weight = np.exp(-((distance / 11) ** 2) / 2) + 1e-6
        place = position[vault]
        squama = np.clip((np.abs(place[:, 0]) - 50) / 12, 0, 1)
        squama *= np.exp(-(((place[:, 1] + 2) / 38) ** 4)) * np.exp(-(((place[:, 2] + 5) / 36) ** 4))
        smoothed = np.maximum((known[near] * weight).sum(1) / weight.sum(1), 4.3 - 1.6 * squama)

        band = np.argwhere((inner > -1.5) & (inner < 16))
        distance, near = cKDTree(place).query(band + ORIGIN, k=5)
        weight = 1 / np.maximum(distance, 0.7) ** 2
        width = (smoothed[near] * weight).sum(1) / weight.sum(1)
        depth = inner[tuple(band.T)]
        inside = (np.abs(distance[:, 0] - np.abs(depth)) < 5) & (depth < width)
        solid = inner < 0
        solid[tuple(band[inside].T)] = True
        surface = signed(solid)
        upper = np.clip((t.p[..., 2] + 15) / 25, 0, 1)
        return nd.gaussian_filter(surface, 2.5) * (1 - upper) + nd.gaussian_filter(surface, 5.0) * upper

    def _under_skin(self, points: Iterable[Vec], radii: Sequence[float], room: float = 4.6) -> list[Vec]:
        """Moves control points inward until the bone lies deep enough below the skin."""
        slope = np.gradient(nd.gaussian_filter(self.skin_distance, 2.0))
        moved: list[Vec] = []
        for point, radius in zip(points, radii, strict=True):
            p = np.array(point, float)
            for _ in range(30):
                if sample(self.skin_distance, p[None])[0] < -(radius + room):
                    break
                normal = np.array([sample(part, p[None])[0] for part in slope])
                p -= 0.5 * normal / max(float(np.linalg.norm(normal)), 1e-3)
            moved.append((float(p[0]), float(p[1]), float(p[2])))
        return moved

    def _bone(self) -> tuple[Array, Array, Array]:
        t, inner, q = self.t, self.inner, self.t.half
        x, y, z = q[..., 0], q[..., 1], q[..., 2]
        # --- what is dark in every contrast, without ear, neck and mandible
        dark = nd.gaussian_filter(t.bright, 0.6) < 0.45
        dark &= (self.skin_distance < -4.5) & (z < 0) & (inner > -0.3)
        mastoid = 9.5 * np.exp(
            -((x - 58) ** 2 / 2 / 12**2 + (y + 33) ** 2 / 2 / 13**2 + (z + 54) ** 2 / 2 / 13**2)
        )
        dark &= ~((x > 46) & (y < 6) & (y > -75) & (z < -12) & (inner > 4 + mastoid))
        dark &= ~((x < 15) & (y > 71) & (z < -44))
        dark &= ~((z < -40) & (y < -72) & (inner > 8))
        dark &= ~((z < -50) & (x > 36) & (y > -19) & (y < 34) & ~((z > -60) & (x > 58)))
        dark &= ~((z < -66) & (y < 20) & (x < 60))

        # --- marrow and thin walls that the average does not show as dark
        def facial(points: list[Vec], radii: list[float], scale: Vec = (1, 1, 1)) -> Array:
            return chain(q, self._under_skin(points, radii), radii, scale)

        nasal = [2.6, 2.3, 1.9]
        parts = [
            chain(
                q, [(0, -9, -37), (0, -11, -48), (0, -17, -56), (0, -25, -63)], [5, 5, 4.5, 3.5], (2.4, 1, 1)
            ),
            chain(q, [(0, 2, -44), (0, 16, -44)], [6, 6], (2, 1, 1)),  # sphenoid body, below: petrous bone
            chain(q, [(10, -6, -46), (28, -16, -47), (46, -27, -46)], [5, 6, 8]),
            ellipsoid(q, (21, -38, -64), (8, 12, 6)),  # occipital condyle
            chain(q, [(56, -32, -46), (55, -33, -58), (52, -31, -71)], [11, 9, 5.5]),  # mastoid
            chain(q, [(23, 13, -40), (36, 27, -38), (49, 46, -36)], [2, 2, 2.4], (1, 1, 7.5)),  # greater wing
            facial([(50, 53, -18), (52, 49, -34), (51, 48, -50), (46, 53, -60)], [4.8, 3.8, 4.2, 6.5]),
            facial(  # zygomatic arch
                [(46, 54, -60), (57, 43, -59), (67, 24, -59), (70, 4, -56), (66, -10, -50)],
                [6.5, 4.2, 2.7, 2.7, 3.6],
                (1, 1, 1.5),
            ),
            facial(  # lower rim of the orbit and frontal process of the maxilla
                [(45, 55, -60), (30, 64, -61), (18, 69, -58), (11, 73, -46), (7, 75, -34), (6, 77, -24)],
                [5, 3.4, 3.2, 3.0, 3.2, 4.0],
            ),
            chain(
                q,
                self._under_skin([(0, 78, -27), (0, 82, -39), (0, 86, -50)], nasal, 3.2),
                nasal,
                (2.4, 1, 1),
            ),
            blend(
                ellipsoid(q, (26, 46, -74), (19, 22, 17)),  # maxilla
                chain(q, [(14, 69, -60), (14, 68, -70), (14, 67, -84)], [3.2, 3.4, 6]),
                3,
            ),
            chain(q, [(13, 10, -48), (15, 7, -60), (17, 3, -80)], [2.4, 1.8, 1.6], (1, 4, 1)),  # pterygoid
        ]
        filled = np.minimum.reduce(parts) < 0
        septum = chain(q, [(0, 62, -42), (0, 40, -56), (0, 18, -66)], [0.9, 0.9, 0.9], (1, 14, 14)) < 0

        # --- floor of the fossae, open at the foramen magnum
        ring = np.hypot(x / 15.5, (y + 46) / 18.5)
        floor = (inner > 0) & (inner < 3.4) & (z < -8) & (z > -75)
        floor &= ~((z < -66) & (np.maximum(ring - 1, 0) * 16 < 9))
        # --- cavities
        orbit = chain(q, [(17, 15, -33), (24, 34, -37), (32, 57, -41)], [2.5, 10, 17.5], k=4)
        air = np.minimum.reduce(
            [
                ellipsoid(q, (28, 42, -73.5), (12.5, 16, 10.5)),
                ellipsoid(q, (7, 22, -44), (6.5, 11, 7)),
                ellipsoid(q, (9, 46, -38), (4, 17, 9)),
            ]
        )
        nose = np.maximum.reduce([x - 11.5, y - 75, 6 - y, z + 48, -(z + 90)])

        vault = (inner > 0) & (self.outer < 0)
        keep = (orbit > 0) & (nose > 0)
        bone = vault | (dark & keep) | floor
        bone |= (inner > 0) & (orbit > 0) & ((filled & (nose > 0)) | septum)
        bone = closing(bone, 1.5) & (inner > 0) & (orbit > 0) & (air > 0)
        bone &= (self.skin_distance < -3.6) | (self.outer < 0)
        bone &= ~((ring <= 1) & (z < -58) & (z > -80) & (inner > -0.5) & (y < -26))
        bone &= nd.uniform_filter(bone.astype(np.float32), 3) > 0.34  # no single voxels
        return largest(bone), orbit, air


def temporalis(t: Template, skull: Skull) -> Array:
    """The muscle where T2 shows it, completed over the thin back part of its origin."""
    x, y, z = t.half[..., 0], t.p[..., 1], t.p[..., 2]
    skin, bone = skull.skin_distance, signed(skull.bone)
    t1, pd, t2 = (nd.gaussian_filter(part, 0.7) for part in (t.t1, t.pd, t.t2))
    muscle = (t1 > 0.42) & (t1 < 1.02) & (t2 < 0.50) & (pd > 0.34) & (pd < 0.80)
    fossa = (x > 38) & (y > -62) & (y < 47) & (z > -76) & (z < 48)
    fossa &= (skull.inner > 2) & (skull.inner < 27) & (skin < -4.5) & (bone > 0.9)
    fan = ((y + 2) / 52) ** 2 + ((z + 8) / 47) ** 2 < 1
    pterygoid = (z < -45) & ~((y > 5) & (y < 36) & (x > 40))
    masseter = (z < -52) & (x > 58)
    muscle &= fossa & (fan | (z < -30)) & ~pterygoid & ~masseter
    muscle = largest(closing(nd.binary_opening(muscle), 2.0) & fossa, 2)

    outline = [(46, -24), (45, -4), (38, 16), (20, 33), (-10, 39), (-36, 30), (-51, 8), (-51, -12)]
    outline += [(-34, -20), (-8, -32), (4, -46), (8, -60), (9, -85), (33, -85), (38, -58), (45, -40)]
    yy, zz = t.p[0, :, :, 1], t.p[0, :, :, 2]
    inside = Polygon(np.array(outline, float)).contains_points(np.stack([yy.ravel(), zz.ravel()], axis=1))
    edge = nd.gaussian_filter(signed(inside.reshape(yy.shape)), 3.0)
    depth = 2.8 + 4.5 * np.exp(-(((yy - 24) / 20) ** 2) / 2 - ((zz + 20) / 20) ** 2 / 2)
    depth = np.maximum(depth * np.clip(-edge / 9, 0, 1) ** 0.6, 2.5)
    room = nd.gaussian_filter(np.clip(bone - skin, 0, 20), 2.5)  # between bone and skin
    sheet = (x > 40) & (bone > 0.9) & (bone < 0.9 + depth[None]) & (edge[None] < 0)
    sheet &= (skull.inner > 1) & (z > -34) & (skull.outer > 0.3) & (room > 6.6)
    muscle &= (z < -30) | (edge[None] < 0)
    muscle = nd.gaussian_filter(signed(muscle | sheet), 0.8) < 0.15
    muscle &= (bone > 0.9) & (skin < -3.0) & (edge[None] < 1.0)
    muscle = opening(muscle, 1.1)
    for side in (slice(0, 96), slice(97, 193)):  # a clean border seen from the side
        footprint = np.pad(muscle[side].any(axis=0), 6)
        muscle[side] &= opening(footprint, 4.0)[6:-6, 6:-6]
    return largest(muscle, 2)


def scalp(t: Template, skull: Skull, muscle: Array) -> Array:
    """Skin and fat down to a millimeter above bone and muscle, elsewhere 9.5 mm thick."""
    vault = nd.gaussian_filter(signed((skull.outer < 0) | (skull.inner < 0)), 1.0)
    below = np.minimum.reduce([signed(skull.bone), signed(muscle), vault, skull.inner])
    core = nd.gaussian_filter(signed(skull.skin_distance < -9.5), 1.5)
    globe = ellipsoid(t.half, (32.5, 57, -43), (13.5, 13.5, 13.5))
    limit = np.minimum.reduce([below, core, globe])
    limit = np.minimum(limit, nd.gaussian_filter(limit, 1.0) + 0.4)
    return largest(skull.skin & ((limit > 0.9) | ((skull.skin_distance > -2.4) & (below > 0.9))))


# ----------------------------------------------------------------------------------- vessels

Segment = tuple[str, Array, float, float]  # name, centerline (n, 3), radius at start and end


def spline(points: Any, sigma: float = 2.0) -> Array:
    """Points every millimeter along a smoothed polyline; both ends stay in place."""
    p = np.asarray(points, float)
    length = np.r_[0, np.cumsum(np.linalg.norm(np.diff(p, axis=0), axis=1))]
    at = np.arange(0, length[-1] + 1e-6, 0.5)
    q = np.stack([np.interp(at, length, p[:, axis]) for axis in range(3)], axis=1)
    pad = int(8 * sigma)
    if len(q) > pad + 2:
        padded = np.concatenate([2 * q[0] - q[pad:0:-1], q, 2 * q[-1] - q[-2 : -pad - 2 : -1]])
        result = nd.gaussian_filter1d(padded, 2 * sigma, axis=0)[pad:-pad]
    else:
        result = nd.gaussian_filter1d(q, 1.0, axis=0, mode="nearest")
    result[0], result[-1] = q[0], q[-1]
    return result[::2] if len(result) > 4 else result


def tubes(t: Template, segments: Iterable[Segment], reach: float = 3) -> Array:
    """Signed distance to all tubes; 9 far away from them."""
    result = np.full(t.brain.shape, 9.0, np.float32)
    for _, line, start, end in segments:
        radius = np.linspace(start, end, len(line))
        low = np.floor(line.min(axis=0) - ORIGIN - reach - start).astype(int).clip(0)
        high = np.ceil(line.max(axis=0) - ORIGIN + reach + start).astype(int) + 1
        box = tuple(slice(a, b) for a, b in zip(low, high.clip(None, result.shape), strict=True))
        distance, index = cKDTree(line).query(t.p[box].reshape(-1, 3), distance_upper_bound=reach + start)
        inside = np.isfinite(distance)
        value = np.where(inside, distance - radius[np.minimum(index, len(line) - 1)], 9)
        result[box] = np.minimum(result[box], value.reshape(result[box].shape))
    return result


class Arteries:
    """Centerlines between hand-placed waypoints, led through the fluid spaces around the brain."""

    def __init__(self, t: Template, labels: Array, inner: Array) -> None:
        brain = (labels > 0) & (labels < 16)
        tissue = nd.gaussian_filter((brain & (t.gray + t.white > 0.5)).astype(np.float32), 0.6)
        distance = nd.distance_transform_edt(~brain)
        cost = 1 + 14 * tissue + 2.0 / (0.4 + np.minimum(distance, 3))
        cost += np.where(inner > -3.7, 40, 0) + np.where(labels == 16, 30, 0)
        cost += np.where(np.linalg.norm(t.p - TUMOR, axis=-1) < 21, 60, 0)
        self.cost = cost.astype(np.float32)
        self.lines: dict[str, Segment] = {}
        for side, sign in (("right", 1), ("left", -1)):
            self._anterior(side, sign)
        self._posterior()

    def _snap(self, point: Any) -> Array:
        """The cheapest voxel within 3 mm."""
        middle = np.rint(np.asarray(point, float) - ORIGIN).astype(int)
        box = tuple(slice(m - 3, m + 4) for m in middle)
        grid = np.stack(np.meshgrid(*[np.arange(-3, 4)] * 3, indexing="ij"), axis=-1)
        cost = self.cost[box] + 0.5 * np.linalg.norm(grid, axis=-1)
        return np.rint(point) + grid[np.unravel_index(int(cost.argmin()), cost.shape)]

    def _route(self, points: list[Array]) -> Array:
        line = [points[0]]
        for a, b in pairwise(points):
            low = np.floor(np.minimum(a, b) - 14 - ORIGIN).astype(int).clip(0)
            high = (np.ceil(np.maximum(a, b) + 14 - ORIGIN).astype(int) + 1).clip(None, self.cost.shape)
            cost = self.cost[tuple(slice(i, j) for i, j in zip(low, high, strict=True))]
            ends = [
                tuple((np.rint(p - ORIGIN).astype(int) - low).clip(0, np.array(cost.shape) - 1))
                for p in (a, b)
            ]
            search = MCP_Geometric(cost)
            search.find_costs([ends[0]], [ends[1]])
            line += [*(np.array(search.traceback(ends[1])) + low + ORIGIN)[1:-1], b]
        return np.array(line)

    def _add(self, name: str, points: list[Any], start: float, end: float, fixed: int = 1) -> Array:
        """The first ``fixed`` points stay, the others move into the nearest fluid."""
        placed = [np.asarray(p, float) if i < fixed else self._snap(p) for i, p in enumerate(points)]
        line = spline(self._route(placed))
        self.lines[name] = (name, line, start, end)
        return line

    def _anterior(self, side: str, sign: int) -> None:
        def f(x: float, y: float, z: float) -> Vec:
            return sign * x, y, z

        def at(line: Array, x: float, y: float, z: float) -> Array:
            return line[np.argmin(np.linalg.norm(line - np.array(f(x, y, z)), axis=1))]

        add = self._add
        carotid = [(27, -10, -78), (29, -15, -68), (29, -18, -58), (25, -15, -51), (17, -7, -48)]
        carotid += [(12.5, -3, -43), (12, -2, -36), (11.5, 6, -32), (11.5, 12.5, -29), (12.5, 11, -24.5)]
        carotid += [(13.5, 6, -21.5)]
        top = self._snap(f(14, 4, -19))
        name = f"internal carotid {side}"
        line = spline(np.vstack([spline([f(*p) for p in carotid], 2.5), top]), 1.5)
        self.lines[name] = (name, line, 2.6, 2.0)
        m1 = add(f"middle cerebral {side}", [top, f(23, 4, -18), f(33, 3, -17), f(40, 3, -14)], 1.6, 1.35)
        a1 = add(f"anterior cerebral {side}", [top, f(8, 7, -17), f(2.5, 13, -15)], 1.25, 1.15)
        around = [(2, 22, -12), (2, 34, -3), (2, 39, 8), (2, 34, 20), (2, 20, 29), (2, 2, 33), (2, -18, 34)]
        a2 = add(f"pericallosal {side}", [a1[-1], *(f(*p) for p in around), f(2, -34, 32)], 1.15, 0.75)
        margin = [(3, 42, 22), (3, 30, 38), (3, 12, 48), (3, -8, 54)]
        add(f"callosomarginal {side}", [at(a2, 2, 38, 10), *(f(*p) for p in margin)], 0.95, 0.75)
        fork = m1[-1]
        up = add(f"superior trunk {side}", [fork, f(42, 8, -7), f(42, 9, 3), f(41, 3, 13)], 1.2, 1.0)
        back = [(43, -6, -10), (43, -18, -2), (43, -29, 7), (47, -38, 15)]
        low = add(f"inferior trunk {side}", [fork, *(f(*p) for p in back)], 1.25, 0.95)
        branches: list[tuple[str, Array, list[Vec]]] = [
            ("orbitofrontal", at(up, 42, 8, -7), [(44, 22, -8), (46, 38, -8)]),
            ("prefrontal", at(up, 42, 9, 2), [(48, 20, 6), (54, 24, 18), (50, 30, 34)]),
            ("precentral", up[-1], [(52, 6, 14), (59, 2, 26), (54, 0, 42)]),
            ("central", up[-1], [(50, -6, 18), (60, -12, 32), (50, -14, 52)]),
            ("anterior parietal", at(low, 43, -22, 1), [(46, -24, 18), (60, -28, 32), (52, -34, 52)]),
            ("posterior parietal", low[-1], [(58, -44, 28), (54, -52, 44)]),
            ("angular", low[-1], [(56, -50, 18), (56, -62, 26), (44, -72, 34)]),
            ("temporo-occipital", low[-1], [(58, -50, 8), (58, -62, 0), (46, -78, -2)]),
            ("posterior temporal", at(low, 43, -26, 5), [(56, -30, 4), (66, -34, 0), (64, -46, -10)]),
            ("middle temporal", at(low, 43, -12, -6), [(56, -10, -6), (66, -14, -8), (64, -24, -18)]),
            ("anterior temporal", at(m1, 38, 3, -15), [(46, 10, -20), (58, 4, -20), (60, -2, -30)]),
        ]
        for branch, origin, points in branches:
            add(f"{branch} {side}", [origin, *(f(*p) for p in points)], 0.95, 0.7)

    def _posterior(self) -> None:
        add, snap = self._add, self._snap
        joint = np.array([0.0, -23.5, -52.0])
        for side, k in (("right", 1), ("left", -1)):
            points = [
                (k * 17, -34, -78),
                (k * 15, -33, -71),
                snap((k * 10, -31, -63)),
                snap((k * 5, -27, -57)),
            ]
            name = f"vertebral {side}"
            self.lines[name] = (name, spline(np.array([*points, joint])), 1.8, 1.6)
        basilar = add(
            "basilar", [joint, (0, -19, -45), (0, -13, -36), (0, -11, -29), (0, -12, -21)], 1.9, 1.6
        )
        for side, k in (("right", 1), ("left", -1)):

            def at(line: Array, x: float, y: float, z: float, k: int = k) -> Array:
                return line[np.argmin(np.linalg.norm(line - np.array((k * x, y, z)), axis=1))]

            around = [(7, -15, -18), (14, -18, -18), (21, -26, -14), (21, -36, -8), (16, -47, -2)]
            around += [(14, -60, 3), (9, -76, 5)]
            course = [basilar[-1], *((k * x, y, z) for x, y, z in around)]
            p2 = add(f"posterior cerebral {side}", course, 1.35, 0.8)
            start = at(p2, 16, -50, 0)
            add(f"parieto-occipital {side}", [start, (k * 14, -60, 12), (k * 10, -72, 24)], 0.9, 0.7)
            carotid = self.lines[f"internal carotid {side}"][1]
            bridge = [at(carotid, 13, 8, -22), np.array((k * 12, -4, -20.0)), at(p2, 12, -17, -18)]
            add(f"posterior communicating {side}", bridge, 0.8, 0.8, fixed=3)
            course = [at(basilar, 0, -12, -23), (k * 9, -17, -23), (k * 19, -28, -22), (k * 20, -42, -18)]
            add(f"superior cerebellar {side}", [*course, (k * 14, -56, -13)], 1.0, 0.75)
            course = [at(basilar, 0, -16, -40), (k * 13, -24, -40), (k * 26, -34, -42)]
            add(f"anterior inferior cerebellar {side}", course, 0.85, 0.7)
            origin = at(self.lines[f"vertebral {side}"][1], 10, -31, -63)
            course = [origin, (k * 12, -40, -62), (k * 8, -52, -60), (k * 10, -64, -56)]
            add(f"posterior inferior cerebellar {side}", course, 0.9, 0.7)
        ends = [self.lines[f"anterior cerebral {side}"][1][-1] for side in ("right", "left")]
        middle = spline(np.array([ends[0], (ends[0] + ends[1]) / 2, ends[1]]), 0.5)
        self.lines["anterior communicating"] = ("anterior communicating", middle, 0.9, 0.9)


def venous_sinuses(inner: Array) -> list[Segment]:
    """Centerlines 4.6 mm below the inner table."""
    surface = nd.gaussian_filter(inner, 1.0)
    slope = np.gradient(surface)

    def onto(point: Vec) -> Array:
        p = np.array(point, float)
        for _ in range(40):
            normal = np.array([sample(part, p[None])[0] for part in slope])
            step = 0.6 * (sample(surface, p[None])[0] + 4.6)
            p -= step * normal / max(float(np.linalg.norm(normal)), 0.3)
        return p

    angles = np.radians(np.arange(-28, 194, 6.0))
    sagittal = np.array([onto((0, -16 + 88 * np.cos(a), 2 + 88 * np.sin(a))) * [0, 1, 1] for a in angles])
    confluence = sagittal[-1]
    straight = np.array([(0, -48, 14), (0, -66, 3), (0, -84, -12), confluence])
    result: list[Segment] = [
        ("superior sagittal", spline(sagittal, 3), 1.6, 4.6),
        ("straight", spline(straight), 2.4, 3.0),
    ]
    course = [(22, -96, -19), (42, -82, -22), (57, -64, -24), (64, -50, -30), (62, -44, -38)]
    course += [(56, -42, -47), (46, -42, -54), (36, -38, -58)]
    for side, k in (("right", 1), ("left", -1)):
        points = [confluence, *(onto((k * x, y, z)) for x, y, z in course), (k * 30, -32, -64)]
        result.append((f"transverse and sigmoid {side}", spline(np.array(points), 3), 4.2, 3.2))
    return result


def optic_nerves() -> list[Segment]:
    result: list[Segment] = []
    for side, k in (("right", 1), ("left", -1)):
        course = [(31, 44, -42), (25.5, 32, -38), (18.5, 20, -32.5), (9.5, 10, -23.5), (2, 4, -18.5)]
        result.append((f"optic {side}", spline([(k * x, y, z) for x, y, z in course], 3), 2.0, 2.3))
    return result


# --------------------------------------------------------------------------------- everything


def assemble(t: Template, brain: Array) -> tuple[Array, dict[str, list[Segment]]]:
    """All structures in one label map, with a gap between neighboring layers, and the centerlines."""
    skull = Skull(t)
    print("skull done")
    muscle = temporalis(t, skull)
    skin = scalp(t, skull, muscle)
    print("soft tissue done")
    inner = skull.inner
    lines = {
        "arteries": list(Arteries(t, brain, inner).lines.values()),
        "sinuses": venous_sinuses(inner),
        "nerves": optic_nerves(),
    }

    def voxels(chosen: Callable[[str], bool]) -> Array:
        thick = [(n, line, max(a, 0.9), max(b, 0.9)) for n, line, a, b in lines["arteries"] if chosen(n)]
        return tubes(t, thick) < 0

    def pierces(name: str) -> bool:
        return name.startswith(("internal carotid", "vertebral"))

    entering = voxels(pierces)  # through skull and dura
    artery = largest(entering | (voxels(lambda name: not pierces(name)) & (inner < -3.15)))
    nerve = (tubes(t, lines["nerves"]) < 0) | (ellipsoid(t.p, (0, 2.5, -18), (7.5, 4, 2.2)) < 0)
    nerve = largest(nerve & ~grow(artery, ALL), 2)
    sinus = (tubes(t, lines["sinuses"], 4) < 0.6) & (inner < -3.05) & (inner > -6.3) & ~grow(artery)
    sinus = largest(smooth(sinus, 0.7)) & (inner < -3.05)
    print("vessels done")
    around = grow(entering | nerve, ALL) | grow(artery) | grow(sinus, ALL)

    # --- the invented lesion, inside the lobe and clear of the ventricle and the surface
    cerebrum = (brain > 0) & (brain < 13)
    ventricles = (brain == 16) & ~grow(artery)
    turn = np.array([[0.87, 0.35, -0.34], [-0.30, 0.93, 0.21], [0.39, -0.08, 0.92]], np.float32)
    q = (t.p - TUMOR.astype(np.float32)) @ turn.T / np.array([1.08, 1.16, 0.98], np.float32)
    shape = q.shape[:3]
    lesion = np.linalg.norm(q, axis=-1) - 16.6 + 1.9 * noise(shape, 5.0, 3) + 0.8 * noise(shape, 2.4, 4)
    envelope = nd.gaussian_filter(signed(closing(cerebrum | (brain == 16), 4)), 1.0)
    to_ventricle = nd.distance_transform_edt(~ventricles)
    lesion = np.maximum(lesion, np.maximum(envelope + 3.0, 3.5 - to_ventricle))
    lesion = nd.gaussian_filter(lesion, 0.7)
    tumor = largest(lesion < 0) & ~grow(artery, ALL)
    necrosis = tumor & (lesion + 4.2 + 1.6 * noise(shape, 3.5, 8) < 0)
    # Edema spreads along the white matter and spares the cortex
    white = nd.gaussian_filter(t.white, 0.8) > 0.52
    reach = 13 + 3.2 * noise(shape, 6.0, 5)
    edema = (nd.distance_transform_edt(~tumor) < reach) & white & np.isin(brain, (2, 4, 10, 12))
    edema &= (t.p[..., 0] > 4) & ~tumor & (to_ventricle > 1.5) & (envelope < -2.5)
    edema = smooth(edema | tumor, 1.0) & ~tumor & cerebrum & (to_ventricle > 1.0) & (envelope < -2.0)
    edema = largest(opening(edema, 0.8)) & ~tumor

    # --- brain, a little smoothed and clear of the dura
    clear = inner < -3.05
    cerebral = nd.gaussian_filter(signed(cerebrum | edema), 0.45) < 0
    cerebral &= ~np.isin(brain, (13, 14, 15, 16)) & ~tumor & ~around & ~ventricles & clear
    cerebral = largest(cerebral, 2)
    cerebellum = nd.gaussian_filter(signed(np.isin(brain, (13, 14))), 0.5) < 0
    cerebellum = largest(cerebellum & ~np.isin(brain, (15, 16)) & ~cerebral & ~around & clear)
    stem = largest((brain == 15) & ~around & clear)
    every = cerebral | cerebellum | stem | tumor | ventricles | around
    pockets = nd.binary_fill_holes(every) & ~every  # closed gaps deep in the sulci
    solid = cerebral | cerebellum | stem
    nearest = nd.distance_transform_edt(~solid, return_distances=False, return_indices=True)
    for part in (cerebral, cerebellum, stem):
        part |= pockets & part[tuple(nearest)]
    edema &= cerebral
    print("brain done")

    dura = largest((inner < -0.75) & (inner > -2.25) & ~grow(entering | nerve, ALL))
    bone = largest(skull.bone & ~grow(entering | nerve, ALL))
    globe = ellipsoid(t.half, (32.5, 57, -43), (12.3, 12.3, 12.3)) < 0

    out = np.zeros(brain.shape, np.uint8)
    out[skull.skin] = HEAD_LABELS["soft_tissue"]
    out[skull.skin & (inner < 0)] = HEAD_LABELS["fluid"]
    out[skull.air < 0] = HEAD_LABELS["air"]
    out[globe] = HEAD_LABELS["globe"]
    layers = {
        "scalp": skin & ~grow(artery),
        "skull": bone,
        "temporalis": muscle & ~grow(artery),
        "dura": dura,
        "brain": cerebral,
        "cerebellum": cerebellum,
        "brainstem": stem,
        "ventricles": ventricles,
        "edema": edema,
        "tumor": tumor,
        "necrosis": necrosis,
        "sinuses": sinus,
        "arteries": artery,
        "nerves": nerve,
    }
    for name, mask in layers.items():
        out[mask] = HEAD_LABELS[name]
    return out, lines


def bytes_of(values: Array, head: Array, top: float) -> Array:
    """8 bit gray values; 255 is ``top`` times the median of the brain. Air is set to zero."""
    clean = np.where(nd.binary_dilation(head, iterations=4), values, 0)
    return np.rint(np.clip(clean / top, 0, 1) * 255).astype(np.uint8)


def packed(lines: dict[str, list[Segment]]) -> dict[str, Array]:
    """Centerlines as plain arrays: names, first point of each line, points with their radius."""
    named = [(kind, segment) for kind, segments in lines.items() for segment in segments]
    points = [
        np.column_stack([line, np.linspace(start, end, len(line))]) for _, (_, line, start, end) in named
    ]
    return {
        "line_kinds": np.array([kind for kind, _ in named]),
        "line_names": np.array([segment[0] for _, segment in named]),
        "line_offsets": np.cumsum([0, *(len(p) for p in points)]).astype(np.uint32),
        "line_points": np.concatenate(points).astype(np.float32),
    }


def main() -> None:
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    parser.add_argument("--source", type=Path, required=True)
    parser.add_argument("--download", action="store_true", help="fetch missing files from TemplateFlow")
    parser.add_argument(
        "--out", type=Path, default=Path(__file__).resolve().parents[1] / "neuroptra" / "assets"
    )
    options = parser.parse_args()
    if options.download:
        options.source.mkdir(parents=True, exist_ok=True)
        for name in FILES.values():
            if not list(options.source.glob(f"*{name}")):
                print("downloading", name)
                target = options.source / (PREFIX + name)
                with urllib.request.urlopen(f"{BASE}{PREFIX}{name}", timeout=120) as answer:  # noqa: S310
                    target.write_bytes(answer.read())
    t = Template(options.source)
    brain = brain_labels(t)
    head, lines = assemble(t, brain)
    atlas = options.out / "icbm152"
    atlas.mkdir(parents=True, exist_ok=True)
    inside = head > 0
    np.savez_compressed(
        atlas / "template.npz",
        t1=bytes_of(t.t1, inside, 1.6),
        t2=bytes_of(t.t2, inside, 3.2),
        labels=brain,
        origin=ORIGIN,
    )
    cranial = options.out / "cranial"
    cranial.mkdir(parents=True, exist_ok=True)
    np.savez_compressed(cranial / "head.npz", labels=head, origin=ORIGIN, **packed(lines))
    for path in (atlas / "template.npz", cranial / "head.npz"):
        print(f"{path}: {path.stat().st_size / 1e6:.1f} MB")


if __name__ == "__main__":
    main()
