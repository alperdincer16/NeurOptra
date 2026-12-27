"""Demonstration cases."""

from __future__ import annotations

from neuroptra.imaging.types import ImagingError, Progress, SampleCase


def build_sample(name: str, progress: Progress) -> SampleCase:
    raise ImagingError("not_available", "This sample case is not available yet.")
