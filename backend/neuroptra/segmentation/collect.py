"""Gathers the masks of one run, and a reason for everything that was asked for and not made."""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass, field
from typing import Any, Literal

import numpy as np

from neuroptra.imaging.types import Mask, Method, SegmentationOutcome
from neuroptra.segmentation.catalogue import BY_KEY
from neuroptra.segmentation.fields import Bits, Box, Scan

NOTHING_FOUND = "Nothing was found that could be told apart from its surroundings. Draw it by hand."


@dataclass(frozen=True, slots=True)
class Algorithm:
    name: str
    kind: Literal["classical", "atlas"]
    version: str = "1.0"

    def describe(self, **params: Any) -> dict[str, Any]:
        return {"name": self.name, "version": self.version, "kind": self.kind, "params": params}


@dataclass(slots=True)
class Collector:
    scan: Scan
    wanted: Sequence[str]
    masks: list[Mask] = field(default_factory=list)
    skipped: dict[str, str] = field(default_factory=dict)

    def open(self, *keys: str) -> list[str]:
        """Those of the structures that were asked for and have no answer yet."""
        made = {mask.structure for mask in self.masks}
        return [key for key in keys if key in self.wanted and key not in made and key not in self.skipped]

    def add(
        self,
        structure: str,
        part: tuple[Box, Bits] | None,
        algorithm: dict[str, Any],
        *,
        method: Method = "automated",
        name: str | None = None,
        confidence: tuple[float, str] | None = None,
        limitations: Sequence[str] = (),
        minimum_ml: float = 0.05,
        otherwise: str = NOTHING_FOUND,
    ) -> bool:
        """Stores a mask, or the reason why there is none when it is empty or too small."""
        size = 0.0 if part is None else float(part[1].sum()) * float(np.prod(self.scan.spacing)) / 1000
        if part is None or size < minimum_ml:
            self.skip(structure, otherwise)
            return False
        self.masks.append(
            Mask(
                data=self.scan.mask(*part),
                name=name or BY_KEY[structure].label,
                structure=structure,
                method=method,
                algorithm=algorithm,
                confidence=None if confidence is None else (min(max(confidence[0], 0), 1), confidence[1]),
                limitations=list(limitations),
            )
        )
        return True

    def skip(self, structure: str, reason: str) -> None:
        if structure in self.wanted:
            self.skipped.setdefault(structure, reason)

    def outcome(self) -> SegmentationOutcome:
        for key in self.open(*self.wanted):
            self.skip(key, NOTHING_FOUND)
        return SegmentationOutcome(self.masks, list(self.skipped.items()))
