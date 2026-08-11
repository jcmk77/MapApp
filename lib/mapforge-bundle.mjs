import { Unzip, UnzipInflate, unzip } from "fflate";

import {
  AI_BUNDLE_CANONICAL_PATHS,
  AI_BUNDLE_REQUIRED_PATHS,
  validateAiBundleArtifactDimensions,
  validateAiBundleFileNames,
  validateAiBundleManifest,
  validateCandidateBinaryPixels,
} from "./ai-bundle.mjs";

export const MAPFORGE_MAX_ARCHIVE_BYTES = 256 * 1024 * 1024;
export const MAPFORGE_MAX_ENTRY_BYTES = 128 * 1024 * 1024;
export const MAPFORGE_MAX_EXPANDED_BYTES = 256 * 1024 * 1024;
export const MAPFORGE_MAX_MANIFEST_BYTES = 1024 * 1024;
export const MAPFORGE_MAX_PREVIEW_PIXELS = 2_000_000;

const REQUIRED_PATH_SET = new Set(AI_BUNDLE_REQUIRED_PATHS);
const ARTIFACT_ENTRIES = Object.freeze([
  ["source", AI_BUNDLE_CANONICAL_PATHS.source],
  ["candidate", AI_BUNDLE_CANONICAL_PATHS.candidate],
  ["overlay", AI_BUNDLE_CANONICAL_PATHS.overlay],
  ["masks.wall", AI_BUNDLE_CANONICAL_PATHS.masks.wall],
  ["masks.door", AI_BUNDLE_CANONICAL_PATHS.masks.door],
  ["masks.free", AI_BUNDLE_CANONICAL_PATHS.masks.free],
  ["masks.obstacle", AI_BUNDLE_CANONICAL_PATHS.masks.obstacle],
  ["masks.uncertain", AI_BUNDLE_CANONICAL_PATHS.masks.uncertain],
]);
const PNG_SIGNATURE = Object.freeze([137, 80, 78, 71, 13, 10, 26, 10]);

function bundleError(message) {
  return new Error(`MapForge bundle: ${message}`);
}

function manifestFileEntry(manifest, role) {
  return role.split(".").reduce((entry, key) => entry?.[key], manifest.files);
}

function decodeManifest(bytes) {
  if (bytes.length > MAPFORGE_MAX_MANIFEST_BYTES) {
    throw bundleError("manifest.json is larger than 1 MB.");
  }

  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw bundleError("manifest.json is not valid UTF-8.");
  }

  try {
    return JSON.parse(text);
  } catch {
    throw bundleError("manifest.json is not valid JSON.");
  }
}

async function sha256Hex(bytes, signal) {
  throwIfAborted(signal);
  if (!globalThis.crypto?.subtle) {
    throw bundleError("this browser cannot perform SHA-256 verification.");
  }
  const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
  throwIfAborted(signal);
  return Array.from(new Uint8Array(digest), (value) =>
    value.toString(16).padStart(2, "0"),
  ).join("");
}

function throwIfAborted(signal) {
  if (signal?.aborted) {
    throw bundleError("loading was cancelled.");
  }
}

