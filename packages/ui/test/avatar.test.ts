import assert from "node:assert/strict";
import test from "node:test";

import {
  AVATAR_POOL_SIZE,
  AVATAR_SCENERY_START_ID,
  effectiveAvatarId,
  validateNickname,
} from "../src/avatar.ts";

test("effectiveAvatarId keeps a usable pick and falls back to the kernel id", () => {
  assert.equal(AVATAR_SCENERY_START_ID, 96);
  assert.equal(AVATAR_POOL_SIZE, 144);
  // A picked id wins over the kernel value until it is cleared.
  assert.equal(effectiveAvatarId(42, 7), 42);
  assert.equal(effectiveAvatarId(0, 7), 0);
  // Nothing picked: the kernel's derived id is shown as-is.
  assert.equal(effectiveAvatarId(null, 7), 7);
  assert.equal(effectiveAvatarId(undefined, 7), 7);
  // Unusable picks never reach the renderer.
  assert.equal(effectiveAvatarId(-1, 7), 7);
  assert.equal(effectiveAvatarId(Number.NaN, 7), 7);
  assert.equal(effectiveAvatarId(1.5, 7), 7);
  // Out-of-pool ids fall back to the kernel id instead of wrapping.
  assert.equal(effectiveAvatarId(AVATAR_POOL_SIZE, 7), 7);
  assert.equal(effectiveAvatarId(AVATAR_POOL_SIZE + 100, 7), 7);
  assert.equal(
    effectiveAvatarId(AVATAR_POOL_SIZE - 1, 7),
    AVATAR_POOL_SIZE - 1,
  );
});

test("nickname validation enforces the kernel limits", () => {
  assert.deepEqual(validateNickname("Alice"), { ok: true });
  assert.deepEqual(validateNickname("  李雷  "), { ok: true });
  assert.deepEqual(validateNickname("Li Lei"), { ok: true });
  assert.deepEqual(validateNickname("a".repeat(24)), { ok: true });
  // 24 scalar values, counted as code points rather than UTF-16 units.
  assert.deepEqual(validateNickname("😀".repeat(24)), { ok: true });

  assert.deepEqual(validateNickname(""), { ok: false, reason: "empty" });
  assert.deepEqual(validateNickname("   "), { ok: false, reason: "empty" });
  assert.deepEqual(validateNickname("\n\t"), { ok: false, reason: "empty" });
  assert.deepEqual(validateNickname("a".repeat(25)), {
    ok: false,
    reason: "tooLong",
  });
});

test("an empty nickname clears only when one was set before", () => {
  // Never set: empty stays invalid, so Save is disabled.
  assert.deepEqual(validateNickname(""), { ok: false, reason: "empty" });
  assert.deepEqual(validateNickname("   "), { ok: false, reason: "empty" });
  // Already set: empty is the clear path and saves as null.
  assert.deepEqual(validateNickname("", { allowEmpty: true }), { ok: true });
  assert.deepEqual(validateNickname("   ", { allowEmpty: true }), { ok: true });
  // Clearing never bypasses the other limits.
  assert.deepEqual(validateNickname("a".repeat(25), { allowEmpty: true }), {
    ok: false,
    reason: "tooLong",
  });
  assert.deepEqual(validateNickname("a\u0000b", { allowEmpty: true }), {
    ok: false,
    reason: "forbidden",
  });
});

test("nickname validation allows joiners and variation selectors", () => {
  // ZWJ joins emoji sequences and is the only allowed Cf.
  assert.deepEqual(validateNickname("👨\u200D👩\u200D👧"), { ok: true });
  assert.deepEqual(validateNickname("a\u200Db"), { ok: true });
  // Both variation-selector blocks are allowed.
  assert.deepEqual(validateNickname("\u2764\uFE0F"), { ok: true });
  assert.deepEqual(validateNickname("a\u{E0100}b"), { ok: true });
});

test("nickname validation rejects controls, bidi marks and other Cf", () => {
  for (const text of [
    "a\u0000b", // C0
    "a\u000Ab", // newline
    "a\u007Fb", // DEL
    "a\u0085b", // C1
    "a\u200Cb", // ZWNJ — Cf, not allowed
    "a\u200Bb", // zero width space
    "a\u202Eb", // RLO
    "a\u2066b", // LRI
    "a\u200Fb", // RLM
    "a\u061Cb", // Arabic letter mark
    "a\uFEFFb", // BOM
  ]) {
    assert.deepEqual(validateNickname(text), {
      ok: false,
      reason: "forbidden",
    });
  }
});
