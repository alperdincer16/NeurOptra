"""Automatic segmentation of arteries on MR angiograms, on images whose vessels are known.

The angiograms have what makes real ones hard: coils that show one side three times as bright as the other,
slabs that meet in steps, noise, bright fat under the skin and behind the eyes, and arteries that leave the
image. Every vessel is a tube around a line, and a voxel on its border is as bright as the share of it that
lies inside.
"""

from __future__ import annotations

import dataclasses
from collections.abc import Sequence
from itertools import pairwise, product

import numpy as np
import pytest
from imaging_helpers import dice, world
from scipy import ndimage
from scipy.spatial.transform import Rotation
from test_auto_ct import grid

from neuroptra.imaging.geometry import apply_affine
from neuroptra.imaging.types import Cancelled, Capability, Mask, NullProgress, Volume
from neuroptra.segmentation import auto, vessels
from neuroptra.segmentation.offers import capabilities

Line = Sequence[Sequence[float]]


def beyond(dims: Sequence[int], affine: np.ndarray, line: Line, radius: float) -> np.ndarray:
    """Distance to the border of a tube around a line, negative inside. Large far away from it."""
    found = np.full(tuple(dims), 9.0, np.float32)
    ends = np.array(line, dtype=float)
    steps = np.linalg.norm(affine[:3, :3], axis=0)
    for a, b in pairwise(ends):
        index = apply_affine(np.linalg.inv(affine), np.stack([a, b]))
        low = np.maximum(np.floor(index.min(axis=0) - (radius + 4) / steps).astype(int), 0)
        high = np.minimum(np.ceil(index.max(axis=0) + (radius + 4) / steps).astype(int) + 1, dims)
        if (high <= low).any():
            continue
        corner = affine.copy()
        corner[:3, 3] = apply_affine(affine, low[None].astype(float))[0]
        near = world(high - low, corner)
        along = np.clip(((near - a) @ (b - a)) / max((b - a) @ (b - a), 1e-9), 0, 1)
        distance = np.linalg.norm(near - (a + along[..., None] * (b - a)), axis=-1) - radius
        box = tuple(slice(i, j) for i, j in zip(low, high, strict=True))
        found[box] = np.minimum(found[box], distance)
    return found


def curve(start: Sequence[float], end: Sequence[float], bow: Sequence[float], count: int = 24) -> Line:
    """A bent line between two places."""
    t = np.linspace(0, 1, count)[:, None]
    return (1 - t) * np.array(start) + t * np.array(end) + np.sin(np.pi * t) * np.array(bow)


def loop(center: Sequence[float], radius: float) -> Line:
    """A turn and a half that rises by 9 mm, like a tortuous carotid artery."""
    t = np.linspace(0, 3 * np.pi, 48)
    return np.array(center) + np.stack([radius * np.cos(t), radius * np.sin(t), t], axis=1)


@dataclasses.dataclass(frozen=True)
class Vessel:
    line: Line
    radius: float
    brightness: float = 5.0  # relative to the tissue


# Positions in mm. The head is 156 mm wide and 190 mm deep, the slab shows 56 mm of its height
ARTERIES: dict[str, Vessel] = {
    "carotid left": Vessel(curve((-22, 8, -40), (-20, 22, 6), (-6, -6, 0)), 2.5),
    "carotid right": Vessel(curve((22, 8, -40), (20, 22, 6), (6, -6, 0)), 2.5),
    "middle left": Vessel(curve((-20, 22, 6), (-58, 14, 12), (0, 8, 5)), 1.4),
    "middle right": Vessel(curve((20, 22, 6), (58, 14, 12), (0, 8, 5)), 1.4),
    "thin": Vessel(curve((-40, -10, -2), (-30, -50, 16), (8, 0, 4)), 0.5),
    "loop": Vessel(loop((34, -30, -10), 7.0), 1.0),
    "near": Vessel([(-4.0, -20, -30), (-4.0, -45, 10)], 1.5),
    "beside": Vessel([(0.2, -20, -30), (0.2, -45, 10)], 1.5),  # 1.2 mm of tissue lie between them
    "parent": Vessel(curve((-6, 62, -20), (34, 54, -4), (0, 4, 2)), 1.0),
    "slow": Vessel(curve((30, -60, -16), (-30, -66, -12), (0, -4, 3)), 1.2, 2.6),
}
SAC = ((14.0, 56.0, -10.0), 6.0)  # center and radius of an aneurysm on the artery "parent"
SCALP_ARTERY = Vessel(curve((74.5, -12, -30), (72.5, 20, 20), (-0.5, 0, 0)), 0.8)
EXTENT = (176.0, 210.0, 56.0)


