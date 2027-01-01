"""Automatic segmentation of vessels, on images whose vessels are known.

The angiograms have what makes real ones hard: coils that show one side three times as bright as the other,
slabs that meet in steps, noise, bright fat under the skin and behind the eyes, and arteries that leave the
image. Every vessel is a tube around a line, and a voxel on its border is as bright as the share of it that
lies inside.
"""

from __future__ import annotations

import dataclasses
from collections.abc import Sequence
from itertools import pairwise

import numpy as np
import pytest
from imaging_helpers import dice, world
from scipy import ndimage
from scipy.spatial import cKDTree
from scipy.spatial.transform import Rotation
from test_auto_ct import BONE, BRAIN, DENSITY, grid
from test_auto_ct import head as head_in_ct

from neuroptra.imaging.geometry import apply_affine
from neuroptra.imaging.types import Cancelled, Capability, Mask, NullProgress, SegmentationOutcome, Volume
from neuroptra.segmentation import auto, ct, mr
from neuroptra.segmentation.atlas import Placement, atlas, cavity_shape
from neuroptra.segmentation.fields import Scan, Work
from neuroptra.segmentation.offers import capabilities
from neuroptra.segmentation.vessels import NO_SINUSES, NOT_FILLED, course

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
    values *= np.exp(0.55 * x / 78) * np.where(z > -8, 1.25, 1.0)  # coils, and two slabs
    values = np.hypot(values + chance.normal(0, noise, values.shape), chance.normal(0, noise, values.shape))
    data = (200 * values).astype(np.int16)
    return Volume(data, affine, "MR", sequence, "user", description="Head"), distances


def run(volume: Volume, *structures: str) -> SegmentationOutcome:
    return auto.segment(volume, list(structures), NullProgress())


def arteries(volume: Volume) -> Mask:
    outcome = run(volume, "arteries")
    assert not outcome.skipped, outcome.skipped
    [mask] = outcome.masks
    return mask


@pytest.fixture(scope="module")
def slab() -> tuple[Volume, dict[str, np.ndarray], Mask]:
    volume, distances = angiogram()
    return volume, distances, arteries(volume)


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
    for word in ("flows fast", "aneurysm", "may still be there", "Veins", "not the wall"):
        assert word in said, word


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


def reason(volume: Volume) -> str:
    """Why there is no mask."""
    outcome = run(volume, "arteries")
    assert not outcome.masks
    [(key, text)] = outcome.skipped
    assert key == "arteries"
    return text


def test_an_image_without_vessels_gives_a_reason_and_no_noise():
    assert "stand out" in reason(angiogram((1.0, 1.0, 1.0), vessels=False)[0])


def test_vessels_no_brighter_than_the_tissue_give_a_reason():
    """What a wrong flip angle or a wrong label leaves: dark vessels in a T1 image."""
    assert "stand out" in reason(angiogram((1.0, 1.0, 1.0), brightness=0.2)[0])


def test_an_empty_image_says_so():
    volume, _ = angiogram((1.0, 1.0, 1.0), vessels=False)
    empty = dataclasses.replace(volume, data=np.zeros_like(volume.data))
    assert reason(empty) == "The image is empty."


def test_an_image_without_a_head_says_so():
    empty = np.random.default_rng(1).integers(0, 9, (160, 160, 70)).astype(np.int16)
    empty[50:100, 50:100, 10:50] = 900  # a bottle for testing the scanner
    bottle = Volume(empty, np.diag([1.0, 1, 1, 1]), "MR", "MRA", "user", "Head")
    assert reason(bottle) == "No head was found in this image."


