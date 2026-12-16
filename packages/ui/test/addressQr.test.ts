import assert from "node:assert/strict";
import test from "node:test";

import encodeQR from "qr";

import { QR_QUIET_ZONE, qrMatrix } from "../src/addressQr.ts";

// Synthetic payloads shaped like a canonical address; never a real one.
const ADDRESS = `kl1${"q".repeat(63)}`;
const OTHER = `kl1${"p".repeat(63)}`;

function isSquare(matrix: boolean[][]): boolean {
  return matrix.every((row) => row.length === matrix.length);
}

test("an address encodes to a square matrix with the quiet zone", () => {
  const matrix = qrMatrix(ADDRESS);

  assert.ok(matrix.length >= 21 + 2 * QR_QUIET_ZONE, "version 1 or larger");
  assert.ok(isSquare(matrix), "every row has the symbol height");

  for (let y = 0; y < matrix.length; y++) {
    for (let x = 0; x < matrix.length; x++) {
      const inQuietZone =
        y < QR_QUIET_ZONE ||
        x < QR_QUIET_ZONE ||
        y >= matrix.length - QR_QUIET_ZONE ||
        x >= matrix.length - QR_QUIET_ZONE;
      if (inQuietZone) {
        assert.equal(matrix[y][x], false, `quiet zone module at ${x},${y}`);
      }
    }
  }

  const dark = matrix.flat().filter(Boolean).length;
  assert.ok(dark > 0, "the symbol carries modules");
});

test("encoding is deterministic and input-dependent", () => {
  assert.deepEqual(qrMatrix(ADDRESS), qrMatrix(ADDRESS));
  assert.notDeepEqual(qrMatrix(ADDRESS), qrMatrix(OTHER));
});

test("the quiet zone is exactly four modules, not merely present", () => {
  // `border: 1` is the smallest the encoder accepts and already includes one
  // module of padding, so the borderless symbol is that size minus two. This
  // pins the total, so raising the border (or adding frame padding) fails
  // instead of silently widening the quiet zone.
  const reference = encodeQR(ADDRESS, "raw", { ecc: "medium", border: 1 });
  const symbol = reference.length - 2;

  assert.equal(qrMatrix(ADDRESS).length, symbol + 2 * QR_QUIET_ZONE);
});
