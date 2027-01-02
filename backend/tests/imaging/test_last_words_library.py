"""What the header of an STL file says when it has no room for all, and a limit that is just missed."""

from __future__ import annotations

from itertools import product

import numpy as np
import pytest

from neuroptra.imaging.types import MeshGeometry
from neuroptra.meshing.exporters import export_mesh
from neuroptra.segmentation import ct

CORNER = MeshGeometry(
    np.array([[0, 0, 0], [10, 0, 0], [0, 10, 0], [0, 0, 10]], dtype=np.float32),
    np.array([[0, 2, 1], [0, 1, 3], [0, 3, 2], [1, 2, 3]], dtype=np.uint32),
)
KINDS = ("original", "edited", "simulated", "original+simulated", "original+edited+simulated")
SOURCES = ("manual", "automated", "estimated", "simulation", "automated+estimated", "manual+edited")


def header(marks: dict[str, str | None], space: str = "RAS") -> str:
    """The first 80 bytes of a file with the marks that are not None."""
    said = {key: value for key, value in marks.items() if value}
    [(_, content)] = export_mesh([("Corner", CORNER, "#808080", said)], "stl", space)
    return content[:80].decode("ascii").rstrip()


def test_what_makes_a_place_wrong_is_in_every_stl_header():
    """It was left out first: the header ended with KIND=original; SOURCE=manual."""
    places = list(product((None, "no", "partly"), (None, "yes", "partly")))
    for kind, source, (aligned, outdated) in product(KINDS, SOURCES, places):
        marks = {"KIND": kind, "SOURCE": source, "VERSION": "12", "ALIGNED": aligned, "OUTDATED": outdated}
        said = header(marks | {"EDITED": "yes"})
        assert "SPACE=RAS" in said and len(said) <= 80
        assert "research only; " in said or "SOURCE=estimated" in said  # which makes room for nothing else
        for key in ("ALIGNED", "OUTDATED"):
            assert (f"; {key}={marks[key]}" in said) == (marks[key] is not None), marks
        # Beside it the kind of the surface is always said, and that it is an estimate
        assert f"; KIND={kind}" in said or ("+" in kind and "; KIND=simulated+" in said), marks
        if "estimated" in source and "+" not in kind:
            assert "SOURCE=estimated" in said or "SOURCE=automated+estimated" in said, marks


def test_the_name_of_the_program_gives_way_only_where_that_helps():
    marks = {"KIND": "original", "SOURCE": "automated"}
    assert header(marks) == "NeurOptra, research only; SPACE=RAS; UNIT=mm; KIND=original; SOURCE=automated"
    some = header(marks | {"OUTDATED": "yes"})
    assert some == "research only; SPACE=RAS; UNIT=mm; KIND=original; SOURCE=automated; OUTDATED=yes"
    both = header(marks | {"ALIGNED": "no", "OUTDATED": "yes"}, "LPS")
    assert both == "research only; SPACE=LPS; UNIT=mm; KIND=original; ALIGNED=no; OUTDATED=yes"
    estimate = header(marks | {"SOURCE": "estimated", "ALIGNED": "no", "OUTDATED": "yes"})
    assert estimate == "SPACE=RAS; UNIT=mm; KIND=original; SOURCE=estimated; ALIGNED=no; OUTDATED=yes"
    # No header has room for the source of this one
    two = header({"KIND": "original+edited", "SOURCE": "manual+edited", "OUTDATED": "yes"})
    assert two == "NeurOptra, research only; SPACE=RAS; UNIT=mm; KIND=original+edited; OUTDATED=yes"


@pytest.mark.parametrize(
    ("slices", "said"), [(2.004, None), (2.01, "2.01"), (2.04, "2.04"), (2.06, "2.1"), (3.0, "3.0")]
)
def test_slices_that_are_too_thick_do_not_read_like_the_limit(slices, said):
    """It said that slices of 2.0 mm are too thick, and asked for slices of 2 mm or less."""
    words = ct.too_thick_for_dura(slices)
    assert words == (said and f"Slices of {said} mm are too thick for a layer of one millimeter.")
