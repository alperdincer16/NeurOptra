"""The other images of a case that automatic segmentation may use, and where they lie."""

from __future__ import annotations

import io
from types import SimpleNamespace

import fake_imaging
import numpy as np
import pytest
from fake_imaging import AFFINE, DIMS, image_file

from neuroptra import engine
from neuroptra.imaging.types import ImagingError
from neuroptra.models import Series
from neuroptra.services import images
from neuroptra.storage.backends import BlobMissingError
from neuroptra.storage.vault import case_prefix, open_vault

SHIFT = np.array([[1.0, 0, 0, 1], [0, 1, 0, 2], [0, 0, 1, 3], [0, 0, 0, 1]])  # of the fake registration


def moved(x: float) -> np.ndarray:
    """Another grid, so that only the frame of reference tells whether images fit together."""
    affine = AFFINE.copy()
    affine[0, 3] += x
    return affine


GRIDS = {
    "T1C": AFFINE,
    "FLAIR": moved(20),
    "T2": moved(40),
    "ADC": moved(60),
    "SWI": moved(80),
    "PD": moved(90),
}
FRAMES = {"T1C": "1.1", "FLAIR": "1.1", "T2": "2.2", "ADC": "2.2", "SWI": "3.3", "PD": "3.3"}


def file_of(sequence: str) -> bytes:
    options = {"seed": list(GRIDS).index(sequence), "affine": GRIDS[sequence], "frame": FRAMES[sequence]}
    return image_file(sequence, **options)


def voxels_of(sequence: str) -> np.ndarray:
    with np.load(io.BytesIO(file_of(sequence))) as content:
        return content["array"]


@pytest.fixture
def study(alice):
    """The reference T1C with a FLAIR, a second examination that was registered to it (T2 and ADC),
    and a third one whose place nobody knows (SWI and PD)."""
    case = alice.case()
    ids = {}
    for sequence in GRIDS:
        done = alice.upload(case, {f"{sequence}.npz": file_of(sequence)})
        [ids[sequence]] = done["result"]["series_ids"]
    body = {"fixed_series_id": ids["T1C"], "mode": "rigid"}
    job = alice.job(alice.post(f"/series/{ids['T2']}/register", body, 202).json())
    alice.patch(f"/registrations/{job['result']['registration_id']}", {"status": "accepted"})
    return SimpleNamespace(case=case, ids=ids)


@pytest.fixture
def given():
    """What the algorithm was given each time, and the images it loaded."""
    calls = []

    def segment(volume, structures, progress, companions, workdir):
        loaded = {companion.header.sequence: companion.load() for companion in companions}
        headers = {companion.header.sequence: companion.header for companion in companions}
        calls.append(SimpleNamespace(volume=volume, headers=headers, loaded=loaded))
        return fake_imaging.segment(volume, structures, progress, companions, workdir)

    engine.overrides["segmentation.auto:segment"] = segment
    return calls


def segment(browser, study, sequence: str, status: str = "done", **values) -> dict:
    body = {"series_id": study.ids[sequence], "structures": ["tumor"]} | values
    job = browser.post(f"/cases/{study.case}/segmentations/auto", body, 202).json()
    return browser.job(job, status)


@pytest.mark.parametrize(
    ("segmented", "expected"),
    [
        # Everything that is aligned with the reference, in the coordinates of the segmented series
        ("T1C", {"FLAIR": GRIDS["FLAIR"], "T2": SHIFT @ GRIDS["T2"], "ADC": SHIFT @ GRIDS["ADC"]}),
        (
            "T2",
            {
                "T1C": np.linalg.inv(SHIFT) @ AFFINE,
                "FLAIR": np.linalg.inv(SHIFT) @ GRIDS["FLAIR"],
                "ADC": GRIDS["ADC"],
            },
        ),
        # Aligned with nothing but the other image of its own examination
        ("SWI", {"PD": GRIDS["PD"]}),
    ],
)
def test_other_images_come_with_their_place(alice, study, given, monkeypatch, segmented, expected):
    asked = []

    def capabilities(header, others):
        asked.append((header, {other.sequence: other for other in others}))
        return fake_imaging.capabilities(header, others)

    monkeypatch.setitem(engine.overrides, "segmentation.auto:capabilities", capabilities)
    alice.get(f"/series/{study.ids[segmented]}/segmentation-capabilities")
    segment(alice, study, segmented)
    [(header, others)], [call] = asked, given
    assert header.sequence == call.volume.sequence == segmented
    assert np.array_equal(call.volume.affine, GRIDS[segmented])
    assert np.array_equal(call.volume.data, voxels_of(segmented))

    assert set(others) == set(call.headers) == set(expected)  # SWI and PD are missing for all but themselves
    for sequence, affine in expected.items():
        for volume in (others[sequence], call.headers[sequence], call.loaded[sequence]):
            assert volume.dims == DIMS and volume.data.dtype == np.int16
            assert np.allclose(volume.affine, affine, rtol=0, atol=1e-9)
        assert not call.headers[sequence].data.any()  # only the shape until it is loaded
        assert np.array_equal(call.loaded[sequence].data, voxels_of(sequence))


