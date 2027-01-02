"""Arteries on an MR angiogram, where blood that flows fast is bright and everything else is gray.

How vessels are told from the tissue around them is described in :mod:`neuroptra.segmentation.tubes`. A scan
that does not show arteries ends with a reason instead of a mask. What was measured decides that, and not only
the label of the scan.
"""

from __future__ import annotations

import math
from typing import Any

import numpy as np
import numpy.typing as npt
from scipy import ndimage

from neuroptra.imaging.geometry import apply_affine, bounding_box
from neuroptra.imaging.types import Progress
from neuroptra.segmentation import mr
from neuroptra.segmentation.collect import Algorithm, Collector
from neuroptra.segmentation.fields import (
    Bits,
    Field,
    Scan,
    Work,
    _corners,
    _linear,
    blur,
    close_gaps,
    depth_under,
    fill_holes,
    grow,
    refine,
)
from neuroptra.segmentation.tubes import Image, Map, Rules, Vessels, blocks, by_shape, connect, stand_out

COARSE = 3.0  # mm; the grid on which the head is found
MOST_VOXELS = 36e6  # of the fine grid; a whole head gets larger voxels than a slab

# The thickest slices that are worth trying, and those above which the mask comes with a warning, in mm.
# Slices of 2 mm showed 75 to 89% of the arteries that thin ones had shown in four public scans, 3 mm only
# 64 to 77%
THICKEST, THICK = 2.0, 1.2

# Fluid has 0.4 to 0.7 of the brightness of the brain, bone and air have less
RULES = Rules(reach=(5.0, 5.0, 3.0), tissue=(0.4, 1.8), least_spread=0.06, contrast=(0.35, 0.2, 0.1))


# --------------------------------------------------------------------------------------- the image


def _fine(scan: Scan, coarse: Work, head: Bits) -> Work:
    """A cubic grid over the head, about as fine as the voxels of the scan."""
    box = bounding_box(head, margin=1)
    assert box is not None
    ends = _corners([2, 2, 2]) * [p.stop - p.start - 1 for p in box] + [p.start for p in box]
    part = scan.covering(coarse.points(ends))
    size = float(np.prod([(p.stop - p.start) * s for p, s in zip(part, scan.spacing, strict=True)]))
    voxel = float(np.prod(scan.spacing)) ** (1 / 3)
    step = float(np.clip(voxel, 0.4, max(0.5, 0.75 * voxel)))
    work = Work.around(scan, part, max(step, (size / MOST_VOXELS) ** (1 / 3)))
    # The middle of the last coarse voxel can lie before the end of the scan. Arteries go on up to there
    end = apply_affine(np.linalg.inv(work.affine) @ scan.affine, _corners(scan.dims))
    most, near = round(COARSE / work.step), 1e-3
    before = np.clip(np.floor(near - end.min(axis=0)), 0, most).astype(int)
    after = np.clip(np.floor(near + end.max(axis=0)) + 1 - work.dims, 0, most).astype(int)
    shift = np.eye(4)
    shift[:3, 3] = -before
    x, y, z = before + work.dims + after
    return Work((int(x), int(y), int(z)), work.affine @ shift, work.step)


def _head(values: Field, seen: Bits) -> Bits:
    """The head on the coarse grid, up to the skin also where the coils show it dark."""
    # Wide vessels are so bright that tissue would count as air beside them
    plain = np.minimum(values, np.percentile(values, 97))
    if not plain.any():  # the tissue was suppressed down to nothing
        return np.zeros(values.shape, dtype=bool)
    found = _without_cavities(mr.outline(plain, COARSE)) & seen
    if not found.any():
        return found
    # The skull is dark and the scalp is thin, so the outline may have ended under the skull
    rim = grow(found, 15.0, COARSE) & (blur(plain, 1.5, COARSE) > 0.3 * np.median(plain[found]))
    return _without_cavities(fill_holes(close_gaps(found | rim, 9.0, COARSE))) & seen


def _without_cavities(head: Bits) -> Bits:
    """Fills cavities that open to the lower or upper end of a slab, like the nose behind a face."""
    found = head.copy()
    for axis in (0, 1):
        for plane in np.moveaxis(found, axis, 0):
            ends = np.pad(plane, ((0, 0), (1, 1)), constant_values=True)
            plane |= ndimage.binary_fill_holes(ends)[:, 1:-1]
    return found


