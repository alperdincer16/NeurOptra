"""What follows from names, registrations that failed, contrast agent and installed models."""

from __future__ import annotations

import hashlib
import json
import time
from pathlib import Path
from typing import Any

import numpy as np
import pytest
import SimpleITK as sitk
from imaging_helpers import world
from test_auto_ct import BRAIN, DENSITY, grid, head
from test_registration import movement, scan

from neuroptra.imaging import registration
from neuroptra.imaging.masks import stem_of
from neuroptra.imaging.types import ImagingError, NullProgress, Volume
from neuroptra.samples import cranial
from neuroptra.segmentation import auto, models
from neuroptra.segmentation.catalogue import STRUCTURES, structure_from_name
from neuroptra.segmentation.exporters import _file_names
from neuroptra.segmentation.offers import capabilities
from neuroptra.services.values import file_name

# ----------------------------------------------------------------------------- what a name says


@pytest.mark.parametrize(
    ("structure", "names"),
    [
        # What names a tissue outweighs the hemisphere or the lobe it lies in
        ("veins", "veins left hemisphere; veins_left_hemisphere; left parietal lobe veins"),
        ("arteries", "arteries right hemisphere; middle cerebral artery left; RightHemisphereArteries"),
        ("dura", "dura left hemisphere; Dura_frontal_lobe_left"),
        ("skull", "skull left hemisphere; skull CTA; venous phase skull; left skull bone"),
        ("white_matter_tracts", "corticospinal tract left hemisphere; optic radiation, left temporal lobe"),
        ("venous_sinuses", "transverse sinus left hemisphere"),
        ("cranial_nerves", "optic tract left; Left optic nerve, orbital part"),
        ("cerebellum", "left cerebellar hemisphere; Cerebellum hemisphere R"),
        ("ventricles", "temporal horn of the left ventricle; Left-Lateral-Ventricle"),
        ("vertebral_bodies", "L3 vertebral body; vertebra_body_L4"),
        # A finding outweighs the tissue it lies in as well
        ("tumor", "left frontal lobe tumor; Tumor left hemisphere; glioma, left insula; optic glioma"),
        ("edema", "edema left hemisphere; edema of the tumor, left frontal lobe"),
        (
            "custom",
            "cerebellar infarct left; brainstem cavernoma; intraventricular hemorrhage; skull fracture",
        ),
        ("custom", "dural AVF left; carotid aneurysm; sinus thrombosis, transverse sinus; optic neuritis"),
        ("custom", "epidural left hemisphere; Left hemisphere lipoma; AVM left hemisphere; brain abscess"),
        ("custom", "left temporal lobe abscess; left temporal lobe FCD; ventriculostomy left; scalp flap"),
        # Tissues, parts and areas that the catalogue does not have
        ("custom", "bone left hemisphere; frontal sinus left hemisphere; motor area left hemisphere"),
        ("custom", "left hemisphere cortex; Left-Cerebral-White-Matter; Left-Cerebellum-White-Matter"),
        ("custom", "anterior temporal lobe left; left temporal lobe pole; Tentorium cerebelli; falx"),
        ("custom", "left frontal lobe bone flap; left temporal lobectomy; ventricular catheter"),
        ("custom", "sacral nerves; L4 facet; T10 hemangioma; S1 screw; ligamentum flavum L4; optic canal"),
        ("custom", "left frontal lobe without tumor; skull with a defect; C2 odontoid"),
        # A word that nobody here knows may be anything
        ("custom", "xyz left hemisphere; brain xyz left hemisphere; left frontal xyz; spine xyz"),
        # The structure itself, whatever is said about the file
        ("hemisphere_left", "left hemisphere; Hemisphere_L; Left cerebral hemisphere (copy)"),
        ("hemisphere_right", "right brain hemisphere final; Right_cerebral_hemisphere_mask_01"),
        ("hemisphere_right", "Smith Right cerebral hemisphere; right cerebral hemisphere edited by JD"),
        ("frontal_lobe_left", "left frontal lobe v2; left frontal lobe final; left frontal lobe - copy"),
        ("frontal_lobe_left", "Brain_left_frontal_lobe; LeftFrontalLobe; 01_left_frontal_lobe_T1; frontal L"),
        ("frontal_lobe_left", "left frontal lobe, estimated, edited; Left_frontal_lobe_not_aligned"),
        ("temporal_lobe_left", "left temporal lobe T3; Left temporal lobe skull stripped; lh temporal"),
        ("temporal_lobe_right", "L 17 right temporal lobe; Patient_JD_right_temporal_lobe"),
        ("insular_lobe_right", "right insula final; Right insular cortex v3"),
        ("brain", "brain skull stripped; brain CTA; whole brain mask; cerebral parenchyma"),
        ("arteries", "CTA; CTA_mask"),
        # One vertebra only if the name says which one
        ("vertebra_l3", "L3; vertebra L3 mask; vertebrae_L3; L3_vertebra_T1; L3 lumbar spine; sub-01_L3_seg"),
        ("vertebra_t2", "T2 vertebra; vertebrae_T2"),
        ("vertebrae", "L3 vertebrae; L4 L5 vertebrae; T2 spine; Vertebrae; spine mask"),
        ("sacrum", "sacrum S1; S1; vertebrae_S1"),
        ("custom", "L4 L5; T1; T2 mask"),
        ("vertebra_l3", "L3 Vertebra; L3 Vertebra_mask; L3 Vertebra (1)"),
        ("vertebra_t1", "T1 Vertebra"),
        ("vertebral_bodies", "Vertebral Body_L3"),
        ("nerve_roots", "Nerve Root_L5; root L5; L5 root left"),
        # A finding with a number is not the identifier of a case, although "C-17 Cerebellum" looks alike
        (
            "tumor",
            "Metastasis 1 Cerebellum; Metastasis 2 Brainstem; Metastasis No. 2 Cerebellum; Tumor 2 Dura",
        ),
        (
            "tumor",
            "GTV 1 Brain; GTV1 Cerebellum; GTV-1 Brain; Tumor2 Brain; Lesion 2 Skull; Tumor 1 Ventricles",
        ),
        (
            "tumor",
            "METASTASIS 2 CEREBELLUM; Tumor 2024-05 Brainstem; Metastasis T8 Vertebra; Metastasis 2 (Brain)",
        ),
        (
            "tumor",
            "Tumor 2 Left_frontal_lobe; Glioma Left_temporal_lobe; Meningioma Skull_base; GBM T1 Brain",
        ),
        ("edema", "Edema 2 Brain; Edema 2 Brainstem; Edema Left_frontal_lobe"),
        ("custom", "Resection cavity 1 Brain; Defect 1 Skull; Cyst 1 Cerebellum; Hematoma 1 Cerebellum"),
        ("custom", "Electrode 3 Skull; Screw L4 Vertebrae; Screw 2 L3_vertebra; Shunt 1 Ventricles"),
        ("custom", "Abscess 1 Brain; Cavernoma 2 Brainstem; AVM 2 Cerebellum; Fracture C2 Vertebra"),
        ("custom", "Abscess 2 Left_frontal_lobe; Resection cavity 1 Left_temporal_lobe"),
        # Nor is a tissue with a number
        ("veins", "Vein 2 Brain; Vein 2 Left_frontal_lobe; Veins Left_cerebral_hemisphere"),
        ("arteries", "Artery 1 Cerebellum; Carotid 2 Brain"),
        ("dura", "Dura 1 Left_frontal_lobe"),
        ("custom", "Vessel 1 Brain; Nerve 5 Brainstem; Bone 2 Left_frontal_lobe; Sinus 1 Right_insula"),
        # Things in a lobe or a hemisphere, wherever they stand in the name
        ("custom", "left frontal lobe biopsy; left frontal lobe retractor; left frontal lobe residual"),
        ("custom", "biopsy left frontal lobe; retractor, left frontal lobe; Residual_left_insula"),
        (
            "custom",
            "left temporal lobe seizure focus; left temporal lobe SEEG contacts; left insula residual",
        ),
        ("custom", "left temporal lobe epileptogenic zone; epileptogenic zone, left temporal lobe"),
        ("custom", "left cerebral hemisphere perforators; perfusion deficit left cerebral hemisphere"),
        ("custom", "left frontal lobe hyperintensity; left cerebral hemisphere effusion; brain needle"),
        # A word that nobody here knows may be anything behind the place. Before it, it is who or whose it is
        ("custom", "left frontal lobe xyz; left insula xyz; left cerebral hemisphere xyz"),
        ("frontal_lobe_left", "xyz left frontal lobe; left frontal lobe by xyz; Left_frontal_lobe_remeshed"),
        (
            "hemisphere_left",
            "sub-01_left_hemisphere; sub-01_ses-02_left_hemisphere_mask; left hemisphere MNI",
        ),
    ],
)
def test_the_most_specific_word_of_a_name_decides(structure: str, names: str) -> None:
    assert {name: structure_from_name(name) for name in names.split("; ")} == dict.fromkeys(
        names.split("; "), structure
    )


