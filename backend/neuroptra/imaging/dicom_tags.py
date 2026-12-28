"""Reading single DICOM attributes defensively, including the vendors' private diffusion tags."""

from __future__ import annotations

import math
import struct
from typing import Any

import numpy as np
from pydicom.dataset import Dataset

# The private elements that are read below: group -> last byte of the element
PRIVATE = {0x0019: (0x0C, 0x0E), 0x0043: (0x39,), 0x2001: (0x03,)}


def value_of(dataset: Dataset, keyword: str) -> Any:
    """The value of a public attribute, or None if it is absent, empty or malformed."""
    try:
        value = dataset.get(keyword)
    except Exception:  # invalid values raise many different errors on conversion
        return None
    if value is None or value == "":
        return None
    return value


def number_of(dataset: Dataset, keyword: str, index: int = 0) -> float | None:
    """One finite number of a possibly multi-valued attribute."""
    value = value_of(dataset, keyword)
    if value is None:
        return None
    try:
        if not isinstance(value, (str, bytes, int, float)) and hasattr(value, "__len__"):
            value = value[index] if len(value) > index else None
        number = float(value)
    except (TypeError, ValueError, IndexError):
        return None
    return number if math.isfinite(number) else None


def vector_of(dataset: Dataset, keyword: str, length: int) -> np.ndarray[Any, np.dtype[np.float64]] | None:
    """An attribute with a fixed count of numbers."""
    value = value_of(dataset, keyword)
    try:
        vector = np.asarray([float(part) for part in value], dtype=np.float64)
    except (TypeError, ValueError):
        return None
    return vector if vector.size == length and np.isfinite(vector).all() else None


def text_of(dataset: Dataset, keyword: str) -> str:
    value = value_of(dataset, keyword)
    return "" if value is None else str(value).strip()


def _private_numbers(dataset: Dataset, group: int, element: int, creator: str) -> list[float]:
    """Numbers from a private element, whether or not its type is known to the reader."""
    try:
        block = dataset.private_block(group, creator)
        value = block[element].value
    except (KeyError, ValueError):
        return []
    except Exception:
        return []
    if isinstance(value, bytes):
        text = value.rstrip(b"\0 ").decode("ascii", "replace")
        try:
            return [float(part) for part in text.split("\\")]
        except ValueError:
            pass
        for code, size in (("d", 8), ("f", 4)):
            if value and len(value) % size == 0 and (size == 8 or len(value) == 4):
                return list(struct.unpack(f"<{len(value) // size}{code}", value))
        return []
    parts = [value] if isinstance(value, (str, int, float)) else value
    try:
        return [float(part) for part in parts]
    except (TypeError, ValueError):
        return []


def b_value_of(dataset: Dataset) -> float | None:
    """Diffusion weighting in s/mm2 from the standard attribute or a vendor's private one."""
    if (standard := number_of(dataset, "DiffusionBValue")) is not None:
        return standard
    if siemens := _private_numbers(dataset, 0x0019, 0x0C, "SIEMENS MR HEADER"):
        return siemens[0]
    if ge := _private_numbers(dataset, 0x0043, 0x39, "GEMS_PARM_01"):
        # Newer software adds 1e9 to mark the value as valid
        return ge[0] % 100_000
    if philips := _private_numbers(dataset, 0x2001, 0x03, "Philips Imaging DD 001"):
        return philips[0]
    return None


def b_vector_of(dataset: Dataset) -> list[float] | None:
    """Diffusion gradient direction in patient coordinates (LPS), if the header has it."""
    if (standard := vector_of(dataset, "DiffusionGradientOrientation", 3)) is not None:
        return [float(value) for value in standard]
    siemens = _private_numbers(dataset, 0x0019, 0x0E, "SIEMENS MR HEADER")
    if len(siemens) == 3 and all(abs(value) <= 1.001 for value in siemens):
        return siemens
    return None
