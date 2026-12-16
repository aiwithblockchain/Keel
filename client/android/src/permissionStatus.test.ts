import assert from "node:assert/strict";
import test from "node:test";

import { permissionStatus } from "./permissionStatus.ts";

test("permissionStatus passes known statuses through", () => {
  for (const value of [
    "notDetermined",
    "granted",
    "denied",
    "restricted",
    "limited",
    "unknown",
  ]) {
    assert.equal(permissionStatus(value), value);
  }
});

test("permissionStatus maps anything else to unknown", () => {
  assert.equal(permissionStatus("busy"), "unknown");
  assert.equal(permissionStatus(""), "unknown");
  assert.equal(permissionStatus("GRANTED"), "unknown");
});