# What NeurOptra calls a structure: as the catalogue does, or in other words
CALLED = [(item.label, item.key) for item in STRUCTURES] + [
    ("Skull without its base", "skull"),
    ("Brain with cerebellum and brainstem", "brain"),
    ("Temporalis muscle, left", "temporalis_muscle"),
    ("Vault of the skull, estimated from MR", "skull"),
    *((name, structure) for name, structure, *_ in cranial._MASKS),
    ("Discs L1/2 to L5/S1", "discs"),
    ("Dural sac", "spinal_canal"),
    ("Conus medullaris", "spinal_cord"),
    ("Nerve roots and cauda equina", "nerve_roots"),
    ("Intradural tumor", "spinal_tumor"),
    ("Aorta, vena cava and iliac vessels", "spinal_vessels"),
]
# What it adds to the name of a mask or a model: to a copy, to a part that was cut off, and in an export
CHANGED = (
    *(", estimated", ", edited v2", ", simulated v12", ", source unknown", ", partly estimated"),
    *(", estimated, simulated v3, moved 012345", ", not aligned", ", edited v2, not aligned, outdated"),
    *(" (part), simulated v1", ", part 2, simulated v3", " (part) (copy), estimated, simulated v2"),
    *(", fragments, simulated v1",),
)
ADDED = (
    *("", " (copy)", " (from surface)", " (edited)", " (automated, edited)", " (estimated, edited)"),
    *(" (imported, edited)", " (part) (from surface)", ", part 2 (from surface) (copy)", *CHANGED),
)


