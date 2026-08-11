import assert from "node:assert/strict";
import test from "node:test";

import {
  AI_BUNDLE_CANONICAL_PATHS,
  AI_BUNDLE_MAX_DIMENSION,
  AI_BUNDLE_MAX_PIXELS,
  AI_BUNDLE_MAX_WARNING_CHARACTERS,
  AI_BUNDLE_MAX_WARNINGS,
  AI_BUNDLE_PDF_RESOLUTION,
  AI_BUNDLE_REQUIRED_PATHS,
  AI_BUNDLE_SCHEMA_VERSION,
  AI_BUNDLE_SUPPORTED_PDF_SCALES,
  AI_BUNDLE_SUPPORTED_SOURCE_KINDS,
  isSafeSourceName,
  isSha256Hex,
  isValidAiBundleManifest,
  validateAiBundleArtifactDimensions,
  validateAiBundleDimensions,
  validateAiBundleFileNames,
  validateAiBundleManifest,
  validateAiReviewBundle,
  validateCandidateBinaryPixels,
} from "../lib/ai-bundle.mjs";

const SHA_A = "a".repeat(64);
const SHA_B = "b".repeat(64);

function fileEntry(path, sha256 = SHA_B, sizeBytes = 10) {
  return { path, sha256, size_bytes: sizeBytes };
}

function validManifest(overrides = {}) {
  const manifest = {
    schema_version: 1,
    source: {
      kind: "pdf",
      name: "TASC floor plan.pdf",
      sha256: SHA_A,
      pdf: { page: 1, scale_denominator: 250 },
    },
    raster: { width: 4, height: 3, resolution: 0.05 },
    origin: [0, 0, 0],
    model: { name: "cubicasa5k", version: "2026-08-10" },
    processing: { thresholds: { wall: 0.6, door: 0.45 } },
    warnings: ["Review the uncertain doorway near the atrium."],
    files: {
      source: fileEntry("source.png"),
      candidate: fileEntry("candidate.png"),
      overlay: fileEntry("overlay.png"),
      masks: {
        wall: fileEntry("masks/wall.png"),
        door: fileEntry("masks/door.png"),
        free: fileEntry("masks/free.png"),
        obstacle: fileEntry("masks/obstacle.png"),
        uncertain: fileEntry("masks/uncertain.png"),
      },
    },
  };

  return { ...manifest, ...overrides };
}

function copyManifest() {
  return structuredClone(validManifest());
}

test("publishes the schema-v1 canonical file contract", () => {
  assert.equal(AI_BUNDLE_SCHEMA_VERSION, 1);
  assert.equal(AI_BUNDLE_MAX_DIMENSION, 6_500);
  assert.equal(AI_BUNDLE_MAX_PIXELS, 25_000_000);
  assert.equal(AI_BUNDLE_MAX_WARNINGS, 100);
  assert.equal(AI_BUNDLE_MAX_WARNING_CHARACTERS, 20_000);
  assert.equal(AI_BUNDLE_PDF_RESOLUTION, 0.05);
  assert.deepEqual(AI_BUNDLE_SUPPORTED_SOURCE_KINDS, ["pdf", "png", "jpeg"]);
  assert.deepEqual(AI_BUNDLE_SUPPORTED_PDF_SCALES, [250, 400]);
  assert.deepEqual(AI_BUNDLE_CANONICAL_PATHS.masks, {
    wall: "masks/wall.png",
    door: "masks/door.png",
    free: "masks/free.png",
    obstacle: "masks/obstacle.png",
    uncertain: "masks/uncertain.png",
  });
  assert.deepEqual(AI_BUNDLE_REQUIRED_PATHS, [
    "manifest.json",
    "source.png",
    "candidate.png",
    "overlay.png",
    "masks/wall.png",
    "masks/door.png",
    "masks/free.png",
    "masks/obstacle.png",
    "masks/uncertain.png",
  ]);
});

