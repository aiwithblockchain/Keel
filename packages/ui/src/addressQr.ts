import encodeQR from "qr";

/** Quiet zone in modules (ISO/IEC 18004:2024 §5.3.8 requires 4). */
export const QR_QUIET_ZONE = 4;

/**
 * The module matrix for `value`, quiet zone included.
 *
 * ECC stays at `medium` (15%): the relay address is short enough that a
 * higher level only makes the symbol denser and harder to scan off a phone.
 * Canonical addresses are lowercase `kl1…`, so the payload is byte mode.
 */
export function qrMatrix(value: string): boolean[][] {
  return encodeQR(value, "raw", {
    ecc: "medium",
    border: QR_QUIET_ZONE,
  });
}
