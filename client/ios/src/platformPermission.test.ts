import assert from "node:assert/strict";
import test from "node:test";

import {
  permissionState,
  toBiometryKind,
  toPermissionKind,
  toPermissionStatus,
} from "./platform.ts";

test("permission statuses pass through only inside the contract's set", () => {
  for (const status of [
    "notDetermined",
    "granted",
    "denied",
    "restricted",
    // A real value: iOS "selected photos" access. The whitelist must carry
    // every contract value even while the picker flow cannot produce it.
    "limited",
  ] as const) {
    assert.equal(toPermissionStatus(status), status);
  }
  // "unknown" is produced by the default branch, never trusted from upstream.
  assert.equal(toPermissionStatus("unknown"), "unknown");
  assert.equal(toPermissionStatus("some_future_status"), "unknown");
  assert.equal(toPermissionStatus("Granted"), "unknown");
});

test("an unrecognised kind falls back to the requested one", () => {
  assert.equal(toPermissionKind("camera", "photos"), "camera");
  assert.equal(toPermissionKind("some_future_kind", "photos"), "photos");
});

test("an unrecognised kind is forced unsupported so no row renders", () => {
  const known = permissionState("camera", "granted", true, false, "camera");
  assert.deepEqual(known, {
    kind: "camera",
    status: "granted",
    supported: true,
    canRequest: false,
  });

  // Even a shell that claims support must not surface a row the UI cannot
  // classify.
  const unknown = permissionState(
    "some_future_kind",
    "granted",
    true,
    false,
    "camera",
  );
  assert.equal(unknown.kind, "camera");
  assert.equal(unknown.supported, false);
  assert.equal(unknown.status, "granted");
});

test("biometry kind passes only the contract literals", () => {
  assert.equal(toBiometryKind("face"), "face");
  assert.equal(toBiometryKind("touch"), "touch");
  assert.equal(toBiometryKind("none"), "none");
  for (const raw of [
    "Face",
    "optic",
    "Touch ID",
    "",
    null,
    undefined,
    42,
    {},
  ]) {
    assert.equal(toBiometryKind(raw), "none");
  }
});
