import assert from "node:assert/strict";
import test from "node:test";

import type { PlatformKind } from "@keel/contracts";

import {
  cancelsPreviewOnBack,
  cancelsPreviewOnUnmount,
  clearsOnBackground,
  defersPreviewResult,
  type OnboardingMode,
} from "../src/onboardingLifecycle.ts";

test("background clearing: both mobile shells keep the flow", () => {
  const cases: Array<[PlatformKind, boolean]> = [
    ["ios", false],
    ["android", false],
    ["macos", true],
    ["windows", true],
  ];
  for (const [kind, expected] of cases) {
    assert.equal(clearsOnBackground(kind), expected, kind);
  }
});

test("a preview result is deferred only on a clearing platform while hidden", () => {
  const kinds: PlatformKind[] = ["ios", "android", "macos", "windows"];
  for (const kind of kinds) {
    assert.equal(defersPreviewResult(kind, false), false, `${kind} visible`);
    assert.equal(
      defersPreviewResult(kind, true),
      clearsOnBackground(kind),
      `${kind} hidden`,
    );
  }
});

test("unmount cancels the create preview, hidden or visible", () => {
  const cases: Array<[OnboardingMode | null, boolean]> = [
    ["create", true],
    ["import", false],
    [null, false],
  ];
  for (const [mode, expected] of cases) {
    assert.equal(cancelsPreviewOnUnmount(mode), expected, String(mode));
  }
});

test("back cancels only from the mnemonic view of a create flow", () => {
  const cases: Array<[number, OnboardingMode | null, boolean, boolean]> = [
    [1, "create", false, false],
    [2, "create", false, true],
    [2, "create", true, false],
    [2, "import", false, false],
    [2, "import", true, false],
    [2, null, false, false],
    [3, "create", false, false],
    [3, "create", true, false],
  ];
  for (const [step, mode, mnemonicSeen, expected] of cases) {
    assert.equal(
      cancelsPreviewOnBack(step, mode, mnemonicSeen),
      expected,
      `step ${step} ${String(mode)} seen=${mnemonicSeen}`,
    );
  }
});