def coverage(distance: np.ndarray, step: float) -> np.ndarray:
    """Share of a voxel that lies inside of a border, by the distance of its middle."""
    return np.clip(0.5 - distance / step, 0, 1)


def coils(points: np.ndarray) -> np.ndarray:
    """How much brighter an image gets at every place: by the coils, and where two slabs meet."""
    return np.exp(0.55 * points[..., 0] / 78) * np.where(points[..., 2] > -8, 1.25, 1.0)


def angiogram(
    step: Sequence[float] = (0.7, 0.7, 0.8),
    turn: np.ndarray | None = None,
    *,
    vessels: bool = True,
    brightness: float = 1.0,
    noise: float = 0.07,
    sequence: str = "MRA",
) -> tuple[Volume, dict[str, np.ndarray]]:
    """A time-of-flight angiogram of a slab, and the distance to every vessel in it."""
    axes = np.eye(3) if turn is None else turn
    dims, affine = grid(step, axes, np.abs(EXTENT @ np.round(axes)))
    points = world(dims, affine).astype(np.float32)
    x, y, z = np.moveaxis(points, -1, 0)
    around = np.hypot(x / 78, y / 95)
    chance = np.random.default_rng(5)
    values = np.full(around.shape, 0.02, np.float32)  # air
    values[around < 1] = 2.3  # fat under the skin
    values[around < 0.93] = 0.25  # bone
    values[around < 0.86] = 1.0
    white = ndimage.gaussian_filter(chance.normal(0, 1, values.shape), 6 / np.array(step))
    values[(around < 0.86) & (white > 0)] = 1.12
    values[np.hypot(np.hypot(np.abs(x) - 24, y - 66) / 9, (z + 20) / 14) < 1] = 2.0  # fat behind the eyes
    distances: dict[str, np.ndarray] = {}
    if vessels:
        for name, vessel in (*ARTERIES.items(), ("scalp", SCALP_ARTERY)):
            distances[name] = beyond(dims, affine, vessel.line, vessel.radius)
            share = coverage(distances[name], max(step))
            values += share * (brightness * vessel.brightness - values)
        distances["sac"] = np.linalg.norm(points - np.float32(SAC[0]), axis=-1) - SAC[1]
        share = coverage(distances["sac"], max(step))
        values += share * (0.8 * brightness * ARTERIES["parent"].brightness - values)
    values *= coils(points)
    values = np.hypot(values + chance.normal(0, noise, values.shape), chance.normal(0, noise, values.shape))
    data = (200 * values).astype(np.int16)
    return Volume(data, affine, "MR", sequence, "user", description="Head"), distances


def with_tubes(volume: Volume, *tubes: Vessel) -> Volume:
    """The same image with more vessels."""
    values = volume.data.astype(np.float32)
    tissue = 200 * coils(world(volume.dims, volume.affine))
    for tube in tubes:
        distance = beyond(volume.dims, volume.affine, tube.line, tube.radius)
        values += coverage(distance, max(volume.spacing)) * (tube.brightness * tissue - values)
    return dataclasses.replace(volume, data=values.astype(np.int16))


def with_lumps(volume: Volume, size: Sequence[float], high: float, width: float) -> tuple[Volume, np.ndarray]:
    """The same image with fat in lumps of 4.5 mm around the place FAT, and where it is."""
    points = world(volume.dims, volume.affine)
    inside = (np.abs(points - FAT) < size).all(axis=-1)
    away = (points - FAT + 2.25) % 4.5 - 2.25
    lumps = np.exp(-0.5 * (away / width) ** 2).prod(axis=-1)
    values = np.maximum(volume.data, 200 * coils(points) * (1 + high * lumps))
    return dataclasses.replace(volume, data=np.where(inside, values, volume.data).astype(np.int16)), inside


FAT = np.array((-6.0, -2.0, -14.0))


# Tilted slices. What they measure differs from a round number by a few billionths, in both directions.
TILTED = [
    np.eye(3),
    *(Rotation.from_euler("xyz", [n, 2 * n, 5], degrees=True).as_matrix() for n in range(20)),
]