test("accepts a complete PDF manifest without mutating it", () => {
  const manifest = validManifest();
  const before = structuredClone(manifest);

  assert.equal(validateAiBundleManifest(manifest), manifest);
  assert.equal(isValidAiBundleManifest(manifest), true);
  assert.deepEqual(manifest, before);
});

test("accepts canonical PNG and JPEG source metadata", () => {
  for (const [kind, name] of [
    ["png", "floor plan.PNG"],
    ["jpeg", "floor-plan.jpg"],
    ["jpeg", "floor-plan.JPEG"],
  ]) {
    const manifest = copyManifest();
    manifest.source = { kind, name, sha256: SHA_A };
    assert.doesNotThrow(() => validateAiBundleManifest(manifest));
  }
});

test("requires every top-level and nested manifest field", () => {
  for (const field of [
    "schema_version",
    "source",
    "raster",
    "origin",
    "model",
    "processing",
    "warnings",
    "files",
  ]) {
    const manifest = copyManifest();
    delete manifest[field];
    assert.throws(
      () => validateAiBundleManifest(manifest),
      new RegExp(field.replace("_", "[_.]"), "i"),
      field,
    );
  }

  const missingThresholds = copyManifest();
  delete missingThresholds.processing.thresholds;
  assert.throws(
    () => validateAiBundleManifest(missingThresholds),
    /processing\.thresholds/i,
  );

  const missingMask = copyManifest();
  delete missingMask.files.masks.door;
  assert.throws(
    () => validateAiBundleManifest(missingMask),
    /files\.masks\.door/i,
  );
});

test("rejects unsupported schemas, source kinds, and mismatched extensions", () => {
  for (const schemaVersion of [0, 2, "1", null]) {
    const manifest = validManifest({ schema_version: schemaVersion });
    assert.throws(() => validateAiBundleManifest(manifest), /schema_version/i);
  }

  const badKind = copyManifest();
  badKind.source.kind = "jpg";
  assert.throws(() => validateAiBundleManifest(badKind), /source\.kind/i);

  const badExtension = copyManifest();
  badExtension.source.name = "floor.png";
  assert.throws(() => validateAiBundleManifest(badExtension), /extension/i);
});

test("validates safe source basenames", () => {
  for (const name of [
    "TASC Level 2.pdf",
    "école-floor.PNG",
    "plan.final.v2.jpeg",
  ]) {
    assert.equal(isSafeSourceName(name), true, name);
  }

  for (const name of [
    "",
    ".",
    "..",
    "../plan.pdf",
    "folder/plan.pdf",
    "folder\\plan.pdf",
    " plan.pdf",
    "plan.pdf ",
    "plan.pdf.",
    "plan\0.pdf",
    "plan\n.pdf",
    "plan?.pdf",
    "CON.pdf",
    `plan${"a".repeat(251)}.pdf`,
  ]) {
    assert.equal(isSafeSourceName(name), false, JSON.stringify(name));
  }

  const manifest = copyManifest();
  manifest.source.name = "../plan.pdf";
  assert.throws(() => validateAiBundleManifest(manifest), /safe filename/i);
});

test("requires canonical lower-case SHA-256 digests", () => {
  assert.equal(isSha256Hex(SHA_A), true);
  for (const digest of [
    "",
    "a".repeat(63),
    "a".repeat(65),
    "A".repeat(64),
    `${"a".repeat(63)}g`,
    null,
  ]) {
    assert.equal(isSha256Hex(digest), false);
  }

  const badSource = copyManifest();
  badSource.source.sha256 = "A".repeat(64);
  assert.throws(() => validateAiBundleManifest(badSource), /source\.sha256/i);

  const badArtifact = copyManifest();
  badArtifact.files.overlay.sha256 = "f".repeat(63);
  assert.throws(
    () => validateAiBundleManifest(badArtifact),
    /files\.overlay\.sha256/i,
  );
});

