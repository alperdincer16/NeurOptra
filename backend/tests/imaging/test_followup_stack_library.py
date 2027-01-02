"""DICOM import, follow-up: volumes that lack an image, distances of slices, names, kinds of series."""

from __future__ import annotations

import time
from collections.abc import Callable, Collection, Sequence
from pathlib import Path
from typing import Any

import numpy as np
import pydicom
import pytest
from dicom_factory import Series, ramp
from imaging_helpers import errors, ingest, only
from pydicom.dataset import Dataset
from pydicom.uid import generate_uid

from neuroptra.imaging.classify import Acquisition, agent_given, classify
from neuroptra.imaging.types import DataWarning, Volume

SMALL: dict[str, Any] = {"rows": 16, "columns": 12, "spacing": (8.0, 10.0)}
CT: dict[str, Any] = {"modality": "CT", "intercept": -1024, "dtype": "uint16"}
AIR = -1024


def message(volume: Volume, code: str) -> DataWarning:
    [found] = [warning for warning in volume.warnings if warning.code == code]
    return found


# ------------------------------------------------------------------------ images of several volumes

DIRECTIONS = ((1, 0, 0), (0, 1, 0), (0, 0, 1), (0.6, 0.8, 0), (0, 0.6, 0.8), (0.8, 0, 0.6))


def b(value: float, direction: Sequence[float] | None = None) -> dict[str, Any]:
    header: dict[str, Any] = {"DiffusionBValue": float(value)}
    return header if direction is None else {**header, "DiffusionGradientOrientation": list(direction)}


def brightness(value: float) -> Callable[[np.ndarray], np.ndarray]:
    """One value in the whole image but for its edge."""
    return lambda points: np.where(points[..., 0] > 40, 0.0, value)


def volumes_of(
    folder: Path,
    headers: Sequence[dict[str, Any]],
    lost: Collection[tuple[int, int]] = (),
    shuffled: bool = False,
    restart: bool = False,
    **common: Any,
) -> list[Path]:
    """One series with a volume for every header. Volume n is 100 * (n + 1) bright.

    ``lost`` names the images that are missing by their volume and slice. With ``restart``, the images
    of every volume are numbered from one.
    """
    one, files = Series(folder), []
    for n, header in enumerate(headers):
        series = Series(
            folder,
            scene=brightness(100.0 * (n + 1)),
            series_uid=one.series_uid,
            study_uid=one.study_uid,
            frame_uid=one.frame_uid,
            prefix=f"v{n:02d}_",
            number_from=1 if restart else 1 + 33 * n,
            header=common | header,
            **SMALL,
        )
        files += series.write(lambda index, ds, n=n: None if (n, index) in lost else ds)  # type: ignore[misc]
    if shuffled:
        numbers = np.random.default_rng(5).permutation(len(files))
        files = [path.rename(folder / f"IM{number:05d}") for path, number in zip(files, numbers, strict=True)]
    return sorted(files)


def origins(volume: Volume) -> list[list[int]]:
    """The volumes of the upload that the slices of every frame come from, -1 for empty slices."""
    data = volume.data if volume.data.ndim == 4 else volume.data[..., None]
    peaks = data.max(axis=(0, 1))
    return [sorted({round(peak / 100) - 1 for peak in peaks[:, t].tolist()}) for t in range(data.shape[3])]


def times(count: int) -> list[dict[str, Any]]:
    return [{"AcquisitionTime": f"1200{4 * t:02d}"} for t in range(count)]


@pytest.mark.parametrize("volume", [0, 1])
@pytest.mark.parametrize("shuffled", [False, True])
@pytest.mark.parametrize("common", [{}, {"TemporalPositionIdentifier": 1, "AcquisitionNumber": 1}])
def test_a_lost_image_costs_a_diffusion_series_one_weighting(
    tmp_path: Path, common: dict[str, Any], shuffled: bool, volume: int
) -> None:
    """With the images counted off at every position, the volume would get a slice of the other one."""
    files = volumes_of(tmp_path / "in", [b(0), b(1000)], {(volume, 16)}, shuffled, **common)
    found = only(ingest(files, tmp_path / "work"))
    assert origins(found) == [[1 - volume]] and found.dims[2] == 33
    assert found.metadata.get("b_values") == ([1000.0] if volume == 0 else None)
    warning = message(found, "incomplete_frames")
    assert warning.message == "1 of 2 volumes of this series is incomplete and was left out."


def test_a_lost_image_costs_a_tensor_series_one_direction(tmp_path: Path) -> None:
    headers = [b(0), *(b(1000, direction) for direction in DIRECTIONS)]
    found = only(ingest(volumes_of(tmp_path / "in", headers, {(3, 16)}), tmp_path / "work"))
    assert origins(found) == [[0], [1], [2], [4], [5], [6]]
    assert found.metadata["b_values"] == [0.0] + 5 * [1000.0]
    kept = [np.zeros(3), *(np.array(direction) for n, direction in enumerate(DIRECTIONS, 1) if n != 3)]
    np.testing.assert_allclose(found.metadata["b_vectors_ras"], np.array(kept) * (-1, -1, 1), atol=1e-6)
    assert "1 of 7 volumes" in message(found, "incomplete_frames").message


@pytest.mark.parametrize(
    "headers",
    [
        times(5),
        [{"AcquisitionDateTime": f"2024010112{4 * t:02d}00"} for t in range(5)],
        [{"AcquisitionNumber": t + 1} for t in range(5)],
        [{"TriggerTime": 500.0 * t} for t in range(5)],
        [{"TemporalPositionIdentifier": t + 1} for t in range(5)],
    ],
    ids=["time", "date and time", "acquisition", "trigger", "temporal position"],
)
def test_a_lost_image_costs_a_dynamic_series_one_point_in_time(
    tmp_path: Path, headers: list[dict[str, Any]]
) -> None:
    files = volumes_of(tmp_path / "in", headers, {(1, 16)}, shuffled=True)
    found = only(ingest(files, tmp_path / "work"))
    assert origins(found) == [[0], [2], [3], [4]]
    assert "1 of 5 volumes" in message(found, "incomplete_frames").message


