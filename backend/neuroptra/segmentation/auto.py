"""Automatic segmentation: what is possible for a series, and doing it."""

from __future__ import annotations

from typing import Any

from neuroptra.imaging.types import Capability, Progress, SegmentationOutcome, Volume
from neuroptra.segmentation.catalogue import STRUCTURES
from neuroptra.segmentation.quality import mask_quality

__all__ = ["capabilities", "mask_quality", "model_registry", "segment"]


def capabilities(volume_header: Volume, others: list[Volume]) -> list[Capability]:
    return [
        Capability(item.key, item.label, item.group, False, "manual", None, "Draw this structure by hand.")
        for item in STRUCTURES
    ]


def segment(volume: Volume, structures: list[str], progress: Progress) -> SegmentationOutcome:
    return SegmentationOutcome([], [(key, "Draw this structure by hand.") for key in structures])


def model_registry() -> list[dict[str, Any]]:
    return []