test("enforces positive safe dimensions, resolution, and strict limits", () => {
  assert.deepEqual(validateAiBundleDimensions(6_500, 3_846), {
    width: 6_500,
    height: 3_846,
    pixelCount: 24_999_000,
  });

  for (const [width, height, pattern] of [
    [0, 1, /positive safe integer/i],
    [-1, 1, /positive safe integer/i],
    [1.5, 1, /positive safe integer/i],
    [Number.MAX_SAFE_INTEGER + 1, 1, /positive safe integer/i],
    [6_501, 1, /per side/i],
    [1, 6_501, /per side/i],
    [6_500, 3_847, /total pixels/i],
  ]) {
    assert.throws(() => validateAiBundleDimensions(width, height), pattern);
  }

  for (const resolution of [0, -0.05, Number.NaN, Number.POSITIVE_INFINITY]) {
    const manifest = copyManifest();
    manifest.raster.resolution = resolution;
    assert.throws(
      () => validateAiBundleManifest(manifest),
      /resolution.*positive finite/i,
    );
  }
});

test("requires PDF page and one of the supported architectural scales", () => {
  for (const scale of [250, 400]) {
    const manifest = copyManifest();
    manifest.source.pdf.scale_denominator = scale;
    assert.doesNotThrow(() => validateAiBundleManifest(manifest));
  }

  for (const page of [0, -1, 1.5, "1"]) {
    const manifest = copyManifest();
    manifest.source.pdf.page = page;
    assert.throws(() => validateAiBundleManifest(manifest), /source\.pdf\.page/i);
  }
  for (const scale of [200, 300, "250", null]) {
    const manifest = copyManifest();
    manifest.source.pdf.scale_denominator = scale;
    assert.throws(
      () => validateAiBundleManifest(manifest),
      /scale_denominator/i,
    );
  }

  const missingPdf = copyManifest();
  delete missingPdf.source.pdf;
  assert.throws(() => validateAiBundleManifest(missingPdf), /source\.pdf/i);

  const imageWithPdf = copyManifest();
  imageWithPdf.source = {
    kind: "png",
    name: "floor.png",
    sha256: SHA_A,
    pdf: { page: 1, scale_denominator: 250 },
  };
  assert.throws(
    () => validateAiBundleManifest(imageWithPdf),
    /allowed only.*pdf/i,
  );
});

test("locks PDF bundles to MapApp's 0.05 metre resolution", () => {
  for (const resolution of [0.025, 0.1, 0.0500000001]) {
    const manifest = copyManifest();
    manifest.raster.resolution = resolution;
    assert.throws(
      () => validateAiBundleManifest(manifest),
      /PDF bundles.*0\.05 metres per pixel/i,
    );
  }

  const calibratedImage = copyManifest();
  calibratedImage.source = {
    kind: "png",
    name: "floor.png",
    sha256: SHA_A,
  };
  calibratedImage.raster.resolution = 0.025;
  assert.doesNotThrow(() => validateAiBundleManifest(calibratedImage));
});

test("requires finite origin, model identity, numeric thresholds, and warnings", () => {
  for (const origin of [
    [0, 0],
    [0, 0, 0, 0],
    [0, Number.NaN, 0],
    "0,0,0",
  ]) {
    const manifest = copyManifest();
    manifest.origin = origin;
    assert.throws(() => validateAiBundleManifest(manifest), /origin/i);
  }

  const badModel = copyManifest();
  badModel.model.version = " ";
  assert.throws(() => validateAiBundleManifest(badModel), /model\.version/i);

  const badThreshold = copyManifest();
  badThreshold.processing.thresholds.wall = Number.NaN;
  assert.throws(() => validateAiBundleManifest(badThreshold), /thresholds\.wall/i);

  const badWarnings = copyManifest();
  badWarnings.warnings = [""];
  assert.throws(() => validateAiBundleManifest(badWarnings), /warnings\[0\]/i);
});

