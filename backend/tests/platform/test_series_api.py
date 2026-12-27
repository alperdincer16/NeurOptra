"""Series: voxels byte for byte, downloads, and where the images lie relative to each other."""

from __future__ import annotations

import gzip
import io
import zipfile

import fake_imaging
import numpy as np
import pytest
from fake_imaging import AFFINE, DIMS, box, image_file, mask_file

from neuroptra import engine
from neuroptra.imaging.types import RegistrationResult

IDENTITY = np.eye(4).tolist()
SHIFT = [[1, 0, 0, 1], [0, 1, 0, 2], [0, 0, 1, 3], [0, 0, 0, 1]]  # what the fake registration finds
FIELDS = (
    "id case_id modality sequence sequence_source description source_format dims frames spacing affine "
    "to_world dtype unit intensity window acquisition_plane num_files size_bytes warnings deidentified "
    "metadata derived_from registration_id created_at"
).split()


def voxels(content: bytes) -> np.ndarray:
    with np.load(io.BytesIO(content)) as file:
        return file["array"]


def series_of(browser, series_id: str) -> dict:
    return browser.get(f"/series/{series_id}").json()


def register(browser, moving: str, fixed: str, mode: str = "rigid") -> dict:
    job = browser.post(f"/series/{moving}/register", {"fixed_series_id": fixed, "mode": mode}, 202).json()
    created = browser.job(job)["result"]["registration_id"]
    case = job["case_id"]
    return next(r for r in browser.get(f"/cases/{case}/registrations").json() if r["id"] == created)


def review(browser, registration: dict, status: str, code: int = 200) -> dict:
    return browser.patch(f"/registrations/{registration['id']}", {"status": status}, code).json()


# ------------------------------------------------------------------------------------ voxels


@pytest.mark.parametrize("dtype", ["int16", "uint8", "float32"])
def test_voxels_arrive_exactly_as_documented(alice, dtype):
    array = np.random.default_rng(3).integers(0, 200, DIMS).astype(dtype)
    content = fake_imaging._file(array, what="image", sequence="T1", affine=AFFINE.tolist())
    job = alice.upload(alice.case(), {"a.npz": content})
    series = series_of(alice, job["result"]["series_ids"][0])
    assert series["dtype"] == dtype and series["dims"] == list(DIMS) and series["frames"] == 1
    assert series["size_bytes"] == array.nbytes and series["spacing"] == [2, 2, 3]
    assert series["affine"] == AFFINE.tolist() and series["to_world"] == IDENTITY
    assert set(FIELDS) <= series.keys()

    with alice.http.stream("GET", f"/api/series/{series['id']}/volume") as response:
        raw = b"".join(response.iter_raw())
    assert response.headers["content-encoding"] == "gzip"
    assert int(response.headers["content-length"]) == len(raw)
    assert response.headers["cache-control"] == "private, no-store"
    assert response.headers["content-type"] == "application/octet-stream"
    data = gzip.decompress(raw)
    assert data == array.tobytes(order="F")
    i, j, k = 3, 4, 2
    index = i + j * DIMS[0] + k * DIMS[0] * DIMS[1]
    assert np.frombuffer(data, dtype)[index] == array[i, j, k]

    tag = response.headers["etag"]
    for value in (tag, f'W/{tag}, "other"', "*"):
        again = alice.get(f"/series/{series['id']}/volume", 304, headers={"If-None-Match": value})
        assert again.content == b"" and again.headers["etag"] == tag
    alice.get(f"/series/{series['id']}/volume", headers={"If-None-Match": '"other"'})


def test_time_points(alice):
    content = image_file("FMRI", frames=3)
    job = alice.upload(alice.case(), {"a.npz": content})
    series = series_of(alice, job["result"]["series_ids"][0])
    assert series["frames"] == 3
    data = voxels(content)
    assert series["size_bytes"] == data.nbytes
    for frame in range(3):
        got = alice.get(f"/series/{series['id']}/volume?frame={frame}").content
        assert got == data[..., frame].tobytes(order="F")
    alice.get(f"/series/{series['id']}/volume?frame=3", 404)
    alice.get(f"/series/{series['id']}/volume?frame=-1", 422)