def _brightness_of_tissue(values: Field, head: Bits, step: float) -> Field:
    """How bright the tissue is within some centimeters of every place.

    Air, vessels and fat are left out in rounds: what differs much from the rest does not count.
    """
    usual = max(float(np.median(values[head])), 1e-6)
    found = np.full(values.shape, usual, np.float32)
    for low, high in ((0.25, 4.0), (0.4, 2.5), (0.5, 2.0), (0.5, 1.7), (0.5, 1.7)):
        counted = head & (values > low * found) & (values < high * found)
        share = blur(counted, 20.0, step)
        level = blur(np.where(counted, values, 0), 20.0, step) / np.maximum(share, 1e-3)
        found = np.where(share > 1e-3, level, usual).astype(np.float32)
    return np.maximum(found, np.float32(1e-3 * usual))


def _angiogram(scan: Scan) -> Image | None:
    """The head on a fine grid. None when there is no head."""
    coarse = Work.around(scan, scan.box(), COARSE)
    values = np.maximum(coarse.sample(scan.data, scan.affine, fill=0.0), 0)
    seen = coarse.within(scan.affine, scan.dims)
    head = _head(values, seen)
    if head.sum() * COARSE**3 < 200_000:  # less than 0.2 liters
        return None
    work, noise = _fine(scan, coarse, head), 0.45
    around = blocks(work)

    def carry(field: Field) -> Map:
        """On the blocks of the fine grid. Where the scan ends, everything goes on as it is there."""
        return Map(_linear(field, np.linalg.inv(coarse.affine) @ around.affine, around.dims), work.dims)

    # Where the scan ends there is no skin: arteries of the skull base reach the end of a slab
    depth = carry(np.minimum(depth_under(~head & seen, COARSE), 200.0))
    inside = carry(head.astype(np.float32))
    unit = carry(_brightness_of_tissue(values, head, COARSE))
    smooth = blur(work.sample(scan.data, scan.affine, fill=0.0), noise, work.step)
    image = Image(work, smooth, noise, np.zeros(work.dims, dtype=bool), unit, depth)
    for slab in image.slabs():
        planes = slab.start, slab.stop
        image.usable[slab] = (inside.planes(*planes) > 0.5) & (depth.planes(*planes) > 1.5)
    return image


# ------------------------------------------------------------------------------- what is an artery

SKIN = 13.0  # mm; vessels that mostly run closer to the skin belong to the scalp
NEAR_SKULL = 35.0  # mm under the skin; venous sinuses run in this layer, most wide arteries below it


def _bright_vessels(image: Image, progress: Progress) -> Vessels | None:
    """The vessels of an angiogram, without most of the fat and without the vessels of the scalp."""
    pieces = stand_out(image, RULES)
    progress.report(0.45, "Connecting the pieces of the vessels")
    found = None if pieces is None else connect(pieces, RULES, *by_shape(pieces, RULES))
    if pieces is None or found is None or not found.contrast:
        return None
    progress.report(0.6, "Leaving out fat and the vessels of the scalp")
    everything = found.member.copy()
    # A vessel that is wider than a few voxels shows the full brightness of the blood. What is as wide and
    # much darker is fat, marrow or a vein with slow flow. Arteries that run through it belong to the same
    # part, so single pieces are left out and not the whole part. Thin dark ones stay beside a bright one.
    dim = (pieces.contrast < 0.65 * found.contrast) & (pieces.clear < 8)
    wide = dim & (found.radius > 1.1)
    fatty = found.share(wide)[found.part] > 0.5
    wide &= fatty & found.member
    found.keep(~(wide | (fatty & dim & found.passes.beside(wide))))
    found.keep(~fatty | (found.share(~dim)[found.part] > 0))
    found.keep(~_dark_and_alone(found, dim & (pieces.contrast < 0.4 * found.contrast)))
    # An artery can be as dark as fat over some centimeters. Then it goes on brighter at both ends. Two that
    # run side by side are less round than one
    found.bring_back(everything & (pieces.roundness > 0.5) & (pieces.clear > 4), longest=30.0)
    found.keep(found.share(pieces.depth < SKIN)[found.part] <= 0.5)
    return found if found.member.any() else None


