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

test("background clearing: only the iOS shell keeps the flow", () => {
  const cases: Array<[PlatformKind, boolean]> = [
    ["ios", false],
    ["android", true],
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

test("back cancels only from the mnemonic step of a create flow", () => {
  const cases: Array<[number, OnboardingMode | null, boolean]> = [
    [1, "create", false],
    [2, "create", true],
    [2, "import", false],
    [2, null, false],
    [3, "create", false],
  ];
  for (const [step, mode, expected] of cases) {
    assert.equal(
      cancelsPreviewOnBack(step, mode),
      expected,
      `step ${step} ${String(mode)}`,
    );
  }
});