def arteries(volume: Volume) -> Mask:
    outcome = auto.segment(volume, ["arteries"], NullProgress())
    assert not outcome.skipped, outcome.skipped
    [mask] = outcome.masks
    return mask


@pytest.fixture(scope="module")
def slab() -> tuple[Volume, dict[str, np.ndarray], Mask]:
    volume, distances = angiogram()
    return volume, distances, arteries(volume)


@pytest.fixture(scope="module")
def coarse() -> Volume:
    """The same arteries on voxels of 1 mm, which takes less time."""
    return angiogram((1.0, 1.0, 1.0))[0]


@pytest.fixture(scope="module")
def empty() -> Volume:
    """The same head without any vessel."""
    return angiogram((1.0, 1.0, 1.0), vessels=False)[0]


TOUCHING = np.ones((3, 3, 3), dtype=bool)


def reached(mask: np.ndarray, vessel: np.ndarray) -> float:
    """Share of a vessel that lies in a mask or in a voxel beside it."""
    return float((ndimage.binary_dilation(mask, iterations=1) & vessel).sum() / vessel.sum())


@pytest.mark.parametrize("name", ARTERIES)
def test_arteries_of_all_widths_are_found(slab, name):
    _, distances, mask = slab
    assert reached(mask.data > 0, distances[name] < 0) > 0.93


def test_nothing_else_is_marked(slab):
    """Neither fat, nor bone, nor noise, nor the artery in the scalp."""
    _, distances, mask = slab
    truth = np.min([distance for name, distance in distances.items() if name != "scalp"], axis=0)
    assert ((mask.data > 0) & (truth > 1.0)).sum() < 0.005 * mask.data.sum()
    assert not (mask.data > 0)[distances["scalp"] < 0.5].any()
    assert mask.data.sum() == pytest.approx((truth < 0).sum(), rel=0.1)


@pytest.mark.parametrize("name", ["carotid left", "carotid right", "middle left", "middle right", "slow"])
def test_an_artery_keeps_its_width_wherever_it_lies(slab, name):
    """The right side is three times as bright as the left one, one artery half as bright as the rest."""
    _, distances, mask = slab
    others = np.min([distance for key, distance in distances.items() if key != name], axis=0)
    alone = others > 4
    found = ((mask.data > 0) & (distances[name] < 3) & alone).sum()
    share = found / ((distances[name] < 0) & alone).sum()
    radius = ARTERIES[name].radius
    assert radius * np.sqrt(share) == pytest.approx(radius, abs=0.15)  # mm, of voxels of 0.7 to 0.8 mm


def test_a_wide_aneurysm_on_a_thin_artery_is_part_of_the_mask(slab):
    _, distances, mask = slab
    near = distances["sac"] < 1.5
    assert dice((mask.data > 0) & near, distances["sac"] < 0) > 0.9
    parts, _ = ndimage.label(mask.data, TOUCHING)
    center = np.unravel_index(distances["sac"].argmin(), parts.shape)
    artery = np.argwhere((distances["parent"] < -0.6) & (distances["sac"] > 4))
    assert parts[center] > 0 and {parts[center]} == set(np.unique(parts[tuple(artery.T)])) - {0}


def test_two_arteries_side_by_side_stay_apart(slab):
    _, distances, mask = slab
    parts, _ = ndimage.label(mask.data, TOUCHING)
    one, other = (set(np.unique(parts[distances[name] < -0.5])) - {0} for name in ("near", "beside"))
    assert len(one) == 1 and len(other) == 1 and one != other


def test_what_the_mask_says_about_itself(slab):
    volume, _, mask = slab
    assert (mask.structure, mask.name, mask.method) == ("arteries", "Arteries", "automated")
    assert mask.data.shape == volume.dims and mask.data.dtype == np.uint8 and mask.data.max() == 1
    assert mask.confidence is None  # nothing measures how complete it is
    assert mask.algorithm["kind"] == "classical" and mask.algorithm["params"]["working_grid_mm"] <= 0.6
    said = " ".join(mask.limitations)
    for word in (
        "blood that flows fast",
        "Slow blood is missing",
        "most of a large aneurysm",
        "parts of larger ones can be missing",
        "surface of the brain close to the skull are often missing",
        "may still be there",
        "within about 13 mm of the skin are left out",
        "Fat, bone marrow, the pituitary gland and veins",
        "Bright clot or a fresh bleeding",
        "not the wall",
        "closer to the vessel than a distance says",
    ):
        assert word in said, word
    assert len(mask.limitations) == 4  # nothing about thick slices or gray areas