def _dark_and_alone(found: Vessels, dark: Bits, least: float = 50.0) -> Bits:
    """Wide dark pieces that hang on no bright artery, and the dark ones that touch them.

    An aneurysm in which blood flows slowly is dark as well, but it hangs on a bright artery and stays. What
    this rule does was only seen on real scans. The images of the tests do not show it.
    """
    pieces, passes, bright = found.pieces, found.passes, 0.5 * found.contrast
    wide = found.member & dark & (found.radius > 1.0)
    group, count = passes.parts(wide), len(pieces)
    beside = np.zeros(count, np.float32)
    np.maximum.at(beside, group[wide], passes.brightest_beside(pieces.contrast, found.member)[wide])
    volume = np.bincount(group, found.size * wide, minlength=count) * pieces.image.work.step**3
    alone = wide & (beside[group] < bright) & (volume[group] > least)
    alone |= dark & passes.beside(alone)
    # Where nothing of a part is as bright as blood and most of it is such pieces, no artery is left in it
    best = np.zeros(count, np.float32)
    np.maximum.at(best, found.part[found.member], pieces.contrast[found.member])
    return alone | ((found.share(alone) > 0.5) & (best < bright))[found.part]


def _brightest_in(found: Vessels) -> float:
    """Share of the brightest tissue of the head that lies in the vessels.

    On an angiogram nothing is as bright as blood. On other images fat or fluid is.
    """
    image, step = found.pieces.image, found.pieces.image.work.step
    near = grow(found.level() > 1, 2 * step, step)
    bright = inside = 0
    for slab in image.slabs():
        planes = slab.start, slab.stop
        limit = (1 + 0.7 * found.contrast) * image.unit.planes(*planes)
        brightest = image.usable[slab] & (image.smooth[slab] > limit)
        bright += int(brightest.sum())
        inside += int((brightest & near[slab]).sum())
    return inside / max(bright, 1)


def _along_the_skull(found: Vessels) -> float:
    """Share of the wide bright vessels that runs close to the skull, as venous sinuses do."""
    wide = found.member & (found.radius > 1.4)
    wide &= found.pieces.contrast > 0.5 * found.contrast
    size = found.size * wide
    return float(size[found.pieces.depth < NEAR_SKULL].sum() / max(size.sum(), 1))


def _gray_beside(found: Vessels, wide: float = 6.0, height: float = 0.3) -> float:
    """Width in mm of the widest place where a vessel goes over into a gray area, 0 when there is none.

    Slow blood is gray. It fills most of a wide aneurysm, beside the fast blood that the mask holds. Marrow
    and fat are as gray, but a dark wall lies between them and an artery. Together with the gray beside it,
    the vessel has to be wider than any healthy artery of the head.
    """
    pieces, step = found.pieces, 2 * found.pieces.image.work.step  # voxels of twice the size are enough
    mine = found.member[pieces.owner]  # the brightness falls off from a vessel up to here without a gap
    places = pieces.places // 2
    low = places[mine].min(axis=0) - round(2 * wide / step)
    places = places - low
    dims = places[mine].max(axis=0) + round(2 * wide / step) + 1
    near = ((places >= 0) & (places < dims)).all(axis=1)
    place = np.ravel_multi_index(tuple(places[near].T), tuple(dims))

    def share(voxels: npt.NDArray[Any]) -> Field:
        part: Field = (np.bincount(place, voxels[near], dims.prod()) / 8).reshape(dims).astype(np.float32)
        return part

    vessel = share(mine & (found.height > 1)) >= 0.5
    gray = (share(pieces.height) > height) | vessel
    border = ndimage.distance_transform_edt(np.pad(gray, 1), sampling=step)[1:-1, 1:-1, 1:-1]
    around = gray & (ndimage.distance_transform_edt(border <= wide / 2, sampling=step) <= wide / 2)
    away = ndimage.distance_transform_edt(~vessel, sampling=step)
    around &= away > 1.2  # closer, a voxel holds a part of the vessel
    label, count = ndimage.label(around)
    beside = label[(away < 1.2 + step) & (share(mine) > 0.5)]
    touching = np.bincount(beside, minlength=count + 1) * step**2 > 50  # mm2
    touching[0] = False
    widest = float(2 * border[touching[label]].max(initial=0))
    return widest if widest > wide else 0.0


# --------------------------------------------------------------------------------------- the mask

STRUCTURES = ("arteries",)
IN_VESSELS = 0.5  # share of the brightest tissue; 0.97 and more on 17 angiograms, 0.26 at most on others
# Share of the wide vessels near the skull: 0.35 at most on 17 angiograms, 0.46 where one was cut to the neck.
# Simulated venograms had 0.64 and more with the sinuses alone, and 0.47 and more with other veins beside them
LIKE_SINUSES = 0.5
LEAST_ML = 0.3  # less than this is no tree of arteries
MOST_ML, MOST_PARTS = 40.0, 50  # more is not arteries alone; 16 ml and 32 parts at most on 17 angiograms
MOST_CONTRAST = 14.0  # how far blood is above the tissue, which counts as 1; 7.3 at most on 17 angiograms

