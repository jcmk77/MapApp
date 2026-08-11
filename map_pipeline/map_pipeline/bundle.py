"""MapForge review-bundle assembly."""

from __future__ import annotations

import hashlib
import io
import json
import os
import tempfile
import zipfile
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image

from .io import PipelineError, RasterSource
from .models import SegmentationBackend, SemanticMasks
from .processing import build_binary_candidate


SCHEMA_VERSION = 1
CANONICAL_PATHS = {
    "source": "source.png",
    "candidate": "candidate.png",
    "overlay": "overlay.png",
    "wall": "masks/wall.png",
    "door": "masks/door.png",
    "free": "masks/free.png",
    "obstacle": "masks/obstacle.png",
    "uncertain": "masks/uncertain.png",
}


def _sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _png_bytes(image: Image.Image) -> bytes:
    output = io.BytesIO()
    image.save(output, format="PNG", optimize=False, compress_level=6)
    return output.getvalue()


def _mask_png(mask: np.ndarray) -> bytes:
    pixels = np.where(mask, 255, 0).astype(np.uint8)
    return _png_bytes(Image.fromarray(pixels, mode="L"))


def _candidate_png(candidate: np.ndarray) -> bytes:
    if candidate.dtype != np.uint8 or candidate.ndim != 2:
        raise PipelineError("Candidate must be a two-dimensional uint8 array.")
    if not np.all((candidate == 0) | (candidate == 255)):
        raise PipelineError("Candidate may contain only 0 and 255.")
    return _png_bytes(Image.fromarray(candidate, mode="L"))


def _overlay_image(source: Image.Image, masks: SemanticMasks) -> Image.Image:
    base = np.asarray(source.convert("RGB"), dtype=np.float32).copy()

    def blend(mask: np.ndarray, color: tuple[int, int, int], alpha: float) -> None:
        if not np.any(mask):
            return
        base[mask] = base[mask] * (1.0 - alpha) + np.asarray(color) * alpha

    # Pale green gives free-space context. Structural and uncertainty overlays
    # are intentionally stronger and applied later so they remain visible.
    blend(masks.free, (48, 184, 112), 0.10)
    blend(masks.wall, (214, 48, 49), 0.58)
    blend(masks.obstacle, (148, 62, 190), 0.62)
    blend(masks.uncertain, (238, 165, 41), 0.52)
    blend(masks.door, (0, 155, 196), 0.72)
    return Image.fromarray(np.clip(base, 0, 255).astype(np.uint8), mode="RGB")


def _file_entry(path: str, data: bytes) -> dict[str, Any]:
    return {"path": path, "sha256": _sha256_bytes(data), "size_bytes": len(data)}


def _safe_source_name(name: str) -> str:
    if (
        not name
        or name != name.strip()
        or len(name) > 255
        or name in {".", ".."}
        or name.endswith(".")
        or any(ord(character) <= 31 or ord(character) == 127 for character in name)
        or any(character in '/\\<>:"|?*' for character in name)
        or any(0x202A <= ord(character) <= 0x202E for character in name)
        or any(0x2066 <= ord(character) <= 0x2069 for character in name)
    ):
        raise PipelineError(
            "The input filename is unsafe for bundle metadata; rename the source file."
        )
    stem = name.split(".", 1)[0].casefold()
    if stem in {"con", "prn", "aux", "nul"} or (
        len(stem) == 4 and stem[:3] in {"com", "lpt"} and stem[3] in "123456789"
    ):
        raise PipelineError(
            "The input filename is reserved on Windows; rename the source file."
        )
    return name


