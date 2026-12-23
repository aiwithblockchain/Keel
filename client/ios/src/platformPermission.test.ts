import assert from "node:assert/strict";
import test from "node:test";

import type { PermissionState } from "@keel/contracts";

import {
  isMissingPushCommandError,
  permissionState,
  toBiometryKind,
  toNotificationPermission,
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

test("notification permission maps contract statuses onto three push states", () => {
  const state = (status: PermissionState["status"]): PermissionState => ({
    kind: "notifications",
    status,
    supported: true,
    canRequest: status === "notDetermined",
  });
  assert.equal(toNotificationPermission(state("granted")), "granted");
  assert.equal(toNotificationPermission(state("limited")), "granted");
  assert.equal(toNotificationPermission(state("denied")), "denied");
  assert.equal(toNotificationPermission(state("restricted")), "denied");
  assert.equal(toNotificationPermission(state("notDetermined")), "undetermined");
  assert.equal(toNotificationPermission(state("unknown")), "undetermined");
});

test("microphone, faceId and cellularData rebuild contract rows", () => {
  assert.deepEqual(
    permissionState("microphone", "notDetermined", true, true, "microphone"),
    {
      kind: "microphone",
      status: "notDetermined",
      supported: true,
      canRequest: true,
    },
  );
  // Face ID hidden on non-Face-ID hardware.
  assert.deepEqual(
    permissionState("faceId", "unknown", false, false, "faceId"),
    {
      kind: "faceId",
      status: "unknown",
      supported: false,
      canRequest: false,
    },
  );
  // Cellular data is retired from shell/UI use (Q7 keeps the contract enum);
  // the shell reports it unsupported, and the adapter preserves that flag.
  assert.deepEqual(
    permissionState("cellularData", "unknown", false, false, "cellularData"),
    {
      kind: "cellularData",
      status: "unknown",
      supported: false,
      canRequest: false,
    },
  );
  // Photos stays unsupported so its row is hidden.
  assert.equal(
    permissionState("photos", "unknown", false, false, "photos").supported,
    false,
  );
});

test("only a missing push command may fall back to the permission bridge", () => {
  for (const error of [
    "Command push_set_enabled not found",
    "unknown command push_set_enabled",
    new Error("Command push_set_enabled does not exist"),
    { message: "push_set_enabled: not found" },
  ]) {
    assert.equal(isMissingPushCommandError(error), true, String(error));
  }
  for (const error of [
    "VAULT_LOCKED",
    "NETWORK_GATE_CLOSED",
    "permission denied",
    "Command permission_get not found",
    "",
    null,
    undefined,
    {},
    new Error("push_set_enabled failed"),
  ]) {
    assert.equal(isMissingPushCommandError(error), false, String(error));
  }
});
