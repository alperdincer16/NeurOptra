"""The other images of a case that automatic segmentation may use, and those it has to do without."""

from __future__ import annotations

from dataclasses import replace

from neuroptra import engine
from neuroptra.db import Session
from neuroptra.imaging.types import Affine, Capability
from neuroptra.models import Case, Series
from neuroptra.services import images
from neuroptra.services.placement import Placement
from neuroptra.services.wording import day

WAITING = "The deformed images it needs can be used once their registration is accepted."


class Companions:
    """``used`` are the images whose place relative to a series is known, each with the affine that leads
    from its voxels to the coordinates of that series."""

    def __init__(self, db: Session, case: Case, series: Series) -> None:
        placement = Placement(db, case)
        self._series = series
        self._refusal = placement.refusal(series)
        self.used = placement.companions(series)
        self._waiting = placement.unreviewed_companions(series)
        listed = images.in_order(placement.series.values())
        self._numbers = {item.id: number for number, item in enumerate(listed, 1)}

    def whereabouts(self, series: Series) -> str:
        """How a person finds one of them in the case. Two can have the same name and size, and if they came
        with one upload also the same time of import."""
        when = f"{day(series.created_at)}, {series.created_at:%H:%M} UTC"
        return f"number {self._numbers[series.id]} in the list of series, imported on {when}"

    def _ask(self, companions: list[tuple[Series, Affine]]) -> list[Capability]:
        others = [images.header(item, affine=affine) for item, affine in companions]
        return engine.capabilities(images.header(self._series), others)

    def capabilities(self) -> list[Capability]:
        """What can be segmented on the series, and why the rest cannot."""
        found = self._ask(self.used)
        if self._refusal is not None:
            return [
                replace(item, supported=False, kind="manual", yields=None, reason=self._refusal, requires=[])
                for item in found
            ]
        kept_back = self.kept_back(found)
        return [
            replace(item, reason=f"{item.reason} {WAITING}") if item.structure in kept_back else item
            for item in found
        ]

    def kept_back(self, found: list[Capability] | None = None) -> set[str]:
        """The structures that only need a deformed copy which nobody has accepted yet."""
        if not self._waiting:
            return set()
        possible = {item.structure for item in found or self._ask(self.used) if item.supported}
        more = self._ask([*self.used, *self._waiting])
        return {item.structure for item in more if item.supported} - possible
