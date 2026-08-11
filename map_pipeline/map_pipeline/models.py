"""Swappable semantic-backend contract and the conservative MVP backend."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Protocol

import numpy as np
from numpy.typing import NDArray


BoolMask = NDArray[np.bool_]
GrayImage = NDArray[np.uint8]


@dataclass(frozen=True)
class SemanticMasks:
    """Navigation-oriented masks returned by every segmentation backend."""

    wall: BoolMask
    door: BoolMask
    free: BoolMask
    obstacle: BoolMask
    uncertain: BoolMask

    def validate(self, shape: tuple[int, int]) -> "SemanticMasks":
        for name in ("wall", "door", "free", "obstacle", "uncertain"):
            value = getattr(self, name)
            if value.dtype != np.bool_ or value.shape != shape:
                raise ValueError(
                    f"{name} mask must be boolean with shape {shape}; "
                    f"received {value.dtype} {value.shape}."
                )
        return self


class SegmentationBackend(Protocol):
    """Contract a CubiCasa or future domain model adapter must implement."""

    name: str
    version: str

    def segment(self, grayscale: GrayImage) -> SemanticMasks:
        """Return masks with the same height and width as ``grayscale``."""


@dataclass(frozen=True)
class ConservativeThresholdBackend:
    """Safe, deterministic baseline used before a learned model is validated.

    This backend deliberately does not claim semantic understanding. Dark ink
    is treated as structure, bright paper as free, and every midtone is marked
    uncertain so the candidate generator can keep it occupied.
    """

    dark_gray_max: int = 96
    free_gray_min: int = 224
    name: str = "conservative-threshold"
    version: str = "0.1.0"

    def __post_init__(self) -> None:
        if not 0 <= self.dark_gray_max < self.free_gray_min <= 255:
            raise ValueError(
                "Thresholds must satisfy 0 <= dark_gray_max < free_gray_min <= 255."
            )

    def segment(self, grayscale: GrayImage) -> SemanticMasks:
        if grayscale.dtype != np.uint8 or grayscale.ndim != 2:
            raise ValueError("grayscale input must be a two-dimensional uint8 array.")
        wall = grayscale <= self.dark_gray_max
        free = grayscale >= self.free_gray_min
        uncertain = ~(wall | free)
        empty = np.zeros(grayscale.shape, dtype=np.bool_)
        return SemanticMasks(
            wall=wall,
            door=empty.copy(),
            free=free,
            obstacle=empty.copy(),
            uncertain=uncertain,
        ).validate(grayscale.shape)
