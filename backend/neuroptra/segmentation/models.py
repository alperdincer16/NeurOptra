"""Trained models that an administrator has installed: MONAI bundles, nnU-Net v2, or any command.

NeurOptra contains no trained weights. A model is a folder in ``NEUROPTRA_MODELS_DIR`` with a
description, ``neuroptra-model.json``, that says which images it needs, what its output means and
under which conditions it may be used. docs/AI_MODELS.md explains how to install one.

The description decides what is offered to users. The model itself runs in a process of its own
(:mod:`neuroptra.segmentation.model_process`), so nothing here needs an AI library.
"""

from __future__ import annotations

import hashlib
import json
import logging
import os
import shutil
import stat
import subprocess
import sys
import threading
import time
from collections.abc import Iterable, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Annotated, Any, Literal

import numpy as np
from pydantic import BaseModel, ConfigDict, Field, StringConstraints, ValidationError, model_validator

from neuroptra.imaging.geometry import spacing_of
from neuroptra.imaging.types import (
    Companion,
    ImagingError,
    Progress,
    SegmentationOutcome,
    Sequence_,
    Volume,
)
from neuroptra.segmentation.catalogue import STRUCTURES

log = logging.getLogger(__name__)

MODELS_DIR = "NEUROPTRA_MODELS_DIR"
MODELS_PYTHON = "NEUROPTRA_MODELS_PYTHON"
DESCRIPTION = "neuroptra-model.json"
_KNOWN = {item.key: item for item in STRUCTURES}

Text = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=500)]
Identifier = Annotated[str, StringConstraints(pattern=r"^[a-z0-9][a-z0-9._-]{0,63}$")]


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)


class Input(_Strict):
    """One channel. The first one is the series the user segments."""

    sequences: Annotated[list[Sequence_], Field(min_length=1)]


class Output(_Strict):
    """What one structure is in the output: some labels of a label map, or one channel of several."""

    structure: str
    name: Text | None = None
    labels: list[Annotated[int, Field(ge=1)]] | None = None
    channel: Annotated[int, Field(ge=0)] | None = None
    without_channels: list[Annotated[int, Field(ge=0)]] = []
    limitations: list[Text] = []

    @model_validator(mode="after")
    def _check(self) -> Output:
        if self.structure not in _KNOWN:
            raise ValueError(f"'{self.structure}' is not a structure NeurOptra knows")
        if (self.labels is None) == (self.channel is None):
            raise ValueError("give either labels or a channel")
        if self.labels == []:
            raise ValueError("labels must not be empty")
        if self.without_channels and self.channel is None:
            raise ValueError("without_channels needs a channel")
        return self


class Description(_Strict):
    """The content of ``neuroptra-model.json``."""

    id: Identifier
    name: Text
    version: Text
    format: Literal["monai-bundle", "nnunet", "command"]
    license: Text
    intended_use: Text
    source: Text | None = None
    inputs: Annotated[list[Input], Field(min_length=1, max_length=8)]
    outputs: Annotated[list[Output], Field(min_length=1)]
    limitations: list[Text] = []

    # Which images it accepts
    max_spacing_mm: Annotated[float, Field(gt=0)] = 6.0
    min_extent_mm: Annotated[float, Field(ge=0)] = 100.0

    # How it runs
    gpu: Literal["required", "recommended", "no"] = "recommended"
    timeout_minutes: Annotated[float, Field(gt=0, le=24 * 60)] = 60.0
    priority: int = 0  # the highest wins when several models offer the same structure
    files: dict[str, Annotated[str, StringConstraints(pattern=r"^[0-9a-f]{64}$")]] = {}
    orientation: Annotated[str, StringConstraints(pattern=r"^[RL][AP][SI]$")] = "RAS"

    # monai-bundle
    config_file: str = "configs/inference.json"
    meta_file: str = "configs/metadata.json"
    image_key: str = "image"
    overrides: dict[str, Any] = {}

    # nnunet
    folds: Annotated[list[int | Literal["all"]], Field(min_length=1)] = [0, 1, 2, 3, 4]
    checkpoint: str | None = None  # normally found by itself: its ending depends on the version of nnU-Net

    # command, with the placeholders {python}, {model}, {input}, {input_0} and so on, {output}
    command: list[str] = []

    @model_validator(mode="after")
    def _check(self) -> Description:
        if (self.format == "command") != bool(self.command):
            raise ValueError("a command is needed for the format 'command', and only there")
        keys = [output.structure for output in self.outputs]
        if len(set(keys)) != len(keys):
            raise ValueError("every structure may appear only once in outputs")
        return self


