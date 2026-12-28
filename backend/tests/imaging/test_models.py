"""Installed AI models: descriptions, what they are offered for, and running them for real.

The models here are small programs that mark bright voxels. They go through exactly the same
steps as trained ones: files in, a process of its own, files out.
"""

from __future__ import annotations

import hashlib
import json
import logging
import os
import subprocess
import sys
import textwrap
import time
import venv
from collections.abc import Callable
from pathlib import Path
from typing import Any

import nibabel as nib
import numpy as np
import pytest
from imaging_helpers import ball, dice

from neuroptra.imaging.types import Cancelled, Companion, ImagingError, NullProgress, Volume
from neuroptra.segmentation import models

RIGHT, FRONT = (40.0, 0.0, 0.0), (0.0, 45.0, 10.0)

# Marks voxels above 500 as label 1 and above 900 as label 2
THRESHOLD = """
import sys, nibabel as nib, numpy as np
image = nib.load(sys.argv[1])
data = np.asarray(image.dataobj)
labels = (data > 500).astype(np.uint8) + (data > 900)
nib.save(nib.Nifti1Image(labels, image.affine), sys.argv[2])
"""
ABOUT = {
    "id": "bright",
    "name": "Bright spots",
    "version": "1.2",
    "format": "command",
    "license": "Test only",
    "intended_use": "Tests",
    "inputs": [{"sequences": ["T1C"]}],
    "outputs": [
        {"structure": "edema", "labels": [1]},
        {"structure": "tumor", "name": "Bright tumor", "labels": [2]},
    ],
    "limitations": ["Only marks what is bright."],
    "command": ["{python}", "{model}/run.py", "{input}", "{output}"],
}

Install = Callable[..., Path]


