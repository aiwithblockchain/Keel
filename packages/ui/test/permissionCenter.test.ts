import assert from "node:assert/strict";
import test from "node:test";

import type { PermissionState } from "@keel/contracts";

import {
  PERMISSION_ROWS,
  canRequestPermission,
  permissionRowAction,
  visiblePermissionRows,
} from "../src/permissionCenter.ts";

function state(
  overrides: Partial<PermissionState> & Pick<PermissionState, "kind">,
): PermissionState {
  return {
    status: "unknown",
    supported: true,
    canRequest: false,
    ...overrides,
  };
}

test("unsupported rows are hidden", () => {
  const rows = visiblePermissionRows([
    state({ kind: "notifications", status: "granted", canRequest: false }),
    state({ kind: "camera", supported: false }),
    state({ kind: "photos", supported: false }),
    state({ kind: "microphone", supported: false }),
  ]);
  assert.deepEqual(
    rows.map((row) => row.kind),
    ["notifications"],
  );
});

test("only a not-determined notification row can request", () => {
  assert.equal(
    permissionRowAction(
      state({ kind: "notifications", status: "notDetermined", canRequest: true }),
    ),
    "request",
  );
  assert.equal(
    canRequestPermission(
      state({ kind: "notifications", status: "granted", canRequest: true }),
    ),
    false,
  );
  assert.equal(
    permissionRowAction(
      state({ kind: "notifications", status: "denied", canRequest: true }),
    ),
    "settings",
  );
  assert.equal(
    permissionRowAction(state({ kind: "notifications", status: "granted" })),
    "none",
  );
});

test("push controls keep the App permissions notifications row read-only", () => {
  const undecided = state({
    kind: "notifications",
    status: "notDetermined",
    canRequest: true,
  });
  // Legacy path (no push commands) still offers the request action.
  assert.equal(permissionRowAction(undecided), "request");
  assert.equal(
    permissionRowAction(undecided, { pushControlsSupported: true }),
    "none",
  );
  assert.equal(
    permissionRowAction(
      state({ kind: "notifications", status: "denied", canRequest: true }),
      { pushControlsSupported: true },
    ),
    "settings",
  );
  // Non-notification rows keep their existing request behavior.
  assert.equal(
    permissionRowAction(
      state({ kind: "camera", status: "notDetermined", canRequest: true }),
      { pushControlsSupported: true },
    ),
    "request",
  );
});

test("Face ID is never requested: manage unless denied or restricted", () => {
  assert.equal(
    permissionRowAction(state({ kind: "faceId", status: "granted" })),
    "manage",
  );
  assert.equal(
    permissionRowAction(
      state({ kind: "faceId", status: "notDetermined", canRequest: true }),
    ),
    "manage",
  );
  assert.equal(
    permissionRowAction(
      state({ kind: "faceId", status: "denied", canRequest: true }),
    ),
    "settings",
  );
  assert.equal(
    permissionRowAction(state({ kind: "faceId", status: "restricted" })),
    "settings",
  );
  assert.equal(
    canRequestPermission(
      state({ kind: "faceId", status: "notDetermined", canRequest: true }),
    ),
    false,
  );
});

test("cellular data is never requestable, even if a shell says otherwise", () => {
  assert.equal(
    permissionRowAction(state({ kind: "cellularData", status: "unknown" })),
    "settings",
  );
  assert.equal(
    permissionRowAction(
      state({ kind: "cellularData", status: "notDetermined", canRequest: true }),
    ),
    "settings",
  );
  assert.equal(
    canRequestPermission(
      state({ kind: "cellularData", status: "notDetermined", canRequest: true }),
    ),
    false,
  );
});

test("unsupported rows have no action", () => {
  assert.equal(
    permissionRowAction(state({ kind: "camera", supported: false })),
    "none",
  );
});

test("the camera row ships with E3 and mirrors the scanner", () => {
  assert.ok(PERMISSION_ROWS.includes("camera"));
  assert.equal(
    permissionRowAction(
      state({ kind: "camera", status: "notDetermined", canRequest: true }),
    ),
    "request",
  );
  // An allowed camera has no action; only a refusal sends the user to settings.
  assert.equal(
    permissionRowAction(state({ kind: "camera", status: "granted" })),
    "none",
  );
  assert.equal(
    permissionRowAction(state({ kind: "camera", status: "denied" })),
    "settings",
  );
  assert.equal(
    permissionRowAction(state({ kind: "camera", status: "restricted" })),
    "settings",
  );
  assert.equal(
    permissionRowAction(
      state({ kind: "camera", status: "notDetermined", canRequest: false }),
    ),
    "settings",
  );
});