@pytest.mark.parametrize(
    "identifier",
    [
        *("C-17", "C5", "L3", "T10", "S1", "T1", "Brain 07", "GBM-03", "Cyst-4", "Skull 2", "07", "L-4 R"),
        *("Frontal 3", "Skull base 3", "SAMPLE-CRANIAL", "SAMPLE-SPINE"),
    ],
)
def test_every_name_that_is_exported_is_known_when_it_comes_back(identifier: str) -> None:
    """A file is named after its case and the structure, and the identifier can look like another one."""
    wrong = {}
    for called, structure in CALLED:
        for added in ADDED:
            for title in _file_names([(f"{called}{added}", structure, "", None)] * 2):  # type: ignore[list-item]
                for ending in ("nii.gz", "stl"):
                    name = stem_of(file_name(identifier, title, extension=ending))
                    if (found := structure_from_name(name)) != structure:
                        wrong[name] = found
    assert wrong == {}


@pytest.mark.parametrize("identifier", ["Smith", "Posterior fossa", "Temporal bone", "AVM left", "Carotid 5"])
def test_an_identifier_without_a_code_is_told_apart_by_the_form_of_the_name(identifier: str) -> None:
    """There are spaces before the name of the structure, but none in it.

    "Vein Left_frontal_lobe" has this form as well, so what names a tissue or a finding is no identifier
    before a mere place.
    """
    for called, structure in CALLED:
        [title] = _file_names([(called, structure, "", None)])  # type: ignore[list-item]
        name = stem_of(file_name(identifier, title, extension="stl"))
        place = structure.endswith(("_left", "_right")) and identifier not in ("Smith", "Posterior fossa")
        assert "_" not in title or place or structure_from_name(name) == structure, name


@pytest.mark.parametrize("identifier", ["Meningioma 4", "Tumor", "Cyst 4", "Dura", "AVM left"])
def test_a_model_that_says_how_it_was_changed_is_one_of_ours(identifier: str) -> None:
    """Nobody else ends a name like that, so what stands before it is the identifier of a case."""
    for called, structure in CALLED:
        for added in CHANGED:
            [title] = _file_names([(f"{called}{added}", structure, "", None)])  # type: ignore[list-item]
            name = stem_of(file_name(identifier, title, extension="stl"))
            assert structure_from_name(name) == structure, name