ALGORITHM = Algorithm("Vessels brighter than the tissue around them", "classical")

NO_HEAD = (
    "No head was found in this image. The brain must be visible. An angiogram in which the tissue around the "
    "vessels was suppressed cannot be used."
)
NO_VESSELS = (
    "No vessels stand out clearly in this image. The method needs a time-of-flight angiogram, in which "
    "flowing blood is much brighter than the brain and the brain is still visible."
)
SUPPRESSED = (
    "The tissue around the vessels is almost black in this image, as after a subtraction or in a phase "
    "contrast angiogram. The method needs a time-of-flight angiogram, in which the brain is still visible."
)
TOO_MUCH = (
    "Far more stands out in this image than arteries alone. This can happen when the tissue around the "
    "vessels was suppressed, for example by a subtraction. The method needs a time-of-flight angiogram, in "
    "which the brain is still visible."
)
NO_ANGIOGRAM = (
    "The brightest tissue in this image does not lie in vessels, so this does not look like an angiogram. "
    "Check the sequence of this series."
)
LOOKS_VENOUS = (
    "Most wide vessels in this image run close to the skull, as the venous sinuses do. It may be a venogram, "
    "or there may be a malformation with large veins along the skull. It can also be a small head, or an "
    "image that shows mostly the neck. This method is only made for the arteries of a head. Mark the vessels "
    "by hand with Region growing and Threshold."
)


def segment_arteries(scan: Scan, collector: Collector, progress: Progress) -> None:
    """Adds the arteries of an MR angiogram, or the reason why there is no mask."""
    progress.report(0.02, "Looking for the head")
    image = _angiogram(scan)
    if image is None:
        return collector.skip("arteries", NO_HEAD)
    progress.report(0.25, "Comparing vessels with the tissue around them")
    found = _bright_vessels(image, progress)
    if found is None:
        return collector.skip("arteries", NO_VESSELS)
    progress.report(0.7, "Checking what the vessels are")
    if _brightest_in(found) < IN_VESSELS:
        return collector.skip("arteries", NO_ANGIOGRAM)
    if found.contrast > MOST_CONTRAST:
        return collector.skip("arteries", SUPPRESSED)
    if found.count() > MOST_PARTS or found.milliliters() > MOST_ML:
        return collector.skip("arteries", TOO_MUCH)
    if _along_the_skull(found) > LIKE_SINUSES:
        return collector.skip("arteries", LOOKS_VENOUS)
    progress.report(0.8, "Drawing the vessels")
    level, thick = found.level(), round(float(scan.spacing.max()), 1)
    limitations = [
        "Shows what is as bright as blood that flows fast. Slow blood is missing. This can be most of a "
        "large aneurysm.",
        "Small arteries are missing, and parts of larger ones can be missing as well. Arteries on the "
        "surface of the brain close to the skull are often missing. A vessel that is not in this mask may "
        f"still be there. Most vessels within about {SKIN:.0f} mm of the skin are left out.",
        "Fat, bone marrow, the pituitary gland and veins with fast flow can be included. Bright clot or a "
        "fresh bleeding can be included as well.",
        "The border is halfway between the brightness of blood and of tissue. It is not the wall of the "
        "vessel. The wall can lie about 1 mm further out, so a path can be closer to the vessel than a "
        "distance says.",
    ]
    if thick > THICK:
        limitations.append(f"Slices of {thick:.1f} mm: more small vessels are missing than in thin slices.")
    if wide := _gray_beside(found):
        limitations.append(
            f"In this scan, a gray area at least {math.floor(wide)} mm wide touches a marked artery. It can "
            "be slow blood, as in an aneurysm, or other tissue. It is not in this mask."
        )
    collector.add(
        "arteries",
        refine(image.work, scan, level > 0, [level], lambda gray, level: level > 1),
        ALGORITHM.describe(
            working_grid_mm=round(image.work.step, 2),
            border="halfway between blood and tissue",
            blood_relative_to_tissue=round(1 + found.contrast, 1),
        ),
        minimum_ml=LEAST_ML,
        limitations=limitations,
        otherwise=NO_VESSELS,
    )