@pytest.mark.parametrize("lost", [None, 1])
def test_time_orders_images_whose_numbers_start_again(tmp_path: Path, lost: int | None) -> None:
    """At every position all images have the same number: they came in the order of their files."""
    for tag, headers in (("a", times(4)), ("t", [{"TriggerTime": 500.0 * t} for t in range(4)])):
        missing = () if lost is None else {(lost, 16)}
        files = volumes_of(tmp_path / tag, headers, missing, shuffled=True, restart=True)
        found = only(ingest(files, tmp_path / f"work_{tag}"))
        assert origins(found) == [[t] for t in range(4) if t != lost]


ALIKE: dict[str, dict[str, Any]] = {  # what every image of a series says
    "no time": {},
    "one time for all": {"AcquisitionTime": "101500", "AcquisitionNumber": 1},
    "no number": {"InstanceNumber": None},
    "echo planar": {"ScanningSequence": "EP", "RepetitionTime": 2000, "EchoTime": 30},
    "one weighting": b(1000),
}


@pytest.mark.parametrize("what", ALIKE)
def test_frames_of_images_that_nothing_tells_apart_are_not_called_volumes(tmp_path: Path, what: str) -> None:
    """Their numbers start again in every volume, and the names of the files have no order."""
    files = volumes_of(tmp_path / "in", 3 * [ALIKE[what]], shuffled=True, restart=True)
    found = only(ingest(files, tmp_path / "work"))
    note = message(found, "unexplained_images")
    assert found.frames == 3 and any(len(volumes) > 1 for volumes in origins(found))
    assert note.severity == "warning" and "each frame can hold slices of several volumes" in note.message
    assert "in the order of" not in note.message and "frame_spacing_s" not in found.metadata


def test_an_order_of_numbers_is_only_named_where_it_is_one(tmp_path: Path) -> None:
    headers = [{"AcquisitionNumber": n + 1} for n in range(3)]
    for restart in (True, False):
        files = volumes_of(tmp_path / f"in{restart}", headers, shuffled=True, restart=restart)
        found = only(ingest(files, tmp_path / f"work{restart}"))
        text = message(found, "unexplained_images").message
        assert origins(found) == [[0], [1], [2]] and "each frame can hold" not in text
        assert ("in the order of their numbers" in text) != restart


def test_complete_series_of_the_usual_kinds_stay_as_they_are(tmp_path: Path) -> None:
    for tag, headers in (
        ("weightings", [b(value) for value in (0, 500, 1000, 1500)]),
        ("directions", [b(0), *(b(1000, direction) for direction in DIRECTIONS)]),
        ("perfusion", times(8)),
    ):
        files = volumes_of(tmp_path / tag, headers, shuffled=True)
        found = only(ingest(files, tmp_path / f"work_{tag}"))
        assert origins(found) == [[n] for n in range(len(headers))] and not found.warnings
    files = volumes_of(tmp_path / "echoes", [{"EchoTime": 20}, {"EchoTime": 90}])
    first, second = ingest(files, tmp_path / "work_echoes").volumes
    assert (origins(first), origins(second)) == ([[0]], [[1]]) and not first.warnings + second.warnings
    # Slices of 5 mm that overlap by half
    header = {"SliceThickness": 5, "AcquisitionNumber": 1}
    series = Series(
        tmp_path / "ct", scene=ramp, offsets=np.arange(-40, 41, 2.5), header=header, **CT, **SMALL
    )
    found = only(ingest(series.write(), tmp_path / "work_ct"))
    assert found.dims[2] == 33 and errors(found, ramp).max() <= 1 and not found.warnings


def test_repeated_volumes_stay_as_they_are(tmp_path: Path) -> None:
    """Averages and several volumes without weighting have the same values in the header."""
    headers = [b(0), b(0), b(1000), b(1000)]
    complete = only(ingest(volumes_of(tmp_path / "a", headers), tmp_path / "work_a"))
    assert origins(complete) == [[0], [1], [2], [3]] and not complete.warnings
    assert complete.metadata["b_values"] == [0.0, 0.0, 1000.0, 1000.0]
    # An image of another weighting is missing: the repeats are not affected
    files = volumes_of(tmp_path / "b", [b(0), b(0), b(1000)], {(2, 7)})
    assert origins(only(ingest(files, tmp_path / "work_b"))) == [[0], [1]]


def test_a_lost_image_of_a_repeat_costs_as_little_as_the_header_allows(tmp_path: Path) -> None:
    headers = [b(0), b(0), b(0), b(1000)]
    numbered = [{**header, "AcquisitionNumber": n + 1} for n, header in enumerate(headers)]
    found = only(ingest(volumes_of(tmp_path / "a", numbered, {(1, 16)}), tmp_path / "work_a"))
    left_out = "1 of 4 volumes of this series is incomplete and was left out."
    assert origins(found) == [[0], [2], [3]] and message(found, "incomplete_frames").message == left_out
    # The numbers of the images run on through all volumes, so they say which one lacks an image
    found = only(ingest(volumes_of(tmp_path / "b", headers, {(1, 16)}), tmp_path / "work_b"))
    assert origins(found) == [[0], [2], [3]] and message(found, "incomplete_frames").message == left_out
    # Where they begin anew with every volume, nothing says it, and none of the three is put together. A time
    # of its own in every image does not say it either
    for tag in ("c", "d"):
        files = volumes_of(tmp_path / tag, headers, {(1, 16)}, restart=True)
        for n, path in enumerate(files if tag == "d" else []):
            image = pydicom.dcmread(path)
            image.AcquisitionTime = f"12{n // 60:02d}{n % 60:02d}"
            image.save_as(path)
        found = only(ingest(files, tmp_path / f"work_{tag}"))
        assert origins(found) == [[3]]
        assert message(found, "incomplete_frames").message == (
            "3 of 4 volumes of this series were left out: images are missing, and the header does not say "
            "from which of them."
        )