# Workstation: state/surgery.ts, and the structure it gives them. The catalogue knows no pieces of bone and no
# cavities
@pytest.mark.parametrize(
    ("called", "structure"),
    [
        ("Scalp and skin flap", "scalp"),
        ("Temporalis muscle flap", "temporalis_muscle"),
        ("Temporalis muscle, superficial layer", "temporalis_muscle"),
        ("Dural flap", "dura"),
        ("Dural flap 2", "dura"),
        ("Dura, removed part", "dura"),
        ("Bone flap", "custom"),
        ("Skull, removed bone", "custom"),
        ("L4 vertebra, removed bone", "custom"),
        ("L4 vertebra, posterior arch", "custom"),
        ("Resection cavity", "custom"),
    ],
)
def test_what_a_surgical_step_makes_of_a_model_comes_back_as_its_tissue(called: str, structure: str) -> None:
    for added in (", simulated v1", " (copy), estimated, simulated v2, moved 012345", " (from surface)"):
        [title] = _file_names([(f"{called}{added}", "custom", "", None)])  # type: ignore[list-item]
        for identifier in ("C-17", "L3", "Brain 07", "GBM-03"):
            name = stem_of(file_name(identifier, title, extension="stl"))
            assert structure_from_name(name) == structure, name
        assert structure_from_name(f"{called}{added}") == structure


def test_an_identifier_is_no_structure() -> None:
    """The name of a structure of one's own says nothing, and the identifier next to it must not help out."""
    for name in ("GBM-03 Motor_hand_area", "C5 My_region", "SAMPLE-SPINE Area", "Smith Motor_area"):
        assert structure_from_name(name) == "custom", name
    # But this is no identifier: what stands behind the number is no name of a structure
    whole = "Tumor 2 Left; Tumor 2 T1_mask; Tumor 2 Residual; Tumor 2 left_frontal; Tumor Left_frontal"
    for name in (*whole.split("; "), "Tumor 2 Left_side", "Metastasis 3 Cerebellar", "Meningioma Motor_area"):
        assert structure_from_name(name) == "tumor", name
    assert structure_from_name("L5 S1") == "custom"
    # Nor is this one, a part of the name that was written with a space
    for name, structure in {
        "Optic Nerve_mask": "cranial_nerves",
        "Brain Stem_seg": "brainstem",
        "Skull Base_1": "skull_base",
        "Left Frontal_lobe": "frontal_lobe_left",
        "Left Insula_mask": "insular_lobe_left",
        "Left Cerebral_hemisphere": "hemisphere_left",
    }.items():
        assert structure_from_name(name) == structure, name


def test_a_name_of_any_length_is_read_in_no_time() -> None:
    started = time.process_time()
    for name in ("cauda " * 50_000, f"a{' ' * 200_000}b", "spin" * 50_000):
        assert structure_from_name(name) == "custom"
    assert structure_from_name(f"Tumor {'x' * 200_000}") == "tumor"
    assert time.process_time() - started < 2


# --------------------------------------------------------------------- deformations that fail


@pytest.mark.slow
def test_a_deformation_that_fails_its_checks_gives_no_images(monkeypatch: pytest.MonkeyPatch) -> None:
    """A copy made with it would show anatomy at places where nobody has found it."""

    def folding(fixed: Any, *_: Any) -> sitk.BSplineTransform:
        spline = sitk.BSplineTransformInitializer(fixed.image, [4, 4, 4], 3)
        spline.SetParameters(np.random.default_rng(0).normal(0, 40, len(spline.GetParameters())).tolist())
        return spline

    def never(*_: Any) -> Volume:
        raise AssertionError("the images were deformed")

    monkeypatch.setattr(registration, "_deform", folding)
    monkeypatch.setattr(registration, "_apply", never)
    moving = scan("T2", movement((0, 0, 5), (4, 0, 0)))
    result = registration.register(scan("T1"), moving, "deformable", NullProgress())
    assert result.quality == "failed" and result.resampled is None
    # The checks say why
    assert "No folding" in {name for name, passed, _ in result.checks if not passed}


# -------------------------------------------------------------------- CT that may show vessels


def _venous(**said: Any) -> tuple[Volume, np.ndarray]:
    """A head CT in a late phase: the sagittal sinus, which lies on the inner table, has 260 HU."""
    dims, affine = grid((2.5, 2.5, 2.5), np.eye(3), (180, 220, 200))
    points = world(dims, affine)
    tissue = head(points)
    depth = 76 * (1 - np.linalg.norm(points / (68, 88, 76), axis=-1))
    sinus = (tissue == BRAIN) & (np.abs(points[..., 0]) < 6) & (points[..., 2] > 5) & (depth < 7)
    values = np.where(sinus, 260, DENSITY[tissue]) + np.random.default_rng(7).normal(0, 5, tissue.shape)
    options: dict[str, Any] = {"unit": "HU", "description": "Head CT", "metadata": said}
    volume = Volume(values.astype(np.int16), affine, "CT", "CT", "header", **options)
    return volume, sinus