def test_editing_a_series(alice):
    case = alice.case()
    series = alice.series(case, "T1")
    body = {"sequence": "T1C", "description": "After contrast", "window": {"center": 40, "width": 80}}
    changed = alice.patch(f"/series/{series['id']}", body).json()
    assert (changed["sequence"], changed["sequence_source"]) == ("T1C", "user")
    assert changed["description"] == "After contrast" and changed["window"] == {"center": 40, "width": 80}
    for wrong in ({"sequence": "T9"}, {"window": {"center": 1, "width": 0}}, {"description": None}):
        alice.patch(f"/series/{series['id']}", wrong, 422)
    alice.patch(f"/series/{series['id']}", {"window": {"center": float(1), "width": 5}})
    assert alice.audit(case).count("series.updated") == 1


def test_the_thumbnail(alice):
    series = alice.series(alice.case())
    picture = alice.get(f"/series/{series['id']}/thumbnail")
    assert picture.headers["content-type"] == "image/png" and picture.content[:4] == b"\x89PNG"


def test_downloads(alice, tmp_path):
    import nibabel
    import nrrd

    content = image_file("FLAIR", seed=5)
    case = alice.case(name="Frontal läsion")
    series = alice.get(
        f"/series/{alice.upload(case, {'study/flair.npz': content})['result']['series_ids'][0]}"
    ).json()
    data = voxels(content)

    response = alice.get(f"/series/{series['id']}/download?format=nifti")
    assert "filename*=UTF-8''" in response.headers["content-disposition"]
    (tmp_path / "a.nii.gz").write_bytes(response.content)
    image = nibabel.load(tmp_path / "a.nii.gz")
    assert np.array_equal(np.asanyarray(image.dataobj), data) and np.allclose(image.affine, AFFINE)

    (tmp_path / "a.nrrd").write_bytes(alice.get(f"/series/{series['id']}/download?format=nrrd").content)
    array, header = nrrd.read(str(tmp_path / "a.nrrd"))
    assert np.array_equal(array, data)
    assert header["space"] == "left-posterior-superior"
    assert np.allclose(header["space origin"], AFFINE[:3, 3] * (-1, -1, 1))

    archive = zipfile.ZipFile(
        io.BytesIO(alice.get(f"/series/{series['id']}/download?format=original").content)
    )
    assert archive.testzip() is None and [archive.read(name) for name in archive.namelist()] == [content]
    assert alice.audit(case).count("export.series") == 3
    alice.get(f"/series/{series['id']}/download?format=dicom", 422)


# ---------------------------------------------------------------------------------- deleting


def test_a_series_in_use_is_not_deleted_by_accident(alice, bob):
    case = alice.case()
    result = alice.upload(case, {"a.npz": image_file(), "m.npz": mask_file()})["result"]
    [series], [segmentation] = result["series_ids"], result["segmentation_ids"]
    alice.job(alice.post(f"/segmentations/{segmentation}/mesh", {}, 202).json())
    refusal = alice.delete(f"/series/{series}", 409).json()
    assert refusal["code"] == "in_use" and refusal["segmentation_ids"] == [segmentation]
    alice.share(case, bob, "edit")
    bob.delete(f"/series/{series}?cascade=true", 403)  # it would delete a model, which only owners do
    alice.delete(f"/series/{series}?cascade=true")
    state = alice.get(f"/cases/{case}").json()
    assert state["counts"]["series"] == state["counts"]["segmentations"] == state["counts"]["meshes"] == 0
    assert state["reference_series_id"] is None and state["processing_status"] == "empty"
    alice.get(f"/segmentations/{segmentation}", 404)
    alice.get(f"/series/{series}/volume", 404)


def test_another_series_takes_over_as_reference(alice):
    case = alice.case()
    first = alice.series(case, "T1C")
    second = alice.series(case, "T2", seed=1)
    assert alice.get(f"/cases/{case}").json()["reference_series_id"] == first["id"]
    alice.delete(f"/series/{first['id']}")
    assert alice.get(f"/cases/{case}").json()["reference_series_id"] == second["id"]


