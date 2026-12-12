import assert from "node:assert/strict";
import test from "node:test";

import {
  applySettingsBack,
  settingsBackAction,
  subscribeSettingsBack,
  type SettingsPage,
} from "../src/settingsBack.ts";

test("subpages go back to Security; Security and Storage go to root", () => {
  for (const page of ["permissions", "password", "duress", "blocked"] as const) {
    assert.deepEqual(settingsBackAction(page), {
      type: "page",
      page: "security",
    });
  }
  assert.deepEqual(settingsBackAction("security"), {
    type: "page",
    page: "root",
  });
  assert.deepEqual(settingsBackAction("storage"), {
    type: "page",
    page: "root",
  });
});

test("root leaves Settings through the home callback", () => {
  const calls: string[] = [];
  applySettingsBack(settingsBackAction("root"), {
    home: () => calls.push("home"),
    page: (page) => calls.push(`page:${page}`),
  });
  assert.deepEqual(calls, ["home"]);
  assert.deepEqual(settingsBackAction("root"), { type: "home" });
});

test("apply navigates subpages and never calls home", () => {
  const calls: string[] = [];
  const targets = {
    home: () => calls.push("home"),
    page: (page: SettingsPage) => calls.push(`page:${page}`),
  };
  applySettingsBack(settingsBackAction("permissions"), targets);
  applySettingsBack(settingsBackAction("security"), targets);
  assert.deepEqual(calls, ["page:security", "page:root"]);
});

test("the subscription always consumes the press and tracks the current page", () => {
  let handler: (() => boolean) | undefined;
  let page: SettingsPage = "permissions";
  const actions: string[] = [];
  subscribeSettingsBack(
    (next) => {
      handler = next;
      return () => undefined;
    },
    () => page,
    (action) => actions.push(JSON.stringify(action)),
  );
  assert.ok(handler);
  assert.equal(handler(), true);
  page = "root";
  assert.equal(handler(), true);
  assert.deepEqual(actions, [
    JSON.stringify({ type: "page", page: "security" }),
    JSON.stringify({ type: "home" }),
  ]);
});

test("unsubscribing releases the platform handler", () => {
  let released = 0;
  const stop = subscribeSettingsBack(
    () => () => {
      released += 1;
    },
    () => "root",
    () => undefined,
  );
  assert.equal(released, 0);
  stop();
  assert.equal(released, 1);
});
