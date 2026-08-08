export const PDF_TARGET_DPI = 150;
export const PDF_MAX_PIXELS = 16_000_000;
export const PDF_MAX_DIMENSION = 6_500;

export function isPdfFile(file) {
  const type = String(file?.type ?? "").toLowerCase();
  const name = String(file?.name ?? "").toLowerCase();
  return type === "application/pdf" || name.endsWith(".pdf");
}

export function isSupportedMapFile(file) {
  const type = String(file?.type ?? "").toLowerCase();
  const name = String(file?.name ?? "").toLowerCase();

  return (
    isPdfFile(file) ||
    type === "image/png" ||
    type === "image/jpeg" ||
    name.endsWith(".png") ||
    name.endsWith(".jpg") ||
    name.endsWith(".jpeg")
  );
}

export function calculatePdfRenderPlan(
  widthAt72Dpi,
  heightAt72Dpi,
  {
    targetDpi = PDF_TARGET_DPI,
    maxPixels = PDF_MAX_PIXELS,
    maxDimension = PDF_MAX_DIMENSION,
  } = {},
) {
  const values = [
    widthAt72Dpi,
    heightAt72Dpi,
    targetDpi,
    maxPixels,
    maxDimension,
  ];

  if (!values.every((value) => Number.isFinite(value) && value > 0)) {
    throw new TypeError("PDF render dimensions and limits must be positive numbers.");
  }

  const targetScale = targetDpi / 72;
  const dimensionScale = Math.min(
    maxDimension / widthAt72Dpi,
    maxDimension / heightAt72Dpi,
  );
  const pixelScale = Math.sqrt(
    maxPixels / (widthAt72Dpi * heightAt72Dpi),
  );
  const scale = Math.min(targetScale, dimensionScale, pixelScale);
  // Floor rather than round so the returned raster never exceeds either cap.
  const width = Math.max(1, Math.floor(widthAt72Dpi * scale));
  const height = Math.max(1, Math.floor(heightAt72Dpi * scale));

  return {
    scale,
    width,
    height,
    dpi: scale * 72,
    wasLimited: scale < targetScale - Number.EPSILON,
  };
}

export function pdfErrorMessage(error) {
  const name = String(error?.name ?? "");

  if (name === "PasswordException") {
    return "This PDF is password-protected. Save an unlocked copy and try again.";
  }

  if (
    name === "InvalidPDFException" ||
    name === "FormatError" ||
    name === "MissingPDFException"
  ) {
    return "This PDF could not be read. Try exporting it again as a standard PDF.";
  }

  if (
    name === "RenderingCancelledException" ||
    name === "AbortException" ||
    name === "AbortError"
  ) {
    return "";
  }

  return "This PDF page could not be rendered. Export it as PNG or choose another PDF.";
}