def test_slices_in_another_direction():
    """Coronal slices, stored from right to left and from top to bottom, and tilted by a few degrees."""
    axes = np.array([[-1, 0, 0], [0, 0, -1], [0, 1, 0]]).T.astype(float)
    turn = Rotation.from_euler("xyz", [5, -3, 4], degrees=True).as_matrix() @ axes
    volume, distances = angiogram((0.8, 0.8, 1.0), turn)
    mask = arteries(volume).data > 0
    wide = [distance for name, distance in distances.items() if name not in ("scalp", "thin")]
    truth = np.min(wide, axis=0)
    assert reached(mask, truth < 0) > 0.95
    left = distances["carotid left"] < 0
    assert dice(mask & (distances["carotid left"] < 1.2), left) > 0.85


@pytest.mark.parametrize(
    ("step", "slices"), [((1.0, 1.0, 1.0), 56), ((1.0, 1.0, 1.0), 54), ((1.07772, 1.07772, 0.7), 80)]
)
def test_an_artery_is_marked_up_to_the_first_and_the_last_slice(step, slices):
    """Arteries of the neck leave a slab at its lower end, and the search needs tissue on both sides. The
    coarse grid, on which the head is found, fits 54 slices. Slices of 0.7 mm are as thick as the fine one."""
    artery = Vessel([(44, -8, -40), (44, -8, 40)], 1.5)
    whole = with_tubes(angiogram(step)[0], artery)
    volume = dataclasses.replace(whole, data=whole.data[..., :slices])
    mask = arteries(volume).data > 0
    inside = beyond(volume.dims, volume.affine, artery.line, artery.radius) < -0.5
    for plane in (0, 1, -2, -1):
        assert mask[..., plane][inside[..., plane]].mean() > 0.9, plane


def test_an_artery_on_the_surface_of_the_brain(coarse):
    """Bone lies 2 mm beside it. Dark bone is no sign that the tissue around the artery is uneven."""
    turn = np.linspace(-0.5, 0.7, 40)
    line = np.stack([65.4 * np.cos(turn), 79.7 * np.sin(turn), 10 + 6 * np.sin(5 * turn)], axis=1)
    mask = arteries(with_tubes(coarse, Vessel(line, 0.7, 3.0))).data > 0
    assert mask[beyond(coarse.dims, coarse.affine, line, 0.7) < 0.2].mean() > 0.85


def test_an_artery_in_fat_is_kept_without_the_fat(coarse):
    """Both hang together, and the fat has far more volume."""
    artery = Vessel(curve((-34, -2, -14), (26, -2, -14), (0, 0, 2)), 1.3)
    volume, fat = with_lumps(coarse, (16.0, 12.0, 11.0), high=2.0, width=2.0)
    mask = arteries(with_tubes(volume, artery)).data > 0
    distance = beyond(volume.dims, volume.affine, artery.line, artery.radius)
    assert mask[distance < 0].mean() > 0.9
    assert (mask & fat & (distance > 1.5)).sum() < 50  # of 25,000 mm3


@pytest.mark.parametrize(("length", "kept"), [(40, True), (64, False)])
def test_a_dark_stretch_between_two_bright_ones_is_kept(coarse, length, kept):
    """It is as dark and as wide as fat. Over a few centimeters the bright ends show that it is an artery."""
    volume, _ = with_lumps(coarse, (36.0, 12.0, 11.0), high=1.0, width=1.5)
    at = [(FAT[0] + x, FAT[1], FAT[2]) for x in (-length / 2 - 10, -length / 2, length / 2, length / 2 + 10)]
    whole = Vessel([at[0], at[3]], 2.0, 2.4)
    mask = arteries(with_tubes(volume, whole, Vessel(at[:2], 2.0), Vessel(at[2:], 2.0))).data > 0
    along = np.abs(world(volume.dims, volume.affine)[..., 0] - FAT[0])
    dark = (beyond(volume.dims, volume.affine, whole.line, 2.0) < 0) & (along < length / 2 - 4)
    assert (mask[dark].mean() > 0.9) if kept else (mask[dark].mean() < 0.5)


