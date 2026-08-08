"use client";

import {
  PointerEvent as ReactPointerEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { binarizePixels } from "../lib/map-processing.mjs";
import {
  applyRemovalMask,
  buildCleanupSuggestion,
  cropPixels,
  floodFillReachable,
  paintCircle,
  resolutionFromCalibration,
} from "../lib/preprocessing.mjs";
import { isMaskPixelSet } from "../lib/map-preview.mjs";

type CropBounds = {
  left: number;
  top: number;
  right: number;
  bottom: number;
};

type CleanupResult = {
  pixels: Uint8Array;
  width: number;
  height: number;
  crop: CropBounds;
};

type CleanupEditorProps = {
  grayscalePixels: Uint8Array;
  width: number;
  height: number;
  whiteCutoff: number;
  currentResolution: number;
  onResultChange: (result: CleanupResult) => void;
  onResolutionChange: (resolution: number) => void;
};

type Tool = "erase" | "wall" | "reachability" | "calibration";
type Point = { x: number; y: number };
type HistoryPatch = { indices: Uint32Array; previous: Uint8Array };

type CropInputs = Record<keyof CropBounds, string>;

const MAX_RENDER_PIXELS = 2_000_000;
const MAX_UNDO_STEPS = 30;

function fullCrop(width: number, height: number): CropBounds {
  return { left: 0, top: 0, right: width, bottom: height };
}

function cropToInputs(crop: CropBounds): CropInputs {
  return {
    left: String(crop.left),
    top: String(crop.top),
    right: String(crop.right),
    bottom: String(crop.bottom),
  };
}

function clamp(value: number, minimum: number, maximum: number) {
  return Math.min(maximum, Math.max(minimum, value));
}

function countValue(pixels: Uint8Array, value: number) {
  let count = 0;
  for (let index = 0; index < pixels.length; index += 1) {
    if (pixels[index] === value) count += 1;
  }
  return count;
}

function renderDimensions(width: number, height: number) {
  const scale = Math.min(1, Math.sqrt(MAX_RENDER_PIXELS / (width * height)));
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

function downsampleMask(
  mask: Uint8Array,
  sourceWidth: number,
  sourceHeight: number,
) {
  const targetSize = renderDimensions(sourceWidth, sourceHeight);
  if (
    targetSize.width === sourceWidth &&
    targetSize.height === sourceHeight
  ) {
    return { mask, ...targetSize };
  }

  // "Any" aggregation keeps one-pixel suggestions visible when a large map's
  // interactive preview has to be downsampled.
  const result = new Uint8Array(targetSize.width * targetSize.height);
  for (let y = 0; y < sourceHeight; y += 1) {
    const targetY = Math.min(
      targetSize.height - 1,
      Math.floor((y * targetSize.height) / sourceHeight),
    );
    for (let x = 0; x < sourceWidth; x += 1) {
      const sourceIndex = y * sourceWidth + x;
      if (!mask[sourceIndex]) continue;
      const targetX = Math.min(
        targetSize.width - 1,
        Math.floor((x * targetSize.width) / sourceWidth),
      );
      result[targetY * targetSize.width + targetX] = 1;
    }
  }
  return { mask: result, ...targetSize };
}

export default function CleanupEditor({
  grayscalePixels,
  width,
  height,
  whiteCutoff,
  currentResolution,
  onResultChange,
  onResolutionChange,
}: CleanupEditorProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const grayscaleRef = useRef<Uint8Array | null>(null);
  const baselineRef = useRef<Uint8Array | null>(null);
  const pixelsRef = useRef<Uint8Array | null>(null);
  const cropRef = useRef<CropBounds>(fullCrop(width, height));
  const sizeRef = useRef({ width, height });
  const sourceRef = useRef<{
    pixels: Uint8Array;
    width: number;
    height: number;
  } | null>(null);
  const suggestionRef = useRef<Uint8Array | null>(null);
  const suggestionPreviewRef = useRef<{
    mask: Uint8Array;
    width: number;
    height: number;
  } | null>(null);
  const reachableRef = useRef<Uint8Array | null>(null);
  const historyRef = useRef<HistoryPatch[]>([]);
  const activePointerRef = useRef<number | null>(null);
  const lastPaintPointRef = useRef<Point | null>(null);
  const strokePreviousRef = useRef<Map<number, number> | null>(null);
  const onResultChangeRef = useRef(onResultChange);

  const [cropInputs, setCropInputs] = useState<CropInputs>(() =>
    cropToInputs(fullCrop(width, height)),
  );
  const [workSize, setWorkSize] = useState({ width, height });
  const [tool, setTool] = useState<Tool>("erase");
  const [brushSize, setBrushSize] = useState(12);
  const [zoom, setZoom] = useState(100);
  const [lightCutoff, setLightCutoff] = useState(210);
  const [minimumLineLength, setMinimumLineLength] = useState(80);
  const [maximumLineThickness, setMaximumLineThickness] = useState(2);
  const [maximumSmallArea, setMaximumSmallArea] = useState(64);
  const [suggestionCount, setSuggestionCount] = useState(0);
  const [reachableStats, setReachableStats] = useState<{
    count: number;
    totalFree: number;
    start: Point;
  } | null>(null);
  const [calibrationPoints, setCalibrationPoints] = useState<Point[]>([]);
  const [calibrationDistance, setCalibrationDistance] = useState("10");
  const [status, setStatus] = useState(
    "Crop the sheet first, then scan for conservative cleanup suggestions.",
  );
  const [isScanning, setIsScanning] = useState(false);
  const [revision, setRevision] = useState(0);
  const [undoCount, setUndoCount] = useState(0);

  useEffect(() => {
    onResultChangeRef.current = onResultChange;
  }, [onResultChange]);

  const publishResult = useCallback(() => {
    const pixels = pixelsRef.current;
    if (!pixels) return;
    onResultChangeRef.current({
      pixels,
      width: sizeRef.current.width,
      height: sizeRef.current.height,
      crop: cropRef.current,
    });
  }, []);

  const clearTransientOverlays = useCallback(() => {
    suggestionRef.current = null;
    suggestionPreviewRef.current = null;
    reachableRef.current = null;
    setSuggestionCount(0);
    setReachableStats(null);
    setCalibrationPoints([]);
  }, []);

  const replaceWorkspace = useCallback(
    (
      requestedCrop: CropBounds,
      message: string,
      preserveEdits = false,
    ) => {
      try {
        const previousPixels = pixelsRef.current;
        const previousBaseline = baselineRef.current;
        const isFullImage =
          requestedCrop.left === 0 &&
          requestedCrop.top === 0 &&
          requestedCrop.right === width &&
          requestedCrop.bottom === height;
        const result = isFullImage
          ? {
              pixels: grayscalePixels,
              width,
              height,
              crop: { x: 0, y: 0, width, height },
            }
          : cropPixels(grayscalePixels, width, height, {
              x: requestedCrop.left,
              y: requestedCrop.top,
              width: requestedCrop.right - requestedCrop.left,
              height: requestedCrop.bottom - requestedCrop.top,
            });
        const binary = binarizePixels(result.pixels, whiteCutoff);
        const resultCrop: CropBounds = {
          left: result.crop.x,
          top: result.crop.y,
          right: result.crop.x + result.crop.width,
          bottom: result.crop.y + result.crop.height,
        };
        const nextPixels = binary.slice();
        if (
          preserveEdits &&
          previousPixels?.length === nextPixels.length &&
          previousBaseline?.length === nextPixels.length
        ) {
          for (let index = 0; index < nextPixels.length; index += 1) {
            if (previousPixels[index] !== previousBaseline[index]) {
              nextPixels[index] = previousPixels[index];
            }
          }
        }

        grayscaleRef.current = result.pixels;
        baselineRef.current = binary;
        pixelsRef.current = nextPixels;
        cropRef.current = resultCrop;
        sizeRef.current = { width: result.width, height: result.height };
        historyRef.current = [];
        setUndoCount(0);
        clearTransientOverlays();
        setCropInputs(cropToInputs(resultCrop));
        setWorkSize({ width: result.width, height: result.height });
        setStatus(message);
        setRevision((current) => current + 1);

        onResultChangeRef.current({
          pixels: pixelsRef.current,
          width: result.width,
          height: result.height,
          crop: resultCrop,
        });
      } catch (error) {
        setStatus(
          error instanceof Error ? error.message : "The crop could not be applied.",
        );
      }
    },
    [clearTransientOverlays, grayscalePixels, height, whiteCutoff, width],
  );

  useEffect(() => {
    const sourceChanged =
      sourceRef.current?.pixels !== grayscalePixels ||
      sourceRef.current?.width !== width ||
      sourceRef.current?.height !== height;

    sourceRef.current = { pixels: grayscalePixels, width, height };
    const nextCrop = sourceChanged
      ? fullCrop(width, height)
      : cropRef.current;
    replaceWorkspace(
      nextCrop,
      sourceChanged
        ? "Image ready. Crop away borders and title blocks before cleanup."
        : "White cutoff changed. Manual edits were preserved; undo history was reset.",
      !sourceChanged,
    );
  }, [grayscalePixels, height, replaceWorkspace, width]);

  const renderCanvas = useCallback(() => {
    const canvas = canvasRef.current;
    const pixels = pixelsRef.current;
    if (!canvas || !pixels || workSize.width < 1 || workSize.height < 1) return;

    const renderSize = renderDimensions(workSize.width, workSize.height);
    const renderWidth = renderSize.width;
    const renderHeight = renderSize.height;
    if (canvas.width !== renderWidth) canvas.width = renderWidth;
    if (canvas.height !== renderHeight) canvas.height = renderHeight;

    const context = canvas.getContext("2d", { alpha: false });
    if (!context) return;
    const imageData = context.createImageData(renderWidth, renderHeight);
    const suggestion = suggestionRef.current;
    const suggestionPreview = suggestionPreviewRef.current;
    const reachable = reachableRef.current;

    for (let displayY = 0; displayY < renderHeight; displayY += 1) {
      const sourceY = Math.min(
        workSize.height - 1,
        Math.floor(((displayY + 0.5) * workSize.height) / renderHeight),
      );
      for (let displayX = 0; displayX < renderWidth; displayX += 1) {
        const sourceX = Math.min(
          workSize.width - 1,
          Math.floor(((displayX + 0.5) * workSize.width) / renderWidth),
        );
        const sourceIndex = sourceY * workSize.width + sourceX;
        const targetIndex = (displayY * renderWidth + displayX) * 4;
        const value = pixels[sourceIndex];

        const isSuggested =
          suggestionPreview?.width === renderWidth &&
          suggestionPreview.height === renderHeight
            ? isMaskPixelSet(
                suggestionPreview.mask,
                displayY * renderWidth + displayX,
              )
            : isMaskPixelSet(suggestion, sourceIndex);

        if (isSuggested) {
          imageData.data[targetIndex] = 230;
          imageData.data[targetIndex + 1] = 63;
          imageData.data[targetIndex + 2] = 54;
        } else if (reachable?.[sourceIndex]) {
          imageData.data[targetIndex] = value === 255 ? 125 : 41;
          imageData.data[targetIndex + 1] = value === 255 ? 205 : 86;
          imageData.data[targetIndex + 2] = value === 255 ? 166 : 79;
        } else {
          imageData.data[targetIndex] = value;
          imageData.data[targetIndex + 1] = value;
          imageData.data[targetIndex + 2] = value;
        }
        imageData.data[targetIndex + 3] = 255;
      }
    }

    context.putImageData(imageData, 0, 0);

    if (calibrationPoints.length > 0) {
      const scaleX = renderWidth / workSize.width;
      const scaleY = renderHeight / workSize.height;
      context.save();
      context.strokeStyle = "#ff9f43";
      context.fillStyle = "#ff9f43";
      context.lineWidth = 3;
      context.setLineDash([8, 6]);
      if (calibrationPoints.length === 2) {
        context.beginPath();
        context.moveTo(
          (calibrationPoints[0].x + 0.5) * scaleX,
          (calibrationPoints[0].y + 0.5) * scaleY,
        );
        context.lineTo(
          (calibrationPoints[1].x + 0.5) * scaleX,
          (calibrationPoints[1].y + 0.5) * scaleY,
        );
        context.stroke();
      }
      context.setLineDash([]);
      for (const point of calibrationPoints) {
        context.beginPath();
        context.arc(
          (point.x + 0.5) * scaleX,
          (point.y + 0.5) * scaleY,
          6,
          0,
          Math.PI * 2,
        );
        context.fill();
      }
      context.restore();
    }
  }, [calibrationPoints, workSize.height, workSize.width]);

  useEffect(() => {
    const frame = window.requestAnimationFrame(renderCanvas);
    return () => window.cancelAnimationFrame(frame);
  }, [renderCanvas, revision]);

  const pushHistory = useCallback((patch: HistoryPatch) => {
    if (patch.indices.length === 0) return;
    historyRef.current.push(patch);
    if (historyRef.current.length > MAX_UNDO_STEPS) {
      historyRef.current.shift();
    }
    setUndoCount(historyRef.current.length);
  }, []);

  const pointFromEvent = (event: ReactPointerEvent<HTMLCanvasElement>): Point => {
    const rect = event.currentTarget.getBoundingClientRect();
    return {
      x: clamp(
        Math.floor(((event.clientX - rect.left) / rect.width) * workSize.width),
        0,
        workSize.width - 1,
      ),
      y: clamp(
        Math.floor(((event.clientY - rect.top) / rect.height) * workSize.height),
        0,
        workSize.height - 1,
      ),
    };
  };

  const paintAt = useCallback(
    (point: Point, value: 0 | 255) => {
      const pixels = pixelsRef.current;
      const previous = strokePreviousRef.current;
      if (!pixels || !previous) return;

      const radius = Math.max(0.5, brushSize / 2);
      const xStart = Math.max(0, Math.floor(point.x - radius));
      const xEnd = Math.min(workSize.width - 1, Math.ceil(point.x + radius));
      const yStart = Math.max(0, Math.floor(point.y - radius));
      const yEnd = Math.min(workSize.height - 1, Math.ceil(point.y + radius));
      const radiusSquared = radius * radius;

      for (let y = yStart; y <= yEnd; y += 1) {
        for (let x = xStart; x <= xEnd; x += 1) {
          const deltaX = x - point.x;
          const deltaY = y - point.y;
          if (deltaX * deltaX + deltaY * deltaY > radiusSquared) continue;
          const index = y * workSize.width + x;
          if (pixels[index] !== value && !previous.has(index)) {
            previous.set(index, pixels[index]);
          }
        }
      }

      paintCircle(
        pixels,
        workSize.width,
        workSize.height,
        point.x,
        point.y,
        radius,
        value,
      );
    },
    [brushSize, workSize.height, workSize.width],
  );

  const paintSegment = useCallback(
    (from: Point, to: Point, value: 0 | 255) => {
      const distance = Math.hypot(to.x - from.x, to.y - from.y);
      const spacing = Math.max(1, brushSize * 0.3);
      const steps = Math.max(1, Math.ceil(distance / spacing));
      for (let step = 1; step <= steps; step += 1) {
        const progress = step / steps;
        paintAt(
          {
            x: Math.round(from.x + (to.x - from.x) * progress),
            y: Math.round(from.y + (to.y - from.y) * progress),
          },
          value,
        );
      }
    },
    [brushSize, paintAt],
  );

  const finishStroke = useCallback(() => {
    const previous = strokePreviousRef.current;
    if (previous && previous.size > 0) {
      const indices = new Uint32Array(previous.size);
      const values = new Uint8Array(previous.size);
      let target = 0;
      for (const [index, value] of previous) {
        indices[target] = index;
        values[target] = value;
        target += 1;
      }
      pushHistory({ indices, previous: values });
      reachableRef.current = null;
      setReachableStats(null);
      setStatus(
        tool === "erase"
          ? `Erased ${previous.size.toLocaleString()} source pixels.`
          : `Drew ${previous.size.toLocaleString()} wall pixels.`,
      );
      publishResult();
    }
    strokePreviousRef.current = null;
    lastPaintPointRef.current = null;
    activePointerRef.current = null;
    setRevision((current) => current + 1);
  }, [publishResult, pushHistory, tool]);

  const handlePointerDown = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    if (!pixelsRef.current) return;
    event.preventDefault();
    const point = pointFromEvent(event);

    if (tool === "reachability") {
      const result = floodFillReachable(
        pixelsRef.current,
        workSize.width,
        workSize.height,
        point.x,
        point.y,
      );
      reachableRef.current = result.mask;
      const totalFree = countValue(pixelsRef.current, 255);
      setReachableStats({ count: result.count, totalFree, start: point });
      setStatus(
        result.count > 0
          ? `Highlighted ${result.count.toLocaleString()} reachable free pixels.`
          : "That point is a wall. Select a white pixel to test connectivity.",
      );
      setRevision((current) => current + 1);
      return;
    }

    if (tool === "calibration") {
      setCalibrationPoints((current) =>
        current.length >= 2 ? [point] : [...current, point],
      );
      setStatus(
        calibrationPoints.length === 1
          ? "Two calibration points selected. Enter their real distance."
          : "Select the second endpoint of a known distance.",
      );
      return;
    }

    event.currentTarget.setPointerCapture(event.pointerId);
    activePointerRef.current = event.pointerId;
    lastPaintPointRef.current = point;
    strokePreviousRef.current = new Map();
    paintAt(point, tool === "erase" ? 255 : 0);
    setRevision((current) => current + 1);
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    if (activePointerRef.current !== event.pointerId) return;
    event.preventDefault();
    const point = pointFromEvent(event);
    const previousPoint = lastPaintPointRef.current ?? point;
    paintSegment(previousPoint, point, tool === "erase" ? 255 : 0);
    lastPaintPointRef.current = point;
    setRevision((current) => current + 1);
  };

  const handlePointerEnd = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    if (activePointerRef.current !== event.pointerId) return;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    finishStroke();
  };

  const applyCrop = () => {
    const parsed: CropBounds = {
      left: Number(cropInputs.left),
      top: Number(cropInputs.top),
      right: Number(cropInputs.right),
      bottom: Number(cropInputs.bottom),
    };
    if (!Object.values(parsed).every(Number.isInteger)) {
      setStatus("Crop bounds must be whole pixel coordinates.");
      return;
    }
    replaceWorkspace(parsed, "Crop applied. Manual edits and overlays were reset.");
  };

  const scanForCleanup = () => {
    const grayscale = grayscaleRef.current;
    if (!grayscale) return;
    if (
      !Number.isInteger(lightCutoff) ||
      lightCutoff < 0 ||
      lightCutoff >= whiteCutoff ||
      !Number.isInteger(minimumLineLength) ||
      minimumLineLength < 2 ||
      !Number.isInteger(maximumLineThickness) ||
      maximumLineThickness < 1 ||
      !Number.isInteger(maximumSmallArea) ||
      maximumSmallArea < 0
    ) {
      setStatus(
        "Scan values must be whole numbers; light cutoff must be below the white cutoff.",
      );
      return;
    }

    setIsScanning(true);
    setStatus("Scanning light marks, thin lines, and small components…");
    window.requestAnimationFrame(() => {
      try {
        const mask = buildCleanupSuggestion(
          grayscale,
          workSize.width,
          workSize.height,
          {
            whiteCutoff,
            lightCutoff,
            minLineLength: minimumLineLength,
            maxLineThickness: maximumLineThickness,
            maxSmallComponentArea: maximumSmallArea,
          },
        );
        const count = countValue(mask, 1);
        suggestionRef.current = mask;
        suggestionPreviewRef.current = downsampleMask(
          mask,
          workSize.width,
          workSize.height,
        );
        setSuggestionCount(count);
        setStatus(
          count > 0
            ? `${count.toLocaleString()} pixels are suggested in red. Review before applying.`
            : "No removable marks were found with these conservative settings.",
        );
        setRevision((current) => current + 1);
      } catch (error) {
        setStatus(error instanceof Error ? error.message : "Cleanup scan failed.");
      } finally {
        setIsScanning(false);
      }
    });
  };

  const applySuggestions = () => {
    const pixels = pixelsRef.current;
    const mask = suggestionRef.current;
    if (!pixels || !mask || suggestionCount === 0) return;

    let changedCount = 0;
    for (let index = 0; index < pixels.length; index += 1) {
      if (mask[index] && pixels[index] !== 255) changedCount += 1;
    }
    const indices = new Uint32Array(changedCount);
    const previous = new Uint8Array(changedCount);
    let target = 0;
    for (let index = 0; index < pixels.length; index += 1) {
      if (mask[index] && pixels[index] !== 255) {
        indices[target] = index;
        previous[target] = pixels[index];
        target += 1;
      }
    }

    pixelsRef.current = applyRemovalMask(pixels, mask);
    pushHistory({ indices, previous });
    suggestionRef.current = null;
    suggestionPreviewRef.current = null;
    reachableRef.current = null;
    setSuggestionCount(0);
    setReachableStats(null);
    setStatus(`Applied cleanup to ${changedCount.toLocaleString()} wall pixels.`);
    setRevision((current) => current + 1);
    publishResult();
  };

  const clearSuggestions = () => {
    suggestionRef.current = null;
    suggestionPreviewRef.current = null;
    setSuggestionCount(0);
    setStatus("Cleanup suggestions cleared without changing the map.");
    setRevision((current) => current + 1);
  };

  const undo = () => {
    const pixels = pixelsRef.current;
    const patch = historyRef.current.pop();
    if (!pixels || !patch) return;
    for (let index = 0; index < patch.indices.length; index += 1) {
      pixels[patch.indices[index]] = patch.previous[index];
    }
    reachableRef.current = null;
    setReachableStats(null);
    setUndoCount(historyRef.current.length);
    setStatus("Last cleanup edit undone.");
    setRevision((current) => current + 1);
    publishResult();
  };

  const resetEdits = () => {
    const baseline = baselineRef.current;
    if (!baseline) return;
    pixelsRef.current = baseline.slice();
    historyRef.current = [];
    setUndoCount(0);
    clearTransientOverlays();
    setStatus("All edits in the current crop were reset.");
    setRevision((current) => current + 1);
    publishResult();
  };

  const applyCalibration = () => {
    const distance = Number(calibrationDistance);
    if (calibrationPoints.length !== 2) {
      setStatus("Select two calibration endpoints on the map first.");
      return;
    }
    if (!Number.isFinite(distance) || distance <= 0) {
      setStatus("Known distance must be a number greater than zero.");
      return;
    }
    try {
      const [first, second] = calibrationPoints;
      const resolution = resolutionFromCalibration(
        first.x,
        first.y,
        second.x,
        second.y,
        distance,
      );
      onResolutionChange(resolution);
      setStatus(`Resolution calibrated to ${resolution.toPrecision(8)} m/pixel.`);
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Calibration failed.");
    }
  };

  const calibrationPixelDistance =
    calibrationPoints.length === 2
      ? Math.hypot(
          calibrationPoints[1].x - calibrationPoints[0].x,
          calibrationPoints[1].y - calibrationPoints[0].y,
        )
      : null;

  return (
    <section className="cleanup-editor" aria-labelledby="cleanup-title">
      <div className="cleanup-heading">
        <div>
          <span className="cleanup-step">02 · CLEAN &amp; CALIBRATE</span>
          <h2 id="cleanup-title">Clean the navigation map</h2>
        </div>
        <p>
          Suggestions never change the map until you apply them. Red marks are
          candidates—not confirmed annotations.
        </p>
      </div>

      <fieldset className="cleanup-section cleanup-crop-controls">
        <legend>1. Crop the sheet</legend>
        <p className="cleanup-help">
          Coordinates use the original image. Right and bottom are exclusive.
          Keep only the building area when possible.
        </p>
        <div className="cleanup-field-grid">
          {(["left", "top", "right", "bottom"] as const).map((edge) => (
            <label className="cleanup-field" key={edge}>
              <span>{edge[0].toUpperCase() + edge.slice(1)} (px)</span>
              <input
                type="number"
                min={0}
                max={edge === "left" || edge === "right" ? width : height}
                step={1}
                value={cropInputs[edge]}
                onChange={(event) =>
                  setCropInputs((current) => ({
                    ...current,
                    [edge]: event.target.value,
                  }))
                }
              />
            </label>
          ))}
        </div>
        <div className="cleanup-actions">
          <button type="button" onClick={applyCrop} className="cleanup-primary">
            Apply crop
          </button>
          <button
            type="button"
            onClick={() =>
              replaceWorkspace(
                fullCrop(width, height),
                "Full image restored. Manual edits and overlays were reset.",
              )
            }
            className="cleanup-secondary"
          >
            Reset crop
          </button>
          <span className="cleanup-dimensions">
            Working area: {workSize.width.toLocaleString()} ×{" "}
            {workSize.height.toLocaleString()} px
          </span>
        </div>
      </fieldset>

      <fieldset className="cleanup-section cleanup-scan-controls">
        <legend>2. Review automatic suggestions</legend>
        <p className="cleanup-help">
          This conservative scan targets light annotations, thin horizontal or
          vertical lines, and small isolated components. It cannot understand
          architectural meaning.
        </p>
        <div className="cleanup-field-grid">
          <label className="cleanup-field">
            <span>Light cutoff</span>
            <input
              type="number"
              min={0}
              max={Math.max(0, whiteCutoff - 1)}
              step={1}
              value={lightCutoff}
              onChange={(event) => setLightCutoff(Number(event.target.value))}
            />
          </label>
          <label className="cleanup-field">
            <span>Minimum line length (px)</span>
            <input
              type="number"
              min={2}
              step={1}
              value={minimumLineLength}
              onChange={(event) =>
                setMinimumLineLength(Number(event.target.value))
              }
            />
          </label>
          <label className="cleanup-field">
            <span>Maximum line thickness (px)</span>
            <input
              type="number"
              min={1}
              step={1}
              value={maximumLineThickness}
              onChange={(event) =>
                setMaximumLineThickness(Number(event.target.value))
              }
            />
          </label>
          <label className="cleanup-field">
            <span>Maximum small area (px²)</span>
            <input
              type="number"
              min={0}
              step={1}
              value={maximumSmallArea}
              onChange={(event) => setMaximumSmallArea(Number(event.target.value))}
            />
          </label>
        </div>
        <div className="cleanup-actions">
          <button
            type="button"
            onClick={scanForCleanup}
            disabled={isScanning}
            className="cleanup-primary"
          >
            {isScanning ? "Scanning…" : "Scan and preview"}
          </button>
          <button
            type="button"
            onClick={applySuggestions}
            disabled={suggestionCount === 0 || isScanning}
            className="cleanup-danger"
          >
            Apply red removals
          </button>
          <button
            type="button"
            onClick={clearSuggestions}
            disabled={suggestionCount === 0}
            className="cleanup-secondary"
          >
            Clear preview
          </button>
          {suggestionCount > 0 && (
            <span className="cleanup-suggestion-count">
              {suggestionCount.toLocaleString()} suggested pixels
            </span>
          )}
        </div>
      </fieldset>

      <div className="cleanup-section cleanup-manual-section">
        <div className="cleanup-tool-heading">
          <div>
            <h3>3. Correct and validate manually</h3>
            <p className="cleanup-help" id="cleanup-canvas-help">
              White erases obstacles; black restores walls. Connectivity shows
              the white area reachable from one selected point; it is a topology
              check and does not include robot footprint or costmap inflation.
            </p>
          </div>
          <div className="cleanup-zoom-control">
            <label htmlFor="cleanup-zoom">Zoom</label>
            <input
              id="cleanup-zoom"
              type="range"
              min={50}
              max={400}
              step={25}
              value={zoom}
              onChange={(event) => setZoom(Number(event.target.value))}
            />
            <output htmlFor="cleanup-zoom">{zoom}%</output>
          </div>
        </div>

        <div className="cleanup-toolbar" role="toolbar" aria-label="Map editing tools">
          <button
            type="button"
            aria-pressed={tool === "erase"}
            className={tool === "erase" ? "cleanup-tool-active" : ""}
            onClick={() => setTool("erase")}
          >
            White eraser
          </button>
          <button
            type="button"
            aria-pressed={tool === "wall"}
            className={tool === "wall" ? "cleanup-tool-active" : ""}
            onClick={() => setTool("wall")}
          >
            Black wall
          </button>
          <button
            type="button"
            aria-pressed={tool === "reachability"}
            className={tool === "reachability" ? "cleanup-tool-active" : ""}
            onClick={() => setTool("reachability")}
          >
            Reachability start
          </button>
          <button
            type="button"
            aria-pressed={tool === "calibration"}
            className={tool === "calibration" ? "cleanup-tool-active" : ""}
            onClick={() => setTool("calibration")}
          >
            Scale endpoints
          </button>
          <label className="cleanup-brush-field">
            Brush size
            <input
              type="number"
              min={1}
              max={500}
              step={1}
              value={brushSize}
              disabled={tool !== "erase" && tool !== "wall"}
              onChange={(event) =>
                setBrushSize(clamp(Number(event.target.value) || 1, 1, 500))
              }
            />
            px
          </label>
          <button
            type="button"
            onClick={undo}
            disabled={undoCount === 0}
            className="cleanup-secondary"
          >
            Undo
          </button>
          <button
            type="button"
            onClick={resetEdits}
            className="cleanup-secondary"
          >
            Reset edits
          </button>
        </div>

        <div className="cleanup-canvas-scroll">
          <canvas
            ref={canvasRef}
            className={`cleanup-canvas cleanup-canvas-tool-${tool}`}
            style={{ width: `${zoom}%`, height: "auto", touchAction: "none" }}
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerEnd}
            onPointerCancel={handlePointerEnd}
            onContextMenu={(event) => event.preventDefault()}
            role="img"
            aria-label="Editable binary navigation map"
            aria-describedby="cleanup-canvas-help"
          />
        </div>
        <p className="cleanup-render-note">
          Large-image preview is downsampled for speed; painting and export use
          the full {workSize.width.toLocaleString()} ×{" "}
          {workSize.height.toLocaleString()} source pixels.
        </p>

        {reachableStats && (
          <div className="cleanup-reachability-result" aria-live="polite">
            <strong>Reachable free space</strong>
            <span>
              {reachableStats.count.toLocaleString()} of{" "}
              {reachableStats.totalFree.toLocaleString()} free pixels (
              {reachableStats.totalFree > 0
                ? ((reachableStats.count / reachableStats.totalFree) * 100).toFixed(1)
                : "0.0"}
              %), starting at {reachableStats.start.x}, {reachableStats.start.y}.
            </span>
            <button
              type="button"
              className="cleanup-secondary"
              onClick={() => {
                reachableRef.current = null;
                setReachableStats(null);
                setRevision((current) => current + 1);
              }}
            >
              Clear highlight
            </button>
          </div>
        )}

        <div className="cleanup-calibration-controls">
          <div>
            <strong>Scale calibration</strong>
            <span>
              Current: {Number.isFinite(currentResolution)
                ? currentResolution.toPrecision(6)
                : "—"}{" "}
              m/pixel
              {calibrationPixelDistance !== null &&
                ` · Selected: ${calibrationPixelDistance.toFixed(1)} px`}
            </span>
          </div>
          <label className="cleanup-field">
            <span>Known distance (m)</span>
            <input
              type="number"
              min="0.000001"
              step="any"
              value={calibrationDistance}
              onChange={(event) => setCalibrationDistance(event.target.value)}
            />
          </label>
          <button
            type="button"
            className="cleanup-primary"
            onClick={applyCalibration}
            disabled={calibrationPoints.length !== 2}
          >
            Apply resolution
          </button>
          <button
            type="button"
            className="cleanup-secondary"
            onClick={() => setCalibrationPoints([])}
            disabled={calibrationPoints.length === 0}
          >
            Clear points
          </button>
        </div>
      </div>

      <p className="cleanup-status" role="status" aria-live="polite">
        {status}
      </p>
      <aside className="cleanup-warning">
        Automatic cleanup can remove real walls or doors. Inspect every red
        suggestion and validate connectivity in RViz against the real building
        before navigation.
      </aside>
    </section>
  );
}
