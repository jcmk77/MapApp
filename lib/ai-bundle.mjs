/**
 * Browser-safe validation for a MapForge pipeline review bundle.
 *
 * This module deliberately does not parse ZIP or PNG data. An archive adapter
 * is responsible for listing files and decoding `candidate.png`; these helpers
 * enforce the versioned contract before MapApp accepts the decoded artifacts.
 */

export const AI_BUNDLE_SCHEMA_VERSION = 1;
export const AI_BUNDLE_MAX_DIMENSION = 6_500;
export const AI_BUNDLE_MAX_PIXELS = 25_000_000;
export const AI_BUNDLE_PDF_RESOLUTION = 0.05;
export const AI_BUNDLE_MAX_WARNINGS = 100;
export const AI_BUNDLE_MAX_WARNING_CHARACTERS = 20_000;
export const AI_BUNDLE_SUPPORTED_SOURCE_KINDS = Object.freeze([
  "pdf",
  "png",
  "jpeg",
]);
export const AI_BUNDLE_SUPPORTED_PDF_SCALES = Object.freeze([250, 400]);

export const AI_BUNDLE_CANONICAL_PATHS = Object.freeze({
  manifest: "manifest.json",
  source: "source.png",
  candidate: "candidate.png",
  overlay: "overlay.png",
  masks: Object.freeze({
    wall: "masks/wall.png",
    door: "masks/door.png",
    free: "masks/free.png",
    obstacle: "masks/obstacle.png",
    uncertain: "masks/uncertain.png",
  }),
});

export const AI_BUNDLE_REQUIRED_PATHS = Object.freeze([
  AI_BUNDLE_CANONICAL_PATHS.manifest,
  AI_BUNDLE_CANONICAL_PATHS.source,
  AI_BUNDLE_CANONICAL_PATHS.candidate,
  AI_BUNDLE_CANONICAL_PATHS.overlay,
  AI_BUNDLE_CANONICAL_PATHS.masks.wall,
  AI_BUNDLE_CANONICAL_PATHS.masks.door,
  AI_BUNDLE_CANONICAL_PATHS.masks.free,
  AI_BUNDLE_CANONICAL_PATHS.masks.obstacle,
  AI_BUNDLE_CANONICAL_PATHS.masks.uncertain,
]);

const FILE_ROLES = Object.freeze([
  ["files.source", AI_BUNDLE_CANONICAL_PATHS.source],
  ["files.candidate", AI_BUNDLE_CANONICAL_PATHS.candidate],
  ["files.overlay", AI_BUNDLE_CANONICAL_PATHS.overlay],
  ["files.masks.wall", AI_BUNDLE_CANONICAL_PATHS.masks.wall],
  ["files.masks.door", AI_BUNDLE_CANONICAL_PATHS.masks.door],
  ["files.masks.free", AI_BUNDLE_CANONICAL_PATHS.masks.free],
  ["files.masks.obstacle", AI_BUNDLE_CANONICAL_PATHS.masks.obstacle],
  ["files.masks.uncertain", AI_BUNDLE_CANONICAL_PATHS.masks.uncertain],
]);

const SOURCE_EXTENSIONS = Object.freeze({
  pdf: Object.freeze([".pdf"]),
  png: Object.freeze([".png"]),
  jpeg: Object.freeze([".jpg", ".jpeg"]),
});

const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const UNSAFE_SOURCE_NAME_PATTERN = /[/\\<>:"|?*\u202a-\u202e\u2066-\u2069]/u;
const WINDOWS_RESERVED_NAME_PATTERN =
  /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu;

function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function requireObject(value, field) {
  if (!isPlainObject(value)) {
    throw new TypeError(`${field} must be an object.`);
  }
  return value;
}

function requireNonEmptyString(value, field, maximumLength = 256) {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > maximumLength ||
    value.trim() !== value
  ) {
    throw new TypeError(
      `${field} must be a non-empty, trimmed string no longer than ${maximumLength} characters.`,
    );
  }
  return value;
}

