"""The platform together with the real imaging library.

The phantom is defined in the space of the patient, so an axis, a sign or a shift that is wrong
anywhere between the upload and the export shows up as a wrong position.
"""

from __future__ import annotations

import gzip
import io
import json
import zipfile

import nibabel as nib
import numpy as np
import pydicom
import pytest
from pydicom.dataset import Dataset, FileMetaDataset
from pydicom.uid import CTImageStorage, ExplicitVRLittleEndian, SegmentationStorage, generate_uid

from neuroptra import engine
from neuroptra.imaging.types import RegistrationResult
from neuroptra.meshing.codec import decode_npmg

pytestmark = pytest.mark.real_library

TUMOR, RADIUS = np.array([18.0, -12.0, 9.0]), 10.0
DIMS = (56, 52, 48)


def scene(points: np.ndarray) -> np.ndarray:
    """A head without symmetry: a tumor on the right and marks in front, behind and on top.

    The texture tells an image from a map of labels, which has only a few different values.
    """

    def ball(center, radius: float) -> np.ndarray:
        return np.linalg.norm(points - np.asarray(center), axis=-1) < radius

    value = np.where(np.linalg.norm(points / np.array([52, 62, 56]), axis=-1) < 1, 100, 0)
    value = np.where(ball((0, 40, 0), 11), 250, value)
    value = np.where(ball((-25, -30, 10), 9), 180, value)
    value = np.where(ball((5, 0, 40), 8), 300, value)
    value = np.where(ball(TUMOR, RADIUS), 600, value)
    texture = (
        12 * np.sin(points[..., 0] / 5) + 9 * np.cos(points[..., 1] / 7) + 7 * np.sin(points[..., 2] / 6)
    )
    return np.where(value > 0, value + texture, 0).astype(np.int16)


def is_tumor(values: np.ndarray) -> np.ndarray:
    return values > 500


def places(dims, affine) -> np.ndarray:
    index = np.stack(np.meshgrid(*[np.arange(n) for n in dims], indexing="ij"), axis=-1)
    return index @ np.asarray(affine)[:3, :3].T + np.asarray(affine)[:3, 3]


def turned(degrees: float, axis: int = 2) -> np.ndarray:
    angle, (a, b) = np.radians(degrees), [i for i in range(3) if i != axis]
    matrix = np.eye(3)
    matrix[a, a] = matrix[b, b] = np.cos(angle)
    matrix[a, b], matrix[b, a] = -np.sin(angle), np.sin(angle)
    return matrix


def oblique() -> np.ndarray:
    """Voxel axes that run to the back, to the top and to the left, slightly tilted."""
    axes = turned(8) @ np.array([[0, 0, -1.0], [-1.0, 0, 0], [0, 1.0, 0]]) @ np.diag([2.4, 2.6, 2.8])
    affine = np.eye(4)
    affine[:3, :3] = axes
    affine[:3, 3] = -axes @ ((np.array(DIMS) - 1) / 2)
    return affine


def nifti(data: np.ndarray, affine: np.ndarray) -> bytes:
    image = nib.Nifti1Image(data, affine)
    image.header.set_xyzt_units("mm")
    return gzip.compress(image.to_bytes(), 1)


def nifti_pair(data: np.ndarray, affine: np.ndarray) -> tuple[bytes, bytes]:
    """The same as two files, the header and the voxels."""
    files = {kind: io.BytesIO() for kind in ("header", "image")}
    image = nib.Nifti1Pair(data, affine)
    image.to_file_map({kind: nib.FileHolder(fileobj=file) for kind, file in files.items()})
    return files["header"].getvalue(), files["image"].getvalue()


def read_nifti(content: bytes) -> tuple[np.ndarray, np.ndarray]:
    image = nib.Nifti1Image.from_bytes(gzip.decompress(content) if content[:2] == b"\x1f\x8b" else content)
    return np.asarray(image.dataobj), image.affine


