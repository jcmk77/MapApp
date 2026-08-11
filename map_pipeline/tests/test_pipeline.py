from __future__ import annotations

import argparse
import hashlib
import json
import tempfile
import unittest
import zipfile
from io import BytesIO
from pathlib import Path

import numpy as np
from PIL import Image

from map_pipeline.cli import build_parser, run
from map_pipeline.io import (
    PDF_RESOLUTION,
    PipelineError,
    load_source,
    validate_dimensions,
)
from map_pipeline.models import SemanticMasks
from map_pipeline.processing import build_binary_candidate


REQUIRED_PATHS = {
    "manifest.json",
    "source.png",
    "candidate.png",
    "overlay.png",
    "masks/wall.png",
    "masks/door.png",
    "masks/free.png",
    "masks/obstacle.png",
    "masks/uncertain.png",
}


def parsed(*arguments: str) -> argparse.Namespace:
    return build_parser().parse_args(list(arguments))


class PipelineTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temporary = tempfile.TemporaryDirectory()
        self.root = Path(self.temporary.name)
        pixels = np.full((4, 6), 255, dtype=np.uint8)
        pixels[1, 1:5] = 0
        pixels[2, 2] = 160
        self.image_path = self.root / "floor.png"
        Image.fromarray(pixels).save(self.image_path)

    def tearDown(self) -> None:
        self.temporary.cleanup()

    def test_generates_canonical_authenticated_review_bundle(self) -> None:
        output = run(parsed(str(self.image_path), "--resolution", "0.05"))
        self.assertEqual(output, (self.root / "floor.mapforge.zip").resolve())
        self.assertTrue(output.is_file())

        with zipfile.ZipFile(output) as archive:
            self.assertEqual(set(archive.namelist()), REQUIRED_PATHS)
            manifest = json.loads(archive.read("manifest.json"))
            self.assertEqual(manifest["schema_version"], 1)
            self.assertEqual(manifest["source"]["kind"], "png")
            self.assertEqual(manifest["source"]["name"], "floor.png")
            self.assertEqual(manifest["raster"], {
                "width": 6,
                "height": 4,
                "resolution": 0.05,
            })
            self.assertEqual(manifest["model"]["name"], "conservative-threshold")
            self.assertTrue(any("not CubiCasa" in item for item in manifest["warnings"]))

            raw_source = self.image_path.read_bytes()
            self.assertEqual(
                manifest["source"]["sha256"], hashlib.sha256(raw_source).hexdigest()
            )
            for role in ("source", "candidate", "overlay"):
                entry = manifest["files"][role]
                data = archive.read(entry["path"])
                self.assertEqual(entry["size_bytes"], len(data))
                self.assertEqual(entry["sha256"], hashlib.sha256(data).hexdigest())
            for role, entry in manifest["files"]["masks"].items():
                data = archive.read(entry["path"])
                self.assertIn(role, {"wall", "door", "free", "obstacle", "uncertain"})
                self.assertEqual(entry["size_bytes"], len(data))
                self.assertEqual(entry["sha256"], hashlib.sha256(data).hexdigest())

            with Image.open(BytesIO(archive.read("source.png"))) as source:
                self.assertEqual(source.size, (6, 4))
            with Image.open(BytesIO(archive.read("candidate.png"))) as candidate:
                values = set(np.asarray(candidate).reshape(-1).tolist())
                self.assertEqual(candidate.size, (6, 4))
                self.assertLessEqual(values, {0, 255})
                self.assertEqual(candidate.getpixel((2, 2)), 0)

    def test_png_and_jpeg_require_resolution(self) -> None:
        with self.assertRaisesRegex(PipelineError, "requires --resolution"):
            load_source(
                self.image_path, resolution=None, page=None, scale_denominator=None
            )
        with self.assertRaisesRegex(PipelineError, "valid only for PDF"):
            load_source(
                self.image_path, resolution=0.05, page=1, scale_denominator=250
            )

    def test_enforces_browser_safe_raster_limits(self) -> None:
        validate_dimensions(6_500, 3_846)
        with self.assertRaisesRegex(PipelineError, "6,500 pixels per side"):
            validate_dimensions(6_501, 1)
        with self.assertRaisesRegex(PipelineError, "25,000,000 total pixels"):
            validate_dimensions(5_001, 5_001)

    def test_refuses_accidental_output_replacement(self) -> None:
        output = run(parsed(str(self.image_path), "--resolution", "0.05"))
        with self.assertRaisesRegex(PipelineError, "already exists"):
            run(parsed(str(self.image_path), "--resolution", "0.05"))
        replaced = run(
            parsed(str(self.image_path), "--resolution", "0.05", "--force")
        )
        self.assertEqual(replaced, output)

    def test_door_mask_is_restored_after_structural_closing(self) -> None:
        shape = (5, 5)
        wall = np.zeros(shape, dtype=np.bool_)
        wall[:, 2] = True
        door = np.zeros(shape, dtype=np.bool_)
        door[2, 2] = True
        masks = SemanticMasks(
            wall=wall,
            door=door,
            free=np.zeros(shape, dtype=np.bool_),
            obstacle=np.zeros(shape, dtype=np.bool_),
            uncertain=np.zeros(shape, dtype=np.bool_),
        )
        candidate = build_binary_candidate(masks, closing_radius=1)
        self.assertEqual(candidate[2, 2], 255)
        self.assertEqual(candidate[1, 2], 0)

    def test_pdf_requires_page_and_supported_scale(self) -> None:
        pdf_path = self.root / "sheet.pdf"
        Image.new("RGB", (72, 72), "white").save(pdf_path, "PDF", resolution=72)
        with self.assertRaisesRegex(PipelineError, "both --page and --scale"):
            load_source(
                pdf_path, resolution=None, page=None, scale_denominator=None
            )
        source = load_source(
            pdf_path, resolution=None, page=1, scale_denominator=250
        )
        self.assertEqual(source.source_kind, "pdf")
        self.assertEqual(source.page, 1)
        self.assertEqual(source.scale_denominator, 250)
        self.assertEqual(source.resolution, PDF_RESOLUTION)

        output = run(parsed(str(pdf_path), "--page", "1", "--scale", "250"))
        with zipfile.ZipFile(output) as archive:
            manifest = json.loads(archive.read("manifest.json"))
        self.assertEqual(manifest["source"]["kind"], "pdf")
        self.assertEqual(
            manifest["source"]["pdf"], {"page": 1, "scale_denominator": 250}
        )
        self.assertEqual(manifest["raster"]["resolution"], 0.05)


if __name__ == "__main__":
    unittest.main()