/** Return whether a value is a canonical, lower-case SHA-256 hex digest. */
export function isSha256Hex(value) {
  return typeof value === "string" && SHA256_PATTERN.test(value);
}

/**
 * Return whether a source filename is safe to display and retain as metadata.
 * Source names are basenames, never filesystem or archive paths.
 */
export function isSafeSourceName(value) {
  const hasControlCharacter =
    typeof value === "string" &&
    [...value].some((character) => {
      const codePoint = character.codePointAt(0);
      return codePoint !== undefined && (codePoint <= 0x1f || codePoint === 0x7f);
    });
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 255 &&
    value.trim() === value &&
    value !== "." &&
    value !== ".." &&
    !value.endsWith(".") &&
    !hasControlCharacter &&
    !UNSAFE_SOURCE_NAME_PATTERN.test(value) &&
    !WINDOWS_RESERVED_NAME_PATTERN.test(value)
  );
}

function requireSha256(value, field) {
  if (!isSha256Hex(value)) {
    throw new TypeError(
      `${field} must be a lower-case 64-character SHA-256 hex digest.`,
    );
  }
}

function requirePositiveSafeInteger(value, field) {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(`${field} must be a positive safe integer.`);
  }
  return value;
}

/**
 * Validate raster dimensions against MapApp's strict browser limits.
 *
 * @returns {{width: number, height: number, pixelCount: number}}
 */
export function validateAiBundleDimensions(width, height) {
  requirePositiveSafeInteger(width, "Raster width");
  requirePositiveSafeInteger(height, "Raster height");

  if (width > AI_BUNDLE_MAX_DIMENSION || height > AI_BUNDLE_MAX_DIMENSION) {
    throw new RangeError(
      `Raster dimensions must not exceed ${AI_BUNDLE_MAX_DIMENSION.toLocaleString("en-US")} pixels per side.`,
    );
  }

  const pixelCount = width * height;
  if (!Number.isSafeInteger(pixelCount) || pixelCount > AI_BUNDLE_MAX_PIXELS) {
    throw new RangeError(
      `Raster dimensions must not exceed ${AI_BUNDLE_MAX_PIXELS.toLocaleString("en-US")} total pixels.`,
    );
  }

  return { width, height, pixelCount };
}

function validateSource(source) {
  requireObject(source, "source");

  if (!AI_BUNDLE_SUPPORTED_SOURCE_KINDS.includes(source.kind)) {
    throw new RangeError(
      `source.kind must be one of: ${AI_BUNDLE_SUPPORTED_SOURCE_KINDS.join(", ")}.`,
    );
  }
  if (!isSafeSourceName(source.name)) {
    throw new TypeError(
      "source.name must be a safe filename without paths, control characters, or reserved characters.",
    );
  }

  const lowerName = source.name.toLowerCase();
  if (!SOURCE_EXTENSIONS[source.kind].some((suffix) => lowerName.endsWith(suffix))) {
    throw new RangeError(
      `source.name must use an extension supported by source.kind ${source.kind}.`,
    );
  }
  requireSha256(source.sha256, "source.sha256");

  if (source.kind === "pdf") {
    const pdf = requireObject(source.pdf, "source.pdf");
    requirePositiveSafeInteger(pdf.page, "source.pdf.page");
    if (!AI_BUNDLE_SUPPORTED_PDF_SCALES.includes(pdf.scale_denominator)) {
      throw new RangeError(
        `source.pdf.scale_denominator must be one of: ${AI_BUNDLE_SUPPORTED_PDF_SCALES.join(", ")}.`,
      );
    }
  } else if (Object.prototype.hasOwnProperty.call(source, "pdf")) {
    throw new TypeError("source.pdf is allowed only when source.kind is pdf.");
  }
}

function validateRaster(raster) {
  requireObject(raster, "raster");
  validateAiBundleDimensions(raster.width, raster.height);
  if (!Number.isFinite(raster.resolution) || raster.resolution <= 0) {
    throw new RangeError("raster.resolution must be a positive finite number.");
  }
}

