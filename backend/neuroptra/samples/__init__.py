"""Demonstration cases. They are synthetic and say so."""

from __future__ import annotations

from neuroptra.imaging.types import ImagingError, Progress, SampleCase

__all__ = ["SAMPLES", "build_sample"]

SAMPLES = ("cranial", "spine")


def build_sample(name: str, progress: Progress) -> SampleCase:
    if name == "cranial":
        from neuroptra.samples import cranial

        return cranial.build(progress)
    if name == "spine":
        raise ImagingError("not_available", "This sample case is not available yet.")
    raise ImagingError("unknown_sample", f"There is no sample case with the name '{name}'.")
