import { qrMatrix } from "./addressQr.ts";

/** Target edge of the saved PNG; the module size is rounded down to an integer. */
export const QR_IMAGE_TARGET_PX = 1024;
export const QR_IMAGE_BACKGROUND = "#FFFFFF";
export const QR_IMAGE_FOREGROUND = "#0B1220";

export interface QrImageLayout {
  size: number;
  module: number;
  matrix: boolean[][];
}

/**
 * Integer module grid for a saved QR PNG. The matrix already carries the
 * quiet zone, so the saved image scans without extra padding.
 */
export function qrImageLayout(
  value: string,
  targetPx = QR_IMAGE_TARGET_PX,
): QrImageLayout | null {
  if (value === "") {
    return null;
  }
  let matrix: boolean[][];
  try {
    matrix = qrMatrix(value);
  } catch {
    return null;
  }
  const count = matrix.length;
  if (count === 0) {
    return null;
  }
  const module = Math.max(1, Math.floor(targetPx / count));
  return { size: module * count, module, matrix };
}

/** Renders the address QR as a white-background PNG and returns its base64 body. */
export function qrPngBase64(
  value: string,
  targetPx = QR_IMAGE_TARGET_PX,
): string | null {
  const layout = qrImageLayout(value, targetPx);
  if (!layout || typeof document === "undefined") {
    return null;
  }
  const canvas = document.createElement("canvas");
  canvas.width = layout.size;
  canvas.height = layout.size;
  const context = canvas.getContext("2d");
  if (!context) {
    return null;
  }
  context.fillStyle = QR_IMAGE_BACKGROUND;
  context.fillRect(0, 0, layout.size, layout.size);
  context.fillStyle = QR_IMAGE_FOREGROUND;
  const { matrix, module } = layout;
  for (let y = 0; y < matrix.length; y += 1) {
    for (let x = 0; x < matrix.length; x += 1) {
      if (matrix[y][x]) {
        context.fillRect(x * module, y * module, module, module);
      }
    }
  }
  try {
    const prefix = "data:image/png;base64,";
    const url = canvas.toDataURL("image/png");
    return url.startsWith(prefix) ? url.slice(prefix.length) : null;
  } catch {
    return null;
  }
}

/** Safe gallery file name derived from the canonical address. */
export function qrImageFileName(address: string): string {
  const tag = address.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 12);
  return tag ? `keel-address-${tag}.png` : "keel-address.png";
}