# ----------------------------------------------------------------------------- registration


OTHER_GRID = AFFINE + np.array([[0, 0, 0, 30.0], [0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0]])


@pytest.fixture
def pair(alice):
    """A reference series, and two of another examination that share its frame of reference."""
    case = alice.case()
    fixed = alice.series(case, "T1C", frame="1.1")["id"]
    moving = alice.series(case, "CT", seed=1, frame="2.2", affine=OTHER_GRID)["id"]
    sibling = alice.series(case, "CTA", seed=2, frame="2.2", affine=OTHER_GRID)["id"]
    return case, fixed, moving, sibling


def test_accepting_and_rejecting(alice, pair):
    case, fixed, moving, sibling = pair
    registration = register(alice, moving, fixed)
    assert registration["status"] == "unreviewed" and registration["quality"] == "good"
    assert registration["matrix"] == SHIFT and registration["metric"]["name"] == "mutual information"
    assert registration["checks"][0] == {
        "name": "Overlap",
        "passed": True,
        "detail": "The images overlap by 90 %.",
    }
    assert series_of(alice, moving)["to_world"] == IDENTITY  # nothing moves before a person agrees
    assert review(alice, registration, "accepted")["status"] == "accepted"
    for series in (moving, sibling):  # the whole examination moves
        assert series_of(alice, series)["to_world"] == SHIFT
    assert series_of(alice, moving)["registration_id"] == registration["id"]
    assert series_of(alice, fixed)["to_world"] == IDENTITY
    # A series of the same examination that is added later lands in the right place
    later = alice.series(case, "MRA", seed=9, frame="2.2", affine=OTHER_GRID)
    assert later["to_world"] == SHIFT

    review(alice, registration, "rejected")
    for series in (moving, sibling, later["id"]):
        assert series_of(alice, series)["to_world"] == IDENTITY
    assert "registration.accepted" in alice.audit(case) and "registration.rejected" in alice.audit(case)


def test_the_newer_registration_counts(alice, pair):
    _, fixed, moving, _ = pair
    first, second = register(alice, moving, fixed), register(alice, moving, fixed, "affine")
    review(alice, first, "accepted")
    review(alice, second, "accepted")
    found = {r["id"]: r["status"] for r in alice.get(f"/cases/{pair[0]}/registrations").json()}
    assert found == {first["id"]: "unreviewed", second["id"]: "accepted"}
    assert series_of(alice, moving)["to_world"] == SHIFT  # once, not twice


def test_models_move_only_when_they_are_built_again(alice, pair):
    case, fixed, moving, _ = pair
    segmentation = alice.segmentation(case, moving)
    segmentation = alice.draw(segmentation, box()).json()
    job = alice.job(alice.post(f"/segmentations/{segmentation['id']}/mesh", {}, 202).json())
    state = alice.get(f"/segmentations/{segmentation['id']}").json()
    assert state["mesh_id"] == job["result"]["mesh_id"] and state["mesh_outdated"] is False
    review(alice, register(alice, moving, fixed), "accepted")
    assert alice.get(f"/segmentations/{segmentation['id']}").json()["mesh_outdated"] is True
    before = alice.get(f"/meshes/{state['mesh_id']}").json()["current_version"]["bounds"]
    alice.job(alice.post(f"/segmentations/{segmentation['id']}/mesh", {}, 202).json())
    after = alice.get(f"/meshes/{state['mesh_id']}").json()["current_version"]["bounds"]
    assert np.allclose(np.subtract(after, before), [[1, 2, 3], [1, 2, 3]], atol=1e-3)
    assert alice.get(f"/segmentations/{segmentation['id']}").json()["mesh_outdated"] is False


def test_a_failed_registration_cannot_be_accepted(alice, pair):
    _, fixed, moving, _ = pair

    def poor(*_):
        return RegistrationResult(np.eye(4), "MI", -0.2, -0.2, 9.0, 0.1, "failed", [("x", False, "y")], None)

    engine.overrides["imaging.registration:register"] = poor
    registration = register(alice, moving, fixed)
    assert registration["quality"] == "failed" and registration["checks"][0]["passed"] is False
    assert review(alice, registration, "accepted", 409)["code"] == "registration_failed"
    review(alice, registration, "rejected")