@pytest.fixture
def install(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Install:
    """Puts a model into the folder of installed models."""
    store = tmp_path / "models"
    store.mkdir()
    monkeypatch.setenv(models.MODELS_DIR, str(store))
    models._answers.clear()

    def add(program: str = THRESHOLD, folder: str = "bright", **changes: Any) -> Path:
        place = store / folder
        place.mkdir(mode=0o755)
        (place / "run.py").write_text(textwrap.dedent(program))
        about = {key: value for key, value in {**ABOUT, **changes}.items() if value is not None}
        (place / models.DESCRIPTION).write_text(json.dumps(about))
        return place

    return add


def _volume(
    sequence: str = "T1C", spacing: float = 2.0, dims: tuple[int, int, int] = (90, 100, 70)
) -> Volume:
    """Two bright balls on an oblique grid, the one on the right brighter than the one in front."""
    turn = np.array([[0.98, -0.199, 0], [0.199, 0.98, 0], [0, 0, 1.0]])
    affine = np.eye(4)
    affine[:3, :3] = turn * spacing
    affine[:3, 3] = -affine[:3, :3] @ ((np.array(dims) - 1) / 2)
    data = np.full(dims, 100, dtype=np.int16)
    data[ball(dims, affine, FRONT, 14) > 0] = 700
    data[ball(dims, affine, RIGHT, 14) > 0] = 1000
    return Volume(data, affine, "MR", sequence, "header")  # type: ignore[arg-type]


def _registry() -> dict[str, Any]:
    [entry] = models.model_registry()
    return entry


def test_nothing_is_installed_by_default(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    monkeypatch.delenv(models.MODELS_DIR, raising=False)
    assert models.model_registry() == []
    assert models.offers(_volume()) == {}
    monkeypatch.setenv(models.MODELS_DIR, str(tmp_path / "missing"))
    assert models.model_registry() == []


def _alive(pid: int) -> bool:
    try:
        # A killed process stays in the table until somebody asks for its exit code.
        return Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()[0] != "Z"
    except FileNotFoundError:
        return False


@pytest.mark.skipif(sys.platform != "linux", reason="uses a function of Linux")
def test_a_model_ends_with_the_process_that_started_it(tmp_path: Path) -> None:
    """A worker that runs out of memory is killed and cannot clean up. The model must not live on."""
    note = tmp_path / "pid"
    waits = f"import os, time; open({str(note)!r}, 'w').write(str(os.getpid())); time.sleep(60)"
    starts = (
        "import subprocess, sys; from neuroptra.segmentation.model_process import _guarded; "
        f"subprocess.Popen(_guarded([sys.executable, '-c', {waits!r}]), start_new_session=True).wait()"
    )
    with subprocess.Popen([sys.executable, "-c", starts]) as worker:
        deadline = time.monotonic() + 30
        while not (note.exists() and note.read_text()) and time.monotonic() < deadline:
            time.sleep(0.05)
        model = int(note.read_text())
        assert _alive(model)
        worker.kill()
    while _alive(model) and time.monotonic() < deadline:
        time.sleep(0.05)
    assert not _alive(model)


def test_the_checksum_covers_program_and_description(install: Install) -> None:
    place = install()
    [entry] = models._entries()
    assert entry.model
    first = models.check_files(entry.model)
    (place / "run.py").write_text(THRESHOLD.replace("900", "901"))
    assert models.check_files(entry.model) != first


def test_a_model_is_listed_and_offered_for_series_it_was_made_for(install: Install) -> None:
    install()
    assert _registry() == {
        "id": "bright",
        "name": "Bright spots",
        "version": "1.2",
        "structures": ["edema", "tumor"],
        "required_sequences": ["T1C"],
        "available": True,
        "reason": "",
        "license": "Test only",
        "intended_use": "Tests",
        "source": None,  # its description does not name one
    }
    assert models.offers(_volume()) == {"edema": "bright", "tumor": "bright"}
    assert models.offers(_volume("T2")) == {}
    assert models.offers(_volume(spacing=7.0)) == {}, "too coarse"
    assert models.offers(_volume(dims=(90, 100, 20))) == {}, "too small a region"
    moving = _volume()
    moving.data = np.repeat(moving.data[..., None], 3, axis=3)
    assert models.offers(moving) == {}, "a time series"


def test_masks_come_back_in_the_right_place_with_their_origin(install: Install, tmp_path: Path) -> None:
    install()
    volume = _volume()
    work = tmp_path / "work"
    work.mkdir()
    outcome = models.run("bright", volume, ["tumor", "edema", "skull"], NullProgress(), workdir=work)
    assert outcome.skipped == [("skull", "This model does not segment it.")]
    tumor, edema = outcome.masks
    assert np.array_equal(tumor.data, ball(volume.dims, volume.affine, RIGHT, 14))
    assert np.array_equal(edema.data, ball(volume.dims, volume.affine, FRONT, 14))
    assert (tumor.name, tumor.structure, tumor.method) == ("Bright tumor", "tumor", "automated")
    assert edema.name == "Edema" or edema.name.startswith("Peritumoral")
    assert tumor.algorithm is not None
    assert (tumor.algorithm["kind"], tumor.algorithm["version"]) == ("ai_model", "1.2")
    assert tumor.algorithm["params"]["labels"] == [2]
    assert tumor.confidence is None, "a label map says nothing about certainty"
    assert "Only marks what is bright." in tumor.limitations
    assert any("Compare it with the images" in text for text in tumor.limitations)


@pytest.mark.parametrize("orientation", ["RAS", "LPS", "LAI"])
def test_the_model_gets_the_orientation_it_expects(install: Install, orientation: str) -> None:
    check = f'assert "".join(nib.aff2axcodes(image.affine)) == "{orientation}"'
    install(f"{THRESHOLD}{check}", orientation=orientation)
    volume = _volume()
    [mask] = models.run("bright", volume, ["tumor"], NullProgress()).masks
    assert np.array_equal(mask.data, ball(volume.dims, volume.affine, RIGHT, 14))


def test_a_result_on_another_grid_is_transferred_and_says_so(install: Install) -> None:
    program = """
        import sys, nibabel as nib, numpy as np
        from nibabel.processing import resample_from_to
        image = nib.load(sys.argv[1])
        grid = np.diag([1.5, 1.5, 1.5, 1.0])
        grid[:3, 3] = -90
        fine = resample_from_to(image, ((120, 120, 120), grid), order=1)
        labels = (np.asarray(fine.dataobj) > 550).astype(np.uint8)
        nib.save(nib.Nifti1Image(labels, grid), sys.argv[2])
    """
    install(program, outputs=[{"structure": "tumor", "labels": [1]}])
    volume = _volume()
    [mask] = models.run("bright", volume, ["tumor"], NullProgress()).masks
    truth = ball(volume.dims, volume.affine, RIGHT, 14) | ball(volume.dims, volume.affine, FRONT, 14)
    assert dice(mask.data, truth) > 0.93
    assert any("another grid" in text for text in mask.limitations)


def test_several_sequences_are_brought_onto_one_grid(install: Install) -> None:
    program = """
        import sys, nibabel as nib, numpy as np
        t1c, flair = (nib.load(path) for path in sys.argv[1:3])
        assert np.allclose(t1c.affine, flair.affine) and t1c.shape == flair.shape
        both = (np.asarray(t1c.dataobj) > 500) & (np.asarray(flair.dataobj) > 500)
        nib.save(nib.Nifti1Image(both.astype(np.uint8), t1c.affine), sys.argv[3])
    """
    install(
        program,
        inputs=[{"sequences": ["T1C"]}, {"sequences": ["FLAIR", "T2"]}],
        outputs=[{"structure": "tumor", "labels": [1]}],
        command=["{python}", "{model}/run.py", "{input_0}", "{input_1}", "{output}"],
    )
    assert _registry()["required_sequences"] == ["T1C", "FLAIR or T2"]
    volume = _volume()
    # Only the ball on the right is bright here, on a finer grid without rotation
    affine = np.diag([1.5, 1.5, 1.5, 1.0])
    affine[:3, 3] = -100
    dims = (134, 134, 134)
    flair = Volume(ball(dims, affine, RIGHT, 14).astype(np.int16) * 900, affine, "MR", "FLAIR", "header")
    t2 = Volume(np.zeros(dims, np.int16), affine, "MR", "T2", "header")
    loaded = []

    def companion(image: Volume) -> Companion:
        header = Volume(
            np.broadcast_to(np.int16(0), image.dims), image.affine, "MR", image.sequence, "header"
        )
        return Companion(header, lambda: loaded.append(image.sequence) or image)

    assert models.offers(volume) == {}
    assert models.offers(volume, [t2, flair]) == {"tumor": "bright"}
    with pytest.raises(ImagingError, match="needs T1C, FLAIR or T2 of the same patient"):
        models.run("bright", volume, ["tumor"], NullProgress())
    outcome = models.run("bright", volume, ["tumor"], NullProgress(), [companion(t2), companion(flair)])
    [mask] = outcome.masks
    assert loaded == ["FLAIR"], "the preferred sequence, and only that"
    assert dice(mask.data, ball(volume.dims, volume.affine, RIGHT, 14)) > 0.93
    assert mask.algorithm is not None and mask.algorithm["params"]["images"] == ["T1C", "FLAIR"]

    # An image of another region is no help
    flair.affine = affine.copy()
    flair.affine[2, 3] += 150
    with pytest.raises(ImagingError, match="less than half"):
        models.run("bright", volume, ["tumor"], NullProgress(), [companion(flair)])


def test_probabilities_give_a_confidence(install: Install) -> None:
    program = """
        import sys, nibabel as nib, numpy as np
        image = nib.load(sys.argv[1])
        data = np.asarray(image.dataobj)
        whole = np.where(data > 500, 0.8, 0.1)
        core = np.where(data > 900, 0.9, 0.2)
        both = np.stack([core, whole], axis=-1).astype(np.float32)
        nib.save(nib.Nifti1Image(both, image.affine), sys.argv[2])
    """
    outputs = [
        {"structure": "tumor", "channel": 0},
        {"structure": "edema", "channel": 1, "without_channels": [0]},
    ]
    install(program, outputs=outputs)
    volume = _volume()
    tumor, edema = models.run("bright", volume, ["tumor", "edema"], NullProgress()).masks
    assert np.array_equal(tumor.data, ball(volume.dims, volume.affine, RIGHT, 14))
    assert np.array_equal(edema.data, ball(volume.dims, volume.affine, FRONT, 14))
    assert tumor.confidence is not None and tumor.confidence[0] == pytest.approx(0.9)
    assert edema.confidence is not None and edema.confidence[0] == pytest.approx(0.8)
    assert "too certain" in tumor.confidence[1]


def test_what_a_model_does_not_find_is_skipped(install: Install) -> None:
    install()
    volume = _volume()
    volume.data[volume.data > 900] = 100
    outcome = models.run("bright", volume, ["tumor"], NullProgress())
    assert outcome.masks == []
    assert outcome.skipped == [("tumor", "Bright spots found none of it in these images.")]


@pytest.mark.parametrize(
    ("changes", "expected"),
    [
        ({"outputs": [{"structure": "gyrus", "labels": [1]}]}, "'gyrus' is not a structure"),
        ({"outputs": [{"structure": "tumor"}]}, "either labels or a channel"),
        ({"inputs": [{"sequences": ["T9"]}]}, "inputs.0.sequences.0"),
        ({"license": None}, "license: Field required"),
        ({"commands": ["x"]}, "commands: Extra inputs"),
        ({"command": None}, "a command is needed"),
        ({"command": ["no-such-program-anywhere"]}, "no-such-program-anywhere is not installed"),
        ({"files": {"weights.bin": "0" * 64}}, "weights.bin is missing"),
        ({"files": {"../../secret": "0" * 64}}, "outside the folder"),
        ({"format": "nnunet", "command": None}, "dataset.json is missing"),
    ],
)
def test_a_wrong_description_is_explained(install: Install, changes: dict[str, Any], expected: str) -> None:
    install(**changes)
    entry = _registry()
    assert not entry["available"]
    assert expected in entry["reason"]
    assert models.offers(_volume()) == {}


def test_unreadable_and_unsafe_folders(install: Install) -> None:
    broken = install(folder="a")
    (broken / models.DESCRIPTION).write_text("{")
    install(folder="b", id="open").chmod(0o777)
    install(folder="c")
    install(folder="d")
    found = {entry["name"]: entry["reason"] for entry in models.model_registry()}
    assert "cannot be read" in found["a"]
    assert "Everybody on the server can change" in found["b"]
    assert found["Bright spots"] == ""
    assert "already has the id 'bright'" in found["d"]


def test_the_model_with_the_highest_priority_is_offered(install: Install) -> None:
    install(folder="a", id="first")
    install(folder="b", id="second", priority=5, outputs=[{"structure": "tumor", "labels": [1]}])
    assert models.offers(_volume()) == {"tumor": "second", "edema": "first"}


def test_changed_files_are_noticed(install: Install) -> None:
    place = install()
    weights = place / "weights.bin"
    weights.write_bytes(b"trained")
    about = {**ABOUT, "files": {"weights.bin": hashlib.sha256(b"trained").hexdigest()}}
    (place / models.DESCRIPTION).write_text(json.dumps(about))
    volume = _volume()
    [mask] = models.run("bright", volume, ["tumor"], NullProgress()).masks
    assert mask.algorithm is not None and len(mask.algorithm["params"]["files_sha256"]) == 64
    weights.write_bytes(b"other weights")
    with pytest.raises(ImagingError, match="were changed after it was installed"):
        models.run("bright", volume, ["tumor"], NullProgress())


def test_a_crash_is_reported_without_details(install: Install, caplog: pytest.LogCaptureFixture) -> None:
    install("raise SystemExit('the weights of /srv/secret are damaged')")
    with caplog.at_level(logging.ERROR), pytest.raises(ImagingError) as problem:
        models.run("bright", _volume(), ["tumor"], NullProgress())
    assert problem.value.code == "model_failed"
    assert "secret" not in problem.value.message
    assert "/srv/secret are damaged" in caplog.text

    (Path(os.environ[models.MODELS_DIR]) / "bright" / "run.py").write_text(
        "raise SystemExit('CUDA out of memory. Tried to allocate')"
    )
    with pytest.raises(ImagingError, match="ran out of memory"):
        models.run("bright", _volume(), ["tumor"], NullProgress())


@pytest.mark.parametrize(
    ("program", "expected"),
    [
        ("pass", "did not write a segmentation"),
        ("import sys; open(sys.argv[2], 'w').write('nothing')", "cannot be read"),
    ],
)
def test_a_missing_or_broken_result(install: Install, program: str, expected: str) -> None:
    install(program)
    with pytest.raises(ImagingError, match=expected):
        models.run("bright", _volume(), ["tumor"], NullProgress())


def test_a_result_far_away_is_refused(install: Install) -> None:
    program = """
        import sys, nibabel as nib, numpy as np
        grid = np.eye(4)
        grid[:3, 3] = 900
        nib.save(nib.Nifti1Image(np.full((20, 20, 20), 2, np.uint8), grid), sys.argv[2])
    """
    install(program)
    with pytest.raises(ImagingError, match="outside of the images"):
        models.run("bright", _volume(), ["tumor"], NullProgress())


def test_cancelling_ends_the_model_and_everything_it_started(install: Install, tmp_path: Path) -> None:
    note = tmp_path / "started"
    program = f"""
        import subprocess, sys, time
        child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"])
        open({str(note)!r}, "w").write(str(child.pid))
        time.sleep(60)
    """
    install(program)

    class Impatient(NullProgress):
        def report(self, fraction: float, stage: str) -> None:
            if stage.startswith("Running") and note.exists() and note.read_text():
                raise Cancelled

    began = time.monotonic()
    work = tmp_path / "work"
    work.mkdir()
    with pytest.raises(Cancelled):
        models.run("bright", _volume(), ["tumor"], Impatient(), workdir=work)
    assert time.monotonic() - began < 20
    for _ in range(50):
        state = subprocess.run(["ps", "-o", "stat=", "-p", note.read_text()], capture_output=True, text=True)
        if not state.stdout.strip() or state.stdout.startswith("Z"):
            break
        time.sleep(0.1)
    else:
        pytest.fail("a process of the model is still running")


def test_a_model_that_takes_too_long_is_stopped(install: Install) -> None:
    install("import time; time.sleep(60)", timeout_minutes=0.02)
    with pytest.raises(ImagingError, match="did not finish within"):
        models.run("bright", _volume(), ["tumor"], NullProgress())


def test_keys_of_the_server_stay_with_the_server(install: Install, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("NEUROPTRA_MASTER_KEY", "secret")
    monkeypatch.setenv("DATABASE_PASSWORD", "secret")
    check = "import os; assert 'secret' not in os.environ.values() and 'PATH' in os.environ"
    install(f"{THRESHOLD}{check}")
    assert models.run("bright", _volume(), ["tumor"], NullProgress()).masks


def test_workers_decide_themselves_what_they_can_run(
    install: Install, monkeypatch: pytest.MonkeyPatch
) -> None:
    install(gpu="required")
    monkeypatch.setattr(models, "has_gpu", lambda: False)
    assert "graphics processor" in _registry()["reason"]
    monkeypatch.setenv("NEUROPTRA_JOB_BACKEND", "celery")
    entry = _registry()
    assert entry["available"] and entry["reason"] == "Runs on the background workers."
    with pytest.raises(ImagingError, match="graphics processor"):
        models.run("bright", _volume(), ["tumor"], NullProgress())


# --------------------------------------------------------------------- MONAI bundles and nnU-Net


@pytest.fixture(scope="module")
def other_python(tmp_path_factory: pytest.TempPathFactory) -> Path:
    """An interpreter with stand-ins for the AI libraries that understand the same arguments."""
    home = tmp_path_factory.mktemp("python")
    venv.create(home, system_site_packages=True, with_pip=False, symlinks=True)
    [site] = home.glob("lib/python*/site-packages")
    for name in ("torch", "ignite"):
        (site / f"{name}.py").write_text("")
    bundle = site / "monai" / "bundle"
    bundle.mkdir(parents=True)
    (site / "monai" / "__init__.py").write_text("")
    (bundle / "__init__.py").write_text(
        textwrap.dedent("""
        import json
        from pathlib import Path
        import nibabel as nib, numpy as np
        def run(*, meta_file, config_file, bundle_root, output_dir, **changes):
            assert json.loads(Path(meta_file).read_text())["version"] == "0.1"
            assert Path(bundle_root, "models", "model.pt").exists()
            config = {**json.loads(Path(config_file).read_text()), **changes}
            assert config["threshold"] == 500
            [item] = config["dataset#data"]
            image = nib.load(item["image"])
            data = np.asarray(image.dataobj)
            result = np.stack([data > 900, data > config["threshold"]], axis=-1).astype(np.float32)
            out = Path(output_dir, "case_0000")
            out.mkdir(parents=True)
            nib.save(nib.Nifti1Image(result, image.affine), out / "case_0000_trans.nii.gz")
        """)
    )
    inference = site / "nnunetv2" / "inference"
    inference.mkdir(parents=True)
    (site / "nnunetv2" / "__init__.py").write_text("")
    (inference / "__init__.py").write_text("")
    (inference / "predict_from_raw_data.py").write_text(
        textwrap.dedent("""
        import argparse
        from pathlib import Path
        import nibabel as nib, numpy as np
        def predict_entry_point_modelfolder():
            parser = argparse.ArgumentParser()
            for name in ("-i", "-o", "-m", "-chk", "-device"):
                parser.add_argument(name, required=True)
            parser.add_argument("-f", nargs="+", required=True)
            parser.add_argument("--disable_progress_bar", action="store_true", required=True)
            options = parser.parse_args()
            assert options.device in ("cpu", "cuda") and options.f == ["0", "2"]
            for fold in options.f:
                assert Path(options.m, f"fold_{fold}", options.chk).exists()
            [path] = Path(options.i).glob("*_0000.nii")
            image = nib.load(path)
            data = np.asarray(image.dataobj)
            labels = (data > 500).astype(np.uint8) + (data > 900)
            nib.save(nib.Nifti1Image(labels, image.affine), Path(options.o, path.name.replace("_0000", "")))
        """)
    )
    return home / "bin" / "python"


def test_a_monai_bundle(install: Install, other_python: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    changes = {
        "format": "monai-bundle",
        "command": None,
        "overrides": {"threshold": 500},
        "outputs": [
            {"structure": "tumor", "channel": 0},
            {"structure": "edema", "channel": 1, "without_channels": [0]},
        ],
    }
    place = install(**changes)
    for name in ("configs", "models"):
        (place / name).mkdir()
    (place / "models" / "model.pt").write_bytes(b"weights")
    (place / "configs" / "inference.json").write_text(json.dumps({"threshold": 1, "dataset": {"data": []}}))
    meta = {"version": "0.1", "network_data_format": {"inputs": {"image": {"num_channels": 1}}}}
    (place / "configs" / "metadata.json").write_text(json.dumps(meta))
    monkeypatch.setenv(models.MODELS_PYTHON, sys.executable)
    assert "Python packages are missing: torch, monai, ignite" in _registry()["reason"]
    monkeypatch.setenv(models.MODELS_PYTHON, str(place / "no-python"))
    assert "interpreter for AI models does not work" in _registry()["reason"]

    monkeypatch.setenv(models.MODELS_PYTHON, str(other_python))
    assert _registry()["available"], _registry()["reason"]
    volume = _volume()
    tumor, edema = models.run("bright", volume, ["tumor", "edema"], NullProgress()).masks
    assert np.array_equal(tumor.data, ball(volume.dims, volume.affine, RIGHT, 14))
    assert np.array_equal(edema.data, ball(volume.dims, volume.affine, FRONT, 14))
    assert tumor.confidence is None, "channels of zeros and ones are not probabilities"

    meta["network_data_format"]["inputs"]["image"]["num_channels"] = 4
    (place / "configs" / "metadata.json").write_text(json.dumps(meta))
    assert "needs 4 images" in _registry()["reason"]


@pytest.mark.parametrize("ending", ["pth", "safetensors"])
def test_an_nnunet_result_folder(
    install: Install, other_python: Path, monkeypatch: pytest.MonkeyPatch, ending: str
) -> None:
    place = install(format="nnunet", command=None, folds=[0, 2])
    for fold in (0, 2):
        (place / f"fold_{fold}").mkdir()
        (place / f"fold_{fold}" / f"checkpoint_final.{ending}").write_bytes(b"weights")
    (place / "plans.json").write_text("{}")
    dataset = {
        "channel_names": {"0": "T1C"},
        "labels": {"background": 0, "edema": 1, "whole": [1, 2]},
        "file_ending": ".nii",
    }
    (place / "dataset.json").write_text(json.dumps(dataset))
    monkeypatch.setenv(models.MODELS_PYTHON, str(other_python))
    assert _registry()["available"], _registry()["reason"]
    volume = _volume()
    tumor, edema = models.run("bright", volume, ["tumor", "edema"], NullProgress()).masks
    assert np.array_equal(tumor.data, ball(volume.dims, volume.affine, RIGHT, 14))
    assert np.array_equal(edema.data, ball(volume.dims, volume.affine, FRONT, 14))

    for change, expected in (
        ({"labels": {"background": 0, "edema": 1}}, "no label 2"),
        ({"file_ending": ".mha"}, "Only NIfTI"),
        ({"channel_names": {"0": "T1C", "1": "T2"}}, "needs 2 images"),
        ({"labels": None}, "cannot be read"),
    ):
        (place / "dataset.json").write_text(json.dumps({**dataset, **change}))
        assert expected in _registry()["reason"]


def test_images_reach_the_model_unchanged(install: Install, tmp_path: Path) -> None:
    """Every voxel and its place, for whole numbers and for fractions."""
    copy = tmp_path / "copy.nii.gz"
    install(f"import shutil, sys\nshutil.copy(sys.argv[1], {str(copy)!r})\n{THRESHOLD}")
    for dtype in (np.int16, np.float32):
        volume = _volume()
        volume.data = volume.data.astype(dtype) + dtype(0.25 if dtype is np.float32 else 0)
        models.run("bright", volume, ["tumor"], NullProgress())
        image = nib.load(copy)
        assert image.get_data_dtype() == dtype
        assert np.array_equal(np.asarray(image.dataobj), volume.data)
        np.testing.assert_allclose(image.affine, volume.affine, atol=1e-5)
