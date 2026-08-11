"""Deterministic cleanup and occupancy-candidate construction."""

from __future__ import annotations

import numpy as np
from numpy.typing import NDArray
from PIL import Image, ImageFilter

from .models import BoolMask, SemanticMasks


def close_structure(mask: BoolMask, radius: int) -> BoolMask:
    """Close small breaks with Pillow's bounded-memory morphology."""

    if not isinstance(radius, int) or not 0 <= radius <= 4:
        raise ValueError("closing radius must be an integer from 0 through 4.")
    if radius == 0:
        return mask.copy()
    kernel_size = 2 * radius + 1
    image = Image.fromarray(mask.astype(np.uint8) * 255)
    closed = image.filter(ImageFilter.MaxFilter(kernel_size)).filter(
        ImageFilter.MinFilter(kernel_size)
    )
    return np.asarray(closed, dtype=np.uint8) > 0


def build_binary_candidate(
    masks: SemanticMasks,
    *,
    closing_radius: int = 0,
) -> NDArray[np.uint8]:
    """Map semantic masks to 0=occupied and 255=free.

    Uncertain pixels default to occupied. A semantic backend's door mask is
    restored after morphology so cleanup cannot close a known opening.
    """

    shape = masks.wall.shape
    masks.validate(shape)
    structure = close_structure(masks.wall | masks.obstacle, closing_radius)
    occupied = (structure | masks.uncertain) & ~masks.door
    candidate = np.full(shape, 255, dtype=np.uint8)
    candidate[occupied] = 0
    return candidate