def test_an_image_in_which_fluid_is_brightest_is_no_angiogram():
    """The large arteries of a T2 image would be dark. Here even bright ones do not make it an angiogram."""
    volume, _ = angiogram((1.0, 1.0, 1.0))
    x, y, _ = np.moveaxis(world(volume.dims, volume.affine), -1, 0)
    fluid = np.hypot((np.abs(x) - 14) / 8, (y - 5) / 32) < 1  # wide ventricles
    data = np.where(fluid, 1600, volume.data).astype(np.int16)
    assert "does not look like an angiogram" in reason(dataclasses.replace(volume, data=data))


def test_a_venogram_with_the_label_of_an_arteriogram_is_refused():
    """Only the sagittal sinus, both transverse sinuses and the veins that lead to them are bright."""
    volume, _ = angiogram((1.0, 1.0, 1.0), vessels=False)
    turn = np.linspace(0.05, 1.35, 30)
    lines: list[tuple[Line, float]] = [([(0, -76, -40), (0, -76, 40)], 4.0)]
    for side in (-1, 1):
        sinus = np.stack([side * 62 * np.sin(turn), -77 * np.cos(turn), -4 - 6 * turn], axis=1)
        lines.append((sinus, 3.5))
        lines += [(curve(sinus[n], sinus[n] * 0.75 + (0, 0, 26), (0, 0, 4)), 1.2) for n in range(4, 30, 4)]
    values = volume.data.astype(np.float32)
    for line, radius in lines:
        values += coverage(beyond(volume.dims, volume.affine, line, radius), 1.0) * (1000 - values)
    assert "as venous sinuses do" in reason(dataclasses.replace(volume, data=values.astype(np.int16)))


def test_can_be_cancelled():
    class Stop(NullProgress):
        def report(self, fraction: float, message: str = "") -> None:
            if fraction > 0.2:
                raise Cancelled

    with pytest.raises(Cancelled):
        auto.segment(angiogram((1.0, 1.0, 1.0))[0], ["arteries"], Stop())


# ------------------------------------------------------------------------------------- the offers


def answers(modality: str, sequence: str, dims: Sequence[int] = (400, 400, 100), slices: float = 0.8, **said):
    """What is said about a series of which only the header is known."""
    data = np.broadcast_to(np.int16(0), tuple(dims))
    affine = np.diag([0.5, 0.5, slices, 1.0])
    header = Volume(data, affine, modality, sequence, "user", "Head", metadata=said)
    if modality == "CT":
        header.unit = "HU"
    return {item.structure: item for item in capabilities(header)}


def test_arteries_are_offered_on_an_mr_angiogram():
    found = answers("MR", "MRA")
    arteries: Capability = found.pop("arteries")
    assert (arteries.supported, arteries.kind, arteries.yields) == (True, "classical", "automated")
    assert "flowing blood" in arteries.reason and "missing" in arteries.reason and not arteries.requires
    assert not any(item.supported for item in found.values())


@pytest.mark.parametrize(("height", "possible"), [(40, True), (24, False)])
def test_a_slab_of_a_few_centimeters_is_enough(height, possible):
    found = answers("MR", "MRA", (400, 400, height), 1.0)["arteries"]
    assert found.supported == possible and (possible or "24 mm in one direction" in found.reason)


def test_thick_slices_are_refused():
    found = answers("MR", "MRA", (400, 400, 40), 3.0)["arteries"]
    assert not found.supported and "Slices of 3.0 mm are too thick for arteries." in found.reason
    assert found.requires == ["an angiogram with slices of 2.0 mm or less"]


@pytest.mark.parametrize(
    "sequence", ["T1", "T1C", "T2", "FLAIR", "DWI", "ADC", "SWI", "MRV", "DTI", "FMRI", "PD"]
)
def test_arteries_are_not_offered_on_other_mr_images(sequence):
    found = answers("MR", sequence, (400, 400, 200))["arteries"]
    assert not found.supported and found.kind == "manual" and found.yields is None
    expected = "set its sequence to MR angiography" if sequence == "MRV" else "does not show the arteries"
    assert expected in found.reason


# ------------------------------------------------------------- venous sinuses on T1 with contrast agent

