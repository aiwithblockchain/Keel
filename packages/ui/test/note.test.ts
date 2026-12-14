import assert from "node:assert/strict";
import test from "node:test";

import { NOTE_MAX_SCALARS, validateNote } from "../src/note.ts";

test("a note may be empty or 1–64 scalar values", () => {
  // Empty deletes the row; the caller sends "" (or null).
  assert.deepEqual(validateNote(""), { ok: true });
  assert.deepEqual(validateNote("   "), { ok: true });
  assert.deepEqual(validateNote("backup contact"), { ok: true });
  assert.deepEqual(validateNote("😀".repeat(NOTE_MAX_SCALARS)), { ok: true });
  assert.deepEqual(validateNote("a".repeat(NOTE_MAX_SCALARS + 1)), {
    ok: false,
    reason: "tooLong",
  });
});

test("a note is single-line and rejects controls and bidi marks", () => {
  for (const text of [
    "a\nb", // newline
    "a\tb", // tab
    "a\u0000b", // C0
    "a\u0085b", // C1
    "a\u202Eb", // RLO
    "a\u200Cb", // ZWNJ — Cf, not allowed
  ]) {
    assert.deepEqual(validateNote(text), {
      ok: false,
      reason: "forbidden",
    });
  }
});