def voxels(browser, series: dict) -> np.ndarray:
    raw = browser.get(f"/series/{series['id']}/volume").content
    return np.frombuffer(raw, np.dtype(series["dtype"]).newbyteorder("<")).reshape(series["dims"], order="F")


def in_world(series: dict) -> np.ndarray:
    """Where the browser draws the voxels of a series."""
    return places(series["dims"], np.array(series["to_world"]) @ np.array(series["affine"]))


def stl_corners(content: bytes) -> np.ndarray:
    count = int.from_bytes(content[80:84], "little")
    kind = np.dtype([("normal", "<f4", 3), ("corners", "<f4", (3, 3)), ("extra", "<u2")])
    return np.frombuffer(content, kind, count, 84)["corners"].astype(float)


def center_of_mass(triangles: np.ndarray) -> np.ndarray:
    """Of the body inside a closed surface, given the corners of its triangles, [n, 3, 3]."""
    a, b, c = triangles[:, 0], triangles[:, 1], triangles[:, 2]
    volumes = np.einsum("ij,ij->i", a, np.cross(b, c))
    assert volumes.sum() > 0  # the triangles face outwards
    return (volumes[:, None] * (a + b + c) / 4).sum(axis=0) / volumes.sum()


def close(found, expected, tolerance: float) -> bool:
    distance = np.abs(np.asarray(found) - np.asarray(expected)).max()
    assert distance < tolerance, (found, expected)
    return True


@pytest.fixture
def scanned(alice):
    """A case with one NIfTI series and the tumor drawn by hand."""
    case = alice.case(case_identifier="N-1")
    affine = oblique()
    job = alice.upload(case, {"sub-01_T1w.nii.gz": nifti(scene(places(DIMS, affine)), affine)})
    assert job["result"]["rejected"] == []
    series = alice.get(f"/series/{job['result']['series_ids'][0]}").json()
    segmentation = alice.segmentation(case, series["id"])
    mask = is_tumor(voxels(alice, series)).astype(np.uint8)
    return case, series, alice.draw(segmentation, mask).json()


def test_a_nifti_file_from_upload_to_export(alice, scanned):
    case, series, segmentation = scanned
    assert (series["sequence"], series["source_format"], series["unit"]) == ("T1", "nifti", "a.u.")
    assert np.array_equal(voxels(alice, series), scene(in_world(series)))
    stored, affine = read_nifti(alice.get(f"/series/{series['id']}/download?format=nifti").content)
    assert np.array_equal(np.squeeze(stored), scene(places(series["dims"], affine)))

    ball = 4 / 3 * np.pi * RADIUS**3 / 1000
    assert segmentation["volume_ml"] == pytest.approx(ball, rel=0.05)
    job = alice.job(alice.post(f"/segmentations/{segmentation['id']}/mesh", status=202).json())
    mesh = alice.get(f"/meshes/{job['result']['mesh_id']}").json()
    version = mesh["current_version"]
    assert version["watertight"] and version["volume_ml"] == pytest.approx(ball, rel=0.05)
    geometry = decode_npmg(alice.get(f"/mesh-versions/{version['id']}/geometry").content)
    assert close(center_of_mass(geometry.vertices[geometry.faces].astype(float)), TUMOR, 0.25)
    assert close(version["bounds"], [TUMOR - RADIUS, TUMOR + RADIUS], 1.5)

    model = {"items": [{"mesh_version_id": version["id"]}], "format": "stl"}
    for space, sign in (("RAS", (1, 1, 1)), ("LPS", (-1, -1, 1))):
        exported = alice.post(f"/cases/{case}/exports/models", model | {"space": space}, 200).content
        assert close(center_of_mass(stl_corners(exported)), TUMOR * sign, 0.25)
    chosen = {"segmentation_ids": [segmentation["id"]], "format": "nifti"}
    mask, affine = read_nifti(alice.post(f"/cases/{case}/exports/segmentations", chosen, 200).content)
    marked = places(mask.shape, affine)[mask > 0]
    assert len(marked) == segmentation["voxel_count"] and close(marked.mean(axis=0), TUMOR, 0.3)