SINUS_WIDTH = 4.0  # half of it, in mm
GRAY = 160.0  # the brain in the image of the average head


@dataclasses.dataclass
class Patient:
    """A T1 image made from the average head, turned and stretched, and where its sinuses are."""

    volume: Volume
    head: mr.Head  # the average head laid over it, as it was turned
    places: np.ndarray  # of every voxel on the average head
    sinuses: np.ndarray  # distance to their border, negative inside


def patient(bright: float = 3.0, step: Sequence[float] = (1.4, 1.4, 1.6)) -> Patient:
    """The sinuses run up to 5 mm beside their place on the average head, and the dura is bright as well."""
    turn = Rotation.from_euler("xyz", [10, -4, 6], degrees=True).as_matrix()
    to_template = np.eye(4)
    to_template[:3, :3] = np.diag([1.05, 1.0, 1.04]) @ turn
    to_template[:3, 3] = [3, -6, 5]
    dims = tuple(round(length / size) for length, size in zip((190, 220, 200), step, strict=True))
    affine = np.diag([*step, 1.0])
    affine[:3, 3] = apply_affine(np.linalg.inv(to_template), np.array([[0.0, -18.0, 4.0]]))[0]
    affine[:3, 3] -= (np.array(dims) - 1) / 2 * step
    places = apply_affine(to_template, world(dims, affine))
    around = np.moveaxis(apply_affine(np.linalg.inv(atlas().affine), places), -1, 0)
    values = ndimage.map_coordinates(atlas().t1.astype(np.float32), around, order=1)
    shape = cavity_shape()
    around = np.moveaxis(apply_affine(np.linalg.inv(shape.affine), places), -1, 0)
    beyond = ndimage.map_coordinates(shape.values, around, order=1, cval=99)
    values[(beyond > 0) & (beyond < 6)] *= 0.3  # bone
    values[(beyond > -1.2) & (beyond < 0)] = 1.5 * GRAY  # dura that has taken up contrast agent
    line = course()
    lines = line.places + np.where(line.middle, 1.5, 3.0)[:, None] * [0.5, 0.7, 0.5]
    sinuses = cKDTree(lines).query(places.reshape(-1, 3))[0].reshape(dims).astype(np.float32) - SINUS_WIDTH
    values += coverage(sinuses, 1.4) * (bright * GRAY - values)
    values += np.random.default_rng(2).normal(0, 0.05 * GRAY, dims)
    values *= np.exp(-0.004 * world(dims, affine)[..., 1])  # brighter at the back of the head
    volume = Volume(np.clip(4 * values, 0, None).astype(np.int16), affine, "MR", "T1C", "user", "Head")
    scan = Scan(volume)
    work = Work.around(scan, scan.box(), 1.5)
    gray = work.sample(scan.data, scan.affine, fill=0.0)
    shading = (
        4 * GRAY * np.exp(-0.004 * work.points(np.moveaxis(np.indices(work.dims), 0, -1))[..., 1])
    ).astype(np.float32)
    seen = work.within(scan.affine, scan.dims)
    head = mr.Head(
        scan, work, gray / shading, shading, seen, Placement(work, to_template), to_template, 0.6, False
    )
    return Patient(volume, head, places, sinuses)


@pytest.fixture(scope="module")
def with_contrast() -> Patient:
    return patient()


def sinuses_of(case: Patient, data: np.ndarray | None = None, **changes: object) -> SegmentationOutcome:
    """Looks for the sinuses without laying the average head over the image, which takes long."""
    volume = case.volume if data is None else dataclasses.replace(case.volume, data=data.astype(np.int16))
    with pytest.MonkeyPatch.context() as patch:
        patch.setattr(mr, "analyze", lambda *_: dataclasses.replace(case.head, **changes))
        return run(volume, "venous_sinuses")


