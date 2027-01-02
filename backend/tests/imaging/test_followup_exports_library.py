"""What the header of a model file still says when it has no room for all of it."""

from __future__ import annotations

import numpy as np
import pytest
from imaging_helpers import ingest

from neuroptra.imaging.types import MeshGeometry
from neuroptra.meshing.exporters import export_mesh

CORNER = MeshGeometry(
    np.array([[0, 0, 0], [10, 0, 0], [0, 10, 0], [0, 0, 10]], dtype=np.float32),
    np.array([[0, 2, 1], [0, 1, 3], [0, 3, 2], [1, 2, 3]], dtype=np.uint32),
)
START = "NeurOptra, research only; SPACE=RAS; UNIT=mm"


def header(**marks: str) -> str:
    """The 80 bytes at the start of an STL file."""
    [(_, content)] = export_mesh([("Corner", CORNER, "#808080", marks)], "stl", "RAS")
    assert len(content) == 80 + 4 + 50 * len(CORNER.faces)
    return content[:80].decode("ascii").rstrip()


@pytest.mark.parametrize(
    ("kind", "source", "said"),
    [
        ("original", "automated", "KIND=original; SOURCE=automated"),
        ("simulated", "simulation", "KIND=simulated; SOURCE=simulation"),
        ("original", "manual+edited", "KIND=original; SOURCE=manual+"),
        ("original", "automated+estimated", "KIND=original; SOURCE=estimated+"),
        ("simulated", "automated+estimated+manual", "KIND=simulated; SOURCE=estimated+"),
        ("original", "automated+unknown", "KIND=original; SOURCE=unknown+"),
        ("simulated", "automated+estimated+unknown", "KIND=simulated; SOURCE=estimated+"),
        # The kind comes first and stays whole. Then there is no room even for one word more
        ("original+simulated", "automated+manual", "KIND=original+simulated"),
        ("original+edited+simulated", "automated+manual", "KIND=original+edited+simulated"),
    ],
)
def test_an_stl_header_names_one_source_where_it_cannot_name_all(kind, source, said):
    """An estimate before any other, then what nothing tells. The plus sign says that there are more."""
    assert header(KIND=kind, SOURCE=source) == f"{START}; {said}"


@pytest.mark.parametrize("kind", ["original+edited", "original+simulated", "original+edited+simulated"])
def test_an_stl_header_makes_room_for_an_estimate(kind):
    """A file that was joined from several surfaces named its kinds, and not that one is an estimate."""
    said = header(KIND=kind, SOURCE="automated+estimated")
    assert said.startswith("research only; SPACE=RAS; ") and said.endswith(
        f"; KIND={kind}; SOURCE=estimated+"
    )


def test_an_estimate_is_still_one_when_a_joined_file_comes_back(tmp_path):
    """A reader of the header sees that part of the surface was not found in the images."""
    marks = {"KIND": "original", "SOURCE": "automated+estimated"}
    for kind in ("stl", "ply"):
        [(name, content)] = export_mesh([("Tumor", CORNER, "#808080", marks)], kind, "RAS")
        path = tmp_path / name
        path.write_bytes(content)
        [mesh] = ingest([path], tmp_path / f"from_{kind}").meshes
        assert mesh.name == "Tumor, partly estimated", kind


def test_one_long_word_is_left_out_and_does_not_look_like_several():
    assert header(KIND="simulated", SOURCE="a" * 40) == f"{START}; KIND=simulated"
    # What comes after it and fits is still said
    assert header(SOURCE="a" * 40, KIND="simulated") == f"{START}; KIND=simulated"


def test_the_other_formats_name_all_sources():
    marks = {"KIND": "original", "SOURCE": "automated+estimated"}
    [(_, ply)] = export_mesh([("Corner", CORNER, "#808080", marks)], "ply", "RAS")
    assert b"\ncomment KIND=original; SOURCE=automated+estimated\n" in ply