def build_manifest(
    *,
    source_path: Path,
    source: RasterSource,
    backend: SegmentationBackend,
    artifacts: dict[str, bytes],
    dark_gray_max: int,
    free_gray_min: int,
    closing_radius: int,
    origin: tuple[float, float, float],
    warnings: list[str],
) -> dict[str, Any]:
    source_metadata: dict[str, Any] = {
        "kind": source.source_kind,
        "name": _safe_source_name(source.source_name),
        "sha256": sha256_file(source_path),
    }
    if source.source_kind == "pdf":
        source_metadata["pdf"] = {
            "page": source.page,
            "scale_denominator": source.scale_denominator,
        }

    file_entries = {
        role: _file_entry(CANONICAL_PATHS[role], artifacts[CANONICAL_PATHS[role]])
        for role in ("source", "candidate", "overlay")
    }
    mask_entries = {
        role: _file_entry(CANONICAL_PATHS[role], artifacts[CANONICAL_PATHS[role]])
        for role in ("wall", "door", "free", "obstacle", "uncertain")
    }
    return {
        "schema_version": SCHEMA_VERSION,
        "source": source_metadata,
        "raster": {
            "width": source.image.width,
            "height": source.image.height,
            "resolution": source.resolution,
        },
        "origin": [float(origin[0]), float(origin[1]), float(origin[2])],
        "model": {"name": backend.name, "version": backend.version},
        "processing": {
            "thresholds": {
                "dark_gray_max": dark_gray_max,
                "free_gray_min": free_gray_min,
                "closing_radius": closing_radius,
            }
        },
        "warnings": warnings,
        "files": {**file_entries, "masks": mask_entries},
    }


def create_review_bundle(
    *,
    source_path: Path,
    source: RasterSource,
    backend: SegmentationBackend,
    output_path: Path,
    dark_gray_max: int,
    free_gray_min: int,
    closing_radius: int,
    origin: tuple[float, float, float],
    force: bool = False,
) -> Path:
    if not output_path.name.lower().endswith(".mapforge.zip"):
        raise PipelineError("Output filename must end in .mapforge.zip.")
    if output_path.exists() and not force:
        raise PipelineError(f"Output already exists: {output_path} (use --force to replace it).")
    output_path.parent.mkdir(parents=True, exist_ok=True)

    masks = backend.segment(source.grayscale).validate(source.grayscale.shape)
    candidate = build_binary_candidate(masks, closing_radius=closing_radius)
    artifacts = {
        CANONICAL_PATHS["source"]: _png_bytes(source.image),
        CANONICAL_PATHS["candidate"]: _candidate_png(candidate),
        CANONICAL_PATHS["overlay"]: _png_bytes(_overlay_image(source.image, masks)),
        CANONICAL_PATHS["wall"]: _mask_png(masks.wall),
        CANONICAL_PATHS["door"]: _mask_png(masks.door),
        CANONICAL_PATHS["free"]: _mask_png(masks.free),
        CANONICAL_PATHS["obstacle"]: _mask_png(masks.obstacle),
        CANONICAL_PATHS["uncertain"]: _mask_png(masks.uncertain),
    }
    warnings = [
        (
            "This MVP uses a deterministic conservative-threshold backend, "
            "not CubiCasa or another learned semantic model."
        ),
        (
            "Dark text, dimensions, furniture, and symbols may remain occupied; "
            "remove only verified artifacts in MapApp."
        ),
        (
            "This backend has no semantic door detections; verify every doorway "
            "and opening before export."
        ),
        "Uncertain midtone pixels are kept occupied in the binary draft for navigation safety.",
    ]
    if closing_radius > 0:
        warnings.append(
            "Morphological closing was enabled without semantic door detections; "
            "inspect narrow openings carefully."
        )

    manifest = build_manifest(
        source_path=source_path,
        source=source,
        backend=backend,
        artifacts=artifacts,
        dark_gray_max=dark_gray_max,
        free_gray_min=free_gray_min,
        closing_radius=closing_radius,
        origin=origin,
        warnings=warnings,
    )
    manifest_bytes = json.dumps(
        manifest, ensure_ascii=False, indent=2, sort_keys=True
    ).encode("utf-8")

    temporary_path: Path | None = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="wb", suffix=".mapforge.zip.tmp", dir=output_path.parent, delete=False
        ) as temporary:
            temporary_path = Path(temporary.name)
        with zipfile.ZipFile(
            temporary_path, mode="w", compression=zipfile.ZIP_DEFLATED, compresslevel=6
        ) as archive:
            entries = {"manifest.json": manifest_bytes, **artifacts}
            for archive_path, data in entries.items():
                info = zipfile.ZipInfo(archive_path, date_time=(1980, 1, 1, 0, 0, 0))
                info.compress_type = zipfile.ZIP_DEFLATED
                info.external_attr = 0o100644 << 16
                archive.writestr(info, data, compress_type=zipfile.ZIP_DEFLATED, compresslevel=6)
        os.replace(temporary_path, output_path)
        temporary_path = None
        return output_path
    finally:
        if temporary_path is not None:
            temporary_path.unlink(missing_ok=True)
