"""Full-sheet raster loading for image and PDF inputs."""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path

import numpy as np
from numpy.typing import NDArray
from PIL import Image, ImageOps


MAX_DIMENSION = 6_500
MAX_PIXELS = 25_000_000
MAX_IMAGE_INPUT_BYTES = 50 * 1024 * 1024
MAX_PDF_INPUT_BYTES = 100 * 1024 * 1024
PDF_RESOLUTION = 0.05
SUPPORTED_PDF_SCALES = (250, 400)
IMAGE_SUFFIXES = {".png": "png", ".jpg": "jpeg", ".jpeg": "jpeg"}


class PipelineError(ValueError):
    """An expected, user-actionable pipeline error."""


@dataclass(frozen=True)
class RasterSource:
    image: Image.Image
    grayscale: NDArray[np.uint8]
    source_kind: str
    source_name: str
    resolution: float
    page: int | None = None
    scale_denominator: int | None = None


def validate_dimensions(width: int, height: int) -> None:
    if width <= 0 or height <= 0:
        raise PipelineError("The source has invalid zero dimensions.")
    if width > MAX_DIMENSION or height > MAX_DIMENSION:
        raise PipelineError(
            f"The raster must not exceed {MAX_DIMENSION:,} pixels per side "
            f"(received {width:,} x {height:,})."
        )
    if width * height > MAX_PIXELS:
        raise PipelineError(
            f"The raster must not exceed {MAX_PIXELS:,} total pixels "
            f"(received {width * height:,})."
        )


def _normalize_image(image: Image.Image) -> Image.Image:
    image = ImageOps.exif_transpose(image)
    if image.mode in {"RGBA", "LA"} or "transparency" in image.info:
        rgba = image.convert("RGBA")
        background = Image.new("RGBA", rgba.size, "white")
        image = Image.alpha_composite(background, rgba)
    return image.convert("RGB")


def _finish_source(
    image: Image.Image,
    *,
    source_kind: str,
    source_name: str,
    resolution: float,
    page: int | None = None,
    scale_denominator: int | None = None,
) -> RasterSource:
    normalized = _normalize_image(image)
    validate_dimensions(*normalized.size)
    grayscale = np.asarray(ImageOps.grayscale(normalized), dtype=np.uint8).copy()
    return RasterSource(
        image=normalized,
        grayscale=grayscale,
        source_kind=source_kind,
        source_name=source_name,
        resolution=resolution,
        page=page,
        scale_denominator=scale_denominator,
    )


def load_image(path: Path, resolution: float) -> RasterSource:
    if not np.isfinite(resolution) or resolution <= 0:
        raise PipelineError("PNG/JPEG resolution must be a positive finite value.")
    suffix = path.suffix.lower()
    source_kind = IMAGE_SUFFIXES.get(suffix)
    if source_kind is None:
        raise PipelineError("Image input must end in .png, .jpg, or .jpeg.")
    try:
        with Image.open(path) as image:
            validate_dimensions(*image.size)
            image.load()
            return _finish_source(
                image,
                source_kind=source_kind,
                source_name=path.name,
                resolution=float(resolution),
            )
    except PipelineError:
        raise
    except Exception as exc:
        raise PipelineError(f"The image could not be decoded: {exc}") from exc


def pdf_render_dpi(scale_denominator: int) -> float:
    if scale_denominator not in SUPPORTED_PDF_SCALES:
        raise PipelineError("PDF scale must be 250 or 400.")
    return 0.0254 * scale_denominator / PDF_RESOLUTION


def load_pdf(path: Path, page_number: int, scale_denominator: int) -> RasterSource:
    if not isinstance(page_number, int) or page_number < 1:
        raise PipelineError("PDF page must be a positive integer.")
    dpi = pdf_render_dpi(scale_denominator)
    try:
        import pypdfium2 as pdfium
    except ImportError as exc:  # pragma: no cover - installation-specific
        raise PipelineError(
            "PDF support requires pypdfium2; reinstall the map_pipeline package."
        ) from exc

    document = None
    page = None
    bitmap = None
    try:
        document = pdfium.PdfDocument(str(path))
        if page_number > len(document):
            raise PipelineError(
                f"PDF page {page_number} does not exist; the file has {len(document)} pages."
            )
        page = document[page_number - 1]
        width_points, height_points = page.get_size()
        render_scale = dpi / 72.0
        predicted_width = max(1, round(width_points * render_scale))
        predicted_height = max(1, round(height_points * render_scale))
        validate_dimensions(predicted_width, predicted_height)
        bitmap = page.render(scale=render_scale, rotation=0)
        rendered = bitmap.to_pil()
        return _finish_source(
            rendered,
            source_kind="pdf",
            source_name=path.name,
            resolution=PDF_RESOLUTION,
            page=page_number,
            scale_denominator=scale_denominator,
        )
    except PipelineError:
        raise
    except Exception as exc:
        raise PipelineError(f"The PDF could not be rendered: {exc}") from exc
    finally:
        if bitmap is not None:
            bitmap.close()
        if page is not None:
            page.close()
        if document is not None:
            document.close()


def load_source(
    path: Path,
    *,
    resolution: float | None,
    page: int | None,
    scale_denominator: int | None,
) -> RasterSource:
    if not path.is_file():
        raise PipelineError(f"Input file does not exist: {path}")
    suffix = path.suffix.lower()
    maximum_bytes = (
        MAX_PDF_INPUT_BYTES if suffix == ".pdf" else MAX_IMAGE_INPUT_BYTES
    )
    if path.stat().st_size > maximum_bytes:
        raise PipelineError(
            f"Input is larger than the {maximum_bytes // (1024 * 1024)} MB safety limit."
        )
    if suffix == ".pdf":
        if page is None or scale_denominator is None:
            raise PipelineError("PDF input requires both --page and --scale.")
        if resolution is not None and resolution != PDF_RESOLUTION:
            raise PipelineError("PDF resolution is fixed at 0.05 m/pixel.")
        return load_pdf(path, page, scale_denominator)
    if suffix in IMAGE_SUFFIXES:
        if resolution is None:
            raise PipelineError("PNG/JPEG input requires --resolution in m/pixel.")
        if page is not None or scale_denominator is not None:
            raise PipelineError("--page and --scale are valid only for PDF input.")
        return load_image(path, resolution)
    raise PipelineError("Input must be PDF, PNG, JPG, or JPEG.")