def test_the_same_point_of_the_patient(alice, study, given):
    """A voxel of the other image leads to the same place directly and through the case."""
    segment(alice, study, "T2")
    voxel = np.array([3, 1, 4, 1])
    series = {name: alice.get(f"/series/{key}").json() for name, key in study.ids.items()}
    to_case = np.array(series["T2"]["to_world"])
    for sequence, volume in given[0].loaded.items():
        through_the_case = np.array(series[sequence]["to_world"]) @ series[sequence]["affine"] @ voxel
        assert np.allclose(to_case @ volume.affine @ voxel, through_the_case, rtol=0, atol=1e-9)


def test_a_deformed_image_lies_on_the_fixed_one(alice, study, given):
    body = {"fixed_series_id": study.ids["T1C"], "mode": "deformable"}
    job = alice.job(alice.post(f"/series/{study.ids['PD']}/register", body, 202).json())
    alice.patch(f"/registrations/{job['result']['registration_id']}", {"status": "accepted"})
    segment(alice, study, "T1C")
    assert np.array_equal(given[0].headers["PD"].affine, AFFINE)  # the deformed copy
    assert (given[0].loaded["PD"].data == 1).all() and "SWI" not in given[0].headers


def test_images_are_only_read_when_they_are_needed(alice, study, monkeypatch):
    read = []

    def load(database, vault, series, **options):
        read.append(series.sequence)
        return original(database, vault, series, **options)

    original = images.load
    monkeypatch.setattr(images, "load", load)
    segment(alice, study, "T1C")  # the fake algorithm looks at no other image
    assert read == ["T1C"]


def test_images_of_other_cases_stay_out(alice, bob, study, given):
    for browser in (alice, bob):  # also with the same frame of reference
        browser.series(browser.case(), "MRA", frame="1.1")
    segment(alice, study, "T1C")
    assert set(given[0].headers) == {"FLAIR", "T2", "ADC"}


@pytest.mark.parametrize("problem", [None, ImagingError("no", "It does not work."), RuntimeError("bug")])
def test_plain_files_are_gone_before_the_models_are_built(alice, study, monkeypatch, problem):
    places = []

    def algorithm(volume, structures, progress, companions, workdir):
        assert workdir.stat().st_mode & 0o777 == 0o700 and not list(workdir.iterdir())
        (workdir / "input").mkdir()
        (workdir / "input" / "image.nii").write_bytes(b"a patient")
        places.append(workdir)
        if problem is not None:
            raise problem
        return fake_imaging.segment(volume, structures, progress)

    def build(*args, **options):
        assert not places[0].exists()
        return fake_imaging.mesh_from_mask(*args, **options)

    monkeypatch.setitem(engine.overrides, "segmentation.auto:segment", algorithm)
    monkeypatch.setitem(engine.overrides, "meshing.build:mesh_from_mask", build)
    done = segment(alice, study, "T1C", "failed" if problem else "done")
    assert places and not places[0].exists()
    if problem is None:
        assert len(done["result"]["mesh_ids"]) == 1 and not done["result"]["skipped"]


def test_an_image_that_disappears_while_it_is_needed(alice, study, rt):
    """Deleted by a person: a reason fit for the user. Lost by the storage: a problem of the server."""
    with rt.db.read() as db:
        flair, adc = db.get(Series, study.ids["FLAIR"]), db.get(Series, study.ids["ADC"])
        vault = open_vault(db, rt.store, rt.master_keys, study.case)

    class DeletedMeanwhile:
        def read(self, blob, *, size):
            alice.delete(f"/series/{study.ids['FLAIR']}")
            return vault.read(blob, size=size)

    for source in (DeletedMeanwhile(), vault):  # while it is being read, and before
        with pytest.raises(ImagingError, match="was deleted while it was needed"):
            images.load(rt.db, source, flair)
    rt.store.delete_prefix(case_prefix(study.case))
    with pytest.raises(BlobMissingError):
        images.load(rt.db, vault, adc)