@pytest.mark.parametrize(
    ("radius", "wall", "said"), [(6.0, False, True), (6.0, True, False), (4.0, False, False)]
)
def test_slow_blood_beside_an_artery_is_mentioned(coarse, radius, wall, said):
    """An aneurysm of 12 mm is gray around the artery. Tissue behind a dark wall is no part of it."""
    center = np.float32((-39, 26, 14))  # on the left middle artery
    points = world(coarse.dims, coarse.affine)
    tissue = 200 * coils(points)
    away = np.linalg.norm(points - center, axis=-1)
    artery = beyond(coarse.dims, coarse.affine, ARTERIES["middle left"].line, 1.4)
    gray = np.maximum(coarse.data, coverage(away - radius, 1.0) * 1.6 * tissue)
    if wall:
        gray = np.where((artery > 0.5) & (artery < 2.5), 0.5 * tissue, gray)
    mask = arteries(dataclasses.replace(coarse, data=gray.astype(np.int16)))
    notes = [text for text in mask.limitations if "gray area" in text]
    assert len(notes) == said
    if said:
        assert "slow blood, as in an aneurysm, or other tissue" in notes[0]
        assert 7 <= int(notes[0].split("at least ")[1].split(" mm")[0]) <= 13


def test_vessels_close_to_the_skin_and_short_pieces_are_left_out(coarse):
    """Arteries of the scalp and of the muscles, and bright specks. All of these are 2.4 mm wide."""
    there = {
        "15 mm under the skin": Vessel([(6, -80, -24), (6, -80, 20)], 1.2),
        "12 mm under the skin": Vessel([(-6, -83, -24), (-6, -83, 20)], 1.2),
        "10 mm long": Vessel([(44, -12, 16), (44, -4.4, 16)], 1.2),
        "6 mm long": Vessel([(44, -34, 16), (44, -30.4, 16)], 1.2),
    }
    mask = arteries(with_tubes(coarse, *there.values())).data > 0
    for name, tube in there.items():
        share = mask[beyond(coarse.dims, coarse.affine, tube.line, tube.radius) < 0].mean()
        assert (share > 0.8) if name in ("15 mm under the skin", "10 mm long") else (share == 0), name


@pytest.mark.parametrize(("slices", "said"), [(1.2, False), (1.4, True)])
def test_slices_that_are_rather_thick_are_mentioned(slices, said):
    """Slices of a tilted series have 1.2000000000000002 mm."""
    turn = next(turn for turn in TILTED[1:] if np.linalg.norm(turn[:, 2] * 1.2) > 1.2)
    notes = [
        text for text in arteries(angiogram((1.0, 1.0, slices), turn)[0]).limitations if "Slices" in text
    ]
    assert notes == (
        ["Slices of 1.4 mm: more small vessels are missing than in thin slices."] if said else []
    )


def reason(volume: Volume) -> str:
    """Why there is no mask."""
    outcome = auto.segment(volume, ["arteries"], NullProgress())
    assert not outcome.masks
    [(key, text)] = outcome.skipped
    assert key == "arteries"
    return text


def test_an_image_without_vessels_gives_a_reason_and_no_noise(empty):
    assert reason(empty) == vessels.NO_VESSELS


def test_vessels_no_brighter_than_the_tissue_give_a_reason():
    """What a wrong flip angle or a wrong label leaves: dark vessels in a T1 image."""
    assert "stand out" in reason(angiogram((1.0, 1.0, 1.0), brightness=0.2)[0])


@pytest.mark.parametrize(("length", "enough"), [(40, False), (60, True)])
def test_a_single_short_vessel_is_no_tree_of_arteries(empty, length, enough):
    """A tube of 2.8 mm has 0.25 ml when it is 40 mm long, and 0.37 ml when it is 60 mm long."""
    volume = with_tubes(empty, Vessel(curve((-length / 2, 10, 0), (length / 2, 10, 0), (0, 6, 3)), 1.4))
    if enough:
        assert arteries(volume).data.sum() == pytest.approx(length * np.pi * 1.4**2, rel=0.15)
    else:
        assert reason(volume) == vessels.NO_VESSELS


def test_an_empty_image_says_so(empty):
    assert reason(dataclasses.replace(empty, data=np.zeros_like(empty.data))) == "The image is empty."


