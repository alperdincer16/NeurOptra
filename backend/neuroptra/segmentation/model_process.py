"""Runs an installed model in a process of its own.

A separate process has three advantages: a job can be cancelled at any time, a crash or a lack
of memory does not take the server down, and the model never sees keys or passwords of
NeurOptra. Images go in and results come out as NIfTI files without any patient data in a private
directory that exists only for the duration of the call.
"""

from __future__ import annotations

import json
import logging
import math
import os
import signal
import subprocess
import sys
import tempfile
import time
from collections.abc import Iterator, Sequence
from contextlib import contextmanager
from pathlib import Path
from typing import Any

import nibabel as nib
import numpy as np
import numpy.typing as npt

from neuroptra.imaging.geometry import apply_affine, canonicalize, resample, same_grid
from neuroptra.imaging.masks import place
from neuroptra.imaging.types import (
    Affine,
    Companion,
    ImagingError,
    Mask,
    Progress,
    SegmentationOutcome,
    Volume,
)
from neuroptra.segmentation.catalogue import STRUCTURES
from neuroptra.segmentation.models import Description, Model, Output, has_gpu, python

log = logging.getLogger(__name__)

_LABELS = {item.key: item.label for item in STRUCTURES}
_NAME = "case"
_LOG_LINES = 60
# The rest of our environment stays here: it holds the keys and passwords of the server
_PASSED_ON = (
    "PATH",
    "LANG",
    "LC_ALL",
    "TZ",
    "LD_LIBRARY_PATH",
    "CUDA_HOME",
    "CUDA_VISIBLE_DEVICES",
    "CUDA_DEVICE_ORDER",
    "NVIDIA_VISIBLE_DEVICES",
    "NVIDIA_DRIVER_CAPABILITIES",
    "ROCR_VISIBLE_DEVICES",
    "HIP_VISIBLE_DEVICES",
    "OMP_NUM_THREADS",
    "MKL_NUM_THREADS",
)
# Started first, and replaced by the model at once. From then on Linux ends the model when the process
# that started it is gone, even if that was killed and could not clean up.
_GUARD = """
import ctypes, os, signal, sys
ctypes.CDLL(None).prctl(1, signal.SIGKILL, 0, 0, 0)  # PR_SET_PDEATHSIG
if os.getppid() != int(sys.argv[1]):
    os._exit(1)
try:
    os.execvp(sys.argv[2], sys.argv[2:])
except OSError as problem:
    print(problem, flush=True)
    os._exit(127)
"""
_NOT_STARTED = 127
CHECK = "Made by a trained model. Compare it with the images on every slice before you use it."


def execute(
    model: Model,
    checksum: str,
    volume: Volume,
    companions: Sequence[Companion],
    structures: Sequence[str],
    progress: Progress,
    workdir: Path | None,
    alike: Sequence[int] = (),
) -> SegmentationOutcome:
    """``alike`` says for every companion how many series of its sequence could have served."""
    with _directory(workdir) as work:
        progress.report(0.02, "Preparing the images")
        images, notes = _write_images(model.about, volume, companions, work)
        notes = [*_origin(companions, alike), *notes]
        output = work / "output"
        output.mkdir()
        _run(_command(model, images, output, work), model, work, progress)
        progress.report(0.92, "Reading the result")
        data, affine = _read_result(model, output)
        outcome = SegmentationOutcome([], [])
        for key in structures:
            described = model.output(key)
            if described is None:
                outcome.skipped.append((key, "This model does not segment it."))
                continue
            mask = _mask(model, checksum, described, data, affine, volume, companions, notes)
            if mask is None:
                outcome.skipped.append((key, f"{model.about.name} found none of it in these images."))
            else:
                outcome.masks.append(mask)
        return outcome


@contextmanager
def _directory(given: Path | None) -> Iterator[Path]:
    if given is not None:
        yield Path(tempfile.mkdtemp(prefix="model-", dir=given))
    else:
        with tempfile.TemporaryDirectory(prefix="neuroptra-model-") as path:
            yield Path(path)


# ------------------------------------------------------------------------------------- images


