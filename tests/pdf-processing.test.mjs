import assert from "node:assert/strict";
import test from "node:test";
import {
  PDF_MAX_DIMENSION,
  PDF_MAX_PIXELS,
  PDF_TARGET_DPI,
  calculatePdfRenderPlan,
  isPdfFile,
  isSupportedMapFile,
  pdfErrorMessage,
} from "../lib/pdf-processing.mjs";

test("recognizes PDFs and preserves supported image formats", () => {
  assert.equal(isPdfFile({ name: "plan.pdf", type: "" }), true);
  assert.equal(isPdfFile({ name: "plan.bin", type: "application/pdf" }), true);
  assert.equal(isPdfFile({ name: "plan.jpg", type: "image/jpeg" }), false);

  for (const file of [
    { name: "plan.png", type: "image/png" },
    { name: "plan.jpg", type: "image/jpeg" },
    { name: "plan.JPEG", type: "" },
    { name: "plan.PDF", type: "" },
  ]) {
    assert.equal(isSupportedMapFile(file), true);
  }
  assert.equal(
    isSupportedMapFile({ name: "plan.svg", type: "image/svg+xml" }),
    false,
  );
});

test("renders the supplied rotated building sheet at the 150 DPI default", () => {
  const plan = calculatePdfRenderPlan(2088, 1260);
  assert.equal(PDF_TARGET_DPI, 150);
  assert.equal(plan.width, 4350);
  assert.equal(plan.height, 2625);
  assert.equal(Math.round(plan.dpi), 150);
  assert.equal(plan.wasLimited, false);
});

test("caps unusually large PDF pages without exceeding memory limits", () => {
  const plan = calculatePdfRenderPlan(20_000, 12_000);
  assert.ok(plan.width <= PDF_MAX_DIMENSION);
  assert.ok(plan.height <= PDF_MAX_DIMENSION);
  assert.ok(plan.width * plan.height <= PDF_MAX_PIXELS);
  assert.equal(plan.wasLimited, true);

  const roundingBoundary = calculatePdfRenderPlan(3, 3, {
    targetDpi: 72,
    maxPixels: 8,
    maxDimension: 100,
  });
  assert.ok(roundingBoundary.width * roundingBoundary.height <= 8);
});

test("rejects invalid PDF render dimensions", () => {
  for (const value of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(
      () => calculatePdfRenderPlan(value, 100),
      /positive numbers/,
    );
  }
});

test("maps PDF.js failures to clear user-facing messages", () => {
  assert.match(
    pdfErrorMessage({ name: "PasswordException" }),
    /password-protected/i,
  );
  assert.match(
    pdfErrorMessage({ name: "InvalidPDFException" }),
    /could not be read/i,
  );
  assert.match(
    pdfErrorMessage({ name: "FormatError" }),
    /could not be read/i,
  );
  assert.match(pdfErrorMessage(new Error("unknown")), /could not be rendered/i);

  for (const name of [
    "RenderingCancelledException",
    "AbortException",
    "AbortError",
  ]) {
    assert.equal(pdfErrorMessage({ name }), "");
  }
});