def test_sinuses_on_a_t1_image_with_contrast_agent(with_contrast):
    (mask,) = sinuses_of(with_contrast).masks
    found = mask.data > 0
    assert (mask.structure, mask.name, mask.method) == ("venous_sinuses", "Large venous sinuses", "automated")
    assert dice(found, with_contrast.sinuses < 0) > 0.85
    assert 0.8 < found.sum() / (with_contrast.sinuses < 0).sum() < 1.05  # the border is not inside them
    assert reached(found, with_contrast.sinuses < -1) > 0.9
    assert (found & (with_contrast.sinuses > 2.5)).sum() < 0.02 * found.sum()  # neither dura nor fat
    share, meaning = mask.confidence
    assert share > 0.9 and "usual course" in meaning
    said = " ".join(mask.limitations)
    for word in ("Smaller sinuses and veins are missing", "tumor", "does not mean that the sinus is closed"):
        assert word in said, word


def test_a_bright_tumor_beside_a_sinus_is_not_taken_for_one(with_contrast):
    """As bright as the sinus and touching it. A rim at the sinus cannot be told from it."""
    size = np.linalg.norm(with_contrast.places - (17, -10, 62), axis=-1)
    tumor = (size < 15) & (with_contrast.sinuses > 0)
    data = np.where(
        tumor, with_contrast.volume.data[with_contrast.sinuses < -2].mean(), with_contrast.volume.data
    )
    (mask,) = sinuses_of(with_contrast, data).masks
    found = mask.data > 0
    assert (found & tumor & (with_contrast.sinuses > 2)).sum() < 0.05 * tumor.sum()
    assert reached(found, (with_contrast.sinuses < -1) & (size > 20)) > 0.9


def test_an_artery_that_crosses_the_course_of_a_sinus_is_left_out(with_contrast):
    """It lies as close to the usual place as a sinus can, but it does not run along the course."""
    right, forward, up = np.moveaxis(with_contrast.places, -1, 0)
    artery = (np.hypot(right - 46, forward + 58) < 3) & (np.abs(up + 22) < 14)
    data = np.where(
        artery, with_contrast.volume.data[with_contrast.sinuses < -2].mean(), with_contrast.volume.data
    )
    (mask,) = sinuses_of(with_contrast, data).masks
    assert not (mask.data > 0)[artery].any()
    assert reached(mask.data > 0, with_contrast.sinuses < -1) > 0.9


def test_a_sinus_that_shows_no_contrast_agent_is_left_out(with_contrast):
    """One transverse sinus is often closed or very thin. Nothing is drawn in its place."""
    left = (
        (with_contrast.places[..., 0] < -12)
        & (with_contrast.places[..., 2] < 5)
        & (with_contrast.sinuses < 2)
    )
    gray = np.median(with_contrast.volume.data[with_contrast.sinuses > 6])
    (mask,) = sinuses_of(with_contrast, np.where(left, gray, with_contrast.volume.data)).masks
    assert not (mask.data > 0)[left & (with_contrast.places[..., 0] < -16)].any()
    assert mask.confidence[0] < 0.9 * sinuses_of(with_contrast).masks[0].confidence[0]


def test_an_image_without_bright_sinuses_gives_a_reason(with_contrast):
    """A T1 image without contrast agent that has the wrong label: fat is bright and the sinuses are not."""
    gray = np.median(with_contrast.volume.data[with_contrast.sinuses > 6])
    outcome = sinuses_of(with_contrast, np.where(with_contrast.sinuses < 2, gray, with_contrast.volume.data))
    assert not outcome.masks and dict(outcome.skipped) == {"venous_sinuses": NO_SINUSES}


def test_sinuses_need_an_average_head_that_fits(with_contrast):
    assert dict(sinuses_of(with_contrast, agreement=0.45).skipped) == {"venous_sinuses": mr.NO_HEAD}