function validateOrigin(origin) {
  if (
    !Array.isArray(origin) ||
    origin.length !== 3 ||
    !origin.every((value) => Number.isFinite(value))
  ) {
    throw new TypeError("origin must be [x, y, yaw] with three finite numbers.");
  }
}

function validateModel(model) {
  requireObject(model, "model");
  requireNonEmptyString(model.name, "model.name", 128);
  requireNonEmptyString(model.version, "model.version", 128);
}

function validateProcessing(processing) {
  requireObject(processing, "processing");
  const thresholds = requireObject(
    processing.thresholds,
    "processing.thresholds",
  );
  for (const [name, value] of Object.entries(thresholds)) {
    requireNonEmptyString(name, "processing.thresholds key", 128);
    if (!Number.isFinite(value)) {
      throw new TypeError(
        `processing.thresholds.${name} must be a finite number.`,
      );
    }
  }
}

function validateWarnings(warnings) {
  if (!Array.isArray(warnings)) {
    throw new TypeError("warnings must be an array of strings.");
  }
  if (warnings.length > AI_BUNDLE_MAX_WARNINGS) {
    throw new RangeError(
      `warnings must contain no more than ${AI_BUNDLE_MAX_WARNINGS} entries.`,
    );
  }
  let totalCharacters = 0;
  for (let index = 0; index < warnings.length; index += 1) {
    requireNonEmptyString(warnings[index], `warnings[${index}]`, 1_000);
    totalCharacters += warnings[index].length;
    if (totalCharacters > AI_BUNDLE_MAX_WARNING_CHARACTERS) {
      throw new RangeError(
        `warnings must contain no more than ${AI_BUNDLE_MAX_WARNING_CHARACTERS.toLocaleString("en-US")} total characters.`,
      );
    }
  }
}

function getNestedFileEntry(files, field) {
  const keys = field.split(".").slice(1);
  let value = files;
  for (const key of keys) {
    if (!isPlainObject(value)) return undefined;
    value = value[key];
  }
  return value;
}

function validateFileEntry(entry, field, canonicalPath) {
  requireObject(entry, field);
  if (entry.path !== canonicalPath) {
    throw new RangeError(`${field}.path must be exactly ${canonicalPath}.`);
  }
  requireSha256(entry.sha256, `${field}.sha256`);
  requirePositiveSafeInteger(entry.size_bytes, `${field}.size_bytes`);
}

function validateFiles(files) {
  requireObject(files, "files");
  requireObject(files.masks, "files.masks");

  for (const [field, canonicalPath] of FILE_ROLES) {
    validateFileEntry(
      getNestedFileEntry(files, field),
      field,
      canonicalPath,
    );
  }
}

/**
 * Validate and return a schema-v1 manifest. The original object is not
 * modified. Validation throws TypeError or RangeError with a user-facing field
 * name when the contract is invalid.
 */
export function validateAiBundleManifest(manifest) {
  requireObject(manifest, "manifest");
  if (manifest.schema_version !== AI_BUNDLE_SCHEMA_VERSION) {
    throw new RangeError(
      `schema_version must be ${AI_BUNDLE_SCHEMA_VERSION}.`,
    );
  }

  validateSource(manifest.source);
  validateRaster(manifest.raster);
  if (
    manifest.source.kind === "pdf" &&
    manifest.raster.resolution !== AI_BUNDLE_PDF_RESOLUTION
  ) {
    throw new RangeError(
      `PDF bundles must use a raster.resolution of ${AI_BUNDLE_PDF_RESOLUTION} metres per pixel.`,
    );
  }
  validateOrigin(manifest.origin);
  validateModel(manifest.model);
  validateProcessing(manifest.processing);
  validateWarnings(manifest.warnings);
  validateFiles(manifest.files);
  return manifest;
}

