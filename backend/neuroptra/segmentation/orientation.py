"""Which way a head lies in an image, when that is not the way the image names.

In a CT, :func:`neuroptra.segmentation.atlas.fit_cavity` starts from the directions of the image and finds
heads that are tilted by up to about 60 degrees. A head that lies on its side, or an image whose
directions were lost, ends in a match that is wrong but looks like any other one: the skull base
then begins at the wrong place and the ventricles are looked for in the wrong place. So every other
direction is looked at as well, and one of them replaces that of the image when the inside of the
skull is clearly closer to the average head that way.

Nothing here judges a match by its distance alone. How close a head comes to the average head
depends on its shape, and no limit is known that tells a right match from a wrong one.

In MR, the brightness of the tissue tells more than the shape, see :func:`neuroptra.segmentation.mr.analyze`.
"""

from __future__ import annotations

import itertools
from functools import lru_cache

import numpy as np
import numpy.typing as npt
from scipy import optimize
from scipy.spatial.transform import Rotation

from neuroptra.imaging.types import Affine
from neuroptra.segmentation.atlas import SCALE, Fit, Shape, cavity_shape, fit_cavity
from neuroptra.segmentation.fields import Field, Points, Work

CLEARLY = 0.85  # another direction counts when it leaves at most this share of the distance
TRIED = 3  # directions that get a full match after a short look at all of them
TURNED = 45.0  # degrees; beyond half a quarter turn, other names for the directions would fit the head better
_MIDDLE = np.array([0.0, -20.0, 5.0])  # of the inside of the average head

Turn = npt.NDArray[np.float64]


@lru_cache(maxsize=1)
def quarter_turns() -> tuple[Turn, ...]:
    """The 23 ways to lay a cube into its own place again, without the one that leaves it alone."""
    found = []
    for order in itertools.permutations(range(3)):
        for signs in itertools.product((1.0, -1.0), repeat=3):
            turn = np.zeros((3, 3))
            turn[range(3), order] = signs
            if np.linalg.det(turn) > 0 and not np.allclose(turn, np.eye(3)):
                found.append(turn)
    return tuple(found)


def _glance(
    shape: Shape, places: Points, target: npt.NDArray[np.float64], center: Points, turn: Turn
) -> float:
    """What remains between both skulls after a short fit of place, size and tilt from one direction."""
    turned = (places - center) @ turn.T

    def misfit(p: npt.NDArray[np.float64]) -> npt.NDArray[np.float64]:
        size = np.exp(p[6])
        there = (turned @ Rotation.from_rotvec(p[3:6]).as_matrix().T) * size + _MIDDLE + p[:3]
        found: npt.NDArray[np.float64] = shape.at(there) / size - target
        return found

    start = np.array([0.0, 0.0, 0.0, 0.0, 0.0, 0.0, np.log(SCALE)])
    scale = [40.0, 40.0, 40.0, 0.3, 0.3, 0.3, 0.12]
    found = optimize.least_squares(
        misfit, start, loss="soft_l1", f_scale=3.0, x_scale=scale, max_nfev=15, xtol=1e-3, ftol=1e-3
    )
    return float(np.median(np.abs(found.fun)))


def turning(turn: Turn, center: Points | None = None) -> Affine:
    """A turn about a point or the origin, as a matrix for RAS positions."""
    matrix = np.eye(4)
    matrix[:3, :3] = turn
    if center is not None:
        matrix[:3, 3] = center - turn @ center
    return matrix


def turned_by(to_template: Affine) -> float:
    """Degrees between the directions that an image names and those of the average head laid over it."""
    u, _, vt = np.linalg.svd(to_template[:3, :3])
    return float(np.degrees(np.arccos(np.clip((np.trace(u @ vt) - 1) / 2, -1.0, 1.0))))


def lies_turned(degrees: float) -> str | None:
    """Says so of a head that lies another way than its image names."""
    if degrees <= TURNED:
        return None
    return (
        f"In this image the head lies turned by about {5 * round(degrees / 5)} degrees against the "
        "directions that the image names."
    )


def match(work: Work, distance: Field, unseen: Field, center: Points) -> Fit:
    """Lays the inside of a skull over that of the average head, whichever way the head lies.

    The arguments are those of :func:`~neuroptra.segmentation.atlas.fit_cavity`, and so is the result
    as long as no other direction is clearly better than the one that the image names.
    """
    best = first = fit_cavity(work, distance, unseen, center)
    near = np.flatnonzero((np.abs(distance) < 16) & (np.abs(distance) < unseen))
    if near.size < 100:
        return first
    chosen = np.random.default_rng(152).choice(near, size=min(300, near.size), replace=False)
    places = work.points(np.stack(np.unravel_index(chosen, work.dims), axis=1))
    target = distance.reshape(-1)[chosen].astype(np.float64)
    shape, turns = cavity_shape(), quarter_turns()
    left = [_glance(shape, places, target, center, turn) for turn in turns]
    for number in np.argsort(left, kind="stable")[:TRIED]:
        about = turning(turns[number], center)
        found = fit_cavity(Work(work.dims, about @ work.affine, work.step), distance, unseen, center)
        if found.error < CLEARLY * first.error and found.error < best.error:
            best = Fit(found.to_template @ about, found.error)
    return best