function inspectArchiveDirectory(bytes, signal) {
  return new Promise((resolve, reject) => {
    const seen = new Set();
    const entries = new Map();
    let declaredExpandedBytes = 0;
    let settled = false;
    let terminate = () => undefined;

    const fail = (error) => {
      if (settled) return;
      settled = true;
      try {
        terminate();
      } catch {
        // Rejection below remains authoritative if the worker already stopped.
      }
      reject(
        error instanceof Error
          ? error
          : bundleError("the ZIP archive could not be expanded."),
      );
    };

    try {
      terminate = unzip(
        bytes,
        {
          filter(info) {
            if (settled) return false;
            try {
              throwIfAborted(signal);
              if (!REQUIRED_PATH_SET.has(info.name)) {
                throw bundleError(`unexpected file ${JSON.stringify(info.name)}.`);
              }
              if (seen.has(info.name)) {
                throw bundleError(`duplicate file ${JSON.stringify(info.name)}.`);
              }
              seen.add(info.name);

              if (info.compression !== 0 && info.compression !== 8) {
                throw bundleError(
                  `${info.name} uses unsupported ZIP compression method ${info.compression}.`,
                );
              }
              if (!Number.isSafeInteger(info.size) || info.size < 0) {
                throw bundleError(`${info.name} has an invalid compressed size.`);
              }
              if (
                !Number.isSafeInteger(info.originalSize) ||
                info.originalSize <= 0 ||
                info.originalSize > MAPFORGE_MAX_ENTRY_BYTES
              ) {
                throw bundleError(
                  `${info.name} has an invalid or oversized expanded size.`,
                );
              }
              if (
                info.name === AI_BUNDLE_CANONICAL_PATHS.manifest &&
                info.originalSize > MAPFORGE_MAX_MANIFEST_BYTES
              ) {
                throw bundleError("manifest.json is larger than 1 MB.");
              }

              declaredExpandedBytes += info.originalSize;
              if (declaredExpandedBytes > MAPFORGE_MAX_EXPANDED_BYTES) {
                throw bundleError(
                  "expanded contents exceed the 256 MB safety limit.",
                );
              }
              entries.set(info.name, { ...info });
              // Directory inspection must never decompress attacker-controlled data.
              return false;
            } catch (error) {
              fail(error);
              return false;
            }
          },
        },
        (error) => {
          if (settled) return;
          if (error) {
            fail(bundleError("the ZIP directory is corrupt or unsupported."));
            return;
          }
          try {
            throwIfAborted(signal);
            validateAiBundleFileNames([...entries.keys()]);
            settled = true;
            resolve(entries);
          } catch (validationError) {
            fail(validationError);
          }
        },
      );

      if (settled) terminate();
    } catch (error) {
      fail(
        error instanceof Error
          ? error
          : bundleError("the ZIP archive is corrupt or unsupported."),
      );
    }
  });
}

function concatenateChunks(chunks, length) {
  const output = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.length;
  }
  return output;
}