/** Return false instead of throwing when a manifest is invalid. */
export function isValidAiBundleManifest(manifest) {
  try {
    validateAiBundleManifest(manifest);
    return true;
  } catch {
    return false;
  }
}

function isSafeArchivePath(path) {
  return (
    typeof path === "string" &&
    path.length > 0 &&
    path.length <= 512 &&
    !path.startsWith("/") &&
    !path.includes("\\") &&
    !path.includes("\0") &&
    path.split("/").every((part) => part !== "" && part !== "." && part !== "..")
  );
}

/**
 * Validate the complete list of non-directory archive entries.
 * Unknown, duplicate, missing, unsafe, or differently-cased paths are rejected.
 */
export function validateAiBundleFileNames(fileNames) {
  if (!Array.isArray(fileNames)) {
    throw new TypeError("Bundle file names must be an array.");
  }

  const seen = new Set();
  for (const path of fileNames) {
    if (!isSafeArchivePath(path)) {
      throw new TypeError(`Bundle contains an unsafe file path: ${String(path)}.`);
    }
    if (seen.has(path)) {
      throw new RangeError(`Bundle contains a duplicate file path: ${path}.`);
    }
    seen.add(path);
  }

  for (const path of AI_BUNDLE_REQUIRED_PATHS) {
    if (!seen.has(path)) {
      throw new RangeError(`Bundle is missing required file: ${path}.`);
    }
  }
  if (seen.size !== AI_BUNDLE_REQUIRED_PATHS.length) {
    const unexpected = [...seen].find(
      (path) => !AI_BUNDLE_REQUIRED_PATHS.includes(path),
    );
    throw new RangeError(`Bundle contains an unexpected file: ${unexpected}.`);
  }

  return fileNames;
}

/** Ensure a decoded raster artifact has the dimensions declared in manifest. */
export function validateAiBundleArtifactDimensions(
  width,
  height,
  manifestOrRaster,
  artifactName = "Raster artifact",
) {
  validateAiBundleDimensions(width, height);
  const raster = manifestOrRaster?.raster ?? manifestOrRaster;
  requireObject(raster, "Expected raster metadata");
  validateAiBundleDimensions(raster.width, raster.height);

  if (width !== raster.width || height !== raster.height) {
    throw new RangeError(
      `${artifactName} dimensions (${width} × ${height}) must match manifest raster dimensions (${raster.width} × ${raster.height}).`,
    );
  }
  return true;
}

/**
 * Validate decoded candidate pixels. Candidate data is one byte per pixel in
 * top-to-bottom row-major order: 0 = occupied and 255 = free.
 */
export function validateCandidateBinaryPixels(
  candidatePixels,
  width,
  height,
  manifestOrRaster,
) {
  const { pixelCount } = validateAiBundleDimensions(width, height);
  if (manifestOrRaster !== undefined) {
    validateAiBundleArtifactDimensions(
      width,
      height,
      manifestOrRaster,
      "candidate.png",
    );
  }
  if (!(candidatePixels instanceof Uint8Array)) {
    throw new TypeError("Candidate pixels must be a Uint8Array.");
  }
  if (candidatePixels.length !== pixelCount) {
    throw new RangeError(
      `Candidate pixel length (${candidatePixels.length}) must equal width × height (${pixelCount}).`,
    );
  }

  for (let index = 0; index < candidatePixels.length; index += 1) {
    const value = candidatePixels[index];
    if (value !== 0 && value !== 255) {
      throw new RangeError(
        `Candidate pixels may contain only 0 or 255; found ${value} at index ${index}.`,
      );
    }
  }
  return candidatePixels;
}

/** Validate manifest, archive names, candidate dimensions, and binary pixels. */
export function validateAiReviewBundle({
  manifest,
  fileNames,
  candidatePixels,
  candidateWidth,
  candidateHeight,
}) {
  validateAiBundleManifest(manifest);
  validateAiBundleFileNames(fileNames);
  validateCandidateBinaryPixels(
    candidatePixels,
    candidateWidth,
    candidateHeight,
    manifest,
  );
  return true;
}
