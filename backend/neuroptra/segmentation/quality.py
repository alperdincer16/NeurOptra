"""Plain facts about a mask that help a reviewer spot trouble."""

from __future__ import annotations

from typing import Any

import numpy as np
from scipy import ndimage

from neuroptra.imaging.geometry import bounding_box
from neuroptra.imaging.types import MaskArray

_EVERYWHERE = np.ones((3, 3, 3), dtype=bool)


def mask_quality(mask: MaskArray) -> dict[str, Any]:
    """Counts separate pieces and enclosed cavities and checks for cut-off structures.

    Voxels that touch at a corner count as connected; a hole is background that is enclosed
    on all sides.
    """
    box = bounding_box(mask)
    if box is None:
        return {
            "components": 0,
            "largest_component_fraction": 0.0,
            "holes": 0,
            "touches_border": False,
            "notes": ["The segmentation is empty."],
        }
    inside = mask[box] > 0
    labels, components = ndimage.label(inside, _EVERYWHERE)
    sizes = np.bincount(labels.reshape(-1))[1:]
    largest = float(sizes.max() / sizes.sum())
    outside, regions = ndimage.label(np.pad(~inside, 1, constant_values=True))
    holes = regions - 1  # the padding makes the surroundings one region
    hole_voxels = int(np.count_nonzero(outside > 0) - np.count_nonzero(outside == outside[0, 0, 0]))
    touches = any(part.start == 0 or part.stop == size for part, size in zip(box, mask.shape, strict=True))
    notes = []
    if components > 1:
        held = "over 99.9" if largest > 0.9995 else f"{100 * largest:.1f}"  # never all of it
        notes.append(f"{components} separate pieces; the largest holds {held}% of the volume.")
    if holes:
        share = 100 * hole_voxels / int(sizes.sum())
        notes.append(f"{holes} enclosed {'hole' if holes == 1 else 'holes'} ({share:.1f}% of the volume).")
    if touches:
        notes.append("The structure reaches the edge of the image and may be cut off.")
    return {
        "components": int(components),
        "largest_component_fraction": largest,
        "holes": int(holes),
        "touches_border": bool(touches),
        "notes": notes,
    }