async function streamArchive(bytes, directory, signal) {
  const files = {};
  const localNames = new Set();
  const activeFiles = new Set();
  let actualExpandedBytes = 0;
  let completedFiles = 0;
  let failure = null;

  const fail = (error) => {
    if (failure) return;
    failure =
      error instanceof Error
        ? error
        : bundleError("the ZIP archive could not be expanded.");
    for (const file of activeFiles) {
      try {
        file.terminate();
      } catch {
        // A synchronous inflater may already have completed this file.
      }
    }
    activeFiles.clear();
  };

  const unzipper = new Unzip((file) => {
    if (failure) return;
    try {
      throwIfAborted(signal);
      const declared = directory.get(file.name);
      if (!declared || !REQUIRED_PATH_SET.has(file.name)) {
        throw bundleError(`unexpected local file ${JSON.stringify(file.name)}.`);
      }
      if (localNames.has(file.name)) {
        throw bundleError(`duplicate local file ${JSON.stringify(file.name)}.`);
      }
      if (file.compression !== declared.compression) {
        throw bundleError(`${file.name} compression metadata does not match.`);
      }
      if (file.size !== undefined && file.size !== declared.size) {
        throw bundleError(`${file.name} compressed-size metadata does not match.`);
      }
      if (
        file.originalSize !== undefined &&
        file.originalSize !== declared.originalSize
      ) {
        throw bundleError(`${file.name} expanded-size metadata does not match.`);
      }

      localNames.add(file.name);
      activeFiles.add(file);
      const chunks = [];
      let entryExpandedBytes = 0;
      const actualEntryLimit =
        file.name === AI_BUNDLE_CANONICAL_PATHS.manifest
          ? MAPFORGE_MAX_MANIFEST_BYTES
          : MAPFORGE_MAX_ENTRY_BYTES;
      file.ondata = (error, data, final) => {
        if (failure) return;
        if (error) {
          fail(bundleError(`${file.name} contains invalid compressed data.`));
          return;
        }
        try {
          throwIfAborted(signal);
          if (data?.length) {
            entryExpandedBytes += data.length;
            actualExpandedBytes += data.length;
            if (entryExpandedBytes > actualEntryLimit) {
              throw bundleError(
                `${file.name} exceeds its actual expanded-size limit.`,
              );
            }
            if (actualExpandedBytes > MAPFORGE_MAX_EXPANDED_BYTES) {
              throw bundleError(
                "actual expanded contents exceed the 256 MB safety limit.",
              );
            }
            chunks.push(data);
          }
          if (final) {
            activeFiles.delete(file);
            if (entryExpandedBytes !== declared.originalSize) {
              throw bundleError(
                `${file.name} actual expanded length (${entryExpandedBytes}) does not match its ZIP directory (${declared.originalSize}).`,
              );
            }
            files[file.name] = concatenateChunks(chunks, entryExpandedBytes);
            completedFiles += 1;
          }
        } catch (streamError) {
          fail(streamError);
        }
      };
      file.start();
    } catch (error) {
      fail(error);
    }
  });
  unzipper.register(UnzipInflate);

  const chunkSize = 4 * 1024;
  const yieldInterval = 1024 * 1024;
  let nextYield = yieldInterval;
  for (let offset = 0; offset < bytes.length && !failure; offset += chunkSize) {
    throwIfAborted(signal);
    const end = Math.min(bytes.length, offset + chunkSize);
    try {
      unzipper.push(bytes.subarray(offset, end), end === bytes.length);
    } catch {
      fail(bundleError("the ZIP archive is corrupt or unsupported."));
    }
    if (end >= nextYield && !failure) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      nextYield += yieldInterval;
    }
  }

  if (failure) throw failure;
  throwIfAborted(signal);
  validateAiBundleFileNames([...localNames]);
  if (completedFiles !== directory.size) {
    throw bundleError("not every ZIP entry reached a valid end-of-stream.");
  }
  return files;
}