def test_volumes_that_nothing_tells_apart_give_one_volume(tmp_path: Path) -> None:
    files = volumes_of(tmp_path / "numbered", [{}] * 5, {(2, 16)})
    assert origins(only(ingest(files, tmp_path / "work_numbered"))) == [[0], [1], [3], [4]]
    files = volumes_of(tmp_path / "in", [{}] * 5, {(2, 16)}, restart=True)
    found = only(ingest(files, tmp_path / "work"))
    assert found.frames == 1 and origins(found) == [[0]]
    warning = message(found, "extra_images")
    assert "does not say which of them belong together" in warning.message
    assert "Images left out: 131." in warning.message


def twice(path: Path, number: int | None = None) -> Path:
    """A second copy of an image, as another export writes it."""
    image = pydicom.dcmread(path)
    image.SOPInstanceUID = image.file_meta.MediaStorageSOPInstanceUID = generate_uid()
    if number is not None:
        image.InstanceNumber = number
    copy = path.with_name(f"{path.name}_copy")
    image.save_as(copy)
    return copy


def test_an_image_that_is_there_twice_costs_no_volume(tmp_path: Path) -> None:
    """Three complete volumes were left out, with the words that images are missing."""
    files = volumes_of(tmp_path / "in", [*3 * [b(0)], *(b(1000, direction) for direction in DIRECTIONS)])
    found = only(ingest([*files, twice(files[40])], tmp_path / "work"))
    assert origins(found) == [[n] for n in range(9)]
    warning = message(found, "extra_images")
    assert warning.message == "1 further image of this series was left out. Its position was already taken."
    # A number behind all others belongs to none of the volumes
    found = only(ingest([*files, twice(files[41], number=999)], tmp_path / "work2"))
    assert origins(found) == [[n] for n in range(9)]
    assert message(found, "incomplete_frames").message.startswith("1 of 10 volumes of this series is incomp")
    # With one that another image has as well, nothing tells which of the four there is the additional one
    found = only(ingest([*files, twice(files[41], number=50)], tmp_path / "work3"))
    assert origins(found) == [[n] for n in range(3, 9)]
    assert message(found, "incomplete_frames").message == (
        "3 of 9 volumes of this series were left out: some positions hold more images than others, and the "
        "header does not say which of these belong together."
    )


def test_volumes_that_are_numbered_alike_are_no_copies_of_each_other(tmp_path: Path) -> None:
    files = volumes_of(tmp_path / "in", [{}, {}], restart=True)
    found = only(ingest([*files, twice(files[40])], tmp_path / "work"))
    warning = message(found, "extra_images").message
    assert "does not say which of them belong together" in warning and "Images left out: 34." in warning


def test_b_values_that_differ_by_rounding_are_one_weighting(tmp_path: Path) -> None:
    files = volumes_of(tmp_path / "in", [b(0), b(500), b(1000)])
    for n, path in enumerate(files):
        image = pydicom.dcmread(path)
        if image.DiffusionBValue:
            image.DiffusionBValue += n % 3 - 1
            image.save_as(path)
    found = only(ingest(files, tmp_path / "work"))
    assert origins(found) == [[0], [1], [2]] and not found.warnings
    assert found.metadata["b_values"] == pytest.approx([0, 500, 1000], abs=1)


def test_without_a_complete_volume_the_fullest_one_keeps_its_gap(tmp_path: Path) -> None:
    """The gap is not closed with an image of another weighting."""
    lost = {(0, 5), (1, 20), (1, 21)}
    found = only(ingest(volumes_of(tmp_path / "a", [b(0), b(1000)], lost), tmp_path / "work_a"))
    assert origins(found) == [[-1, 0]]
    assert np.flatnonzero(~found.data.any(axis=(0, 1))).tolist() == [5]
    assert "No volume of this series is complete" in message(found, "incomplete_frames").message
    assert "1 slice is missing" in message(found, "missing_slices").message
    # The same where every position has one image, but not all of them have the same weighting
    lost = {(0, index) for index in range(17, 33)} | {(1, index) for index in range(17)}
    found = only(ingest(volumes_of(tmp_path / "b", [b(0), b(1000)], lost), tmp_path / "work_b"))
    assert origins(found) == [[0]] and found.dims[2] == 17
    assert "Images left out: 16." in message(found, "incomplete_frames").message


@pytest.mark.parametrize("numbered", [False, True])
def test_overlapping_slabs_stay_one_volume(tmp_path: Path, numbered: bool) -> None:
    """No slab reaches over the whole head, whatever the header says about each of them."""
    folder, one, files = tmp_path / "in", Series(tmp_path / "in"), []
    for n, (low, high) in enumerate(((-60, 1), (-12, 49))):
        header = {"AcquisitionNumber": n + 1, "AcquisitionTime": f"1200{n:02d}"} if numbered else {}
        files += Series(
            folder,
            scene=ramp,
            offsets=np.arange(low, high, 3.0),
            series_uid=one.series_uid,
            study_uid=one.study_uid,
            frame_uid=one.frame_uid,
            prefix=f"slab{n}_",
            number_from=1 + 100 * n,
            header=header,
            **SMALL,
        ).write()
    found = only(ingest(files, tmp_path / "work"))
    assert found.dims[2] == 37 and errors(found, ramp).max() <= 1
    assert message(found, "extra_images").message.startswith("5 further images")


