"""Defects found in a review of the automatic segmentation: names, trained models and CT."""

from __future__ import annotations

import hashlib
import json
from pathlib import Path
from typing import Any

import numpy as np
import pytest
from imaging_helpers import ball, dice, world
from scipy.spatial.transform import Rotation
from test_auto_ct import BONE, BRAIN, DENSITY, grid, head, scan

from neuroptra.imaging.types import Cancelled, Companion, ImagingError, NullProgress, Volume
from neuroptra.segmentation import auto, ct, models
from neuroptra.segmentation.atlas import SCALE, VENTRICLES, below_foramen, cavity_shape, distance_to
from neuroptra.segmentation.catalogue import structure_from_name
from neuroptra.segmentation.fields import Scan

# --------------------------------------------------------------------------------- names of masks


@pytest.mark.parametrize(
    ("name", "structure"),
    [
        # Bones, sinuses, vessels, muscles, gyri and horns are named after the lobe they lie at
        ("temporal bone left", "custom"),
        ("Temporal_Bone_R", "custom"),
        ("left parietal bone", "custom"),
        ("frontal sinus right", "custom"),
        ("frontal_bone_flap_right", "custom"),
        ("occipital condyle L", "custom"),
        ("temporal horn right", "custom"),
        ("left frontal horn", "custom"),
        ("left temporal muscle", "custom"),
        ("superior temporal gyrus left", "custom"),
        ("ctx-lh-superiorfrontal", "custom"),
        ("left frontal cortex", "custom"),
        ("left frontal ROI", "custom"),
        ("left hemisphere temporal gyrus", "custom"),
        ("Left temporal lobe white matter", "custom"),
        ("superficial temporal artery left", "arteries"),
        ("parietal emissary vein left", "veins"),
        # A head is not its skin
        ("CT head", "custom"),
        ("Head mask", "custom"),
        ("femoral head left", "custom"),
        ("caudate head", "custom"),
    ],
)
def test_a_name_that_only_mentions_a_lobe_is_not_a_lobe(name: str, structure: str) -> None:
    assert structure_from_name(name) == structure


@pytest.mark.parametrize(
    ("name", "structure"),
    [
        ("Left frontal lobe", "frontal_lobe_left"),
        ("frontal lobe, right", "frontal_lobe_right"),
        ("Temporal_Lobe_R", "temporal_lobe_right"),
        ("left_parietal_lobe_mask", "parietal_lobe_left"),
        ("occipital L", "occipital_lobe_left"),
        ("lh frontal", "frontal_lobe_left"),
        ("insula left", "insular_lobe_left"),
        ("Right insular cortex", "insular_lobe_right"),
        ("ctx-rh-insula", "insular_lobe_right"),
        ("left hemisphere temporal lobe", "temporal_lobe_left"),
        ("Left cerebral hemisphere", "hemisphere_left"),
        ("scalp", "scalp"),
        ("Skin surface", "scalp"),
    ],
)
def test_lobes_and_skin_are_still_recognized(name: str, structure: str) -> None:
    assert structure_from_name(name) == structure


# --------------------------------------------------------------------------------- trained models

ABOUT = {
    "id": "bright",
    "name": "Bright spots",
    "version": "1.2",
    "format": "command",
    "license": "Test only",
    "intended_use": "Tests",
    "inputs": [{"sequences": ["T1C"]}],
    "outputs": [{"structure": "tumor", "labels": [1]}],
    "command": ["{python}", "{model}/run.py", "{input}", "{output}"],
}


