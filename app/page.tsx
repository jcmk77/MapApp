"use client";

import {
  ChangeEvent,
  DragEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import CleanupEditor from "./CleanupEditor";
import { binarizePixels } from "../lib/map-processing.mjs";

type ImageMeta = {
  width: number;
  height: number;
  size: number;
  name: string;
};

type GeneratedFiles = {
  pgmUrl: string;
  yamlUrl: string;
  pgmName: string;
  yamlName: string;
  yamlText: string;
};

type CropBounds = {
  left: number;
  top: number;
  right: number;
  bottom: number;
};

type ProcessedMap = {
  pixels: Uint8Array;
  width: number;
  height: number;
  crop: CropBounds;
};

const DEFAULTS = {
  baseName: "ros_map",
  resolution: "0.05",
  originX: "0.0",
  originY: "0.0",
  originYaw: "0.0",
  mode: "trinary",
  negate: "0",
  occupiedThreshold: "0.65",
  freeThreshold: "0.25",
  whiteCutoff: "255",
};

const ACCEPTED_TYPES = new Set(["image/png", "image/jpeg"]);
const MAX_FILE_SIZE = 25 * 1024 * 1024;

function cleanBaseName(value: string) {
  return value
    .trim()
    .replace(/\.(pgm|ya?ml)$/i, "")
    .replace(/[^a-zA-Z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 80);
}

function formatBytes(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function yamlNumber(value: number) {
  if (Object.is(value, -0)) return "0.0";
  if (Number.isInteger(value)) return value.toFixed(1);
  return String(Number(value.toPrecision(12)));
}

function downloadFile(url: string, filename: string) {
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
}

export default function Home() {
  const [settings, setSettings] = useState(DEFAULTS);
  const [previewUrl, setPreviewUrl] = useState("");
  const [occupancyPreview, setOccupancyPreview] = useState("");
  const [previewMode, setPreviewMode] = useState<"original" | "occupancy">(
    "original",
  );
  const [imageMeta, setImageMeta] = useState<ImageMeta | null>(null);
  const [editorPixels, setEditorPixels] = useState<Uint8Array | null>(null);
  const [processedMeta, setProcessedMeta] = useState<Omit<
    ProcessedMap,
    "pixels"
  > | null>(null);
  const [uploadRevision, setUploadRevision] = useState(0);
  const [generated, setGenerated] = useState<GeneratedFiles | null>(null);
  const [message, setMessage] = useState<{
    type: "error" | "success";
    text: string;
  } | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const grayscalePixelsRef = useRef<Uint8Array | null>(null);
  const processedMapRef = useRef<ProcessedMap | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const generatedRef = useRef<GeneratedFiles | null>(null);

  const releaseGeneratedFiles = useCallback(() => {
    const files = generatedRef.current;
    if (files) {
      URL.revokeObjectURL(files.pgmUrl);
      URL.revokeObjectURL(files.yamlUrl);
    }
    generatedRef.current = null;
    setGenerated(null);
  }, []);

  useEffect(() => {
    return () => {
      if (previewUrl) URL.revokeObjectURL(previewUrl);
    };
  }, [previewUrl]);

  useEffect(() => {
    return () => {
      const files = generatedRef.current;
      if (files) {
        URL.revokeObjectURL(files.pgmUrl);
        URL.revokeObjectURL(files.yamlUrl);
      }
    };
  }, []);

  useEffect(() => {
    const grayscalePixels = grayscalePixelsRef.current;
    const whiteCutoff = Number(settings.whiteCutoff);

    if (
      !imageMeta ||
      !grayscalePixels ||
      !Number.isInteger(whiteCutoff) ||
      whiteCutoff < 1 ||
      whiteCutoff > 255
    ) {
      setOccupancyPreview("");
      return;
    }

    const timer = window.setTimeout(() => {
      const occupancyPixels = binarizePixels(grayscalePixels, whiteCutoff);
      const canvas = document.createElement("canvas");
      canvas.width = imageMeta.width;
      canvas.height = imageMeta.height;
      const context = canvas.getContext("2d");

      if (!context) return;

      const imageData = context.createImageData(canvas.width, canvas.height);
      for (let source = 0, target = 0; target < occupancyPixels.length; source += 4, target += 1) {
        const occupancy = occupancyPixels[target];
        imageData.data[source] = occupancy;
        imageData.data[source + 1] = occupancy;
        imageData.data[source + 2] = occupancy;
        imageData.data[source + 3] = 255;
      }

      context.putImageData(imageData, 0, 0);
      setOccupancyPreview(canvas.toDataURL("image/png"));
    }, 150);

    return () => window.clearTimeout(timer);
  }, [imageMeta, settings.whiteCutoff]);

  const updateSetting = (key: keyof typeof DEFAULTS, value: string) => {
    setSettings((current) => ({ ...current, [key]: value }));
    if (key === "whiteCutoff") {
      processedMapRef.current = null;
      setProcessedMeta(null);
    }
    releaseGeneratedFiles();
    setMessage(null);
  };

  const handleCleanupResult = useCallback(
    (result: ProcessedMap) => {
      processedMapRef.current = result;
      setProcessedMeta({
        width: result.width,
        height: result.height,
        crop: result.crop,
      });
      releaseGeneratedFiles();
      setMessage(null);
    },
    [releaseGeneratedFiles],
  );

  const handleCalibratedResolution = useCallback(
    (resolution: number) => {
      setSettings((current) => ({
        ...current,
        resolution: String(Number(resolution.toPrecision(12))),
      }));
      releaseGeneratedFiles();
      setMessage(null);
    },
    [releaseGeneratedFiles],
  );

  const loadImage = (file: File) => {
    setMessage(null);
    releaseGeneratedFiles();
    setOccupancyPreview("");

    if (!ACCEPTED_TYPES.has(file.type)) {
      setMessage({
        type: "error",
        text: "Choose a PNG, JPG, or JPEG image.",
      });
      return;
    }

    if (file.size > MAX_FILE_SIZE) {
      setMessage({
        type: "error",
        text: "The image is larger than 25 MB. Choose a smaller file.",
      });
      return;
    }

    const objectUrl = URL.createObjectURL(file);
    const image = new Image();

    image.onload = () => {
      const canvas = document.createElement("canvas");
      canvas.width = image.naturalWidth;
      canvas.height = image.naturalHeight;
      const context = canvas.getContext("2d", { willReadFrequently: true });

      if (!context || canvas.width === 0 || canvas.height === 0) {
        URL.revokeObjectURL(objectUrl);
        setMessage({
          type: "error",
          text: "This image could not be read. Try exporting it again.",
        });
        return;
      }

      context.fillStyle = "#ffffff";
      context.fillRect(0, 0, canvas.width, canvas.height);
      context.drawImage(image, 0, 0);
      const imageData = context.getImageData(0, 0, canvas.width, canvas.height);
      const grayscalePixels = new Uint8Array(canvas.width * canvas.height);

      for (let source = 0, target = 0; source < imageData.data.length; source += 4, target += 1) {
        const alpha = imageData.data[source + 3] / 255;
        const red = imageData.data[source] * alpha + 255 * (1 - alpha);
        const green = imageData.data[source + 1] * alpha + 255 * (1 - alpha);
        const blue = imageData.data[source + 2] * alpha + 255 * (1 - alpha);
        const gray = Math.round(0.299 * red + 0.587 * green + 0.114 * blue);
        grayscalePixels[target] = gray;
      }

      grayscalePixelsRef.current = grayscalePixels;
      processedMapRef.current = null;
      setProcessedMeta(null);
      setEditorPixels(grayscalePixels);
      setUploadRevision((current) => current + 1);
      setPreviewUrl(objectUrl);
      setPreviewMode("original");
      setImageMeta({
        width: canvas.width,
        height: canvas.height,
        size: file.size,
        name: file.name,
      });

      const suggestedName = cleanBaseName(file.name.replace(/\.[^.]+$/, ""));
      if (suggestedName) {
        setSettings((current) => ({ ...current, baseName: suggestedName }));
      }
    };

    image.onerror = () => {
      URL.revokeObjectURL(objectUrl);
      setMessage({
        type: "error",
        text: "This image could not be decoded. Choose another PNG or JPEG.",
      });
    };

    image.src = objectUrl;
  };

  const handleFileInput = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (file) loadImage(file);
    event.target.value = "";
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setIsDragging(false);
    const file = event.dataTransfer.files?.[0];
    if (file) loadImage(file);
  };

  const generateFiles = () => {
    setMessage(null);

    if (!imageMeta || !grayscalePixelsRef.current) {
      setMessage({
        type: "error",
        text: "Upload a map image before generating files.",
      });
      return;
    }

    const resolution = Number(settings.resolution);
    const originX = Number(settings.originX);
    const originY = Number(settings.originY);
    const originYaw = Number(settings.originYaw);
    const occupiedThreshold = Number(settings.occupiedThreshold);
    const freeThreshold = Number(settings.freeThreshold);
    const whiteCutoff = Number(settings.whiteCutoff);
    const baseName = cleanBaseName(settings.baseName);

    if (!Number.isFinite(resolution) || resolution <= 0) {
      setMessage({
        type: "error",
        text: "Resolution must be a number greater than zero.",
      });
      return;
    }

    if (![originX, originY, originYaw].every(Number.isFinite)) {
      setMessage({
        type: "error",
        text: "Origin X, Y, and yaw must be valid numbers.",
      });
      return;
    }

    if (
      !Number.isFinite(occupiedThreshold) ||
      !Number.isFinite(freeThreshold) ||
      occupiedThreshold < 0 ||
      occupiedThreshold > 1 ||
      freeThreshold < 0 ||
      freeThreshold > 1 ||
      freeThreshold >= occupiedThreshold
    ) {
      setMessage({
        type: "error",
        text: "Thresholds must be between 0 and 1, with free lower than occupied.",
      });
      return;
    }

    if (
      !Number.isInteger(whiteCutoff) ||
      whiteCutoff < 1 ||
      whiteCutoff > 255
    ) {
      setMessage({
        type: "error",
        text: "White cutoff must be a whole number from 1 to 255.",
      });
      return;
    }

    if (!baseName) {
      setMessage({
        type: "error",
        text: "Enter a filename using letters, numbers, dashes, or underscores.",
      });
      return;
    }

    const pgmName = `${baseName}.pgm`;
    const yamlName = `${baseName}.yaml`;
    const processedMap = processedMapRef.current;
    const outputPixels =
      processedMap?.pixels ??
      binarizePixels(grayscalePixelsRef.current, whiteCutoff);
    const outputWidth = processedMap?.width ?? imageMeta.width;
    const outputHeight = processedMap?.height ?? imageMeta.height;
    const header = new TextEncoder().encode(
      `P5\n# Generated by MapForge ROS\n${outputWidth} ${outputHeight}\n255\n`,
    );
    const pgmBuffer = new ArrayBuffer(header.length + outputPixels.length);
    const pgmBytes = new Uint8Array(pgmBuffer);
    pgmBytes.set(header, 0);
    pgmBytes.set(outputPixels, header.length);
    const pgmBlob = new Blob([pgmBuffer], {
      type: "image/x-portable-graymap",
    });
    const yamlText = [
      `image: ${pgmName}`,
      `mode: ${settings.mode}`,
      `resolution: ${yamlNumber(resolution)}`,
      `origin: [${yamlNumber(originX)}, ${yamlNumber(originY)}, ${yamlNumber(originYaw)}]`,
      `negate: ${settings.negate}`,
      `occupied_thresh: ${yamlNumber(occupiedThreshold)}`,
      `free_thresh: ${yamlNumber(freeThreshold)}`,
      "",
    ].join("\n");
    const yamlBlob = new Blob([yamlText], {
      type: "application/yaml;charset=utf-8",
    });

    releaseGeneratedFiles();
    const files = {
      pgmUrl: URL.createObjectURL(pgmBlob),
      yamlUrl: URL.createObjectURL(yamlBlob),
      pgmName,
      yamlName,
      yamlText,
    };
    generatedRef.current = files;
    setGenerated(files);
    setSettings((current) => ({ ...current, baseName }));
    setMessage({
      type: "success",
      text: "Your ROS map pair is ready to download.",
    });
  };

  const resolutionNumber = Number(settings.resolution);
  const mapWidth = processedMeta?.width ?? imageMeta?.width ?? null;
  const mapHeight = processedMeta?.height ?? imageMeta?.height ?? null;
  const physicalWidth =
    mapWidth !== null && Number.isFinite(resolutionNumber) && resolutionNumber > 0
      ? mapWidth * resolutionNumber
      : null;
  const physicalHeight =
    mapHeight !== null && Number.isFinite(resolutionNumber) && resolutionNumber > 0
      ? mapHeight * resolutionNumber
      : null;

  return (
    <main className="shell">
      <header className="site-header">
        <a className="brand" href="#top" aria-label="MapForge ROS home">
          <span className="brand-mark" aria-hidden="true">
            <span />
            <span />
            <span />
            <span />
          </span>
          <span>MapForge</span>
        </a>
        <div className="header-meta">
          <span className="status-dot" />
          ROS 2 map utility
        </div>
      </header>

      <section className="hero" id="top">
        <div className="eyebrow">PGM + YAML GENERATOR</div>
        <h1>
          Turn a floor plan into a <em>ROS map pair.</em>
        </h1>
        <p>
          Upload a floor plan, crop and clean drafting artifacts, calibrate its
          scale, then export a reviewed occupancy PGM with matching ROS 2 YAML.
        </p>
        <div className="hero-notes" aria-label="Application highlights">
          <span>Runs locally in your browser</span>
          <span>No upload to a server</span>
          <span>Nav2-style defaults</span>
        </div>
      </section>

      <section className="workspace" aria-label="Map generation workspace">
        <article className="panel preview-panel">
          <div className="panel-heading">
            <div>
              <span className="step-number">01</span>
              <h2>Map image</h2>
            </div>
            <span className="panel-kicker">PNG / JPG / JPEG</span>
          </div>

          {!imageMeta ? (
            <div
              className={`drop-zone ${isDragging ? "is-dragging" : ""}`}
              onDragEnter={(event) => {
                event.preventDefault();
                setIsDragging(true);
              }}
              onDragOver={(event) => event.preventDefault()}
              onDragLeave={() => setIsDragging(false)}
              onDrop={handleDrop}
              onClick={() => fileInputRef.current?.click()}
              onKeyDown={(event) => {
                if (event.key === "Enter" || event.key === " ") {
                  event.preventDefault();
                  fileInputRef.current?.click();
                }
              }}
              role="button"
              tabIndex={0}
            >
              <input
                ref={fileInputRef}
                className="visually-hidden"
                type="file"
                accept=".png,.jpg,.jpeg,image/png,image/jpeg"
                onChange={handleFileInput}
                aria-label="Upload map image"
              />
              <div className="upload-glyph" aria-hidden="true">
                <span />
              </div>
              <h3>Drop your floor plan here</h3>
              <p>or click to choose an image, up to 25 MB</p>
              <button type="button" className="secondary-button" tabIndex={-1}>
                Choose image
              </button>
            </div>
          ) : (
            <div className="loaded-preview">
              <div className="preview-toolbar">
                <div className="segmented-control" aria-label="Preview mode">
                  <button
                    type="button"
                    className={previewMode === "original" ? "active" : ""}
                    onClick={() => setPreviewMode("original")}
                    aria-pressed={previewMode === "original"}
                  >
                    Original
                  </button>
                  <button
                    type="button"
                    className={previewMode === "occupancy" ? "active" : ""}
                    onClick={() => setPreviewMode("occupancy")}
                    aria-pressed={previewMode === "occupancy"}
                  >
                    Raw threshold
                  </button>
                </div>
                <button
                  type="button"
                  className="text-button"
                  onClick={() => fileInputRef.current?.click()}
                >
                  Replace
                </button>
                <input
                  ref={fileInputRef}
                  className="visually-hidden"
                  type="file"
                  accept=".png,.jpg,.jpeg,image/png,image/jpeg"
                  onChange={handleFileInput}
                  aria-label="Replace map image"
                />
              </div>
              <div className="image-stage">
                {/* A local object URL is safe here and preserves the source image exactly. */}
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  src={
                    previewMode === "original"
                      ? previewUrl
                      : occupancyPreview || previewUrl
                  }
                  alt={`${previewMode === "original" ? "Original" : "Binary occupancy"} preview of ${imageMeta.name}`}
                />
              </div>
              <div className="image-facts">
                <div>
                  <span>File</span>
                  <strong title={imageMeta.name}>{imageMeta.name}</strong>
                </div>
                <div>
                  <span>Pixels</span>
                  <strong>
                    {imageMeta.width} × {imageMeta.height}
                  </strong>
                </div>
                <div>
                  <span>Size</span>
                  <strong>{formatBytes(imageMeta.size)}</strong>
                </div>
              </div>
            </div>
          )}

          <div className="map-guidance">
            <span className="guidance-icon" aria-hidden="true">i</span>
            <p>
              This first preview is only the raw threshold. Use the cleanup
              editor below to review suggested removals, correct walls, test
              connectivity, and calibrate scale before export.
            </p>
          </div>
        </article>

        {imageMeta && editorPixels && (
          <CleanupEditor
            key={uploadRevision}
            grayscalePixels={editorPixels}
            width={imageMeta.width}
            height={imageMeta.height}
            whiteCutoff={Number(settings.whiteCutoff)}
            currentResolution={resolutionNumber}
            onResultChange={handleCleanupResult}
            onResolutionChange={handleCalibratedResolution}
          />
        )}

        <article className="panel settings-panel">
          <div className="panel-heading">
            <div>
              <span className="step-number">03</span>
              <h2>ROS settings</h2>
            </div>
            <button
              type="button"
              className="text-button"
              onClick={() => {
                setSettings(DEFAULTS);
                releaseGeneratedFiles();
                setMessage(null);
              }}
            >
              Reset defaults
            </button>
          </div>

          <div className="form-grid">
            <label className="field field-wide">
              <span>Base filename</span>
              <div className="input-with-suffix">
                <input
                  value={settings.baseName}
                  onChange={(event) =>
                    updateSetting("baseName", event.target.value)
                  }
                  placeholder="ros_map"
                  autoComplete="off"
                />
                <span>.pgm / .yaml</span>
              </div>
            </label>

            <label className="field field-wide">
              <span>Resolution</span>
              <div className="input-with-suffix compact-suffix">
                <input
                  type="number"
                  min="0.000001"
                  step="0.01"
                  value={settings.resolution}
                  onChange={(event) =>
                    updateSetting("resolution", event.target.value)
                  }
                  inputMode="decimal"
                />
                <span>metres / pixel</span>
              </div>
              <small>
                0.05 means each pixel represents 5 cm. Scale calibration can
                update this value automatically.
              </small>
            </label>

            <fieldset className="field-group field-wide">
              <legend>Map origin</legend>
              <div className="coordinate-grid">
                <label className="field">
                  <span>X</span>
                  <input
                    type="number"
                    step="0.1"
                    value={settings.originX}
                    onChange={(event) =>
                      updateSetting("originX", event.target.value)
                    }
                    inputMode="decimal"
                  />
                </label>
                <label className="field">
                  <span>Y</span>
                  <input
                    type="number"
                    step="0.1"
                    value={settings.originY}
                    onChange={(event) =>
                      updateSetting("originY", event.target.value)
                    }
                    inputMode="decimal"
                  />
                </label>
                <label className="field">
                  <span>Yaw</span>
                  <input
                    type="number"
                    step="0.1"
                    value={settings.originYaw}
                    onChange={(event) =>
                      updateSetting("originYaw", event.target.value)
                    }
                    inputMode="decimal"
                  />
                </label>
              </div>
              <p className="field-group-help">
                Origin is the cropped output map&apos;s lower-left corner. Cropping
                does not automatically shift these world coordinates.
              </p>
            </fieldset>

            <label className="field">
              <span>Map mode</span>
              <select
                value={settings.mode}
                onChange={(event) => updateSetting("mode", event.target.value)}
              >
                <option value="trinary">trinary</option>
                <option value="scale">scale</option>
                <option value="raw">raw</option>
              </select>
            </label>

            <label className="field">
              <span>Negate</span>
              <select
                value={settings.negate}
                onChange={(event) =>
                  updateSetting("negate", event.target.value)
                }
              >
                <option value="0">0 — black occupied</option>
                <option value="1">1 — white occupied</option>
              </select>
            </label>

            <label className="field field-wide">
              <span>White / free cutoff</span>
              <div className="input-with-suffix compact-suffix">
                <input
                  type="number"
                  min="1"
                  max="255"
                  step="1"
                  value={settings.whiteCutoff}
                  onChange={(event) =>
                    updateSetting("whiteCutoff", event.target.value)
                  }
                  inputMode="numeric"
                />
                <span>pixel value</span>
              </div>
              <small>
                255 keeps only pure white free. Lower it to ignore near-white
                JPEG compression noise.
              </small>
            </label>

            <label className="field">
              <span>Occupied threshold</span>
              <input
                type="number"
                min="0"
                max="1"
                step="0.01"
                value={settings.occupiedThreshold}
                onChange={(event) =>
                  updateSetting("occupiedThreshold", event.target.value)
                }
                inputMode="decimal"
              />
            </label>

            <label className="field">
              <span>Free threshold</span>
              <input
                type="number"
                min="0"
                max="1"
                step="0.01"
                value={settings.freeThreshold}
                onChange={(event) =>
                  updateSetting("freeThreshold", event.target.value)
                }
                inputMode="decimal"
              />
            </label>
          </div>

          {imageMeta && physicalWidth !== null && physicalHeight !== null && (
            <div className="computed-size">
              <span>Calculated map size</span>
              <strong>
                {physicalWidth.toFixed(2)} m × {physicalHeight.toFixed(2)} m
              </strong>
            </div>
          )}

          {message && (
            <div
              className={`notice ${message.type}`}
              role={message.type === "error" ? "alert" : "status"}
              aria-live="polite"
            >
              <span aria-hidden="true">{message.type === "error" ? "!" : "✓"}</span>
              {message.text}
            </div>
          )}

          <button type="button" className="primary-button" onClick={generateFiles}>
            <span>Generate map files</span>
            <span aria-hidden="true">→</span>
          </button>

          {generated && (
            <div className="output-card">
              <div className="output-header">
                <div>
                  <span className="step-number">04</span>
                  <h3>Files ready</h3>
                </div>
                <span className="ready-badge">ROS pair</span>
              </div>
              <div className="download-row">
                <div>
                  <span className="file-tag">PGM</span>
                  <p>{generated.pgmName}</p>
                </div>
                <button
                  type="button"
                  onClick={() =>
                    downloadFile(generated.pgmUrl, generated.pgmName)
                  }
                  aria-label={`Download ${generated.pgmName}`}
                >
                  Download
                </button>
              </div>
              <div className="download-row">
                <div>
                  <span className="file-tag yaml">YAML</span>
                  <p>{generated.yamlName}</p>
                </div>
                <button
                  type="button"
                  onClick={() =>
                    downloadFile(generated.yamlUrl, generated.yamlName)
                  }
                  aria-label={`Download ${generated.yamlName}`}
                >
                  Download
                </button>
              </div>
              <details>
                <summary>Preview YAML</summary>
                <pre>{generated.yamlText}</pre>
              </details>
            </div>
          )}
        </article>
      </section>

      <section className="how-it-works" aria-labelledby="how-heading">
        <div>
          <span className="eyebrow">BEFORE YOU DRIVE</span>
          <h2 id="how-heading">Review the geometry before the robot drives.</h2>
        </div>
        <div className="checkpoints">
          <article>
            <span>1</span>
            <h3>Crop</h3>
            <p>Exclude borders, title blocks, and unused drawing space.</p>
          </article>
          <article>
            <span>2</span>
            <h3>Clean</h3>
            <p>Review red suggestions and correct false obstacles manually.</p>
          </article>
          <article>
            <span>3</span>
            <h3>Calibrate</h3>
            <p>Use two known points to calculate the real metres per pixel.</p>
          </article>
          <article>
            <span>4</span>
            <h3>Verify</h3>
            <p>Check reachability, then confirm the map and inflation in RViz.</p>
          </article>
        </div>
      </section>

      <footer>
        <span>MapForge ROS</span>
        <p>Files are generated on this device and never leave your browser.</p>
      </footer>
    </main>
  );
}
