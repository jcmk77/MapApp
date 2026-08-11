import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import { strToU8, zipSync } from "fflate";

import {
  readMapforgeArchiveBytes,
  readPngDimensions,
} from "../lib/mapforge-bundle.mjs";

const ONE_PIXEL_PNG = Uint8Array.from(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64",
  ),
);

const ARTIFACT_PATHS = [
  "source.png",
  "candidate.png",
  "overlay.png",
  "masks/wall.png",
  "masks/door.png",
  "masks/free.png",
  "masks/obstacle.png",
  "masks/uncertain.png",
];

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function entry(path, bytes = ONE_PIXEL_PNG) {
  return { path, sha256: sha256(bytes), size_bytes: bytes.length };
}

function manifest() {
  return {
    schema_version: 1,
    source: {
      kind: "png",
      name: "floor.png",
      sha256: "a".repeat(64),
    },
    raster: { width: 1, height: 1, resolution: 0.05 },
    origin: [0, 0, 0],
    model: { name: "conservative-threshold", version: "0.1.0" },
    processing: { thresholds: { occupied: 72, free: 224 } },
    warnings: ["Review the pipeline draft before applying it."],
    files: {
      source: entry("source.png"),
      candidate: entry("candidate.png"),
      overlay: entry("overlay.png"),
      masks: {
        wall: entry("masks/wall.png"),
        door: entry("masks/door.png"),
        free: entry("masks/free.png"),
        obstacle: entry("masks/obstacle.png"),
        uncertain: entry("masks/uncertain.png"),
      },
    },
  };
}

function bundle(overrides = {}) {
  const nextManifest = overrides.manifest ?? manifest();
  const files = Object.fromEntries(
    ARTIFACT_PATHS.map((path) => [path, ONE_PIXEL_PNG]),
  );
  Object.assign(files, overrides.files);
  files["manifest.json"] =
    overrides.manifestBytes ?? strToU8(JSON.stringify(nextManifest));
  return zipSync(files, { level: 6 });
}

function patchDeclaredExpandedSize(archive, targetPath, size) {
  const patched = archive.slice();
  const view = new DataView(
    patched.buffer,
    patched.byteOffset,
    patched.byteLength,
  );
  const decoder = new TextDecoder();
  let localPatched = false;
  let centralPatched = false;

  for (let offset = 0; offset <= patched.length - 30; offset += 1) {
    const signature = view.getUint32(offset, true);
    if (signature === 0x04034b50) {
      const nameLength = view.getUint16(offset + 26, true);
      const name = decoder.decode(
        patched.subarray(offset + 30, offset + 30 + nameLength),
      );
      if (name === targetPath) {
        view.setUint32(offset + 22, size, true);
        localPatched = true;
      }
    } else if (signature === 0x02014b50) {
      const nameLength = view.getUint16(offset + 28, true);
      const name = decoder.decode(
        patched.subarray(offset + 46, offset + 46 + nameLength),
      );
      if (name === targetPath) {
        view.setUint32(offset + 24, size, true);
        centralPatched = true;
      }
    }
  }
  assert.equal(localPatched, true, "local ZIP header was not found");
  assert.equal(centralPatched, true, "central ZIP header was not found");
  return patched;
}

test("reads and authenticates a canonical MapForge archive", async () => {
  const result = await readMapforgeArchiveBytes(bundle());
  assert.equal(result.manifest.schema_version, 1);
  assert.deepEqual(Object.keys(result.files).sort(), [
    ...ARTIFACT_PATHS,
    "manifest.json",
  ].sort());
});

test("rejects unexpected archive paths before accepting a bundle", async () => {
  await assert.rejects(
    readMapforgeArchiveBytes(
      bundle({ files: { "../candidate.png": ONE_PIXEL_PNG } }),
    ),
    /unexpected file.*\.\.\/candidate\.png/i,
  );
});

test("rejects an artifact whose bytes do not match its checksum", async () => {
  const nextManifest = manifest();
  nextManifest.files.candidate.sha256 = "b".repeat(64);
  await assert.rejects(
    readMapforgeArchiveBytes(bundle({ manifest: nextManifest })),
    /candidate\.png failed SHA-256/i,
  );
});

test("counts actual streamed output instead of trusting forged ZIP sizes", async () => {
  const forged = patchDeclaredExpandedSize(bundle(), "candidate.png", 1);
  await assert.rejects(
    readMapforgeArchiveBytes(forged),
    /candidate\.png actual expanded length.*does not match/i,
  );
});

test("honors an aborted bundle read", async () => {
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    readMapforgeArchiveBytes(bundle(), { signal: controller.signal }),
    /loading was cancelled/i,
  );
});

test("enforces the actual 1 MB manifest limit while streaming", async () => {
  const manifestBytes = strToU8(
    `${JSON.stringify(manifest())}${" ".repeat(1024 * 1024)}`,
  );
  const forged = patchDeclaredExpandedSize(
    bundle({ manifestBytes }),
    "manifest.json",
    100,
  );
  await assert.rejects(
    readMapforgeArchiveBytes(forged),
    /manifest\.json exceeds its actual expanded-size limit/i,
  );
});

test("checks every PNG header against manifest dimensions", async () => {
  const nextManifest = manifest();
  nextManifest.raster.width = 2;
  await assert.rejects(
    readMapforgeArchiveBytes(bundle({ manifest: nextManifest })),
    /source\.png dimensions.*must match manifest/i,
  );
});

test("reads PNG dimensions and rejects non-PNG input", () => {
  assert.deepEqual(readPngDimensions(ONE_PIXEL_PNG), { width: 1, height: 1 });
  assert.throws(
    () => readPngDimensions(strToU8("not a png"), "candidate.png"),
    /candidate\.png is not a valid PNG/i,
  );
});