def test_an_image_in_which_nothing_but_vessels_is_left_says_so(coarse):
    """A subtraction without noise. Its tissue is exactly 0."""
    tissue = 200 * coils(world(coarse.dims, coarse.affine))
    data = np.where(coarse.data > 3 * tissue, coarse.data, 0).astype(np.int16)
    assert reason(dataclasses.replace(coarse, data=data)) == vessels.NO_HEAD


def test_an_image_without_a_head_says_so():
    empty = np.random.default_rng(1).integers(0, 9, (160, 160, 70)).astype(np.int16)
    empty[50:100, 50:100, 10:50] = 900  # a bottle for testing the scanner
    bottle = Volume(empty, np.diag([1.0, 1, 1, 1]), "MR", "MRA", "user", "Head")
    assert reason(bottle) == vessels.NO_HEAD


@pytest.mark.parametrize(("size", "enough"), [(56, False), (64, True)])
def test_how_much_of_a_head_is_needed(coarse, size, enough):
    """A part of 56 x 56 x 56 mm has less than 0.2 liters."""
    x, y = (n // 2 - size // 2 for n in coarse.dims[:2])
    affine = coarse.affine.copy()
    affine[:2, 3] += x, y
    part = dataclasses.replace(coarse, data=coarse.data[x : x + size, y : y + size], affine=affine)
    if enough:
        assert arteries(part).data.any()
    else:
        assert reason(part) == vessels.NO_HEAD


def test_an_image_in_which_fluid_is_brightest_is_no_angiogram(coarse):
    """The large arteries of a T2 image would be dark. Here even bright ones do not make it an angiogram."""
    x, y, _ = np.moveaxis(world(coarse.dims, coarse.affine), -1, 0)
    fluid = np.hypot((np.abs(x) - 14) / 8, (y - 5) / 32) < 1  # wide ventricles
    data = np.where(fluid, 1600, coarse.data).astype(np.int16)
    assert reason(dataclasses.replace(coarse, data=data)) == vessels.NO_ANGIOGRAM


@pytest.mark.parametrize("closer", [1.0, 0.8])
def test_a_venogram_with_the_label_of_an_arteriogram_is_refused(empty, closer):
    """Only the sagittal sinus, both transverse sinuses and the veins that lead to them are bright. They lie
    19 or 32 mm under the skin. At the back of a real head, bone and muscle make this 20 to 35 mm."""
    turn = np.linspace(0.05, 1.35, 30)
    tubes = [Vessel([(0, -76 * closer, -40), (0, -76 * closer, 40)], 4.0)]
    for side in (-1, 1):
        sinus = np.stack([side * 62 * np.sin(turn), -77 * np.cos(turn), -4 - 6 * turn], axis=1)
        sinus[:, :2] *= closer
        tubes.append(Vessel(sinus, 3.5))
        tubes += [
            Vessel(curve(sinus[n], sinus[n] * 0.75 + (0, 0, 26), (0, 0, 4)), 1.2) for n in range(4, 30, 4)
        ]
    assert reason(with_tubes(empty, *tubes)) == vessels.LOOKS_VENOUS


@pytest.mark.parametrize(("half", "refused"), [(0.5, False), (0.9, True)])
def test_large_veins_along_the_skull(coarse, half, refused):
    """A malformation drains over them. 57 mm of such a vein are 40% of all wide vessels, 108 mm are 56%."""
    turn = np.linspace(-np.pi / 2 - half, -np.pi / 2 + half, 40)
    line = np.stack([56 * np.cos(turn), 72 * np.sin(turn), 0 * turn + 8], axis=1)
    volume = with_tubes(coarse, Vessel(line, 3.0, 4.5))
    if refused:
        said = reason(volume)
        for word in (
            "venogram",
            "malformation",
            "small head",
            "only made for the arteries",
            "Region growing",
        ):
            assert word in said, word
    else:
        assert reached(arteries(volume).data > 0, beyond(volume.dims, volume.affine, line, 3.0) < 0) > 0.95


@pytest.mark.parametrize(
    ("count", "length", "radius", "refused"),
    [(40, 10, 1.2, False), (47, 10, 1.2, True), (7, 95, 4.0, False), (8, 95, 4.0, True)],
)
def test_far_more_than_arteries_is_refused(coarse, count, length, radius, refused):
    """40 more parts make 47, 47 make 54. Seven wide tubes make 38 ml, eight make 43 ml."""
    free = []
    for z, x, y in product((-20, 20), np.arange(-52, 53, 8), np.arange(-60, 61, 17)):
        line = np.array([(x, y - 5, z), (x, y + 5, z)], dtype=float)
        others = np.concatenate([np.array(vessel.line) for vessel in ARTERIES.values()] + [[SAC[0]] * 2])
        room = np.linalg.norm(others[:, None] - line, axis=-1).min()
        if np.hypot(x / 62, y / 78) < 0.85 and room > 14:
            free.append(line)
    if length > 10:
        free = [[(x, -50, z), (x, 45, z)] for z in (-20, 20) for x in (-40, -28, -14, 14, 28, 40)]
    volume = with_tubes(coarse, *(Vessel(line, radius) for line in free[:count]))
    if refused:
        assert reason(volume) == vessels.TOO_MUCH and "subtraction" in vessels.TOO_MUCH
    else:
        assert arteries(volume).data.any()


@pytest.mark.parametrize(("left", "refused"), [(0.34, False), (0.24, True), (0.07, True)])
def test_suppressed_tissue_is_refused(coarse, empty, left, refused):
    """Blood is 12, 17 and 55 times as bright as what is left of the tissue. 8 times is usual at most."""
    data = coarse.data - (1 - left) * empty.data
    volume = dataclasses.replace(coarse, data=np.maximum(data, 0).astype(np.int16))
    if refused:
        assert reason(volume) == vessels.SUPPRESSED
    else:
        assert arteries(volume).data.any()


@pytest.mark.parametrize("negative", ["absolute", "cut"])
def test_a_subtraction_is_refused(monkeypatch, coarse, empty, negative):
    """Nothing but noise is left around the vessels, and parts of it stand out as far as vessels do."""
    chance = np.random.default_rng(7)
    left = coarse.data.astype(np.float32) - empty.data + chance.normal(0, 14, coarse.dims)
    left = np.abs(left) if negative == "absolute" else np.maximum(left, 0)
    volume = dataclasses.replace(coarse, data=left.astype(np.int16))
    assert reason(volume) == vessels.SUPPRESSED
    monkeypatch.setattr(vessels, "MOST_CONTRAST", np.inf)  # the number of parts alone is enough as well
    assert reason(volume) == vessels.TOO_MUCH


@pytest.mark.parametrize(
    ("measure", "fine", "wrong", "said"),
    [
        ("_brightest_in", 0.55, 0.45, "NO_ANGIOGRAM"),
        ("_along_the_skull", 0.45, 0.55, "LOOKS_VENOUS"),
        ("count", 50, 51, "TOO_MUCH"),
        ("milliliters", 39.0, 41.0, "TOO_MUCH"),
    ],
)
def test_what_decides_between_a_mask_and_a_reason(monkeypatch, coarse, measure, fine, wrong, said):
    """Every limit from both sides. That the measures are right is shown above."""
    where = vessels if measure.startswith("_") else vessels.Vessels
    monkeypatch.setattr(where, measure, lambda _: fine)
    assert arteries(coarse).data.any()
    monkeypatch.setattr(where, measure, lambda _: wrong)
    assert reason(coarse) == getattr(vessels, said)


def test_can_be_cancelled(coarse):
    class Stop(NullProgress):
        def report(self, fraction: float, message: str = "") -> None:
            if fraction > 0.2:
                raise Cancelled

    with pytest.raises(Cancelled):
        auto.segment(coarse, ["arteries"], Stop())


# ------------------------------------------------------------------------------------- the offers


def answers(
    modality: str,
    sequence: str,
    dims: Sequence[int] = (400, 400, 100),
    slices: float = 0.8,
    description: str = "Head",
    **said: object,
) -> dict[str, Capability]:
    """What is said about a series of which only the header is known."""
    data = np.broadcast_to(np.int16(0), tuple(dims))
    affine = np.diag([0.5, 0.5, slices, 1.0])
    header = Volume(data, affine, modality, sequence, "user", description, metadata=said)
    return {item.structure: item for item in capabilities(header)}


def test_arteries_are_offered_on_an_mr_angiogram():
    found = answers("MR", "MRA")
    arteries: Capability = found.pop("arteries")
    assert (arteries.supported, arteries.kind, arteries.yields) == (True, "classical", "automated")
    assert "flowing blood" in arteries.reason and "missing" in arteries.reason and not arteries.requires
    assert not any(item.supported for item in found.values())


def test_an_angiogram_can_be_narrower_than_a_head():
    """It often shows little more than the circle of Willis. An image of the anatomy has to hold the head."""
    assert answers("MR", "MRA", (200, 200, 100), description="TOF")["arteries"].supported
    other = answers("MR", "T1", (200, 200, 160), description="T1")["brain"]
    assert "does not fit into that" in other.reason


@pytest.mark.parametrize(("part", "possible"), [("CSPINE", True), ("NECK", True), ("ABDOMEN", False)])
def test_an_angiogram_can_be_filed_under_the_cervical_spine(part, possible):
    """A public angiogram of a head is. The method looks for the head itself."""
    found = answers("MR", "MRA", description="MRA TOF", body_part=part)["arteries"]
    assert found.supported == possible
    assert possible or found.reason == "This image does not show the head."
    other = answers("MR", "T1", (400, 400, 300), description="T1", body_part="CSPINE")["brain"]
    assert other.reason == "This image does not show the head."


def along_a_slab(slices: float, count: int) -> list[Capability]:
    """What is said about arteries for a slab in every direction of TILTED."""
    found = []
    for turn in TILTED:
        affine = np.eye(4)
        affine[:3, :3] = turn * (0.5, 0.5, slices)
        data = np.broadcast_to(np.int16(0), (400, 400, count))
        header = Volume(data, affine.astype(np.float32).astype(float), "MR", "MRA", "user", "Head")
        found.append(next(item for item in capabilities(header) if item.structure == "arteries"))
    return found


@pytest.mark.parametrize(("height", "possible"), [(40, True), (30, True), (29, False), (24, False)])
def test_a_slab_of_three_centimeters_is_enough(height, possible):
    for found in along_a_slab(1.0, height):
        assert found.supported == possible
        assert possible or f"covers only {height} mm in one direction" in found.reason


@pytest.mark.parametrize(("slices", "possible"), [(2.0, True), (2.1, False), (3.0, False)])
def test_thick_slices_are_refused(slices, possible):
    for found in along_a_slab(slices, 40):
        assert found.supported == possible
        if not possible:
            assert found.reason == f"Slices of {slices} mm are too thick for arteries. Draw them by hand."
            assert found.requires == ["an angiogram with slices of 2.0 mm or less"]


def test_projections_are_refused():
    """Every voxel of such an image shows a thick slab at once, and its arteries look like real ones."""
    for found in (
        answers("MR", "MRA", role="projection")["arteries"],
        answers("MR", "MRA", description="TOF MIP COR")["arteries"],
        answers("MR", "MRA", description="tof3d_tra_multi-slab_MIP_SAG")["arteries"],
        answers("MR", "MRA", description="MRA COW PROJECTIONS")["arteries"],
        answers("MR", "MRA", description="PJN:Ax 3D TOF")["arteries"],
        answers("MR", "MRA", description="3D Collapse")["arteries"],
    ):
        assert not found.supported and not found.requires
        assert "Choose the series that it was calculated from." in found.reason
    for original in ("Ax 3D TOF COW", "TOF 3D for MIP", "MIP source"):
        assert answers("MR", "MRA", role="map", description=original)["arteries"].supported


@pytest.mark.parametrize(
    "sequence", ["T1", "T1C", "T2", "FLAIR", "DWI", "ADC", "SWI", "MRV", "DTI", "FMRI", "PD"]
)
def test_arteries_are_not_offered_on_other_mr_images(sequence):
    found = answers("MR", sequence, (400, 400, 200))["arteries"]
    assert not found.supported and found.kind == "manual" and found.yields is None
    expected = "set its sequence to MR angiography" if sequence == "MRV" else "does not show the arteries"
    assert expected in found.reason


def test_a_venogram_whose_slices_are_too_thick_is_not_called_an_arteriogram_in_disguise():
    """With another sequence it would be refused as well."""
    found = answers("MR", "MRV", slices=3.0)["arteries"]
    assert found.reason == "Slices of 3.0 mm are too thick for arteries. Draw them by hand."
    veins = answers("MR", "MRV")["venous_sinuses"]
    assert not veins.supported and "has been tested on images like this one" in veins.reason