def test_models_and_masks_that_somebody_else_made(alice, scanned):
    """Files that were exported can be imported again, and end up where they were."""
    case, _, segmentation = scanned
    job = alice.job(alice.post(f"/segmentations/{segmentation['id']}/mesh", status=202).json())
    mesh = alice.get(f"/meshes/{job['result']['mesh_id']}").json()
    model = {"items": [{"mesh_version_id": mesh["current_version"]["id"]}], "format": "ply"}
    exported = alice.post(f"/cases/{case}/exports/models", model, 200).content
    chosen = {"segmentation_ids": [segmentation["id"]], "format": "nifti"}
    mask = alice.post(f"/cases/{case}/exports/segmentations", chosen, 200).content

    other = alice.case(case_identifier="N-2")
    affine = oblique()
    first = alice.upload(other, {"t1.nii.gz": nifti(scene(places(DIMS, affine)), affine)})
    target = first["result"]["series_ids"][0]
    done = alice.upload(other, {"tumor.nii.gz": mask}, kind="mask", reference_series_id=target)
    [copied] = done["result"]["segmentation_ids"]
    copied = alice.get(f"/segmentations/{copied}").json()
    assert copied["method"] == "imported" and copied["voxel_count"] == segmentation["voxel_count"]
    raw = alice.get(f"/segmentations/{copied['id']}/mask").content
    assert raw == alice.get(f"/segmentations/{segmentation['id']}/mask").content
    [imported] = alice.upload(other, {"tumor.ply": exported}, mesh_space="RAS")["result"]["mesh_ids"]
    imported = alice.get(f"/meshes/{imported}").json()
    assert imported["origin"] == "imported"
    assert close(imported["current_version"]["bounds"], mesh["current_version"]["bounds"], 0.01)


def ct_slices() -> tuple[dict[str, bytes], np.ndarray]:
    """A CT with everything in its headers that names the patient. Returns the files and the affine."""
    spacing, thickness, rows, columns, count = 2.5, 3.0, 48, 52, 40
    corner = np.array([-(columns - 1) / 2, -(rows - 1) / 2]) * spacing
    study, series, frame = generate_uid(), generate_uid(), generate_uid()
    files = {}
    for number in range(count):
        height = (number - (count - 1) / 2) * thickness
        j, i = np.meshgrid(np.arange(rows), np.arange(columns), indexing="ij")
        lps = np.stack([corner[0] + i * spacing, corner[1] + j * spacing, np.full(i.shape, height)], axis=-1)
        image = Dataset()
        image.SOPClassUID, image.SOPInstanceUID = CTImageStorage, generate_uid()
        image.StudyInstanceUID, image.SeriesInstanceUID = study, series
        image.FrameOfReferenceUID, image.Modality = frame, "CT"
        image.PatientName, image.PatientID = "Mustermann^Erika", "KIS-4711"
        image.PatientBirthDate, image.InstitutionName = "19500203", "Klinikum Musterstadt"
        image.ReferringPhysicianName, image.AccessionNumber = "Doe^John", "A-99887"
        image.SeriesDescription, image.InstanceNumber = "Head for Mustermann 1.0", number + 1
        image.ImagePositionPatient = [*corner.tolist(), height]
        image.ImageOrientationPatient = [1, 0, 0, 0, 1, 0]
        image.PixelSpacing, image.SliceThickness = [spacing, spacing], thickness
        image.Rows, image.Columns, image.SamplesPerPixel = rows, columns, 1
        image.PhotometricInterpretation = "MONOCHROME2"
        image.BitsAllocated = image.BitsStored = 16
        image.HighBit, image.PixelRepresentation = 15, 0
        image.RescaleSlope, image.RescaleIntercept = 1, -1024
        image.PixelData = (scene(lps * [-1, -1, 1]) + 1024).astype("<u2").tobytes()
        image.file_meta = FileMetaDataset()
        image.file_meta.MediaStorageSOPClassUID = image.SOPClassUID
        image.file_meta.MediaStorageSOPInstanceUID = image.SOPInstanceUID
        image.file_meta.TransferSyntaxUID = ExplicitVRLittleEndian
        content = io.BytesIO()
        pydicom.dcmwrite(content, image, enforce_file_format=True)
        files[f"Mustermann/CT/{(number * 17) % count:04d}.dcm"] = content.getvalue()
    return files


