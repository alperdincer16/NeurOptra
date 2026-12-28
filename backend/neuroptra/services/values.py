"""Small conversions between the imaging library, the database and the API."""

from __future__ import annotations

import math
import re
from collections.abc import Sequence
from pathlib import Path
from typing import Any

import numpy as np
import numpy.typing as npt

from neuroptra.imaging.types import Affine

ITEM_BYTES = {"int16": 2, "uint8": 1, "float32": 4}
IDENTITY = [[float(row == column) for column in range(4)] for row in range(4)]

# Also what changes the direction of writing, which makes a text read as another one
_UNPRINTABLE = re.compile(r"[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]+")
_LINE_ENDS = re.compile(r"\r\n?|[\x0b\x0c\x85\u2028\u2029]")  # as other programs write them
_MAX_ITEMS = 500


def matrix(rows: Sequence[Sequence[float]]) -> Affine:
    return np.asarray(rows, dtype=np.float64)


def rows(value: npt.NDArray[Any]) -> list[list[float]]:
    return [[float(number) for number in row] for row in value]


def same_matrix(a: Sequence[Sequence[float]] | None, b: Sequence[Sequence[float]] | None) -> bool:
    if a is None or b is None:
        return a is b
    return bool(np.allclose(matrix(a), matrix(b), rtol=0, atol=1e-6))


def finite(value: float, default: float = 0.0) -> float:
    number = float(value)
    return number if math.isfinite(number) else default


def one_line(value: str, limit: int) -> str:
    """Text from a file header, fit for a column and a label."""
    text = " ".join(_UNPRINTABLE.sub(" ", value).split())
    return text if len(text) <= limit else text[: limit - 1].rstrip() + "…"


def several_lines(value: str, limit: int) -> str:
    """Text that somebody wrote, with nothing but its line breaks."""
    text = _LINE_ENDS.sub("\n", value).replace("\t", " ")
    return "\n".join(_UNPRINTABLE.sub("", line).rstrip() for line in text.split("\n")).strip()[:limit]


def _printable(value: str, limit: int) -> str:
    """The beginning of a text. Notes and details of the library quote what the header of a file says."""
    text = value[:limit]
    return " ".join(_UNPRINTABLE.sub(" ", text).split()) if _UNPRINTABLE.search(text) else text


def plain_json(value: Any, depth: int = 0) -> Any:
    """Whatever a library returns, reduced to JSON that every database accepts and every page can show."""
    if value is None or isinstance(value, (bool, int)):
        return value
    if isinstance(value, np.generic):
        return plain_json(value.item(), depth)
    if isinstance(value, float):
        return value if math.isfinite(value) else None
    if isinstance(value, str):
        return _printable(value, 4000)
    if depth > 8:
        return None
    if isinstance(value, dict):
        items = list(value.items())[:_MAX_ITEMS]
        return {_printable(str(key), 200): plain_json(item, depth + 1) for key, item in items}
    if isinstance(value, np.ndarray):
        value = value.tolist()
    if isinstance(value, (list, tuple, set, frozenset)):
        return [plain_json(item, depth + 1) for item in list(value)[:_MAX_ITEMS]]
    return _printable(str(value), 4000)


def stem(path: Path | str) -> str:
    """The name of a file without the extensions of medical formats."""
    name = Path(path).name
    for suffix in (".nii.gz", ".gz"):
        if name.lower().endswith(suffix):
            name = name[: -len(suffix)]
    return Path(name).stem or name


_UNSAFE_IN_NAMES = re.compile(r'[\\/:*?"<>|\x00-\x1f\x7f]+')


def file_name(*parts: str | None, extension: str) -> str:
    """A download name that every operating system accepts."""
    words = [_UNSAFE_IN_NAMES.sub(" ", part).strip(" .") for part in parts if part]
    base = " ".join(" ".join(word for word in words if word).split())
    base = "".join(character for character in base if character.isprintable())
    return f"{base[:120].rstrip(' .') or 'neuroptra'}.{extension}"