@pytest.mark.parametrize(("slices", "offered"), [(0.8, True), (2.0, True), (2.4, False), (5.0, False)])
def test_sinuses_are_offered_on_thin_slices_with_contrast_agent(slices, offered):
    found = answers("MR", "T1C", (256, 256, round(200 / slices)), slices)["venous_sinuses"]
    assert found.supported == offered and (found.kind, found.yields) == (
        ("classical", "automated") if offered else ("manual", None)
    )
    assert ("average head" if offered else "too thick for the sinuses") in found.reason


@pytest.mark.parametrize("sequence", ["T1", "T2", "FLAIR", "MRA", "MRV", "SWI"])
def test_sinuses_are_drawn_by_hand_on_other_mr_images(sequence):
    found = answers("MR", sequence, (256, 256, 200), 1.0)["venous_sinuses"]
    assert not found.supported and "Draw it by hand." in found.reason


# ------------------------------------------------------------------------- vessels on CT with contrast agent

BLOOD = 300.0  # HU
# The carotid arteries come through the skull base. A sinus runs along the skull and touches it.
TURN = np.linspace(-1.1, 1.1, 40)
IN_CT = {
    "carotid left": Vessel([(-24, 22, -90), (-20, 18, -50), (-12, 10, -20)], 2.3),
    "carotid right": Vessel([(24, 22, -90), (20, 18, -50), (12, 10, -20)], 2.3),
    "middle left": Vessel([(-12, 10, -20), (-32, 14, -12), (-54, 2, -6)], 1.4),
    "middle right": Vessel([(12, 10, -20), (32, 14, -12), (54, 2, -6)], 1.4),
    "thin": Vessel([(-12, 10, -20), (-6, 40, 0), (-4, 48, 30)], 0.8),
    "sinus": Vessel(np.stack([62 * np.sin(TURN), -81.5 * np.cos(TURN), 20 + 0 * TURN], axis=1), 4.0),
}
SAC_IN_CT = ((32.0, 20.0, -12.0), 5.0)
TUMOR = ((-28.0, -34.0, 30.0), 13.0)  # takes up contrast agent, but does not get as dense as blood
CALCIUM = ((28.0, -30.0, 30.0), 2.5)


def ct_angiogram(blood: float = BLOOD, step: float = 1.0) -> tuple[Volume, dict[str, np.ndarray], np.ndarray]:
    """A head CT with contrast agent, the distance to every vessel in it, and its tissue."""
    dims, affine = grid((step, step, step), np.eye(3), (164, 204, 182))
    points = world(dims, affine).astype(np.float32)
    tissue = head_in_ct(points)
    values = DENSITY[tissue].astype(np.float32)

    def ball(center: Sequence[float], radius: float) -> np.ndarray:
        return np.linalg.norm(points - np.float32(center), axis=-1) - radius

    values += coverage(ball(*TUMOR), step) * (36 + 0.25 * (BLOOD - 36) - values)
    values += coverage(ball(*CALCIUM), step) * (900 - values)
    distances = {name: beyond(dims, affine, item.line, item.radius) for name, item in IN_CT.items()}
    distances["sac"] = ball(*SAC_IN_CT)
    for distance in distances.values():
        share = coverage(distance, step) * (tissue != BONE)
        values += share * np.maximum(blood - values, 0)
    values += np.random.default_rng(4).normal(0, 8.0, tissue.shape)
    volume = Volume(values.astype(np.int16), affine, "CT", "CTA", "user", "Head", unit="HU")
    return volume, distances | {"tumor": ball(*TUMOR), "calcium": ball(*CALCIUM)}, tissue


@pytest.fixture(scope="module")
def in_ct() -> tuple[dict[str, np.ndarray], np.ndarray, Mask]:
    """Distances, the part of the brain that lies more than 2 mm from bone, and the mask."""
    volume, distances, tissue = ct_angiogram()
    away = ndimage.distance_transform_edt(tissue != BONE) * volume.spacing[0] > 2.0
    return distances | {"bone": np.where(tissue == BONE, -1, 1)}, away & (tissue == BRAIN), arteries(volume)


