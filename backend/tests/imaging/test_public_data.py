"""The script that offers public studies: what it says, whom it contacts, and one small download."""

from __future__ import annotations

import importlib.util
import sys
from dataclasses import replace
from pathlib import Path
from types import ModuleType

import pytest
from imaging_helpers import ingest


@pytest.fixture(scope="module")
def script() -> ModuleType:
    path = Path(__file__).parents[2] / "scripts" / "fetch_public_data.py"
    spec = importlib.util.spec_from_file_location("fetch_public_data", path)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


def test_the_license_is_shown_first(
    script: ModuleType, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    def refuse(*_: object, **__: object) -> bytes:
        raise AssertionError("nothing may be downloaded")

    monkeypatch.setattr(script, "get", refuse)
    monkeypatch.setattr(sys, "argv", ["fetch_public_data.py"])
    assert script.main() == 0
    assert capsys.readouterr().out.count("creativecommons.org") == len(script.STUDIES)

    monkeypatch.setattr(sys, "argv", ["fetch_public_data.py", "head-ct", "--out", str(tmp_path)])
    monkeypatch.setattr("builtins.input", lambda _question: "n")
    assert script.main() == 1
    text = capsys.readouterr().out
    assert "CC BY 4.0" in text and "Cite as" in text and "doi.org" in text
    assert not list(tmp_path.iterdir())


@pytest.mark.parametrize(
    "address",
    [
        "http://idc-open-data.s3.amazonaws.com/file",
        "https://idc-open-data.s3.amazonaws.com.example.org/file",
        "file:///etc/passwd",
    ],
)
def test_only_the_archive_is_contacted(script: ModuleType, address: str) -> None:
    with pytest.raises(ValueError, match="archive"):
        script.get(address)


@pytest.mark.network
def test_the_archive_still_holds_every_study(script: ModuleType) -> None:
    for study in script.STUDIES.values():
        sizes = [size for _, series in study.series for _, size in script.files_of(study.host, series)]
        assert sum(sizes) / 1e6 == pytest.approx(study.megabytes, abs=1.5)


@pytest.mark.network
def test_a_downloaded_series_can_be_imported(script: ModuleType, tmp_path: Path) -> None:
    whole = script.STUDIES["glioblastoma-mr"]
    study = replace(whole, series=tuple(entry for entry in whole.series if entry[0] == "flair"))
    size = script.download(study, tmp_path / "study")
    files = sorted((tmp_path / "study").rglob("*.dcm"))
    assert size == sum(path.stat().st_size for path in files) > 0
    result = ingest(files, tmp_path / "work")
    assert [volume.sequence for volume in result.volumes] == ["FLAIR"]
    assert not result.rejected