/** Read a PNG's declared dimensions without allocating its decoded bitmap. */
export function readPngDimensions(bytes, artifactName = "PNG artifact") {
  if (!(bytes instanceof Uint8Array) || bytes.length < 33) {
    throw bundleError(`${artifactName} is not a valid PNG file.`);
  }
  for (let index = 0; index < PNG_SIGNATURE.length; index += 1) {
    if (bytes[index] !== PNG_SIGNATURE[index]) {
      throw bundleError(`${artifactName} is not a valid PNG file.`);
    }
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (
    view.getUint32(8) !== 13 ||
    bytes[12] !== 73 ||
    bytes[13] !== 72 ||
    bytes[14] !== 68 ||
    bytes[15] !== 82
  ) {
    throw bundleError(`${artifactName} does not begin with a valid IHDR chunk.`);
  }
  const width = view.getUint32(16);
  const height = view.getUint32(20);
  if (width === 0 || height === 0) {
    throw bundleError(`${artifactName} has invalid zero dimensions.`);
  }
  return { width, height };
}

/**
 * Expand and authenticate the nine canonical bundle entries.
 * PNG content is still decoded by the browser adapter below.
 */
export async function readMapforgeArchiveBytes(bytes, { signal } = {}) {
  if (!(bytes instanceof Uint8Array)) {
    throw new TypeError("MapForge archive bytes must be a Uint8Array.");
  }
  if (bytes.length === 0 || bytes.length > MAPFORGE_MAX_ARCHIVE_BYTES) {
    throw bundleError("the ZIP file is empty or larger than 256 MB.");
  }

  throwIfAborted(signal);
  const directory = await inspectArchiveDirectory(bytes, signal);
  const files = await streamArchive(bytes, directory, signal);
  const fileNames = Object.keys(files);
  validateAiBundleFileNames(fileNames);

  const manifest = decodeManifest(files[AI_BUNDLE_CANONICAL_PATHS.manifest]);
  validateAiBundleManifest(manifest);

  for (const [role, path] of ARTIFACT_ENTRIES) {
    const artifact = files[path];
    const declared = manifestFileEntry(manifest, role);
    if (artifact.length !== declared.size_bytes) {
      throw bundleError(
        `${path} size does not match manifest (${artifact.length} != ${declared.size_bytes}).`,
      );
    }
    const digest = await sha256Hex(artifact, signal);
    if (digest !== declared.sha256) {
      throw bundleError(`${path} failed SHA-256 verification.`);
    }
    const dimensions = readPngDimensions(artifact, path);
    validateAiBundleArtifactDimensions(
      dimensions.width,
      dimensions.height,
      manifest,
      path,
    );
  }

  return { manifest, files };
}

function ensureBrowserImageApis() {
  if (
    typeof document === "undefined" ||
    typeof createImageBitmap !== "function" ||
    typeof globalThis.URL?.createObjectURL !== "function"
  ) {
    throw bundleError("this browser cannot decode the review images.");
  }
}

async function decodePng(
  bytes,
  artifactName,
  manifest,
  mode = "dimensions",
  signal,
) {
  let bitmap;
  try {
    throwIfAborted(signal);
    bitmap = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
    throwIfAborted(signal);
    validateAiBundleArtifactDimensions(
      bitmap.width,
      bitmap.height,
      manifest,
      artifactName,
    );

    if (mode === "dimensions") return null;

    const canvas = document.createElement("canvas");
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const context = canvas.getContext("2d", { willReadFrequently: true });
    if (!context) throw bundleError("the browser canvas is unavailable.");
    if (mode !== "binary") {
      context.fillStyle = "#ffffff";
      context.fillRect(0, 0, canvas.width, canvas.height);
    }
    context.drawImage(bitmap, 0, 0);
    const rgba = context.getImageData(0, 0, canvas.width, canvas.height).data;
    const pixels = new Uint8Array(canvas.width * canvas.height);

    for (let source = 0, target = 0; source < rgba.length; source += 4) {
      const red = rgba[source];
      const green = rgba[source + 1];
      const blue = rgba[source + 2];
      const alpha = rgba[source + 3];

      if (mode === "binary") {
        if (
          alpha !== 255 ||
          red !== green ||
          green !== blue ||
          (red !== 0 && red !== 255)
        ) {
          throw bundleError(
            `${artifactName} must contain only opaque black and white pixels.`,
          );
        }
        pixels[target] = red;
      } else {
        const opacity = alpha / 255;
        pixels[target] = Math.round(
          (0.299 * red + 0.587 * green + 0.114 * blue) * opacity +
            255 * (1 - opacity),
        );
      }
      target += 1;
    }
    return pixels;
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("MapForge bundle:")) {
      throw error;
    }
    throw bundleError(`${artifactName} could not be decoded as PNG.`);
  } finally {
    bitmap?.close();
  }
}

async function downsampledPreviewUrl(bytes, artifactName, manifest, signal) {
  let bitmap;
  try {
    throwIfAborted(signal);
    bitmap = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
    throwIfAborted(signal);
    validateAiBundleArtifactDimensions(
      bitmap.width,
      bitmap.height,
      manifest,
      artifactName,
    );
    const scale = Math.min(
      1,
      Math.sqrt(MAPFORGE_MAX_PREVIEW_PIXELS / (bitmap.width * bitmap.height)),
    );
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const context = canvas.getContext("2d");
    if (!context) throw bundleError("the browser canvas is unavailable.");
    if (artifactName === AI_BUNDLE_CANONICAL_PATHS.candidate) {
      context.imageSmoothingEnabled = false;
    }
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise((resolve, reject) => {
      canvas.toBlob((value) => {
        if (value) resolve(value);
        else reject(bundleError(`${artifactName} preview could not be created.`));
      }, "image/png");
    });
    throwIfAborted(signal);
    return URL.createObjectURL(blob);
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("MapForge bundle:")) {
      throw error;
    }
    throw bundleError(`${artifactName} preview could not be created.`);
  } finally {
    bitmap?.close();
  }
}