@dataclass(frozen=True, slots=True)
class Model:
    folder: Path
    about: Description

    def output(self, structure: str) -> Output | None:
        return next((item for item in self.about.outputs if item.structure == structure), None)

    @property
    def checkpoint(self) -> str:
        """The name of nnU-Net's weights, the same in every fold."""
        if self.about.checkpoint:
            return self.about.checkpoint
        names = ("checkpoint_final.safetensors", "checkpoint_final.pth")
        first = self.folder / f"fold_{self.about.folds[0]}"
        return next((name for name in names if (first / name).is_file()), names[-1])

    def needed_files(self) -> list[str]:
        """Files without which the model cannot run."""
        about = self.about
        found = list(about.files)
        if about.format == "monai-bundle":
            found += [about.config_file, about.meta_file]
        elif about.format == "nnunet":
            found += ["dataset.json", "plans.json"]
            found += [f"fold_{fold}/{self.checkpoint}" for fold in about.folds]
        else:
            own = (part.removeprefix("{model}/") for part in about.command if part.startswith("{model}/"))
            found += [name for name in own if (self.folder / name).is_file()]
        return list(dict.fromkeys(found))


@dataclass(frozen=True, slots=True)
class Entry:
    """A folder with a description: a model, or the reason why it is none."""

    folder: Path
    model: Model | None
    problem: str | None  # None when the model can be used


# ------------------------------------------------------------------------------- what is there


def _first_problem(error: ValidationError) -> str:
    item = error.errors()[0]
    where = ".".join(str(part) for part in item["loc"])
    message = str(item["msg"]).removeprefix("Value error, ")
    return f"{where}: {message}" if where else message


def _read(folder: Path) -> Entry:
    try:
        # Whoever can change a model can run programs on this server
        if stat.S_IMODE(folder.stat().st_mode) & stat.S_IWOTH:
            return Entry(folder, None, "Everybody on the server can change this folder. Restrict it.")
        about = Description.model_validate(json.loads((folder / DESCRIPTION).read_text(encoding="utf-8")))
    except ValidationError as error:
        return Entry(folder, None, f"{DESCRIPTION} is not valid. {_first_problem(error)}.")
    except (OSError, ValueError):
        return Entry(folder, None, f"{DESCRIPTION} cannot be read.")
    model = Model(folder, about)
    for name in model.needed_files():
        path = (folder / name).resolve()
        if not path.is_relative_to(folder.resolve()):
            return Entry(folder, model, f"The file {name} lies outside the folder of the model.")
        if not path.is_file():
            return Entry(folder, model, f"The file {name} is missing.")
    problem = _contradiction(model) or (None if _runs_elsewhere() else missing_runtime(about))
    return Entry(folder, model, problem)


def _contradiction(model: Model) -> str | None:
    """Where the description disagrees with what the model says about itself."""
    about, folder = model.about, model.folder
    try:
        if about.format == "nnunet":
            own = json.loads((folder / "dataset.json").read_text(encoding="utf-8"))
            channels = len(own["channel_names"])
            if own.get("file_ending", ".nii.gz") not in (".nii.gz", ".nii"):
                return f"It reads {own['file_ending']} files. Only NIfTI is supported."
            values = {
                int(value)
                for entry in own["labels"].values()
                for value in (entry if isinstance(entry, list) else [entry])
            }
            unknown = {label for output in about.outputs for label in output.labels or []} - values
            if unknown:
                return f"Its dataset.json has no label {min(unknown)}."
        elif about.format == "monai-bundle":
            own = json.loads((folder / about.meta_file).read_text(encoding="utf-8"))
            image = own.get("network_data_format", {}).get("inputs", {}).get(about.image_key, {})
            channels = int(image.get("num_channels", len(about.inputs)))
        else:
            return None
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        return "The files that describe its network cannot be read."
    if channels != len(about.inputs):
        return f"It needs {channels} images, but {DESCRIPTION} lists {len(about.inputs)}."
    return None


def _runs_elsewhere() -> bool:
    """With Celery the models run on the workers. Only those can tell whether they have what it takes."""
    return os.environ.get("NEUROPTRA_JOB_BACKEND", "").strip().lower() == "celery"


def python() -> str:
    """The interpreter that has the AI libraries."""
    return os.environ.get(MODELS_PYTHON, "").strip() or sys.executable


_PACKAGES = {"monai-bundle": ("torch", "monai", "ignite", "nibabel"), "nnunet": ("torch", "nnunetv2")}
_ASK = (
    "import importlib.util, json, sys; "
    "print(json.dumps([m for m in sys.argv[1:] if importlib.util.find_spec(m) is None]))"
)
_REMEMBER_SECONDS = 300.0
_answers: dict[tuple[str, tuple[str, ...]], tuple[float, str | None]] = {}
_lock = threading.Lock()