def _identity(image: Volume) -> dict[str, Any]:
    """What tells one series of a case from another, without anything that names the patient."""
    found = {
        "sequence": image.sequence,
        "description": image.description,
        # Given by whoever knows the database; the files themselves have no such number
        "series_id": image.metadata.get("series_id"),
        "series_number": image.metadata.get("series_number"),
        "dims": [int(size) for size in image.dims],
        "spacing_mm": [round(float(size), 3) for size in image.spacing],
    }
    return {key: value for key, value in found.items() if value not in (None, "")}


def _called(image: Volume) -> str:
    """A series in the words by which a person finds it in the case."""
    parts = [f"{image.sequence} “{image.description}”" if image.description else str(image.sequence)]
    number, day = image.metadata.get("series_number"), image.metadata.get("examination")
    if isinstance(number, int | float):
        parts.append(f"series {number:g}")
    if isinstance(day, int):
        parts.append(f"examination day {day}")
    parts.append(" × ".join(f"{size:.3g}" for size in image.spacing) + " mm")
    return ", ".join(parts)


def _origin(companions: Sequence[Companion], alike: Sequence[int]) -> list[str]:
    """Says which other series a result rests on, and where the model had a choice nobody made."""
    notes = []
    for number, companion in enumerate(companions):
        image = companion.header
        note = f"The model also read another series of this case: {_called(image)}."
        if number < len(alike) and alike[number] > 1:
            note += f" The case has {alike[number]} {image.sequence} series that fit."
            if place := image.metadata.get("whereabouts"):  # given by whoever knows the case
                note += f" This one was {place}."
            note += " Check that this one is from the examination you mean."
        notes.append(note)
    return notes


def _oriented(data: npt.NDArray[Any], affine: Affine, axes: str) -> tuple[npt.NDArray[Any], Affine]:
    """Flips axes that run closest to right, anterior and superior into the directions of a model."""
    out = affine.copy()
    for axis, (letter, usual) in enumerate(zip(axes, "RAS", strict=True)):
        if letter != usual:
            data = np.flip(data, axis)
            out[:3, 3] += out[:3, axis] * (data.shape[axis] - 1)
            out[:3, axis] *= -1
    return data, out


def _covered(volume: Volume, other: Volume) -> float:
    """Share of the field of view of a series that another one covers."""
    index = np.stack(np.meshgrid(*[np.linspace(0, n - 1, 24) for n in volume.dims], indexing="ij"), axis=-1)
    there = apply_affine(np.linalg.inv(other.affine) @ volume.affine, index)
    return float(np.all((there > -0.5) & (there < np.asarray(other.dims) - 0.5), axis=-1).mean())


def _write_images(
    about: Description, volume: Volume, companions: Sequence[Companion], work: Path
) -> tuple[list[Path], list[str]]:
    """One file per input, all on the grid of the series that is segmented."""
    folder = work / "input"
    folder.mkdir()
    paths, notes = [], []
    for number in range(len(about.inputs)):
        data = volume.data
        if number:
            companion = companions[number - 1]
            share = _covered(volume, companion.header)
            sequence = companion.header.sequence
            if share < 0.5:
                raise ImagingError(
                    "model_unsuitable",
                    f"The {sequence} images show less than half of the region of this series.",
                )
            if share < 0.95:
                notes.append(
                    f"The {sequence} images cover only {share:.0%} of this series. "
                    "Outside of them the model had to do without."
                )
            image = companion.load()
            if same_grid(image.dims, image.affine, volume.dims, volume.affine):
                data = image.data
            else:
                empty = -1024.0 if image.modality == "CT" else 0.0
                data = resample(image.data, image.affine, volume.dims, volume.affine, fill=empty)
        oriented, affine = _oriented(data, volume.affine, about.orientation)
        path = folder / f"{_NAME}_{number:04d}.nii.gz"
        nib.save(nib.Nifti1Image(oriented, affine), path)
        paths.append(path)
    return paths, notes


# ------------------------------------------------------------------------------------ process