export function isMapforgeBundleFile(file) {
  return (
    file !== null &&
    typeof file === "object" &&
    typeof file.name === "string" &&
    typeof file.arrayBuffer === "function" &&
    file.name.toLowerCase().endsWith(".mapforge.zip")
  );
}

/** Load a verified review bundle and transfer its three object URLs to MapApp. */
export async function loadMapforgeReviewBundle(file, { signal } = {}) {
  if (!isMapforgeBundleFile(file)) {
    throw bundleError("choose a file ending in .mapforge.zip.");
  }
  if (file.size === 0 || file.size > MAPFORGE_MAX_ARCHIVE_BYTES) {
    throw bundleError("the ZIP file is empty or larger than 256 MB.");
  }

  ensureBrowserImageApis();
  throwIfAborted(signal);
  const archiveBytes = new Uint8Array(await file.arrayBuffer());
  throwIfAborted(signal);
  const { manifest, files } = await readMapforgeArchiveBytes(
    archiveBytes,
    { signal },
  );

  const sourceBytes = files[AI_BUNDLE_CANONICAL_PATHS.source];
  const candidateBytes = files[AI_BUNDLE_CANONICAL_PATHS.candidate];
  const overlayBytes = files[AI_BUNDLE_CANONICAL_PATHS.overlay];
  const grayscalePixels = await decodePng(
    sourceBytes,
    AI_BUNDLE_CANONICAL_PATHS.source,
    manifest,
    "grayscale",
    signal,
  );
  const candidatePixels = await decodePng(
    candidateBytes,
    AI_BUNDLE_CANONICAL_PATHS.candidate,
    manifest,
    "binary",
    signal,
  );
  validateCandidateBinaryPixels(
    candidatePixels,
    manifest.raster.width,
    manifest.raster.height,
    manifest,
  );

  for (const path of [
    AI_BUNDLE_CANONICAL_PATHS.overlay,
    AI_BUNDLE_CANONICAL_PATHS.masks.wall,
    AI_BUNDLE_CANONICAL_PATHS.masks.door,
    AI_BUNDLE_CANONICAL_PATHS.masks.free,
    AI_BUNDLE_CANONICAL_PATHS.masks.obstacle,
    AI_BUNDLE_CANONICAL_PATHS.masks.uncertain,
  ]) {
    await decodePng(files[path], path, manifest, "dimensions", signal);
  }

  const createdUrls = [];
  try {
    throwIfAborted(signal);
    const sourcePreviewUrl = URL.createObjectURL(
      new Blob([sourceBytes], { type: "image/png" }),
    );
    createdUrls.push(sourcePreviewUrl);
    const candidatePreviewUrl = await downsampledPreviewUrl(
      candidateBytes,
      AI_BUNDLE_CANONICAL_PATHS.candidate,
      manifest,
      signal,
    );
    createdUrls.push(candidatePreviewUrl);
    throwIfAborted(signal);
    const overlayPreviewUrl = await downsampledPreviewUrl(
      overlayBytes,
      AI_BUNDLE_CANONICAL_PATHS.overlay,
      manifest,
      signal,
    );
    createdUrls.push(overlayPreviewUrl);
    throwIfAborted(signal);

    return {
      manifest,
      grayscalePixels,
      candidatePixels,
      sourcePreviewUrl,
      candidatePreviewUrl,
      overlayPreviewUrl,
      sourceSize: sourceBytes.length,
    };
  } catch (error) {
    for (const url of createdUrls) URL.revokeObjectURL(url);
    throw error;
  }
}