@pytest.mark.parametrize("name", [*IN_CT, "sac"])
def test_vessels_in_ct_are_found_up_to_the_bone(in_ct, name):
    distances, brain, mask = in_ct
    assert reached(mask.data > 0, (distances[name] < 0) & brain) > 0.9


def test_neither_bone_nor_tumor_nor_calcium_is_a_vessel(in_ct):
    distances, brain, mask = in_ct
    found = mask.data > 0
    truth = np.min([distances[name] for name in (*IN_CT, "sac")], axis=0)
    assert not found[distances["bone"] < 0].any()
    assert (found & (distances["tumor"] < 1)).sum() < 0.01 * (distances["tumor"] < 0).sum()
    assert not found[distances["calcium"] < 0].any()
    assert (found & (truth > 1.2)).sum() < 0.01 * found.sum()
    assert (found & brain).sum() == pytest.approx(((truth < 0) & brain).sum(), rel=0.1)


def test_the_mask_from_a_ct_does_not_promise_arteries_only(in_ct):
    _, _, mask = in_ct
    assert (mask.structure, mask.name, mask.method) == ("arteries", "Arteries and veins", "automated")
    assert mask.confidence is None
    assert mask.algorithm["params"]["blood_above_brain_hu"] == pytest.approx(BLOOD - 36, abs=30)
    said = " ".join(mask.limitations)
    for word in ("does not tell them apart", "carotid arteries in the skull base", "small vessels", "tumor"):
        assert word in said, word


def test_a_ct_without_contrast_agent_gives_a_reason():
    """Blood is as dense as the brain. Only the label says that it is an angiogram."""
    assert reason(ct_angiogram(blood=45.0, step=1.3)[0]) == NOT_FILLED


@pytest.mark.parametrize(
    ("sequence", "said", "slices", "offered"),
    [
        ("CTA", {}, 0.6, True),
        ("CT", {"contrast_agent": True}, 1.5, True),
        ("CTA", {}, 3.0, False),
        ("CT", {"contrast_agent": False}, 0.6, False),
        ("CT", {}, 0.6, False),
    ],
)
def test_when_vessels_are_offered_on_ct(sequence, said, slices, offered):
    data = np.broadcast_to(np.int16(0), (256, 256, round(200 / slices)))
    header = Volume(
        data, np.diag([0.8, 0.8, slices, 1]), "CT", sequence, "user", "Head", metadata=said, unit="HU"
    )
    found = {item.structure: item for item in capabilities(header)}["arteries"]
    assert (found.supported, found.yields) == ((True, "automated") if offered else (False, None))
    if offered:
        assert "Veins are included" in found.reason and "bone" in found.reason
    elif slices > 1.5:
        assert found.requires == ["a CT angiogram with slices of 1.5 mm or less"]
    else:
        assert "set its sequence to CT angiography" in found.reason


@pytest.mark.parametrize(
    ("module", "sequence", "keys"),
    [(mr, "T1C", ["brain", "venous_sinuses"]), (ct, "CTA", ["brain", "arteries"])],
)
def test_the_head_is_looked_for_once(monkeypatch, module, sequence, keys):
    """This takes longest, and two steps need it."""
    asked = []
    monkeypatch.setattr(module, "analyze", lambda *_: asked.append(1))  # finds none
    data = np.random.default_rng(1).integers(0, 200, (140, 140, 140)).astype(np.int16)
    modality = "CT" if module is ct else "MR"
    volume = Volume(data, np.diag([1.5, 1.5, 1.5, 1]), modality, sequence, "user", "Head")
    volume.unit = "HU" if module is ct else volume.unit
    outcome = run(volume, *keys)
    assert not outcome.masks and sorted(key for key, _ in outcome.skipped) == sorted(keys)
    assert len(asked) == 1