def _command(model: Model, images: list[Path], output: Path, work: Path) -> list[str]:
    about, folder = model.about, model.folder.resolve()
    if about.format == "nnunet":
        entry = (
            "from nnunetv2.inference.predict_from_raw_data import predict_entry_point_modelfolder as run; "
            "run()"
        )
        ending = json.loads((folder / "dataset.json").read_text(encoding="utf-8")).get("file_ending")
        if ending == ".nii":
            for path in images:
                nib.save(nib.load(path), path.with_suffix(""))
                path.unlink()
        return [
            *(python(), "-c", entry),
            *("-i", str(images[0].parent), "-o", str(output), "-m", str(folder)),
            *("-f", *(str(fold) for fold in about.folds), "-chk", model.checkpoint),
            *("-device", "cuda" if has_gpu() else "cpu", "--disable_progress_bar"),
        ]
    if about.format == "monai-bundle":
        names = [str(path) for path in images]
        settings = work / "settings.json"
        arguments = {
            "meta_file": str(folder / about.meta_file),
            "config_file": str(folder / about.config_file),
            "bundle_root": str(folder),
            "output_dir": str(output),
            "dataset#data": [{about.image_key: names if len(names) > 1 else names[0]}],
            **about.overrides,
        }
        settings.write_text(json.dumps(arguments), encoding="utf-8")
        # The same as "python -m monai.bundle run", which would need one more package
        entry = "import json, sys; from monai.bundle import run; run(**json.load(open(sys.argv[1])))"
        return [python(), "-c", entry, str(settings)]
    values = {
        "{python}": python(),
        "{model}": str(folder),
        "{input}": str(images[0]),
        "{output}": str(output / "result.nii.gz"),
        "{device}": "cuda" if has_gpu() else "cpu",
        **{f"{{input_{number}}}": str(path) for number, path in enumerate(images)},
    }
    command = []
    for part in about.command:
        for placeholder, value in values.items():
            part = part.replace(placeholder, value)
        command.append(part)
    return command


def _environment(work: Path) -> dict[str, str]:
    home = work / "home"
    home.mkdir()
    return {
        **{name: os.environ[name] for name in _PASSED_ON if name in os.environ},
        "HOME": str(home),
        "TMPDIR": str(home),
        "PYTHONDONTWRITEBYTECODE": "1",
        "PYTHONNOUSERSITE": "1",
        "PYTHONUNBUFFERED": "1",
        # Models work with what is installed; nothing is downloaded or reported while they run
        "HF_HUB_OFFLINE": "1",
        "TRANSFORMERS_OFFLINE": "1",
        "WANDB_MODE": "disabled",
        "MPLCONFIGDIR": str(home),
        "nnUNet_raw": str(home),
        "nnUNet_preprocessed": str(home),
        "nnUNet_results": str(home),
    }


def _guarded(command: list[str]) -> list[str]:
    if sys.platform != "linux":
        return command
    return [sys.executable, "-I", "-S", "-c", _GUARD, str(os.getpid()), *command]


def _run(command: list[str], model: Model, work: Path, progress: Progress) -> None:
    about = model.about
    record = work / "log.txt"
    began = time.monotonic()
    with record.open("wb") as sink:
        try:
            process = subprocess.Popen(  # noqa: S603 - a program the administrator has installed
                _guarded(command),
                cwd=model.folder,
                env=_environment(work),
                stdin=subprocess.DEVNULL,
                stdout=sink,
                stderr=subprocess.STDOUT,
                start_new_session=True,
            )
        except OSError as problem:
            log.error("Model %s cannot be started: %s", about.id, problem)
            raise _failure(about, "It could not be started.") from problem
        try:
            while True:
                try:
                    code = process.wait(timeout=1.0)
                    break
                except subprocess.TimeoutExpired:
                    elapsed = time.monotonic() - began
                if elapsed > about.timeout_minutes * 60:
                    log.error("Model %s was stopped after %.0f minutes", about.id, about.timeout_minutes)
                    raise _failure(about, f"It did not finish within {about.timeout_minutes:g} minutes.")
                # A model does not say how far it is, so the bar slows down and the time is shown
                clock = f"{int(elapsed) // 60}:{int(elapsed) % 60:02d}"
                share = 1 - math.exp(-elapsed / 90)
                progress.report(0.05 + 0.85 * share, f"Running {about.name}, {clock} min")
        finally:
            _stop(process)
    if code:
        lines = record.read_text(encoding="utf-8", errors="replace").splitlines()[-_LOG_LINES:]
        log.error("Model %s ended with code %d:\n%s", about.id, code, "\n".join(lines))
        if code == _NOT_STARTED:
            raise _failure(about, "It could not be started.")
        if any("out of memory" in line.lower() for line in lines) or code in (-signal.SIGKILL, 137):
            raise _failure(about, "It ran out of memory.")
        raise _failure(about, "It stopped with an error.")