@pytest.fixture
def installed(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    """The folder of one installed model, still without a description."""
    store = tmp_path / "models"
    place = store / "bright"
    place.mkdir(parents=True, mode=0o755)
    monkeypatch.setenv(models.MODELS_DIR, str(store))
    models._answers.clear()
    return place


def _described(place: Path, **changes: Any) -> models.Model:
    about = {key: value for key, value in {**ABOUT, **changes}.items() if value is not None}
    (place / models.DESCRIPTION).write_text(json.dumps(about))
    [entry] = [item for item in models._entries() if item.folder == place]
    assert entry.model is not None, entry.problem
    return entry.model


def _bundle(place: Path, **changes: Any) -> models.Model:
    for name in ("configs", "models"):
        (place / name).mkdir()
    (place / "models" / "model.pt").write_bytes(b"weights")
    (place / "configs" / "inference.json").write_text("{}")
    (place / "configs" / "metadata.json").write_text("{}")
    return _described(place, format="monai-bundle", command=None, **changes)


def test_the_checksum_of_a_bundle_without_listed_files_covers_its_weights(installed: Path) -> None:
    model = _bundle(installed)
    first = models.check_files(model)
    assert models.check_files(model) == first
    (installed / "models" / "model.pt").write_bytes(b"other weights")
    assert models.check_files(model) != first


def test_the_checksum_of_a_command_without_listed_files_covers_what_it_may_read(installed: Path) -> None:
    (installed / "run.py").write_text("")
    (installed / "weights.bin").write_bytes(b"trained")
    model = _described(installed)
    first = models.check_files(model)
    (installed / "weights.bin").write_bytes(b"trained again")
    second = models.check_files(model)
    assert second != first
    # What Python keeps of a run and hidden files are no part of the model
    (installed / "__pycache__").mkdir()
    (installed / "__pycache__" / "helper.cpython-313.pyc").write_bytes(b"compiled")
    (installed / ".DS_Store").write_bytes(b"seen")
    assert models.check_files(model) == second
    (installed / "more").mkdir()
    (installed / "more" / "second.bin").write_bytes(b"added")
    assert models.check_files(model) != second


def test_files_that_are_not_listed_count_as_well(installed: Path) -> None:
    """A result must tell every state of a model from the others. Only a listed file can be called wrong."""
    (installed / "run.py").write_text("")
    (installed / "weights.bin").write_bytes(b"trained")
    model = _described(installed, files={"weights.bin": hashlib.sha256(b"trained").hexdigest()})
    assert models.checked_files(model) == [models.DESCRIPTION, "run.py", "weights.bin"]
    first = models.check_files(model)
    (installed / "network.py").write_text("# run.py imports it")
    assert models.check_files(model) != first
    (installed / "network.py").unlink()
    assert models.check_files(model) == first
    (installed / "weights.bin").write_bytes(b"other weights")
    with pytest.raises(ImagingError, match="were changed after it was installed"):
        models.check_files(model)


def test_a_file_that_cannot_be_read_is_explained(installed: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    (installed / "run.py").write_text("")
    model = _described(installed)

    def unreadable(path: Path) -> str:
        raise PermissionError(13, "Permission denied", str(path))

    monkeypatch.setattr(models, "_sha256", unreadable)
    with pytest.raises(ImagingError, match="One of its files cannot be read") as caught:
        models.check_files(model)
    assert caught.value.code == "model_unavailable" and str(installed) not in caught.value.message


# Marks what is denser than 500 as label 1
DENSE = """
import sys, nibabel as nib, numpy as np
image = nib.load(sys.argv[1])
nib.save(nib.Nifti1Image((np.asarray(image.dataobj) > 500).astype(np.uint8), image.affine), sys.argv[2])
"""


def _head_ct(step: float = 2.5, **options: Any) -> tuple[Volume, np.ndarray]:
    dims, affine = grid((step, step, step), np.eye(3), (180, 220, 200))
    tissue = head(world(dims, affine))
    return scan(tissue, affine, **options), tissue


def test_a_model_that_fails_does_not_cost_the_other_structures(installed: Path) -> None:
    """Neither those of another model nor those that need no model."""
    broken = installed.parent / "broken"
    broken.mkdir(mode=0o755)
    (installed / "run.py").write_text(DENSE)
    (broken / "run.py").write_text("raise SystemExit('no memory left in /srv/secret')")
    ct = [{"sequences": ["CT"]}]
    _described(installed, inputs=ct, outputs=[{"structure": "edema", "labels": [1]}])
    _described(broken, id="broken", name="Broken model", inputs=ct)
    volume, tissue = _head_ct()
    assert models.offers(volume) == {"edema": "bright", "tumor": "broken"}

    outcome = auto.segment(volume, ["tumor", "edema", "skull"], NullProgress())

    assert [mask.structure for mask in outcome.masks] == ["edema", "skull"]
    for mask in outcome.masks:
        assert dice(mask.data, tissue == BONE) > 0.9, mask.structure
    assert outcome.skipped == [
        (
            "tumor",
            "Broken model gave no result. It stopped with an error. "
            "Your administrator finds the details in the server log.",
        )
    ]


def test_an_unexpected_failure_of_a_model_is_one_skipped_structure(monkeypatch: pytest.MonkeyPatch) -> None:
    def breaks(*_: object) -> None:
        raise OSError(28, "No space left on device", "/srv/secret")

    monkeypatch.setattr(auto.models, "offers", lambda *_: {"tumor": "bright"})
    monkeypatch.setattr(auto.models, "run", breaks)
    volume, _ = _head_ct()
    outcome = auto.segment(volume, ["tumor", "skull"], NullProgress())
    assert [mask.structure for mask in outcome.masks] == ["skull"]
    assert outcome.skipped == [("tumor", auto.FAILED)]


def test_a_model_can_still_be_cancelled(monkeypatch: pytest.MonkeyPatch) -> None:
    def cancelled(*_: object) -> None:
        raise Cancelled

    monkeypatch.setattr(auto.models, "offers", lambda *_: {"tumor": "bright"})
    monkeypatch.setattr(auto.models, "run", cancelled)
    with pytest.raises(Cancelled):
        auto.segment(_head_ct()[0], ["tumor", "skull"], NullProgress())


# Marks what is bright in both of two images
BOTH = """
import sys, nibabel as nib, numpy as np
first, second = (nib.load(path) for path in sys.argv[1:3])
both = (np.asarray(first.dataobj) > 500) & (np.asarray(second.dataobj) > 500)
nib.save(nib.Nifti1Image(both.astype(np.uint8), first.affine), sys.argv[3])
"""


def _mr(sequence: str, step: float, description: str = "", **metadata: Any) -> Volume:
    """A bright ball in the middle of a cube of 144 mm."""
    dims, affine = grid((step, step, step), np.eye(3), (144, 144, 144))
    data = ball(tuple(dims), affine, (0, 0, 0), 30).astype(np.int16) * 900
    return Volume(data, affine, "MR", sequence, "header", description=description, metadata=metadata)  # type: ignore[arg-type]


def _companions(images: list[Volume], loaded: list[str]) -> list[Companion]:
    def companion(image: Volume) -> Companion:
        header = Volume(
            np.broadcast_to(np.int16(0), image.dims),
            image.affine,
            "MR",
            image.sequence,
            "header",
            description=image.description,
            metadata=image.metadata,
        )
        return Companion(header, lambda: loaded.append(image.description) or image)

    return [companion(image) for image in images]


def _two_inputs(installed: Path) -> None:
    (installed / "run.py").write_text(BOTH)
    _described(
        installed,
        inputs=[{"sequences": ["T1C"]}, {"sequences": ["FLAIR", "T2"]}],
        command=["{python}", "{model}/run.py", "{input_0}", "{input_1}", "{output}"],
    )


def test_a_result_names_the_other_series_it_was_made_from(installed: Path) -> None:
    """Two FLAIR series can be two examinations. Nobody chose between them, so the result says which."""
    _two_inputs(installed)
    volume = _mr("T1C", 3.0, "T1 with contrast", series_id="series-1", series_number=4)
    before = _mr("FLAIR", 3.0, "FLAIR before surgery", series_id="series-2", series_number=5)
    after = _mr("FLAIR", 2.0, "FLAIR after surgery", series_id="series-3", series_number=9)
    loaded: list[str] = []
    others = _companions([before, _mr("T2", 3.0, "T2"), after], loaded)

    [mask] = models.run("bright", volume, ["tumor"], NullProgress(), others).masks

    assert loaded == ["FLAIR after surgery"], "the finer one, as before"
    assert mask.algorithm is not None
    params = mask.algorithm["params"]
    assert params["images"] == ["T1C", "FLAIR"]
    assert params["inputs"] == [
        {
            "sequence": "T1C",
            "description": "T1 with contrast",
            "series_id": "series-1",
            "series_number": 4,
            "dims": [48, 48, 48],
            "spacing_mm": [3.0, 3.0, 3.0],
        },
        {
            "sequence": "FLAIR",
            "description": "FLAIR after surgery",
            "series_id": "series-3",
            "series_number": 9,
            "dims": [72, 72, 72],
            "spacing_mm": [2.0, 2.0, 2.0],
        },
    ]
    [note] = [text for text in mask.limitations if "another series" in text]
    assert note == (
        "The model also read another series of this case: FLAIR “FLAIR after surgery”, series 9, "
        "2 × 2 × 2 mm. The case has 2 FLAIR series that fit. "
        "Check that this one is from the examination you mean."
    )
    assert mask.limitations[-1].startswith("Made by a trained model.")


def test_a_series_without_a_rival_is_named_without_a_warning(installed: Path) -> None:
    _two_inputs(installed)
    others = _companions([_mr("T2", 3.0, "T2"), _mr("FLAIR", 3.0)], [])
    [mask] = models.run("bright", _mr("T1C", 3.0), ["tumor"], NullProgress(), others).masks
    assert mask.algorithm is not None
    assert mask.algorithm["params"]["inputs"] == [
        {"sequence": "T1C", "dims": [48, 48, 48], "spacing_mm": [3.0, 3.0, 3.0]},
        {"sequence": "FLAIR", "dims": [48, 48, 48], "spacing_mm": [3.0, 3.0, 3.0]},
    ]
    [note] = [text for text in mask.limitations if "another series" in text]
    assert note == "The model also read another series of this case: FLAIR, 3 × 3 × 3 mm."


def test_a_model_with_one_input_says_nothing_about_other_series(installed: Path) -> None:
    (installed / "run.py").write_text(DENSE)
    _described(installed)
    volume = _mr("T1C", 3.0, "T1 with contrast")
    [mask] = models.run(
        "bright", volume, ["tumor"], NullProgress(), _companions([_mr("FLAIR", 3.0)], [])
    ).masks
    assert mask.algorithm is not None and len(mask.algorithm["params"]["inputs"]) == 1
    assert not any("another series" in text for text in mask.limitations)


# --------------------------------------------------------------------- CT: heads that lie turned

MIDDLE = np.array([0.0, -20.0, 5.0])  # of the inside of the average head


def _on_average_head(points: np.ndarray, turn: np.ndarray) -> np.ndarray:
    """Where positions of an image lie on the average head, for a head turned by ``turn`` in the image."""
    return (points @ turn) * SCALE + MIDDLE


def _bent(points: np.ndarray, amount: float) -> np.ndarray:
    """Moves places smoothly by about ``amount`` mm at most, in a way that no stretching takes back."""
    rng = np.random.default_rng(5)
    moved = points.copy()
    for _ in range(4):
        across, along = rng.normal(size=(2, 3))
        wave = np.sin(points @ across / np.linalg.norm(across) / rng.uniform(25, 60) + rng.uniform(0, 6))
        moved += amount / 2 * wave[..., None] * along / np.linalg.norm(along)
    return moved


def _average_head(turn: np.ndarray, step: float = 2.5, bend: float = 0.0) -> tuple[Volume, np.ndarray]:
    """A CT of a head whose inside has the shape of the average head, under 7 mm of bone and 6 mm of scalp.

    Unlike the ellipsoids of the other tests, this head shows by its shape where front and top are.
    With ``bend`` it differs from the average head by that many millimeters, as the head of a person does.
    Also returns how high every voxel really lies above the border between vault and base.
    """
    dims, affine = grid((step, step, step), np.eye(3), (230, 230, 230))
    there = _on_average_head(_bent(world(dims, affine) @ turn, bend), np.eye(3))
    flat = there.reshape(-1, 3)
    depth = (cavity_shape().at(flat) / SCALE).reshape(dims)
    x, y, z = np.moveaxis(there, -1, 0)
    below = below_foramen(y, z)
    values = np.full(dims, -1000.0)
    values[depth < 13] = 50.0
    values[depth < 7] = 1050.0
    values[depth < 0] = 36.0
    values[(np.abs(x) < 15) & (y > -62) & (y < -28) & (below > -3) & (below < 45)] = 36.0  # the foramen
    values[(distance_to(VENTRICLES).at(flat) < 0).reshape(dims) & (depth < -3)] = 5.0
    values += np.random.default_rng(7).normal(0, 5.0, dims)
    volume = Volume(values.astype(np.int16), affine, "CT", "CT", "user", unit="HU", description="Head CT")
    return volume, ct.above_base(x, y, z)


def _misplaced(to_template: np.ndarray, turn: np.ndarray) -> float:
    """Median distance in mm between where a match puts points of the brain and where they are."""
    points = np.random.default_rng(1).uniform(-55, 55, (500, 3))
    found = points @ to_template[:3, :3].T + to_template[:3, 3]
    return float(np.median(np.linalg.norm(found - _on_average_head(points, turn), axis=1)))


@pytest.mark.parametrize(
    ("axis", "angle"),
    [("z", 70), ("z", 180), ("x", 90), ("y", 180), ("z", 30)],
    ids=["on its side", "back to front", "face up", "upside down", "tilted"],
)
def test_the_average_head_is_laid_over_a_head_that_lies_turned(axis: str, angle: float) -> None:
    turn = Rotation.from_euler(axis, angle, degrees=True).as_matrix()
    volume, _ = _average_head(turn, step=3.0)
    found = ct.analyze(Scan(volume))
    assert found is not None
    assert _misplaced(found.fit.to_template, turn) < 3.0
    assert found.fit.error < 1.0
    assert found.turned == pytest.approx(angle, abs=3)


@pytest.mark.parametrize("angle", [0, 180], ids=["as the image says", "back to front"])
def test_a_head_that_is_not_the_average_head_is_found_as_well(angle: float) -> None:
    """Back to front is the direction that the shape of a skull tells least clearly."""
    rotation = Rotation.from_euler("zx", [angle, 10], degrees=True)
    turn = rotation.as_matrix()
    volume, _ = _average_head(turn, step=3.0, bend=10.0)
    found = ct.analyze(Scan(volume))
    assert found is not None
    assert 0.5 < found.fit.error < 2.0  # the average head does not fit this one as it fits itself
    assert _misplaced(found.fit.to_template, turn) < 10.0  # a wrong match is off by 70 mm and more
    assert found.turned == pytest.approx(np.degrees(rotation.magnitude()), abs=5)


def test_a_head_that_lies_turned_has_its_skull_base_where_the_base_is() -> None:
    """Turned by 70 degrees about the axis of the body: lying on its side, or directions that were lost."""
    turn = Rotation.from_euler("z", 70, degrees=True).as_matrix()
    volume, height = _average_head(turn)
    outcome = auto.segment(volume, ["skull", "skull_base", "ventricles"], NullProgress())
    assert outcome.skipped == []
    vault, base, ventricles = outcome.masks
    ml = volume.voxel_volume_mm3 / 1000
    assert (vault.name, base.name) == ("Skull without its base", "Skull base")
    assert (base.data > 0)[height > 15].sum() * ml < 0.5, "base far above the line between vault and base"
    assert (vault.data > 0)[height < -15].sum() * ml < 0.5, "vault far below that line"
    assert ventricles.data.sum() * ml > 12
    for mask in outcome.masks:
        assert mask.algorithm is not None
        assert mask.algorithm["params"]["head_turned_deg"] == pytest.approx(70, abs=3)
        [note] = [text for text in mask.limitations if "lies turned" in text]
        assert note == (
            "In this image the head lies turned by about 70 degrees against the directions that the image "
            "names. Where its parts lie was taken from the shape of the skull. Check left and right, front "
            "and back."
        )


@pytest.mark.parametrize("angle", [0, 30], ids=["straight", "tilted"])
def test_a_head_that_lies_as_the_image_says_gets_no_such_note(angle: float) -> None:
    volume, height = _average_head(Rotation.from_euler("x", angle, degrees=True).as_matrix())
    vault, base = auto.segment(volume, ["skull", "skull_base"], NullProgress()).masks
    ml = volume.voxel_volume_mm3 / 1000
    assert (base.data > 0)[height > 15].sum() * ml < 0.5 and (vault.data > 0)[height < -15].sum() * ml < 0.5
    for mask in (vault, base):
        assert mask.algorithm is not None and "head_turned_deg" not in mask.algorithm["params"]
        assert not any("lies turned" in text for text in mask.limitations)


def test_a_skull_whose_shape_does_not_tell_keeps_the_directions_of_the_image() -> None:
    """The ellipsoid of the other tests fits about as well in every direction."""
    volume, _ = _head_ct()
    found = ct.analyze(Scan(volume))
    assert found is not None and found.turned < 30  # the tilt that the foramen of this head gives it
    [skull] = auto.segment(volume, ["skull"], NullProgress()).masks
    assert skull.algorithm is not None and "head_turned_deg" not in skull.algorithm["params"]
    assert not any("lies turned" in text for text in skull.limitations)


# ------------------------------------------------- CT: a border that comes from the average head


def test_the_skull_without_its_base_says_where_its_lower_edge_comes_from() -> None:
    volume, _ = _head_ct()
    vault, base = auto.segment(volume, ["skull", "skull_base"], NullProgress()).masks
    assert (vault.name, base.name, base.method) == ("Skull without its base", "Skull base", "estimated")
    border = "Where this part ends and the skull base begins was taken from an average head."
    assert any(text.endswith(border) for text in vault.limitations)
    # A skull that is made whole has no such border
    [whole] = auto.segment(volume, ["skull"], NullProgress()).masks
    assert whole.name == "Skull" and not any("skull base begins" in text for text in whole.limitations)


# ----------------------------------------------------------------- CT: vessels with contrast agent


def _tube(points: np.ndarray, path: list[tuple[float, float, float]], radius: float) -> np.ndarray:
    """Everything within ``radius`` of a line through the given places."""
    found = np.zeros(points.shape[:-1], dtype=bool)
    for a, b in zip(np.array(path[:-1], dtype=float), np.array(path[1:], dtype=float), strict=True):
        along = np.clip(((points - a) @ (b - a)) / ((b - a) @ (b - a)), 0, 1)
        found |= np.linalg.norm(points - (a + along[..., None] * (b - a)), axis=-1) < radius
    return found


def _arteries(points: np.ndarray) -> np.ndarray:
    """Both internal carotid arteries from the neck through the skull base, each with two branches."""
    found = np.zeros(points.shape[:-1], dtype=bool)
    for side in (-1, 1):
        carotid = [(side * 22, 8, -100), (side * 22, 8, -70), (side * 14, 14, -52), (side * 12, 18, -40)]
        found |= _tube(points, carotid, 2.5)
        found |= _tube(points, [(side * 12, 18, -40), (side * 35, 20, -36), (side * 55, 18, -28)], 2.0)
        found |= _tube(
            points, [(side * 12, 18, -40), (side * 4, 34, -30), (side * 3, 55, -5), (side * 3, 60, 25)], 1.75
        )
    return found


def _angiogram(
    sequence: str = "CTA", description: str = "Head", **metadata: Any
) -> tuple[Volume, np.ndarray, np.ndarray]:
    """A head CT whose arteries hold contrast agent (380 HU), its tissue, and the arteries in the skull."""
    dims, affine = grid((2.0, 2.0, 2.0), np.eye(3), (190, 226, 204))
    points = world(dims, affine)
    tissue = head(points)
    filled = _arteries(points) & (tissue != BONE)
    values = np.where(filled, 380.0, DENSITY[tissue]) + np.random.default_rng(7).normal(0, 5.0, tissue.shape)
    said: dict[str, Any] = {"unit": "HU", "description": description, "metadata": metadata}
    volume = Volume(values.astype(np.int16), affine, "CT", sequence, "user", **said)  # type: ignore[arg-type]
    return volume, tissue, filled & (tissue == BRAIN)


def test_arteries_with_contrast_agent_are_not_bone() -> None:
    volume, tissue, arteries = _angiogram()
    skull, brain = auto.segment(volume, ["skull", "brain"], NullProgress()).masks
    assert arteries.sum() * volume.voxel_volume_mm3 > 3000
    # What stays are the first millimeters behind the skull base, where nothing tells them from bone
    assert (skull.data > 0)[arteries].mean() < 0.15
    assert dice(skull.data, tissue == BONE) > 0.97
    assert not (brain.data > 0)[arteries].any()
    # The mask says what was done and what remains uncertain, and claims no share of certainty
    assert skull.method == "automated" and skull.confidence is None
    first, second = skull.limitations[:2]
    assert first.startswith("This series was made with contrast agent, which makes vessels as dense as bone.")
    assert "were left out as vessels (about 3." in first and "Thin bone there may be missing too" in first
    assert second.startswith("Vessels that run in the bone or along it cannot be told apart from it")
    assert second.endswith("Compare the mask with the images before you use it.")
    assert skull.algorithm is not None and 3 < skull.algorithm["params"]["left_out_as_vessels_ml"] < 4.3
    assert brain.confidence is not None and "left_out_as_vessels_ml" not in (brain.algorithm or {})["params"]


def test_the_skull_base_of_a_series_with_contrast_agent_says_the_same() -> None:
    volume, _, arteries = _angiogram("CT", "Head CT", contrast_agent=True)
    vault, base = auto.segment(volume, ["skull", "skull_base"], NullProgress()).masks
    for mask in (vault, base):
        assert mask.confidence is None
        assert mask.limitations[0].startswith("This series was made with contrast agent")
        assert "cannot be told apart" in mask.limitations[1]
    assert ((vault.data | base.data) > 0)[arteries].mean() < 0.15


def test_dense_parts_inside_the_skull_are_named_when_nothing_says_contrast_agent() -> None:
    """The same image without a word about contrast agent: nothing is taken away, and the mask says so."""
    volume, _, arteries = _angiogram("CT", "Head CT")
    [skull] = auto.segment(volume, ["skull"], NullProgress()).masks
    assert (skull.data > 0)[arteries].mean() > 0.9
    assert skull.confidence is None
    [note] = [text for text in skull.limitations if "contrast agent" in text]
    assert note.startswith("Dense parts reach from the bone into the inside of the skull (about 3.")
    assert "They may be vessels with contrast agent, a catheter or thin bone." in note
    assert note.endswith("set its sequence to CT angiography and segment again.")
    assert skull.algorithm is not None and "left_out_as_vessels_ml" not in skull.algorithm["params"]


def test_a_plain_ct_says_nothing_about_vessels() -> None:
    volume, tissue = _head_ct()
    volume.metadata["contrast_agent"] = False  # what the header says of a series without contrast agent
    [skull] = auto.segment(volume, ["skull"], NullProgress()).masks
    assert skull.confidence is not None and skull.confidence[0] > 0.99
    assert not any("contrast" in text or "Dense parts" in text for text in skull.limitations)
    assert dice(skull.data, tissue == BONE) > 0.9


@pytest.mark.parametrize(
    ("sequence", "description", "metadata", "expected"),
    [
        ("CTA", "Head", {}, True),
        ("CT", "Head CT", {"contrast_agent": True}, True),
        ("CT", "Head CT with contrast", {}, True),
        ("CT", "Head CT", {}, False),
        ("CT", "Head CT without contrast", {}, False),
        ("CT", "Head CT", {"contrast_agent": False}, False),
        ("CT", "Head CT", {"contrast_agent": None}, False),
        # What the header knows goes before a description that may have been typed later
        ("CT", "Head CT with contrast", {"contrast_agent": False}, False),
    ],
)
def test_what_tells_that_a_ct_was_made_with_contrast_agent(
    sequence: str, description: str, metadata: dict[str, Any], expected: bool
) -> None:
    empty = np.zeros((2, 2, 2), dtype=np.int16)
    volume = Volume(empty, np.eye(4), "CT", sequence, "user", description=description, metadata=metadata)  # type: ignore[arg-type]
    assert ct.with_contrast(volume) is expected