def _missing_packages(packages: tuple[str, ...]) -> str | None:
    """Asks the interpreter of the models, which may be another one than ours."""
    key = python(), packages
    with _lock:
        known = _answers.get(key)
        if known and time.monotonic() - known[0] < _REMEMBER_SECONDS:
            return known[1]
        try:
            answer = subprocess.run(  # noqa: S603 - the interpreter the administrator has set
                [key[0], "-I", "-c", _ASK, *packages], capture_output=True, timeout=30, check=True
            )
            missing = json.loads(answer.stdout)
            problem = f"Python packages are missing: {', '.join(missing)}." if missing else None
        except (OSError, subprocess.SubprocessError, ValueError):
            problem = f"The Python interpreter for AI models does not work. Check {MODELS_PYTHON}."
        _answers[key] = time.monotonic(), problem
        return problem


def has_gpu() -> bool:
    return any(Path(device).exists() for device in ("/dev/nvidia0", "/dev/kfd", "/dev/dxg"))


def missing_runtime(about: Description) -> str | None:
    """What keeps this machine from running a model."""
    if about.gpu == "required" and not has_gpu():
        return "It needs a graphics processor, which this server does not have."
    if about.format == "command":
        program = about.command[0]
        if "{" in program or shutil.which(program):
            return None
        return f"The program {program} is not installed."
    return _missing_packages(_PACKAGES[about.format])


def _entries() -> list[Entry]:
    configured = os.environ.get(MODELS_DIR, "").strip()
    if not configured:
        return []
    try:
        folders = sorted(path.parent for path in Path(configured).glob(f"*/{DESCRIPTION}"))
    except OSError:
        log.warning("The folder in %s cannot be read", MODELS_DIR)
        return []
    entries, seen = [], set()
    for folder in folders:
        entry = _read(folder)
        if entry.model is not None:
            if entry.model.about.id in seen:
                entry = Entry(folder, None, f"Another model already has the id '{entry.model.about.id}'.")
            else:
                seen.add(entry.model.about.id)
        entries.append(entry)
    return entries


def model_registry() -> list[dict[str, Any]]:
    """Every installed model with its state, for administrators."""
    found = []
    for entry in _entries():
        about = entry.model.about if entry.model else None
        ready = "Runs on the background workers." if _runs_elsewhere() else ""
        found.append(
            {
                "id": about.id if about else entry.folder.name,
                "name": about.name if about else entry.folder.name,
                "version": about.version if about else "",
                "structures": [output.structure for output in about.outputs] if about else [],
                "required_sequences": [" or ".join(item.sequences) for item in about.inputs] if about else [],
                "available": entry.problem is None,
                "reason": entry.problem or ready,
                "license": about.license if about else "",
                "intended_use": about.intended_use if about else "",
                "source": about.source if about else None,
            }
        )
    return found


# ---------------------------------------------------------------------------- what fits a series


def _extent(volume: Volume) -> float:
    return float((np.asarray(volume.dims) * spacing_of(volume.affine)).min())


def fits(about: Description, volume: Volume) -> bool:
    """Whether a series can be the first input."""
    return (
        volume.frames == 1
        and volume.sequence in about.inputs[0].sequences
        and float(spacing_of(volume.affine).max()) <= about.max_spacing_mm
        and _extent(volume) >= about.min_extent_mm
    )


def choices(about: Description, others: Iterable[Volume]) -> list[tuple[int, int]] | None:
    """For every further input the image that serves as it, and how many of its kind there were.

    None when an input has no image. The order of ``sequences`` is an order of preference. Among
    equals the finer image wins, and nothing in the images says that this is the one the user means:
    two series of one sequence can be two examinations. So the number is kept and told.
    """
    images = [(index, item) for index, item in enumerate(others) if item.frames == 1]
    chosen: list[tuple[int, int]] = []
    for channel in about.inputs[1:]:
        taken = {index for index, _ in chosen}
        suitable = [
            (channel.sequences.index(item.sequence), item.voxel_volume_mm3, index)
            for index, item in images
            if item.sequence in channel.sequences and index not in taken
        ]
        if not suitable:
            return None
        best = min(suitable)
        chosen.append((best[2], sum(1 for rank, _, _ in suitable if rank == best[0])))
    return chosen


