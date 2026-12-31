import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  installFocusModality,
  markPointerModality,
} from "../src/focusModality.ts";

function fakeDocument() {
  const classes = new Set<string>();
  const listeners = new Map<string, Set<() => void>>();
  const doc = {
    documentElement: {
      classList: {
        add: (name: string) => classes.add(name),
        remove: (name: string) => classes.delete(name),
        contains: (name: string) => classes.has(name),
      },
    },
    addEventListener(type: string, fn: () => void) {
      const set = listeners.get(type) ?? new Set<() => void>();
      set.add(fn);
      listeners.set(type, set);
    },
    removeEventListener(type: string, fn: () => void) {
      listeners.get(type)?.delete(fn);
    },
    dispatch(type: string) {
      for (const fn of listeners.get(type) ?? []) {
        fn();
      }
    },
    listenerCount() {
      let count = 0;
      for (const set of listeners.values()) {
        count += set.size;
      }
      return count;
    },
  };
  return doc;
}

test("pointer input keeps the focus ring off until a key is pressed", () => {
  const doc = fakeDocument();
  const cleanup = installFocusModality(doc as unknown as Document);
  doc.dispatch("pointerdown");
  assert.ok(doc.documentElement.classList.contains("keel-pointer-modality"));
  doc.dispatch("keydown");
  assert.ok(!doc.documentElement.classList.contains("keel-pointer-modality"));
  doc.dispatch("touchstart");
  assert.ok(doc.documentElement.classList.contains("keel-pointer-modality"));
  cleanup();
  assert.equal(doc.listenerCount(), 0);
});

test("native taps mark pointer modality for the replayed web click", () => {
  const doc = fakeDocument();
  markPointerModality(doc as unknown as Document);
  assert.ok(doc.documentElement.classList.contains("keel-pointer-modality"));
});

test("pointer sessions suppress the focus ring in CSS", () => {
  const styles = readFileSync(
    new URL("../src/styles.css", import.meta.url),
    "utf8",
  );
  assert.match(
    styles,
    /html\.keel-pointer-modality\s+:is\([^)]*\):focus-visible\s*\{\s*outline:\s*none;\s*\}/,
  );
});

test("the iOS native action bridge and the app root wire the modality", () => {
  const nativeChrome = readFileSync(
    new URL("../src/nativeChrome.ts", import.meta.url),
    "utf8",
  );
  const action = nativeChrome.slice(
    nativeChrome.indexOf("function handleNativeAction"),
    nativeChrome.indexOf("export function attachNativeChrome"),
  );
  assert.match(action, /markPointerModality\(document\);/);
  const app = readFileSync(
    new URL("../src/KeelApp.tsx", import.meta.url),
    "utf8",
  );
  assert.match(app, /return installFocusModality\(document\);/);
});