def test_a_dicom_series_loses_the_name_of_the_patient(alice, rt):
    names = ("Mustermann", "Erika", "KIS-4711", "19500203", "Musterstadt", "A-99887", "Doe")
    case = alice.case(case_identifier="D-1")
    done = alice.upload(case, ct_slices())
    assert done["result"]["rejected"] == []
    series = alice.get(f"/series/{done['result']['series_ids'][0]}").json()
    assert (series["modality"], series["unit"], series["num_files"]) == ("CT", "HU", 40)
    assert series["deidentified"] and series["source_format"] == "dicom"
    assert np.array_equal(voxels(alice, series), scene(in_world(series)))

    originals = alice.get(f"/series/{series['id']}/download?format=original").content
    with zipfile.ZipFile(io.BytesIO(originals)) as archive:
        kept = [archive.read(name) for name in archive.namelist()]
        listed = " ".join(archive.namelist())
    first = pydicom.dcmread(io.BytesIO(kept[0]))
    assert len(kept) == 40 and first.Modality == "CT" and first.RescaleIntercept == -1024
    segmentation = alice.segmentation(case, series["id"])
    drawn = alice.draw(segmentation, is_tumor(voxels(alice, series)).astype(np.uint8)).json()
    chosen = {"segmentation_ids": [drawn["id"]], "format": "dicom-seg"}
    exported = alice.post(f"/cases/{case}/exports/segmentations", chosen, 200)
    result = pydicom.dcmread(io.BytesIO(exported.content))
    assert result.SOPClassUID == SegmentationStorage
    assert result.FrameOfReferenceUID == first.FrameOfReferenceUID
    assert result.ReferencedSeriesSequence[0].SeriesInstanceUID == first.SeriesInstanceUID

    shown = json.dumps([series, done, alice.get(f"/cases/{case}/audit").json()]) + listed
    for name in names:
        assert name not in shown, name
        assert not any(name.encode() in content for content in (*kept, exported.content)), name


