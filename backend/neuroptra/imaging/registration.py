"""Registration of two series of the same patient."""

from __future__ import annotations

from neuroptra.imaging.types import ImagingError, Progress, RegistrationResult, Volume


def register(fixed: Volume, moving: Volume, mode: str, progress: Progress) -> RegistrationResult:
    raise ImagingError("not_available", "Registration is not available yet.")
