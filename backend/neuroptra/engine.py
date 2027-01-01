"""The imaging library as the platform sees it.

Every call into ``imaging``, ``segmentation``, ``meshing`` and ``samples`` goes through this
module. The library is imported on first use: the API starts quickly, and it still starts when
a part of the library is missing, in which case only the functions that need it are unavailable.

The functions and their contracts are documented at the end of ``neuroptra/imaging/types.py``.
"""

from __future__ import annotations

import logging
import os
from collections.abc import Sequence
from importlib import import_module
from pathlib import Path
from typing import Any, Literal, cast

import numpy as np
import numpy.typing as npt

from neuroptra.config import Settings
from neuroptra.imaging.types import (
    Affine,
    Capability,
    Companion,
    Deviation,
    EntryPoint,
    GridReference,
    ImagingError,
    IngestOptions,
    IngestResult,
    MaskArray,
    MaskOrigin,
    MeshBuild,
    MeshGeometry,
    MeshMetrics,
    Progress,
    RegistrationResult,
    SampleCase,
    SegmentationOutcome,
    Volume,
)

log = logging.getLogger(__name__)

# Replacements installed by tests, keyed by "module:function"
overrides: dict[str, EntryPoint] = {}


class EngineUnavailableError(ImagingError):
    def __init__(self, target: str) -> None:
        super().__init__(
            "engine_unavailable",
            "This function is not installed on this server. Ask your administrator to check it.",
        )
        self.target = target


def _entry(target: str) -> EntryPoint:
    if (replacement := overrides.get(target)) is not None:
        return replacement
    module, _, name = target.partition(":")
    try:
        return cast(EntryPoint, getattr(import_module(f"neuroptra.{module}"), name))
    except (ImportError, AttributeError) as exc:
        log.error("Imaging function %s is not available: %s", target, exc)
        raise EngineUnavailableError(target) from exc


def configure(settings: Settings) -> None:
    """Tells the library what it needs to know to run AI models.

    It looks in the environment of the process, which lacks what was set in a configuration file.
    The paths become absolute, because a model runs in another process and directory, but links
    stay links: the interpreter of a virtual environment is one.
    """
    for name in ("models_dir", "models_python", "job_backend"):
        value, variable = getattr(settings, name), f"NEUROPTRA_{name.upper()}"
        if value is None:
            os.environ.pop(variable, None)
        else:
            os.environ[variable] = str(value.absolute() if isinstance(value, Path) else value)


def available(*targets: str) -> bool:
    """Whether all functions exist, for the capability report."""
    for target in targets:
        if target in overrides:
            continue
        module, _, name = target.partition(":")
        try:
            if not hasattr(import_module(f"neuroptra.{module}"), name):
                return False
        except ImportError:
            return False
    return True


# ------------------------------------------------------------------------------------ images


def ingest_files(
    files: list[Path],
    options: IngestOptions,
    references: list[GridReference],
    workdir: Path,
    progress: Progress,
) -> IngestResult:
    return _entry("imaging.ingest:ingest_files")(files, options, references, workdir, progress)


def intensity_summary(volume: Volume) -> dict[str, float]:
    return _entry("imaging.volume:intensity_summary")(volume)


def default_window(volume: Volume) -> tuple[float, float]:
    return _entry("imaging.volume:default_window")(volume)


def thumbnail_png(volume: Volume, size: int = 256) -> bytes:
    return _entry("imaging.volume:thumbnail_png")(volume, size)


def write_volume(data: npt.NDArray[Any], affine: Affine, fmt: Literal["nifti", "nrrd"]) -> tuple[bytes, str]:
    return _entry("imaging.volume:write_volume")(data, affine, fmt)


def register(fixed: Volume, moving: Volume, mode: str, progress: Progress) -> RegistrationResult:
    return _entry("imaging.registration:register")(fixed, moving, mode, progress)


# ----------------------------------------------------------------------------- segmentations


def structures() -> list[Any]:
    """The structure catalogue; empty when the library is not installed."""
    if "segmentation.catalogue:STRUCTURES" in overrides:
        return cast(list[Any], overrides["segmentation.catalogue:STRUCTURES"])
    try:
        return cast(list[Any], import_module("neuroptra.segmentation.catalogue").STRUCTURES)
    except (ImportError, AttributeError):
        return []


def structure(key: str) -> Any | None:
    return next((item for item in structures() if item.key == key), None)


def structure_from_name(name: str) -> str:
    """The structure an imported file most likely shows, going by its name."""
    try:
        return cast(str, _entry("segmentation.catalogue:structure_from_name")(name))
    except EngineUnavailableError:
        return "custom"


def capabilities(volume: Volume, others: list[Volume]) -> list[Capability]:
    return _entry("segmentation.auto:capabilities")(volume, others)


def segment(
    volume: Volume,
    structures: list[str],
    progress: Progress,
    companions: Sequence[Companion] = (),
    workdir: Path | None = None,
) -> SegmentationOutcome:
    return _entry("segmentation.auto:segment")(volume, structures, progress, companions, workdir)


def mask_quality(mask: MaskArray) -> dict[str, Any]:
    return _entry("segmentation.auto:mask_quality")(mask)


def model_registry() -> list[dict[str, Any]]:
    return _entry("segmentation.auto:model_registry")()


def export_masks(
    masks: Sequence[tuple[str, str, str, MaskArray] | tuple[str, str, str, MaskArray, MaskOrigin]],
    affine: Affine,
    source: Volume | None,
    source_dicom: list[Path],
    fmt: str,
    combined: bool,
) -> list[tuple[str, bytes]]:
    return _entry("segmentation.exporters:export_masks")(masks, affine, source, source_dicom, fmt, combined)


# ----------------------------------------------------------------------------------- meshes


def mesh_from_mask(
    mask: MaskArray,
    affine: Affine,
    *,
    smoothing: str = "standard",
    max_deviation_mm: float | None = None,
    progress: Progress,
) -> MeshBuild:
    return _entry("meshing.build:mesh_from_mask")(
        mask, affine, smoothing=smoothing, max_deviation_mm=max_deviation_mm, progress=progress
    )


def preview_mesh(geometry: MeshGeometry) -> MeshGeometry:
    return _entry("meshing.build:preview_mesh")(geometry)


def mask_from_mesh(geometry: MeshGeometry, dims: Sequence[int], affine: Affine) -> MaskArray:
    return _entry("meshing.build:mask_from_mesh")(geometry, tuple(dims), affine)


def mesh_metrics(geometry: MeshGeometry) -> MeshMetrics:
    return _entry("meshing.build:mesh_metrics")(geometry)


def mesh_deviation(a: MeshGeometry, b: MeshGeometry, tolerance_mm: float) -> Deviation:
    return _entry("meshing.build:mesh_deviation")(a, b, tolerance_mm)


def encode_npmg(geometry: MeshGeometry) -> bytes:
    return _entry("meshing.codec:encode_npmg")(geometry)


def decode_npmg(raw: bytes) -> MeshGeometry:
    return _entry("meshing.codec:decode_npmg")(raw)


def encode_npst(offsets: npt.NDArray[np.uint32], points: npt.NDArray[np.float32]) -> bytes:
    return _entry("meshing.codec:encode_npst")(offsets, points)


def export_mesh(
    items: Sequence[tuple[str, MeshGeometry, str] | tuple[str, MeshGeometry, str, dict[str, str]]],
    fmt: str,
    space: str,
) -> list[tuple[str, bytes]]:
    return _entry("meshing.exporters:export_mesh")(items, fmt, space)


def build_sample(name: str, progress: Progress) -> SampleCase:
    return _entry("samples:build_sample")(name, progress)