def _stop(process: subprocess.Popen[bytes]) -> None:
    """Ends the process with everything it has started."""
    for step, patience in ((signal.SIGTERM, 5.0), (signal.SIGKILL, 5.0)):
        try:
            os.killpg(process.pid, step)
        except (ProcessLookupError, PermissionError):
            return
        try:
            process.wait(timeout=patience)
        except subprocess.TimeoutExpired:
            continue


def _failure(about: Description, what: str) -> ImagingError:
    text = f"{about.name} gave no result. {what} Your administrator finds the details in the server log."
    return ImagingError("model_failed", text)


# ------------------------------------------------------------------------------------- result


def _read_result(model: Model, folder: Path) -> tuple[npt.NDArray[Any], Affine]:
    files = [path for path in folder.rglob("*") if path.name.endswith((".nii", ".nii.gz")) and path.is_file()]
    if len(files) != 1:
        log.error("Model %s wrote %d images instead of one", model.about.id, len(files))
        raise _failure(model.about, "It did not write a segmentation.")
    try:
        image = nib.load(files[0])
        data = np.asanyarray(image.dataobj)
        affine = np.asarray(image.affine, dtype=np.float64)
        if data.ndim == 5 and data.shape[3] == 1:  # NIfTI keeps channels in the fifth dimension
            data = data[:, :, :, 0]
        if data.ndim not in (3, 4) or not np.isfinite(affine).all():
            raise ValueError(f"unexpected shape {data.shape}")
        return canonicalize(data, affine)
    except Exception as problem:
        log.error("The result of model %s cannot be read: %s", model.about.id, problem)
        raise _failure(model.about, "Its result cannot be read.") from problem


def _mask(
    model: Model,
    checksum: str,
    described: Output,
    data: npt.NDArray[Any],
    affine: Affine,
    volume: Volume,
    companions: Sequence[Companion],
    notes: list[str],
) -> Mask | None:
    about = model.about
    confidence = None
    if described.labels is not None:
        if data.ndim == 4 and data.shape[3] != 1:
            raise _failure(about, "Its result has several channels, but its description names labels.")
        found = np.isin(np.rint(data if data.ndim == 3 else data[..., 0]), described.labels)
        source = {"labels": described.labels}
    else:
        channels = data if data.ndim == 4 else data[..., None]
        wanted = [described.channel or 0, *described.without_channels]
        if max(wanted) >= channels.shape[3]:
            raise _failure(about, "Its result has fewer channels than its description says.")
        values = channels[..., wanted[0]]
        found = values > 0.5
        for channel in wanted[1:]:
            found &= channels[..., channel] <= 0.5
        source = {"channel": described.channel, "without_channels": described.without_channels}
        inside = values[found]
        if inside.size and float(inside.min()) < 0.999 and float(values.max()) <= 1.001:
            basis = "Mean probability the model gave to the voxels it marked. Models are often too certain."
            confidence = round(float(inside.mean(dtype=np.float64)), 3), basis
    mask, resampled = place(found.astype(np.uint8), affine, volume.dims, volume.affine)
    if not mask.any():
        if found.any():
            raise _failure(about, "Its result lies outside of the images.")
        return None
    limits = [*about.limitations, *described.limitations, *notes, CHECK]
    if resampled:
        limits.insert(-1, "The model worked on another grid. Its result was transferred to these images.")
    return Mask(
        data=np.ascontiguousarray(mask),
        name=described.name or _LABELS[described.structure],
        structure=described.structure,
        method="automated",
        algorithm={
            "name": about.name,
            "version": about.version,
            "kind": "ai_model",
            "params": {
                "model": about.id,
                "images": [volume.sequence, *(item.header.sequence for item in companions)],
                "inputs": [_identity(volume), *(_identity(item.header) for item in companions)],
                "files_sha256": checksum,
                **source,
            },
        },
        confidence=confidence,
        limitations=limits,
    )