# --------------------------------------------------------------------- thicker slices in a part


def head(
    folder: Path,
    parts: Sequence[tuple[int, float]],
    lost: Collection[int] = (),
    between: Callable[..., np.ndarray] = np.mean,
    edit: Callable[[int, Dataset], None] = lambda index, ds: None,
) -> tuple[list[Path], np.ndarray]:
    """A CT of several parts, each with its number of slices and their thickness, and where its slices are.

    ``between`` gives the distance of two slices from their thickness: the mean where they touch. ``edit``
    changes the header of a slice.
    """
    thickness = np.concatenate([np.full(count, size) for count, size in parts])
    offsets = np.cumsum([-60.0, *between([thickness[1:], thickness[:-1]], axis=0)])

    def change(index: int, ds: Dataset) -> Dataset | None:
        ds.SliceThickness = str(thickness[index])
        edit(index, ds)
        return None if index in lost else ds

    return Series(folder, scene=ramp, offsets=offsets, **CT, **SMALL).write(change), offsets


def empty(volume: Volume) -> list[int]:
    return np.flatnonzero((volume.data == AIR).all(axis=(0, 1))).tolist()


@pytest.mark.parametrize("thick_first", [False, True])
@pytest.mark.parametrize("ratio", [2, 3, 4, 8])
def test_thicker_slices_above_the_skull_base_are_kept(tmp_path: Path, ratio: int, thick_first: bool) -> None:
    """They were cut off as blocks of one slice, called missing, or left empty in between."""
    thick = 1.25 * ratio
    for n, (between, thin_slices, thick_slices) in enumerate(
        [(np.mean, 40, 14), (np.max, 40, 14), (np.mean, 60, 8), (np.max, 60, 8)]  # a fourth, an eighth
    ):
        parts = [(thin_slices, 1.25), (thick_slices, thick)]
        files, offsets = head(tmp_path / f"in{n}", parts[::-1] if thick_first else parts, between=between)
        volume = only(ingest(files, tmp_path / f"work{n}"))  # nothing was rejected
        step = volume.affine[2, 2]
        assert volume.affine[2, 3] == pytest.approx(-60) and step == pytest.approx(1.25, rel=0.02)
        assert step * (volume.dims[2] - 1) == pytest.approx(offsets[-1] - offsets[0])
        assert empty(volume) == [] and errors(volume, ramp).max() <= 1
        [warning] = volume.warnings
        assert (warning.code, warning.severity) == ("uneven_spacing", "warning")
        assert f"1.25 to {thick:.2f} mm apart" in warning.message and "missing" not in warning.message


@pytest.mark.parametrize("thick_first", [False, True])
@pytest.mark.parametrize("count", [1, 2, 3])
def test_even_a_few_thicker_slices_are_kept(tmp_path: Path, count: int, thick_first: bool) -> None:
    """Fewer than four were cut off, and the volume did not say that it ends before them."""
    parts = [(48, 1.25), (count, 5.0)]
    files, offsets = head(tmp_path / "in", parts[::-1] if thick_first else parts)
    volume = only(ingest(files, tmp_path / "work"))  # nothing was rejected
    assert volume.affine[2, 2] * (volume.dims[2] - 1) == pytest.approx(offsets[-1] - offsets[0])
    assert empty(volume) == [] and errors(volume, ramp).max() <= 1
    [warning] = volume.warnings
    assert (warning.code, warning.severity) == ("uneven_spacing", "warning")
    assert "missing" not in warning.message


