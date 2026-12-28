"""Pictures the workstation made for a report.

They are decoded and encoded again. That keeps broken or hidden content out of the document,
removes whatever else the file carried, and limits its size.
"""

from __future__ import annotations

import base64
import binascii
import io
from collections.abc import Sequence
from dataclasses import dataclass

from PIL import Image, UnidentifiedImageError

from neuroptra.errors import invalid, too_large
from neuroptra.schemas.plans import ReportImage

MAX_BYTES = 40 * 1024 * 1024  # of all pictures together
MAX_PIXELS = 50_000_000  # of one picture
MAX_SIDE = 2400  # 300 dots per inch across a page


# What the picture of a step shows, in the words that the workstation draws onto its pictures
SIMULATED_PLAN = "Simulated surgical plan"
IMPORTED_MODELS = "Imported models"
RECONSTRUCTION = "Reconstruction from medical images"
PARTLY_ESTIMATED = ", partly estimated"  # said of a reconstruction, when it is so
WITH_IMPORTED_MODELS = ", with imported models"


@dataclass(frozen=True, slots=True)
class Picture:
    data: bytes  # JPEG
    width: int
    height: int
    caption: str
    shows: str = ""  # in the words above, for the picture of a step

    @property
    def words(self) -> str:
        """The line below the picture. What it shows comes first: a long line loses its end."""
        return " ".join(part for part in (f"{self.shows}." if self.shows else "", self.caption) if part)


def _decoded(image: ReportImage, number: int) -> bytes:
    text = image.png
    if text.startswith("data:"):
        text = text.partition(",")[2]
    try:
        return base64.b64decode(text, validate=True)
    except (binascii.Error, ValueError) as exc:
        raise invalid(
            f"Picture {number} is not valid base64.", field=f"images.{number - 1}.png", code="bad_picture"
        ) from exc


def _encoded(content: bytes, number: int, caption: str) -> Picture:
    field = f"images.{number - 1}.png"
    try:
        with Image.open(io.BytesIO(content), formats=("PNG", "JPEG", "WEBP")) as source:
            if source.width * source.height > MAX_PIXELS:
                raise Image.DecompressionBombError
            picture = source.convert("RGBA")
    except Image.DecompressionBombError as exc:
        raise invalid(
            f"Picture {number} is too large. Use at most {MAX_PIXELS // 1_000_000} megapixels.",
            field=field,
            code="bad_picture",
        ) from exc
    except (UnidentifiedImageError, OSError, ValueError, SyntaxError) as exc:
        raise invalid(f"Picture {number} cannot be read.", field=field, code="bad_picture") from exc
    picture.thumbnail((MAX_SIDE, MAX_SIDE), Image.Resampling.LANCZOS)
    paper = Image.new("RGB", picture.size, "white")
    paper.paste(picture, mask=picture.getchannel("A"))
    output = io.BytesIO()
    paper.save(output, "JPEG", quality=90, subsampling=0, optimize=True)
    return Picture(output.getvalue(), paper.width, paper.height, " ".join(caption.split()))


def read(images: Sequence[ReportImage]) -> list[tuple[str | None, Picture]]:
    """Every picture with the step it belongs to."""
    result, total = [], 0
    for number, image in enumerate(images, 1):
        content = _decoded(image, number)
        total += len(content)
        if total > MAX_BYTES:
            raise too_large(f"The pictures must not be larger than {MAX_BYTES // (1024 * 1024)} MB in total.")
        result.append((image.stage_id, _encoded(content, number, image.caption)))
    return result
