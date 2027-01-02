"""Comparing two surfaces takes a limited time, whatever their shape."""

from __future__ import annotations

import time

import numpy as np
import pytest

from neuroptra.imaging.types import ImagingError, MeshGeometry
from neuroptra.meshing import build, distance


def tangled(count: int, seed: int) -> MeshGeometry:
    """Long triangles across each other: every one of them is close to every point.

    The time a comparison takes grows with the square of their number: 1 s for 1,000 and 5 s for 2,000.
    """
    corners = np.random.default_rng(seed).uniform(-100, 100, (3 * count, 3))
    return MeshGeometry(corners.astype(np.float32), np.arange(3 * count, dtype=np.uint32).reshape(-1, 3))


def test_a_comparison_that_takes_too_long_ends_without_a_result(monkeypatch: pytest.MonkeyPatch) -> None:
    """What was found until then says nothing about the largest distance, so it is not returned."""
    monkeypatch.setattr(build, "COMPARISON_SECONDS", 0.3, raising=False)
    a, b = tangled(2000, 1), tangled(2000, 2)
    began = time.monotonic()
    with pytest.raises(ImagingError) as refusal:
        build.mesh_deviation(a, b, 1.0)
    assert refusal.value.code == "comparison_too_long"
    assert time.monotonic() - began < 3  # the steps between two looks at the clock are short


@pytest.mark.parametrize("apart", [0.0, 1.0])
def test_a_triangle_that_is_there_many_times_cannot_hold_up_the_end(
    monkeypatch: pytest.MonkeyPatch, apart: float
) -> None:
    """A search tree cannot divide points in one place, so it looks at all of them for every query.

    A few kilobytes are enough to send a million of them. What is counted here is the work between two
    looks at the clock, because that does not depend on the machine: a few seconds of one core.
    """

    class Watched(distance.cKDTree):
        def query(self, x: np.ndarray, *args: object, **options: object) -> object:
            assert len(x) * self.n <= 2.1e8
            return super().query(x, *args, **options)

    def many(count: int, moved: float) -> MeshGeometry:
        corners = np.array([[0, 0, 0], [10, 0, 0], [0, 10, 0]]) + moved
        return MeshGeometry(corners.astype(np.float32), np.tile(np.arange(3, dtype=np.uint32), (count, 1)))

    monkeypatch.setattr(distance, "cKDTree", Watched)
    a, b = many(3000, 0.0), many(3000, apart)
    assert build.mesh_deviation(a, b, 1.0).max_mm == pytest.approx(apart * 3**0.5, abs=0.003)
    monkeypatch.setattr(build, "COMPARISON_SECONDS", 0.3)
    with pytest.raises(ImagingError) as refusal:
        build.mesh_deviation(many(200_000, 0.0), many(200_000, apart), 1.0)
    assert refusal.value.code == "comparison_too_long"


def test_the_clock_is_looked_at_while_all_branches_are_followed(monkeypatch: pytest.MonkeyPatch) -> None:
    """Where everything is close to everything, one block of points leads to hundreds of millions of pairs."""
    looked, since, most = distance._Pieces._check_time, 0, 0
    bounds = distance._bounds

    def counted(*pairs: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
        nonlocal since
        found = bounds(*pairs)
        since += found[0].size
        return found

    def look(self: distance._Pieces) -> None:
        nonlocal since, most
        most, since = max(most, since), 0
        looked(self)

    monkeypatch.setattr(distance, "_bounds", counted)
    monkeypatch.setattr(distance._Pieces, "_check_time", look)
    build.mesh_deviation(tangled(700, 1), tangled(700, 2), 1.0)
    assert 0 < max(most, since) <= 2 * distance._PAIRS


def test_a_comparison_in_time_is_complete() -> None:
    a, b = tangled(200, 1), tangled(200, 2)
    deviation = build.mesh_deviation(a, b, 1.0)
    assert deviation == build.mesh_deviation(a, b, 1.0) and deviation.max_mm > deviation.mean_mm > 1