@pytest.mark.parametrize("part", [0, 1])
@pytest.mark.parametrize(
    "parts",
    [
        [(60, 1.25), (12, 5.0)],
        [(30, 3.0), (16, 5.0)],
        [(12, 2.5), (22, 5.0)],  # mostly thick ones
        [(16, 1.25), (20, 5.0)],
        [(16, 2.5), (16, 5.0)],
    ],
)
def test_a_lost_slice_is_named_beside_thicker_ones(
    tmp_path: Path, parts: list[tuple[int, float]], part: int
) -> None:
    lost, thickness = (parts[0][0] // 2, parts[0][0] + 5)[part], parts[part][1]
    files, offsets = head(tmp_path / "in", parts, lost={lost})
    volume = only(ingest(files, tmp_path / "work"))
    assert volume.affine[2, 2] * (volume.dims[2] - 1) == pytest.approx(offsets[-1] - offsets[0])
    assert message(volume, "missing_slices").message.startswith("1 slice is missing")
    # The place of the slice is empty, and everything else is right
    away = np.abs(volume.affine[2, 3] + np.arange(volume.dims[2]) * volume.affine[2, 2] - offsets[lost])
    assert empty(volume) and away[empty(volume)].max() < thickness
    assert errors(volume, ramp)[..., away >= thickness].max() <= 1


def test_a_lost_slice_is_named_though_two_parts_do_not_meet(tmp_path: Path) -> None:
    def apart(pair: list[np.ndarray], axis: int) -> np.ndarray:
        return np.where(pair[0] == pair[1], pair[0], 8.0)

    files, _ = head(tmp_path / "in", [(40, 1.25), (14, 5.0)], {20}, between=apart)
    volume = only(ingest(files, tmp_path / "work"))
    assert message(volume, "missing_slices").message.startswith("1 slice is missing")
    assert "5 slices in wider gaps were left empty" in message(volume, "uneven_spacing").message


def test_slices_farther_apart_are_known_by_the_numbers_of_the_images(tmp_path: Path) -> None:
    """The header gives all slices the same thickness, and the numbers start again in the second part."""

    def edit(index: int, ds: Dataset) -> None:
        ds.SliceThickness, ds.InstanceNumber = "1.25", 1 + index % 40

    parts = [(40, 1.25), (14, 5.0)]
    volume = only(ingest(head(tmp_path / "in", parts, edit=edit)[0], tmp_path / "work"))
    [warning] = volume.warnings
    assert empty(volume) == [] and "missing" not in warning.message
    volume = only(ingest(head(tmp_path / "in2", parts, {46}, edit=edit)[0], tmp_path / "work2"))
    assert message(volume, "missing_slices").message.startswith("1 slice is missing")


@pytest.mark.parametrize("numbered", ["in space", "as measured"])
@pytest.mark.parametrize(("count", "thickness", "arrived"), [(24, 5.0, 20), (40, 3.0, 34), (24, 5.0, 14)])
def test_a_stretch_without_every_second_slice_is_no_part_with_thicker_ones(
    tmp_path: Path, count: int, thickness: float, arrived: int, numbered: str
) -> None:
    """Every second slice is measured first, the others follow, and the transfer broke off."""
    order = [*range(0, count, 2), *range(1, count, 2)]
    # The last one was at the end of the head. Nothing shows that there was another slice
    *lost, _ = sorted(order[arrived:])

    def edit(index: int, ds: Dataset) -> None:
        if numbered == "as measured":
            ds.InstanceNumber = order.index(index) + 1

    files, _ = head(tmp_path / "in", [(count, thickness)], order[arrived:], edit=edit)
    volume = only(ingest(files, tmp_path / "work"))
    assert volume.dims[2] == count - 1
    if len(lost) < 6:
        assert empty(volume) == lost
        assert np.delete(errors(volume, ramp), lost, axis=2).max() <= 1
        assert message(volume, "missing_slices").message.startswith(f"{len(lost)} slices are missing")
    else:
        assert message(volume, "uneven_spacing").message.startswith(
            f"{len(lost)} of {count - 1} slices seem to be missing."
        )


def test_lost_slices_are_named_though_only_the_gaps_that_they_leave_agree(tmp_path: Path) -> None:
    files, _ = head(tmp_path / "in", [(20, 1.0)], {1, 5, 8, 10, 12, 16})
    volume = only(ingest(files, tmp_path / "work"))
    assert message(volume, "uneven_spacing").message.startswith("6 of 20 slices seem to be missing")


@pytest.mark.parametrize("lost", [{30, 32, 34}, {30, 32, 34, 36, 38}])
def test_numbers_in_the_order_of_the_measurement_do_not_hide_lost_slices(
    tmp_path: Path, lost: set[int]
) -> None:
    """Without the slices between them, those of a short stretch have numbers that run on."""
    order = [*range(0, 60, 2), *range(1, 60, 2)]

    def edit(index: int, ds: Dataset) -> None:
        ds.InstanceNumber = order.index(index) + 1

    volume = only(ingest(head(tmp_path / "in", [(60, 3.0)], lost, edit=edit)[0], tmp_path / "work"))
    assert empty(volume) == sorted(lost)
    assert message(volume, "missing_slices").message.startswith(f"{len(lost)} slices are missing")


def test_a_header_that_leaves_open_if_slices_are_missing_is_told(tmp_path: Path) -> None:
    def erase(index: int, ds: Dataset) -> None:
        del ds.InstanceNumber, ds.SliceThickness

    files, _ = head(tmp_path / "in", [(24, 5.0)], {11, 13, 15, 17}, edit=erase)
    volume = only(ingest(files, tmp_path / "work"))
    text = message(volume, "uneven_spacing").message
    assert text.endswith("The header does not say whether slices are missing where they are farther apart.")


@pytest.mark.parametrize("numbered", ["not at all", "at random"])
@pytest.mark.parametrize(
    ("parts", "thickness", "is_open"),
    [
        ([(40, 1.25), (14, 5.0)], [1.25, 1.25], True),
        ([(14, 5.0), (40, 1.25)], [5.0, 5.0], True),
        ([(20, 2.5), (14, 5.0)], [5.0, 5.0], True),  # thick slices that overlap in one part
        ([(12, 5.0), (14, 5.0)], [1.0, 5.0], False),  # thin slices with space between them
        ([(12, 10.0), (14, 5.0)], [5.0, 5.0], None),
    ],
)
def test_a_part_is_kept_though_its_slices_are_not_as_thick_as_far_apart(
    tmp_path: Path,
    parts: list[tuple[int, float]],
    thickness: list[float],
    is_open: bool | None,
    numbered: str,
) -> None:
    """Without numbers to go by, each slice of the wider part became a block of its own and was cut off."""
    order = np.random.default_rng(1).permutation(60)

    def edit(index: int, ds: Dataset) -> None:
        ds.SliceThickness = str(thickness[int(index >= parts[0][0])])
        ds.InstanceNumber = int(order[index])
        if numbered == "not at all":
            del ds.InstanceNumber

    files, offsets = head(tmp_path / "in", parts, edit=edit)
    volume = only(ingest(files, tmp_path / "work"))
    assert volume.affine[2, 2] * (volume.dims[2] - 1) == pytest.approx(offsets[-1] - offsets[0])
    assert errors(volume, ramp)[..., np.setdiff1d(np.arange(volume.dims[2]), empty(volume))].max() <= 1
    text = " ".join(warning.message for warning in volume.warnings)
    if is_open is None:  # each gap of the first part has room for a slice
        assert "slices seem to be missing" in text
    else:
        assert empty(volume) == [] and "seem" not in text
        assert ("The header does not say whether slices are missing" in text) is is_open


def test_lost_slices_are_measured_by_those_beside_them(tmp_path: Path) -> None:
    """Gaps of 20 mm between slices of 10 mm were measured by the thin slices of the same series."""

    def erase(index: int, ds: Dataset) -> None:
        del ds.InstanceNumber, ds.SliceThickness

    files, _ = head(tmp_path / "in", [(30, 2.5), (16, 10.0)], {36, 38, 40}, edit=erase)
    volume = only(ingest(files, tmp_path / "work"))
    assert message(volume, "missing_slices").message.startswith("3 slices are missing")


def test_a_thickness_that_cannot_be_right_is_ignored(tmp_path: Path) -> None:
    def edit(index: int, ds: Dataset) -> None:
        ds.SliceThickness = {0: "1e-30", 1: "1e-20"}.get(index, "5")

    files, offsets = head(tmp_path / "in", [(16, 5.0), (6, 7.5)], edit=edit)
    volume = only(ingest(files, tmp_path / "work"))
    assert volume.affine[2, 2] * (volume.dims[2] - 1) == pytest.approx(offsets[-1] - offsets[0])
    assert empty(volume) == [] and "missing" not in message(volume, "uneven_spacing").message


def test_positions_in_whole_millimeters_do_not_make_the_grid_finer(tmp_path: Path) -> None:
    series = Series(tmp_path / "in", scene=ramp, offsets=np.round(2.5 * np.arange(41) - 50), **CT, **SMALL)
    volume = only(ingest(series.write(), tmp_path / "work"))
    assert volume.affine[2, 2] == pytest.approx(2)
    assert empty(volume) == [] and "missing" not in message(volume, "uneven_spacing").message


@pytest.mark.parametrize("lost", [{25}, {25, 26, 27}])
def test_lost_slices_are_still_called_missing(tmp_path: Path, lost: set[int]) -> None:
    series = Series(tmp_path / "in", scene=ramp, offsets=np.arange(-30, 31, 1.0), **CT, **SMALL)
    files = series.write(lambda index, ds: None if index in lost else ds)
    volume = only(ingest(files, tmp_path / "work"))
    assert volume.dims[2] == 61 and empty(volume) == sorted(lost)
    assert np.delete(errors(volume, ramp), sorted(lost), axis=2).max() <= 1
    assert message(volume, "missing_slices").severity == "error"


def test_single_slices_far_apart_are_not_joined(tmp_path: Path) -> None:
    """No slice of a head is two centimeters thick: what lies between them was not measured."""
    offsets = np.concatenate([np.arange(-45, 1, 2.5), 20.0 * np.arange(1, 5)])
    result = ingest(
        Series(tmp_path / "in", scene=ramp, offsets=offsets, **CT, **SMALL).write(), tmp_path / "work"
    )
    [volume], [(_, reason)] = result.volumes, result.rejected
    assert volume.dims[2] == 19 and "do not form a volume" in reason


@pytest.mark.parametrize(
    "steps", [30 * [1.0] + 29 * [1.05], 30 * [1.0] + 29 * [1.02], np.linspace(1.0, 1.08, 59).tolist()]
)
def test_a_slowly_changing_distance_is_no_gap(tmp_path: Path, steps: list[float]) -> None:
    """It gave the error "0 slices are missing", and slices were up to 0.7 mm away from their place."""

    def steep(points: np.ndarray) -> np.ndarray:
        return np.round(10 * points[..., 2] + points[..., 0])

    offsets = np.cumsum([-30.0, *steps])
    files = Series(tmp_path / "in", scene=steep, offsets=offsets, **CT, **SMALL).write()
    volume = only(ingest(files, tmp_path / "work"))
    [warning] = volume.warnings
    assert (warning.code, warning.severity) == ("uneven_spacing", "warning")
    assert "missing" not in warning.message and f"1.00 to {max(steps):.2f} mm apart" in warning.message
    assert volume.affine[2, 2] * (volume.dims[2] - 1) == pytest.approx(offsets[-1] - offsets[0])
    assert errors(volume, steep).max() <= 1
    # A slice that is really missing is named, and only its place stays empty
    files = Series(tmp_path / "in2", scene=steep, offsets=offsets, **CT, **SMALL).write(
        lambda index, ds: None if index == 20 else ds
    )
    volume = only(ingest(files, tmp_path / "work2"))
    [gap] = empty(volume)
    assert volume.affine[2, 3] + gap * volume.affine[2, 2] == pytest.approx(offsets[20], abs=0.5)
    found = errors(volume, steep)
    assert np.delete(found, [gap - 1, gap, gap + 1], axis=2).max() <= 1
    assert found[..., [gap - 1, gap + 1]].max() <= 5  # half a millimeter: beside a gap, the nearest slice
    assert message(volume, "missing_slices").message.startswith("1 slice is missing")


# -------------------------------------------------------------------------------- names of volumes


def parts_of(folder: Path, headers: Sequence[dict[str, Any]], **common: Any) -> list[Path]:
    """One CT series that has every position once for each header."""
    one, files = Series(folder), []
    for n, header in enumerate(headers):
        files += Series(
            folder,
            scene=lambda points, n=n: ramp(points) + 30 * n,  # type: ignore[misc]
            series_uid=one.series_uid,
            study_uid=one.study_uid,
            frame_uid=one.frame_uid,
            prefix=f"p{n}_",
            number_from=1 + 33 * n,
            header={"SeriesDescription": "Head"} | common | header,
            **CT,
            **SMALL,
        ).write()
    return files


AGENT = {"ContrastBolusAgent": "Iomeron 400"}


def scans_of(
    folder: Path, scans: Sequence[tuple[float, int, dict[str, Any]]], apart: float, scene: Any = None
) -> list[Path]:
    """A CT series of several acquisitions, each with its first position, number of slices and header.

    Unless a scene is given, scan n is 100 * (n + 1) bright (see ``origins``).
    """
    one, files, number = Series(folder), [], 1
    for n, (start, count, header) in enumerate(scans):
        files += Series(
            folder,
            scene=scene or brightness(100.0 * (n + 1)),
            offsets=start + apart * np.arange(count),
            series_uid=one.series_uid,
            study_uid=one.study_uid,
            frame_uid=one.frame_uid,
            prefix=f"scan{n:02d}_",
            number_from=number,
            header={"SeriesDescription": "Head", "AcquisitionNumber": n + 1, **header},
            **CT,
            **SMALL,
        ).write()
        number += count
    return files


@pytest.mark.parametrize("rows", [1, 2, 6])
def test_a_table_position_that_was_scanned_twice_does_not_take_a_ct_apart(tmp_path: Path, rows: int) -> None:
    """The acquisition number counts these positions. Each of them became a volume, or none did."""
    positions = [2.5 * rows * n - 60 for n in range(48 // rows)]
    scans = [*positions[:4], positions[3], *positions[4:]]  # the patient had moved
    files = scans_of(tmp_path / "in", [(start, rows, {}) for start in scans], 2.5, ramp)
    volume = only(ingest(files, tmp_path / "work"))
    assert volume.dims[2] == 48 and errors(volume, ramp).max() <= 1
    assert volume.description == "Head"
    assert message(volume, "extra_images").message.startswith(f"{rows} further image")


@pytest.mark.parametrize("lost", [21, -2])
def test_a_table_position_that_was_scanned_twice_may_lack_an_image(tmp_path: Path, lost: int) -> None:
    positions = [10.0 * n - 60 for n in range(12)]
    files = scans_of(tmp_path / "in", [(start, 4, {}) for start in [*positions, positions[5]]], 2.5, ramp)
    del files[lost]
    volume = only(ingest(files, tmp_path / "work"))
    assert volume.dims[2] == 48 and errors(volume, ramp).max() <= 1
    assert volume.description == "Head"
    assert message(volume, "extra_images").message.startswith("3 further images")


@pytest.mark.parametrize("rows", [1, 4])
def test_table_positions_that_were_all_scanned_twice_are_two_frames(tmp_path: Path, rows: int) -> None:
    count = 24 // rows
    scans = [(2.5 * rows * n - 60, rows, {}) for n in range(count)]
    volume = only(ingest(scans_of(tmp_path / "in", 2 * scans, 2.5), tmp_path / "work"))
    assert volume.dims[2] == 24
    assert origins(volume) == [[*range(count)], [*range(count, 2 * count)]]
    assert "its header does not say how they differ" in message(volume, "unexplained_images").message


@pytest.mark.parametrize("rows", [2, 6])
def test_table_positions_that_were_scanned_again_with_contrast_agent_are_another_volume(
    tmp_path: Path, rows: int
) -> None:
    positions = [2.5 * rows * n - 60 for n in range(48 // rows)]
    for tag, again in (("all", positions), ("two", positions[3:5])):
        scans = [(start, rows, {}) for start in positions] + [(start, rows, AGENT) for start in again]
        plain, enhanced = ingest(scans_of(tmp_path / tag, scans, 2.5, ramp), tmp_path / f"w{tag}").volumes
        assert (plain.description, enhanced.description) == ("Head", "Head (with contrast agent)")
        assert "contrast_agent" not in plain.metadata and enhanced.metadata["contrast_agent"] is True
        assert (plain.dims[2], enhanced.dims[2]) == (48, rows * len(again))
        assert max(errors(plain, ramp).max(), errors(enhanced, ramp).max()) <= 1
        assert not plain.warnings + enhanced.warnings


@pytest.mark.parametrize(
    ("scans", "contrast"),
    [
        # The plain head, the neck with contrast agent, and the head once more
        ([(0, 20, {}), (-100, 20, AGENT), (0, 20, AGENT)], [None, True, True]),
        # The table goes to and fro between two regions
        ([(-100 * (n % 2), 20, AGENT) for n in range(5)], 5 * [True]),
        # Short scans around a needle, each a little farther
        ([(15 * n, 6, {}) for n in range(6)], 6 * [None]),
        # A few slices for each disc, and one of them again
        ([(40 * n, 5, {}) for n in (0, 1, 2, 3, 4, 2)], 6 * [None]),
    ],
    ids=["head and neck", "to and fro", "needle", "discs"],
)
def test_scans_that_come_back_to_a_region_stay_apart(
    tmp_path: Path, scans: list[tuple[float, int, dict[str, Any]]], contrast: list[bool | None]
) -> None:
    """They were mixed into one volume, or left out, because none of them reached over half of the way."""
    result = ingest(scans_of(tmp_path / "in", scans, 5.0), tmp_path / "work")
    assert names(result) == [f"Head (acquisition {n + 1})" for n in range(len(scans))]
    assert [origins(volume) for volume in result.volumes] == [[[n]] for n in range(len(scans))]
    assert [volume.dims[2] for volume in result.volumes] == [count for _, count, _ in scans]
    assert [volume.metadata.get("contrast_agent") for volume in result.volumes] == contrast
    assert not any(volume.warnings for volume in result.volumes)


def names(result: Any) -> list[str]:
    assert result.rejected == []
    return [volume.description for volume in result.volumes]


def kernel(name: str | list[str], acquisition: int = 1) -> dict[str, Any]:
    return {"ConvolutionKernel": name, "AcquisitionNumber": acquisition}


@pytest.mark.parametrize("deidentify", [True, False])
def test_the_parts_of_a_ct_series_have_names_of_their_own(tmp_path: Path, deidentify: bool) -> None:
    """Both were called "Head": the plain scan and the one with contrast agent, the soft and the sharp one."""
    for n, (headers, expected) in enumerate(
        [
            ([kernel("H30s", 1), kernel("H30s", 2)], ["acquisition 1", "acquisition 2"]),
            ([kernel("H30s"), kernel(["Br60d", "3"])], ["kernel H30s", "kernel Br60d 3"]),
            (
                [kernel("B30s", 1), kernel("B30s", 2), kernel("H70h", 1)],
                ["kernel B30s, acquisition 1", "kernel B30s, acquisition 2", "kernel H70h"],
            ),
        ]
    ):
        files = parts_of(tmp_path / f"in{n}", headers)
        result = ingest(files, tmp_path / f"work{n}", deidentify=deidentify)
        assert names(result) == [f"Head ({part})" for part in expected]


def test_a_name_in_the_kernel_does_not_get_into_the_name_of_a_volume(tmp_path: Path) -> None:
    headers = [kernel("H30s"), kernel("MUSTERMANN sharp")]
    files = parts_of(tmp_path / "in", headers, PatientName="Mustermann^Max")
    result = ingest(files, tmp_path / "work")
    assert names(result) == ["Head (kernel H30s)", "Head"]
    assert not any("mustermann" in repr(volume.metadata).lower() for volume in result.volumes)


# -------------------------------------------------------------------------------- kinds of series


@pytest.mark.parametrize(
    ("description", "protocol"),
    [
        ("CarotidAngio 0.6 Bv36", "CarotidAngio"),
        ("HeadAngio 1.0 Hv36", "HeadAngio"),
        ("ANGIO COW 0.625", ""),
        ("Angio Head 0.75 H20f", ""),
        ("ANGIOTC", ""),
        ("CTAHead 0.6", "CTAHeadNeck"),
        ("4DCTA 1.0", ""),
        ("CTA Head W/O Bone", "CTA Head"),
        ("CTA pre stent", "Head"),
        # The protocol begins with a plain scan
        ("CTA Head 0.6", "Head W/O + CTA Head Neck"),
        ("CTA H&N 0.75", "STROKE: CT HEAD WITHOUT, CTA, CTP"),
        ("CTA 0.75 H20f", "CCT nativ + CTA"),
        ("", "CarotidAngio"),
    ],
)
def test_a_ct_angiography_is_known_by_the_names_that_scanners_give_it(
    description: str, protocol: str
) -> None:
    found = classify(Acquisition("CT", text=description, protocol=protocol, agent="Iomeron 400"))
    assert (found.sequence, found.source, found.contrast) == ("CTA", "header", True)
    found = classify(Acquisition("CT", text=description, protocol=protocol))
    assert (found.sequence, found.source, found.contrast) == ("CTA", "inferred", None)


@pytest.mark.parametrize(
    ("description", "protocol", "agent", "contrast"),
    [
        ("Head without contrast 5.0", "HeadAngio", "Iomeron 400", False),
        ("Head W/O 5.0", "CTA Head", "Iomeron 400", False),
        ("Head with contrast 5.0", "CTA Head", "Iomeron 400", True),
        ("Head 5.0 H31s", "HeadAngio", None, None),
        ("Head 5.0 H31s", "HeadAngio", "NONE", False),
        ("AX BRAIN 5MM", "CT ANGIO HEAD NECK", None, None),
        ("", "CarotidAngio", "NONE", False),
        ("Angioma 1.0 H31s", "", "Iomeron 400", True),
        ("Cholangiography", "", "Iomeron 400", True),
        ("PET TOF Brain CT", "", "Iomeron 400", True),
        ("CTP 5.0", "CT HEAD WITHOUT, CTA, CTP", "Iomeron 400", True),
        # What the protocol says of contrast agent is true of all its scans, unless one of them needs it
        ("AX 5MM", "CT HEAD WO CONTRAST", None, False),
        ("AX 5MM", "CT HEAD WO + CTP", None, None),
    ],
)
def test_other_scans_are_not_taken_for_a_ct_angiography(
    description: str, protocol: str, agent: str | None, contrast: bool | None
) -> None:
    """The plain scan at the beginning of an examination has the name of the whole protocol in its header."""
    found = classify(Acquisition("CT", text=description, protocol=protocol, agent=agent))
    assert (found.sequence, found.source, found.contrast) == ("CT", "header", contrast)


@pytest.mark.parametrize(
    ("description", "protocol"), [("1.0 Hv36", "CarotidAngio"), ("CTA HEAD W/O CONTRAST", "Head")]
)
def test_with_contrast_agent_an_unclear_name_is_taken_for_a_ct_angiography(
    description: str, protocol: str
) -> None:
    """And it is marked as a guess. It never says that vessels full of contrast agent hold none."""
    found = classify(Acquisition("CT", text=description, protocol=protocol, agent="Iomeron 400"))
    assert (found.sequence, found.source, found.contrast) == ("CTA", "inferred", True)


def test_the_protocol_of_a_ct_angiography_does_not_hide_its_contrast_agent(tmp_path: Path) -> None:
    header = {"SeriesDescription": "CTA Head 0.6", "ProtocolName": "Head W/O + CTA Head Neck", **AGENT}
    files = Series(tmp_path / "in", scene=ramp, header=header, **CT, **SMALL).write()
    volume = only(ingest(files, tmp_path / "work"))
    assert (volume.sequence, volume.metadata["contrast_agent"]) == ("CTA", True)


def test_long_texts_of_a_header_take_no_time() -> None:
    """Patterns whose time grows with the square of the length held the server up for many seconds."""
    for text in (" " * 40_000 + "x", "a" * 40_000, "1" * 40_000, "(" * 40_000):
        started = time.process_time()
        assert agent_given(text)
        for modality in ("CT", "MR"):
            classify(Acquisition(modality, text=text, agent=text, sequence_name=text, unit=text))
        assert time.process_time() - started < 1, text[:2]
