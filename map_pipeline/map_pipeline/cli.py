"""Command-line interface for the external MapForge preprocessing layer."""

from __future__ import annotations

import argparse
import math
from pathlib import Path
from typing import Sequence

from .bundle import create_review_bundle
from .io import PipelineError, load_source
from .models import ConservativeThresholdBackend


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="mapforge-pipeline",
        description=(
            "Convert a full floor-plan sheet into a verified .mapforge.zip "
            "review bundle for MapApp. Processing stays local."
        ),
    )
    parser.add_argument("input", type=Path, help="PDF, PNG, JPG, or JPEG source")
    parser.add_argument(
        "--output",
        type=Path,
        help="Output path ending in .mapforge.zip (default: beside the input)",
    )
    parser.add_argument(
        "--resolution",
        type=float,
        help="Metres per pixel; required for PNG/JPEG and fixed at 0.05 for PDF",
    )
    parser.add_argument("--page", type=int, help="1-based PDF page; required for PDF")
    parser.add_argument(
        "--scale",
        type=int,
        choices=(250, 400),
        help="Printed PDF scale denominator; required for PDF",
    )
    parser.add_argument(
        "--backend",
        choices=("conservative-threshold",),
        default="conservative-threshold",
        help="Segmentation adapter (the MVP ships only the conservative baseline)",
    )
    parser.add_argument(
        "--dark-gray-max",
        type=int,
        default=96,
        help="Highest grayscale value treated as dark structure (default: 96)",
    )
    parser.add_argument(
        "--free-gray-min",
        type=int,
        default=224,
        help="Lowest grayscale value treated as free paper (default: 224)",
    )
    parser.add_argument(
        "--closing-radius",
        type=int,
        choices=range(0, 5),
        default=0,
        metavar="0..4",
        help="Optional structural closing radius; zero is safest without door semantics",
    )
    parser.add_argument("--origin-x", type=float, default=0.0)
    parser.add_argument("--origin-y", type=float, default=0.0)
    parser.add_argument("--origin-yaw", type=float, default=0.0)
    parser.add_argument(
        "--force", action="store_true", help="Replace an existing output bundle"
    )
    return parser


def default_output_path(input_path: Path) -> Path:
    return input_path.with_name(f"{input_path.stem}.mapforge.zip")


def run(arguments: argparse.Namespace) -> Path:
    input_path = arguments.input.expanduser().resolve()
    output_path = (
        arguments.output.expanduser().resolve()
        if arguments.output is not None
        else default_output_path(input_path)
    )
    origin = (arguments.origin_x, arguments.origin_y, arguments.origin_yaw)
    if not all(math.isfinite(value) for value in origin):
        raise PipelineError("Origin values must be finite numbers.")

    try:
        backend = ConservativeThresholdBackend(
            dark_gray_max=arguments.dark_gray_max,
            free_gray_min=arguments.free_gray_min,
        )
    except ValueError as exc:
        raise PipelineError(str(exc)) from exc
    source = load_source(
        input_path,
        resolution=arguments.resolution,
        page=arguments.page,
        scale_denominator=arguments.scale,
    )
    return create_review_bundle(
        source_path=input_path,
        source=source,
        backend=backend,
        output_path=output_path,
        dark_gray_max=arguments.dark_gray_max,
        free_gray_min=arguments.free_gray_min,
        closing_radius=arguments.closing_radius,
        origin=origin,
        force=arguments.force,
    )


def main(argv: Sequence[str] | None = None) -> None:
    parser = build_parser()
    arguments = parser.parse_args(argv)
    try:
        output_path = run(arguments)
    except PipelineError as exc:
        parser.error(str(exc))
    print(f"Created {output_path}")
    print("Next: import this bundle into MapApp, review it, then explicitly apply it.")