def test_an_image_in_two_files_needs_both_from_one_folder(alice):
    """Folders can differ in upper and lower case only. A header fits the voxels of any scan of its size."""
    bright = scene(places(DIMS, oblique()))
    header, bright_voxels = nifti_pair(bright, oblique())
    other_header, dark_voxels = nifti_pair(bright // 2, oblique())
    halves = {"visit/T1.hdr": header, "Visit/T1.img": dark_voxels}
    alice.upload(alice.case(), halves, "failed")

    whole = halves | {"visit/T1.img": bright_voxels, "Visit/T1.hdr": other_header}
    result = alice.upload(alice.case(), whole)["result"]
    first, second = (alice.get(f"/series/{series_id}").json() for series_id in result["series_ids"])
    expected = scene(in_world(first))
    for image in (voxels(alice, first), voxels(alice, second)):
        assert np.array_equal(image, expected) or np.array_equal(image, expected // 2)
    assert not np.array_equal(voxels(alice, first), voxels(alice, second))


def test_two_scans_are_brought_together(alice):
    """The patient lay differently the second time. After the registration both show the same place."""
    case = alice.case(case_identifier="R-1")
    affine = oblique()
    moved = np.eye(4)  # from the position of the first scan to that of the second
    moved[:3, :3], moved[:3, 3] = turned(6) @ turned(-4, axis=0), [5.0, -7.0, 4.0]
    fixed = alice.upload(case, {"first_T1w.nii.gz": nifti(scene(places(DIMS, affine)), affine)})
    there = places(DIMS, np.linalg.inv(moved) @ affine)
    second = alice.upload(case, {"second_T1w.nii.gz": nifti(scene(there), affine)})
    fixed, moving = fixed["result"]["series_ids"][0], second["result"]["series_ids"][0]

    body = {"fixed_series_id": fixed, "mode": "rigid"}
    job = alice.job(alice.post(f"/series/{moving}/register", body, 202).json())
    [found] = alice.get(f"/cases/{case}/registrations").json()
    assert found["id"] == job["result"]["registration_id"] and found["quality"] != "failed", found
    assert (
        alice.get(f"/series/{moving}").json()["to_world"] == np.eye(4).tolist()
    )  # not before it is accepted
    alice.patch(f"/registrations/{found['id']}", {"status": "accepted"})
    series = alice.get(f"/series/{moving}").json()
    marked = in_world(series)[is_tumor(voxels(alice, series))]
    assert close(marked.mean(axis=0), TUMOR, 1.0)
    corners = np.array([[x, y, z] for x in (-50, 50) for y in (-50, 50) for z in (-50, 50)])
    back = np.array(series["to_world"]) @ moved
    assert close(corners @ back[:3, :3].T + back[:3, 3], corners, 2.0)


MODEL = {
    "id": "both-images",
    "name": "Bright in both images",
    "version": "1",
    "format": "command",
    "license": "None",
    "intended_use": "A test",
    "inputs": [{"sequences": ["T1"]}, {"sequences": ["T2"]}],
    "outputs": [{"structure": "tumor", "labels": [1]}],
    "gpu": "no",
    "command": ["{python}", "{model}/run.py", "{input_0}", "{input_1}", "{output}"],
}
PROGRAM = """
import sys, nibabel, numpy
first, second = (nibabel.load(path) for path in sys.argv[1:3])
both = (first.get_fdata() > 500) & (second.get_fdata() > 350)  # halfway: the edge is interpolated
nibabel.save(nibabel.Nifti1Image(both.astype(numpy.uint8), first.affine), sys.argv[3])
"""


def test_a_model_that_needs_two_images(alice, tmp_path, monkeypatch):
    """The second one has another grid, and the patient lay differently when it was taken."""
    folder = tmp_path / "models" / MODEL["id"]
    folder.mkdir(parents=True, mode=0o755)
    (folder / "neuroptra-model.json").write_text(json.dumps(MODEL))
    (folder / "run.py").write_text(PROGRAM)
    monkeypatch.setenv("NEUROPTRA_MODELS_DIR", str(folder.parent))

    case, affine, other = alice.case(), oblique(), np.diag([3.0, 3.2, 2.9, 1])
    other[:3, 3] = [-74, -80, -70]
    moved = np.eye(4)
    moved[:3, :3], moved[:3, 3] = turned(6) @ turned(-4, axis=0), [5.0, -7.0, 4.0]
    there = places((50, 51, 49), np.linalg.inv(moved) @ other)
    first = alice.upload(case, {"first_T1w.nii.gz": nifti(scene(places(DIMS, affine)), affine)})
    second = alice.upload(case, {"second_T2w.nii.gz": nifti(scene(there), other)})
    [fixed], [moving] = first["result"]["series_ids"], second["result"]["series_ids"]

    def offered() -> bool:
        known = alice.get(f"/series/{fixed}/segmentation-capabilities").json()
        return next(item["supported"] for item in known if item["structure"] == "tumor")

    assert not offered()  # nobody knows how the two images fit together
    result = RegistrationResult(np.linalg.inv(moved), "MI", 0.1, 0.9, 0.2, 0.9, "good", [], None)
    monkeypatch.setitem(engine.overrides, "imaging.registration:register", lambda *_: result)
    job = alice.post(f"/series/{moving}/register", {"fixed_series_id": fixed, "mode": "rigid"}, 202).json()
    registration = alice.job(job)["result"]["registration_id"]
    alice.patch(f"/registrations/{registration}", {"status": "accepted"})
    assert offered()

    body = {"series_id": fixed, "structures": ["tumor"]}
    done = alice.job(alice.post(f"/cases/{case}/segmentations/auto", body, 202).json())["result"]
    assert done["skipped"] == [] and len(done["mesh_ids"]) == 1
    found = alice.get(f"/segmentations/{done['segmentation_ids'][0]}").json()
    assert found["algorithm"]["kind"] == "ai_model" and found["method"] == "automated"
    series = alice.get(f"/series/{fixed}").json()
    raw = alice.get(f"/segmentations/{found['id']}/mask").content
    mask = np.frombuffer(raw, np.uint8).reshape(series["dims"], order="F") > 0
    truth = is_tumor(voxels(alice, series))
    assert close(in_world(series)[mask].mean(axis=0), TUMOR, 0.6)
    assert 2 * (mask & truth).sum() / (mask.sum() + truth.sum()) > 0.9


def test_files_that_are_no_images(alice, rt):
    case = alice.case()
    for files in ({"notes.txt": b"Nothing to see here."}, {"scan.nii": b"\0" * 400}, {"scan.dcm": b"x"}):
        done = alice.upload(case, files, status="failed")
        assert done["error"] and "unexpected problem" not in done["error"], done
    assert alice.get(f"/cases/{case}/series").json() == []
    assert list(rt.store.list(f"cases/{case}")) == []


def skull(points: np.ndarray) -> np.ndarray:
    """The upper part of a head in Hounsfield units. Bone is thicker on the right and in front."""

    def inside(center, radii) -> np.ndarray:
        return np.linalg.norm((points - np.array(center)) / np.array(radii), axis=-1) < 1

    value = np.where(inside((0, 0, 0), (64, 77, 69)), 45.0, -1000.0)
    value = np.where(inside((0, 0, 0), (59, 72, 64)), 1100, value)
    value = np.where(inside((-2, -2.5, 0), (53, 64, 58)), 34, value)
    texture = 4 * np.sin(points[..., 0] / 2.4) + 3 * np.cos(points[..., 1] / 3.2) + 3 * np.sin(points[..., 2])
    return np.where(value > -1000, value + texture, value).astype(np.int16)


def test_automatic_segmentation(alice):
    case, affine, dims = alice.case(), oblique(), (48, 27, 44)
    affine[:3, :3] = affine[:3, :3] / np.linalg.norm(affine[:3, :3], axis=0) * 4
    affine[:3, 3] = [0, 0, 22] - affine[:3, :3] @ ((np.array(dims) - 1) / 2)
    done = alice.upload(case, {"head_CT.nii.gz": nifti(skull(places(dims, affine)), affine)})
    series = alice.get(f"/series/{done['result']['series_ids'][0]}").json()
    assert (series["modality"], series["unit"]) == ("CT", "HU")
    known = alice.get(f"/series/{series['id']}/segmentation-capabilities").json()
    known = {item["structure"]: item for item in known}
    assert known["skull"]["supported"] and known["skull"]["yields"] == "automated"
    assert not known["tumor"]["supported"] and known["tumor"]["reason"]

    body = {"series_id": series["id"], "structures": ["skull", "tumor"]}
    done = alice.job(alice.post(f"/cases/{case}/segmentations/auto", body, 202).json())["result"]
    assert [(item["structure"], bool(item["reason"])) for item in done["skipped"]] == [("tumor", True)]
    [found] = alice.get(f"/cases/{case}/segmentations").json()
    assert found["id"] in done["segmentation_ids"] and found["structure"] == "skull"
    assert found["method"] == "automated" and found["algorithm"]["kind"] == known["skull"]["kind"]
    raw = alice.get(f"/segmentations/{found['id']}/mask").content
    mask = np.frombuffer(raw, np.uint8).reshape(series["dims"], order="F") > 0
    truth = voxels(alice, series) > 600
    assert 2 * (mask & truth).sum() / (mask.sum() + truth.sum()) > 0.9
    where = in_world(series)
    assert close(where[mask].mean(axis=0), where[truth].mean(axis=0), 1.0)
    [mesh] = alice.get(f"/cases/{case}/meshes").json()
    corners = [where[mask].min(axis=0), where[mask].max(axis=0)]
    assert close(mesh["current_version"]["bounds"], corners, 4.0)  # one voxel