def test_what_cannot_be_registered(alice, bob, pair):
    _, fixed, moving, _ = pair
    refusal = alice.post(f"/series/{fixed}/register", {"fixed_series_id": moving, "mode": "rigid"}, 409)
    assert refusal.json()["code"] == "reference_series"
    foreign = bob.series(bob.case())["id"]
    for body in (
        {"fixed_series_id": moving, "mode": "rigid"},
        {"fixed_series_id": foreign, "mode": "rigid"},
        {"fixed_series_id": fixed, "mode": "magic"},
        {"mode": "rigid"},
    ):
        alice.post(f"/series/{moving}/register", body, 422)


def test_deformable_registration_makes_a_new_series(alice, pair):
    case, fixed, moving, _ = pair
    registration = register(alice, moving, fixed, "deformable")
    derived = series_of(alice, registration["resampled_series_id"])
    assert derived["derived_from"] == moving and derived["source_format"] == "derived"
    assert derived["affine"] == series_of(alice, fixed)["affine"]
    review(alice, registration, "accepted")
    assert series_of(alice, moving)["to_world"] == IDENTITY
    segmentation = alice.segmentation(case, derived["id"])
    assert review(alice, registration, "rejected", 409)["code"] == "in_use"
    alice.delete(f"/segmentations/{segmentation['id']}")
    assert review(alice, registration, "rejected")["resampled_series_id"] is None
    alice.get(f"/series/{derived['id']}", 404)
    assert review(alice, registration, "accepted", 409)["code"] == "result_deleted"


def test_choosing_another_reference(alice, pair):
    case, fixed, moving, sibling = pair
    registration = register(alice, moving, fixed)
    review(alice, registration, "accepted")
    alice.patch(f"/cases/{case}", {"reference_series_id": moving})
    back = np.linalg.inv(SHIFT)
    assert np.allclose(series_of(alice, fixed)["to_world"], back)
    for series in (moving, sibling):
        assert np.allclose(series_of(alice, series)["to_world"], IDENTITY)
    [turned] = alice.get(f"/cases/{case}/registrations").json()
    assert (turned["moving_series_id"], turned["fixed_series_id"]) == (fixed, moving)
    assert np.allclose(turned["matrix"], back)
    # With models in the case the world must not change under them
    alice.mesh(case)
    refusal = alice.patch(f"/cases/{case}", {"reference_series_id": fixed}, 409).json()
    assert refusal["code"] == "reference_in_use"
    alice.patch(f"/cases/{case}", {"reference_series_id": sibling})  # lies in the same place


def test_what_can_be_segmented(alice):
    case = alice.case()
    plain, contrast = alice.series(case, "T1"), alice.series(case, "T1C", seed=1)
    [found] = alice.get(f"/series/{plain['id']}/segmentation-capabilities").json()
    assert found == {
        "structure": "tumor",
        "label": "Tumor",
        "group": "Lesion",
        "supported": False,
        "kind": "manual",
        "yields": None,
        "reason": "This needs a T1 series with contrast.",
        "requires": ["T1C"],
    }
    [found] = alice.get(f"/series/{contrast['id']}/segmentation-capabilities").json()
    assert found["supported"] and found["yields"] == "automated"


def test_the_library_may_be_missing(alice, monkeypatch):
    """The platform starts and explains itself without the imaging library."""
    engine.overrides.pop("imaging.registration:register")
    monkeypatch.setitem(__import__("sys").modules, "neuroptra.imaging.registration", None)
    case = alice.case()
    fixed, moving = alice.series(case), alice.series(case, "T2", seed=1)
    body = {"fixed_series_id": fixed["id"], "mode": "rigid"}
    job = alice.job(alice.post(f"/series/{moving['id']}/register", body, 202).json(), "failed")
    assert "Traceback" not in job["error"] and "neuroptra." not in job["error"]