test("bounds warning count and total rendered text", () => {
  const tooMany = copyManifest();
  tooMany.warnings = Array.from({ length: 101 }, (_, index) => `Warning ${index}`);
  assert.throws(
    () => validateAiBundleManifest(tooMany),
    /warnings.*no more than 100 entries/i,
  );

  const tooMuchText = copyManifest();
  tooMuchText.warnings = Array.from({ length: 21 }, () => "x".repeat(1_000));
  assert.throws(
    () => validateAiBundleManifest(tooMuchText),
    /warnings.*20,000 total characters/i,
  );
});

test("requires canonical artifact paths, digests, and positive safe byte sizes", () => {
  const wrongPath = copyManifest();
  wrongPath.files.masks.wall.path = "wall.png";
  assert.throws(
    () => validateAiBundleManifest(wrongPath),
    /files\.masks\.wall\.path.*masks\/wall\.png/i,
  );

  for (const size of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    const manifest = copyManifest();
    manifest.files.candidate.size_bytes = size;
    assert.throws(
      () => validateAiBundleManifest(manifest),
      /files\.candidate\.size_bytes.*positive safe integer/i,
    );
  }
});

test("accepts exactly the required safe archive paths", () => {
  const names = [...AI_BUNDLE_REQUIRED_PATHS];
  assert.equal(validateAiBundleFileNames(names), names);

  assert.throws(
    () => validateAiBundleFileNames(names.filter((name) => name !== "candidate.png")),
    /missing required file: candidate\.png/i,
  );
  assert.throws(
    () => validateAiBundleFileNames([...names, "notes.txt"]),
    /unexpected file: notes\.txt/i,
  );
  assert.throws(
    () => validateAiBundleFileNames([...names, "source.png"]),
    /duplicate file path: source\.png/i,
  );
  assert.throws(
    () => validateAiBundleFileNames([...names.slice(0, -1), "../uncertain.png"]),
    /unsafe file path/i,
  );
  assert.throws(
    () => validateAiBundleFileNames("manifest.json"),
    /must be an array/i,
  );
});

test("validates artifact dimensions against manifest raster metadata", () => {
  const manifest = validManifest();
  assert.equal(validateAiBundleArtifactDimensions(4, 3, manifest), true);
  assert.equal(validateAiBundleArtifactDimensions(4, 3, manifest.raster), true);

  assert.throws(
    () => validateAiBundleArtifactDimensions(3, 4, manifest, "overlay.png"),
    /overlay\.png dimensions.*must match/i,
  );
});

test("accepts only exact 0/255 one-byte candidate pixels", () => {
  const pixels = Uint8Array.of(0, 255, 255, 0, 0, 255, 255, 255, 0, 0, 255, 0);
  const before = pixels.slice();

  assert.equal(validateCandidateBinaryPixels(pixels, 4, 3, validManifest()), pixels);
  assert.deepEqual(pixels, before, "candidate validation must not mutate input");

  assert.throws(
    () => validateCandidateBinaryPixels([0, 255], 2, 1),
    /Uint8Array/i,
  );
  assert.throws(
    () => validateCandidateBinaryPixels(Uint8Array.of(0), 2, 1),
    /pixel length.*2/i,
  );
  assert.throws(
    () => validateCandidateBinaryPixels(Uint8Array.of(0, 127), 2, 1),
    /only 0 or 255.*127.*index 1/i,
  );
  assert.throws(
    () => validateCandidateBinaryPixels(Uint8Array.of(0, 255), 2, 1, validManifest()),
    /candidate\.png dimensions.*must match/i,
  );
});

test("validates the complete decoded review bundle contract", () => {
  const manifest = validManifest();
  const candidatePixels = new Uint8Array(12).fill(255);
  assert.equal(
    validateAiReviewBundle({
      manifest,
      fileNames: [...AI_BUNDLE_REQUIRED_PATHS],
      candidatePixels,
      candidateWidth: 4,
      candidateHeight: 3,
    }),
    true,
  );

  const invalid = copyManifest();
  invalid.files.candidate.path = "candidate-v2.png";
  assert.equal(isValidAiBundleManifest(invalid), false);
});