def test_a_ct_that_does_not_tell_about_contrast_agent_warns_of_vessels() -> None:
    """A sinus filled with contrast agent looks like a thicker inner table. Nothing in the image tells."""
    volume, sinus = _venous()
    assert sinus.sum() * volume.voxel_volume_mm3 > 8000
    for mask in auto.segment(volume, ["skull", "skull_base"], NullProgress()).masks:
        first = mask.limitations[0]
        assert first.startswith(
            "It is not known whether this series was made with contrast agent. If it was,"
        )
        assert "venous sinuses and arteries next to the bone are part of this mask" in first
        assert first.endswith("set its sequence to CT angiography and segment again.")
        # The measure says how closed the bone is, not how much of the mask is bone
        assert mask.confidence is not None and mask.confidence[1].endswith("or a vessel as dense as bone.")
        if mask.structure == "skull":
            assert (mask.data > 0)[sinus].mean() > 0.7


def test_a_ct_with_contrast_agent_names_all_vessels_that_stay() -> None:
    [skull] = auto.segment(_venous(contrast_agent=True)[0], ["skull"], NullProgress()).masks
    assert skull.confidence is None and not any("not known" in text for text in skull.limitations)
    stays = skull.limitations[1]
    for vessels in ("beside the sella", "arteries in front of the brainstem", "venous sinuses on the inner"):
        assert vessels in stays


@pytest.mark.parametrize(
    ("sequence", "description", "said", "expected"),
    [
        ("CTA", "Head", {}, True),
        ("CT", "Head CT", {"contrast_agent": True}, True),
        ("CT", "Head CT with contrast", {}, True),
        ("CT", "Head CT", {}, False),
        ("CT", "Head CT", {"contrast_agent": False}, False),
    ],
)
def test_the_offer_for_bone_says_when_vessels_count_as_bone(
    sequence: str, description: str, said: dict[str, Any], expected: bool
) -> None:
    data = np.broadcast_to(np.int16(0), (200, 220, 200))
    options: dict[str, Any] = {"unit": "HU", "description": description, "metadata": said}
    header = Volume(data, np.eye(4), "CT", sequence, "header", **options)  # type: ignore[arg-type]
    offers = {item.structure: item for item in capabilities(header)}
    for key in ("skull", "skull_base"):
        assert offers[key].supported and offers[key].reason.startswith(("Found by", "Bone is found by"))
        assert (
            "Vessels with contrast agent next to the bone count as bone." in offers[key].reason
        ) == expected


# --------------------------------------------------------------- the state of an installed model


@pytest.fixture
def folder(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    """The folder of one model with a program, the network it imports, and two files of weights."""
    place = tmp_path / "models" / "own"
    place.mkdir(parents=True, mode=0o755)
    for name in ("run.py", "network.py", "first.bin", "second.bin", "LICENSE", "configs/inference.json"):
        (place / name).parent.mkdir(exist_ok=True)
        (place / name).write_text(name)
    (place / "configs" / "metadata.json").write_text("{}")
    monkeypatch.setenv(models.MODELS_DIR, str(place.parent))
    models._answers.clear()
    return place


@pytest.mark.parametrize("form", ["command", "monai-bundle"])
@pytest.mark.parametrize("listed", ["first.bin", "LICENSE", "run.py", "configs/inference.json"])
def test_every_file_of_a_model_shows_in_its_checksum(folder: Path, form: str, listed: str) -> None:
    """Also when its description lists one file. What it does not list may be the weights."""
    about: dict[str, Any] = {
        "id": "own",
        "name": "Own",
        "version": "1.0",
        "format": form,
        "license": "Test",
        "intended_use": "Test",
        "inputs": [{"sequences": ["T1C"]}],
        "outputs": [{"structure": "tumor", "labels": [1]}],
        "files": {listed: hashlib.sha256((folder / listed).read_bytes()).hexdigest()},
    }
    if form == "command":
        about["command"] = ["{python}", "{model}/run.py", "{input}", "{output}"]
    (folder / models.DESCRIPTION).write_text(json.dumps(about))
    [entry] = models._entries()
    assert entry.model is not None
    states = {models.check_files(entry.model)}
    for name in ("network.py", "first.bin", "second.bin", "run.py"):
        if name != listed:
            (folder / name).write_text(f"another {name}")
            states.add(models.check_files(entry.model))
    assert len(states) == (5 if listed not in ("first.bin", "run.py") else 4)
    # A file that is listed must be the one that was meant
    (folder / listed).write_text("something else")
    with pytest.raises(ImagingError, match="were changed after it was installed"):
        models.check_files(entry.model)