def partners(about: Description, others: Iterable[Volume]) -> list[int] | None:
    """Which of the other images serve as the further inputs; None when one is missing."""
    found = choices(about, others)
    return None if found is None else [index for index, _ in found]


def offers(volume: Volume, others: Sequence[Volume] = ()) -> dict[str, str]:
    """The structures that installed models can segment on this series, with the model to use."""
    models = [entry.model for entry in _entries() if entry.model and entry.problem is None]
    found: dict[str, str] = {}
    for model in sorted(models, key=lambda item: (-item.about.priority, item.about.id)):
        if fits(model.about, volume) and partners(model.about, others) is not None:
            for output in model.about.outputs:
                found.setdefault(output.structure, model.about.id)
    return found


def _find(model_id: str) -> Model:
    for entry in _entries():
        if entry.model and entry.model.about.id == model_id:
            if entry.problem:
                raise ImagingError("model_unavailable", f"This model cannot be used. {entry.problem}")
            return entry.model
    raise ImagingError("model_unavailable", "This model is no longer installed on the server.")


# ----------------------------------------------------------------------------------- integrity

_hashes: dict[tuple[str, int, int], str] = {}


def _sha256(path: Path) -> str:
    info = path.stat()
    key = str(path), info.st_size, info.st_mtime_ns
    if key not in _hashes:
        with path.open("rb") as file:
            _hashes[key] = hashlib.file_digest(file, "sha256").hexdigest()
    return _hashes[key]


def _all_files(folder: Path) -> list[str]:
    """Every file below the folder of a model, without hidden ones and what Python keeps of its runs."""
    found: list[str] = []
    seen: set[Path] = set()
    for root, folders, files in os.walk(folder, followlinks=True):
        here = Path(root)
        place = here.resolve()
        if place in seen:  # a link that leads back to where the search has been
            folders.clear()
            continue
        seen.add(place)
        folders[:] = [name for name in folders if not name.startswith(".") and name != "__pycache__"]
        found += [
            (here / name).relative_to(folder).as_posix()
            for name in files
            if not name.startswith(".") and (here / name).is_file()
        ]
    return found


def checked_files(model: Model) -> list[str]:
    """The files that the checksum of a model covers.

    A result must tell with which weights it was made. nnU-Net names its weights. A MONAI bundle
    names them inside its configuration and a command reads what it likes, so every file of the
    folder counts, also when the description lists only some of them in ``files``. A listed file that
    differs is refused; a change of any other one shows in the checksum.
    """
    names = {DESCRIPTION, *model.needed_files()}
    if model.about.format != "nnunet":
        names.update(_all_files(model.folder))
    return sorted(names)


def check_files(model: Model) -> str:
    """Compares the files with the description. Returns one checksum that identifies them all."""
    total = hashlib.sha256()
    try:
        # The description belongs to it: it says how the model is started and what its labels mean.
        for name in checked_files(model):
            found = _sha256(model.folder / name)
            if model.about.files.get(name, found) != found:
                log.error("Model %s: the file %s differs from its checksum", model.about.id, name)
                raise ImagingError(
                    "model_changed",
                    "The files of this model were changed after it was installed. "
                    "Ask your administrator to check it.",
                )
            total.update(f"{name}:{found}\n".encode())
    except OSError:
        log.error("Model %s: one of its files cannot be read", model.about.id)
        raise ImagingError(
            "model_unavailable", "This model cannot be used. One of its files cannot be read."
        ) from None
    return total.hexdigest()


# ------------------------------------------------------------------------------------- running


def run(
    model_id: str,
    volume: Volume,
    structures: Sequence[str],
    progress: Progress,
    companions: Sequence[Companion] = (),
    workdir: Path | None = None,
) -> SegmentationOutcome:
    """Runs a model on a series. Masks lie on its grid; what the model did not find is skipped."""
    from neuroptra.segmentation.model_process import execute

    model = _find(model_id)
    if not fits(model.about, volume):
        raise ImagingError("model_unsuitable", "This model is not made for images of this kind.")
    chosen = choices(model.about, [item.header for item in companions])
    if chosen is None:
        needed = ", ".join(" or ".join(item.sequences) for item in model.about.inputs)
        raise ImagingError(
            "model_unsuitable", f"This model needs {needed} of the same patient, aligned with each other."
        )
    if problem := missing_runtime(model.about):
        raise ImagingError("model_unavailable", f"This model cannot be used. {problem}")
    progress.report(0.0, "Checking the model")
    checksum = check_files(model)
    return execute(
        model,
        checksum,
        volume,
        [companions[index] for index, _ in chosen],
        structures,
        progress,
        workdir,
        [count for _, count in chosen],
    )
