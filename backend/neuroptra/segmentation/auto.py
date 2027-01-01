"""Automatic segmentation: what is possible for a series, and doing it.

The work is done in :mod:`neuroptra.segmentation.ct` and its neighbors. An installed AI model
(:mod:`neuroptra.segmentation.models`) takes precedence for the structures it offers.
"""

from __future__ import annotations

import logging
from collections.abc import Callable, Sequence
from functools import cache
from pathlib import Path

import numpy as np

from neuroptra.imaging.types import (
    Cancelled,
    Capability,
    Companion,
    ImagingError,
    Progress,
    ScaledProgress,
    SegmentationOutcome,
    Volume,
)
from neuroptra.segmentation import ct, models, mr, vessels
from neuroptra.segmentation.collect import Collector
from neuroptra.segmentation.fields import Scan
from neuroptra.segmentation.models import model_registry
from neuroptra.segmentation.offers import capabilities as _classical
from neuroptra.segmentation.quality import mask_quality

__all__ = ["capabilities", "mask_quality", "model_registry", "segment"]

log = logging.getLogger(__name__)

FAILED = "This step failed on this image. Draw the structure by hand."


def capabilities(volume_header: Volume, others: list[Volume]) -> list[Capability]:
    """What can be done with a series, for every structure of the catalogue. Looks at headers only."""
    found = _classical(volume_header, others)
    offered = models.offers(volume_header, others)
    if not offered:
        return found
    names = {model["id"]: model["name"] for model in model_registry()}
    return [
        Capability(
            item.structure,
            item.label,
            item.group,
            True,
            "ai_model",
            "automated",
            f"Found by an installed AI model: {names.get(offered[item.structure], offered[item.structure])}.",
        )
        if item.structure in offered
        else item
        for item in found
    ]


def segment(
    volume: Volume,
    structures: list[str],
    progress: Progress,
    companions: Sequence[Companion] = (),
    workdir: Path | None = None,
) -> SegmentationOutcome:
    """Segments structures of one series. What cannot be done truthfully comes back with a reason."""
    wanted = list(dict.fromkeys(structures))
    others = [item.header for item in companions]
    offered = models.offers(volume, others)
    outcome = SegmentationOutcome([], [])
    by_model: dict[str, list[str]] = {}
    for key in wanted:
        if key in offered:
            by_model.setdefault(offered[key], []).append(key)
    share = 0.8 * len([key for key in wanted if key in offered]) / max(len(wanted), 1)
    for number, (model, keys) in enumerate(by_model.items()):
        part = ScaledProgress(progress, share * number / len(by_model), share * (number + 1) / len(by_model))
        try:
            found = models.run(model, volume, keys, part, companions, workdir)
        except Cancelled:
            raise
        except ImagingError as problem:  # a model that fails must not cost what the others can do
            log.warning("Model %s gave no result: %s", model, problem.code)
            outcome.skipped += [(key, problem.message) for key in keys]
            continue
        except Exception:
            log.exception("An installed model failed")
            outcome.skipped += [(key, FAILED) for key in keys]
            continue
        outcome.masks += found.masks
        outcome.skipped += found.skipped

    rest = [key for key in wanted if key not in offered]
    if rest:
        found = _own(volume, rest, ScaledProgress(progress, share, 1.0), companions)
        outcome.masks += found.masks
        outcome.skipped += found.skipped
    progress.report(1.0, "Finished")
    return outcome


def _own(
    volume: Volume, wanted: list[str], progress: Progress, companions: Sequence[Companion]
) -> SegmentationOutcome:
    abilities = {item.structure: item for item in _classical(volume, [item.header for item in companions])}
    possible = [key for key in wanted if key in abilities and abilities[key].supported]
    refused = []
    for key in wanted:
        if key not in abilities:
            refused.append((key, "NeurOptra does not know this structure."))
        elif not abilities[key].supported:
            needs = abilities[key].requires
            refused.append((key, abilities[key].reason + (f" Needs: {', '.join(needs)}." if needs else "")))
    if not possible:
        return SegmentationOutcome([], refused)
    scan = Scan(volume)
    collector = Collector(scan, possible)
    if not np.isfinite(scan.data[:: max(scan.dims[0] // 8, 1)]).all() or scan.data.min() == scan.data.max():
        for key in possible:
            collector.skip(key, "The image is empty.")
        return SegmentationOutcome([], refused + collector.outcome().skipped)

    # Finding the head takes longest, and two stages need it
    skull = cache(lambda: ct.analyze(scan))
    placed = cache(lambda: mr.analyze(scan, volume.sequence == "T2"))

    stages: list[tuple[tuple[str, ...], Callable[[Progress], None]]] = []
    if volume.modality == "CT":
        stages.append((ct.STRUCTURES, lambda part: ct.segment_head(scan, collector, part, skull)))
    else:
        stages.append(
            (mr.STRUCTURES, lambda part: mr.segment_head(scan, collector, part, companions, placed))
        )
    stages.append(
        (vessels.STRUCTURES, lambda part: vessels.segment_vessels(scan, collector, part, skull, placed))
    )
    stages = [stage for stage in stages if collector.open(*stage[0])]
    for number, (keys, work) in enumerate(stages):
        part = ScaledProgress(progress, number / len(stages), (number + 1) / len(stages))
        try:
            work(part)
        except Cancelled:
            raise
        except Exception:  # one structure that fails must not cost the others
            log.exception("Automatic segmentation failed")
            for key in collector.open(*keys):
                collector.skip(key, FAILED)
    found = collector.outcome()
    return SegmentationOutcome(found.masks, refused + found.skipped)
