import { qrMatrix } from "./addressQr.ts";

/**
 * The account address as a QR code (design §6.1). Modules are drawn as one
 * path of unit rectangles so the symbol stays crisp at any rendered size; the
 * surrounding `.qr-frame` supplies the ice background the quiet zone sits on.
 *
 * A value that cannot be encoded (it never should for an address) renders
 * nothing rather than throwing: the address text above the frame stays
 * readable, so the dialog still does its job.
 */
export function AddressQr({ value }: { value: string }) {
  if (value === "") {
    return null;
  }

  let matrix: boolean[][];
  try {
    matrix = qrMatrix(value);
  } catch {
    return null;
  }

  const size = matrix.length;
  const modules: string[] = [];
  matrix.forEach((row, y) => {
    row.forEach((dark, x) => {
      if (dark) {
        modules.push(`M${x} ${y}h1v1h-1z`);
      }
    });
  });

  return (
    <svg
      viewBox={`0 0 ${size} ${size}`}
      width="100%"
      height="100%"
      style={{ display: "block" }}
      focusable="false"
      aria-hidden="true"
    >
      <path
        d={modules.join("")}
        fill="var(--qr-fg)"
        shapeRendering="crispEdges"
      />
    </svg>
  );
}
