"""Writes the head shown in three dimensions on the landing page. For developers only.

    python scripts/build_demo.py [--out ../frontend/public/demo]

The surfaces are those of the cranial demonstration case: built from its segmentations exactly as
the application builds them, then simplified until the whole head is a download of a few hundred
kilobytes. Nothing here comes from a patient, see ``scripts/build_assets.py`` for where the
demonstration head comes from.

Two files are written:

``head.json``
    The structures in the order from outside to inside, with their names and colors, and where
    their numbers are in the other file.
``head.bin``
    Per structure the corners (three unsigned 16-bit numbers each, as fractions of the box given
    in ``head.json``) and the triangles (three unsigned 16-bit corner numbers each).
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

import fast_simplification
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from neuroptra.imaging.types import NullProgress
from neuroptra.meshing.build import mesh_from_mask
from neuroptra.samples import build_sample
from neuroptra.segmentation.catalogue import BY_KEY

# Structure, layer it belongs to on the page, and its number of triangles
PARTS = (
    ("scalp", "skin", 5_000),
    ("skull", "skull", 12_000),
    ("brain", "brain", 28_000),
    ("cerebellum", "brain", 4_000),
    ("brainstem", "brain", 1_000),
    ("venous_sinuses", "brain", 2_500),
    ("arteries", "vessels", 8_000),
    ("ventricles", "inside", 2_000),
    ("tumor", "inside", 1_000),
)
STEPS = 65_535


def main() -> int:
    parser = argparse.ArgumentParser(description="Writes the head of the landing page's demonstration.")
    default = Path(__file__).resolve().parents[2] / "frontend" / "public" / "demo"
    parser.add_argument("--out", type=Path, default=default, metavar="DIR")
    options = parser.parse_args()

    print("Building the cranial case ...", flush=True)
    case = build_sample("cranial", NullProgress())
    affine = case.volumes[0].affine
    masks = {mask.structure: mask for index, mask in case.masks if index == 0}
    surfaces = []
    for key, layer, target in PARTS:
        built = mesh_from_mask(masks[key].data, affine, smoothing="standard").geometry
        vertices, faces = fast_simplification.simplify(
            np.asarray(built.vertices, dtype=np.float64),
            np.asarray(built.faces, dtype=np.int32),
            target_count=target,
        )
        if len(vertices) > STEPS:
            raise SystemExit(f"{key} has more corners than a 16-bit number can count")
        print(f"  {key}: {len(built.faces):,} -> {len(faces):,} triangles", flush=True)
        surfaces.append((key, layer, np.asarray(vertices), np.asarray(faces)))

    low = np.min([vertices.min(axis=0) for _, _, vertices, _ in surfaces], axis=0)
    high = np.max([vertices.max(axis=0) for _, _, vertices, _ in surfaces], axis=0)
    content, structures = bytearray(), []
    for key, layer, vertices, faces in surfaces:
        info = BY_KEY[key]
        corners = np.rint((vertices - low) / (high - low) * STEPS).astype("<u2")
        triangles = faces.astype("<u2")
        structures.append(
            {
                "key": key,
                "label": info.label,
                "color": info.color,
                "layer": layer,
                "corners": {"at": len(content), "count": len(corners)},
                "triangles": {"at": len(content) + corners.nbytes, "count": len(triangles)},
            }
        )
        content += corners.tobytes() + triangles.tobytes()
    about = {
        "version": 1,
        "about": (
            "Surfaces of NeurOptra's cranial demonstration case, simplified for the web. Built from "
            "the ICBM 152 average brain; tumor, vessels and nerves are invented. It shows no patient."
        ),
        "space": "RAS, millimeters",
        "low": [round(float(v), 3) for v in low],
        "high": [round(float(v), 3) for v in high],
        "steps": STEPS,
        "structures": structures,
    }
    options.out.mkdir(parents=True, exist_ok=True)
    (options.out / "head.bin").write_bytes(bytes(content))
    (options.out / "head.json").write_text(json.dumps(about, indent=1) + "\n")
    print(f"{len(content) / 1e3:.0f} kB in {options.out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
