import assert from "node:assert/strict";
import test from "node:test";

import {
  settingsBackAction,
  subscribeSettingsBack,
  type SettingsPage,
} from "../src/settingsBack.ts";

test("the change-password form returns to Lock & password", () => {
  // The duress password is a dialog on Lock & password, not a page.
  assert.deepEqual(settingsBackAction("password"), {
    type: "page",
    page: "security",
  });
  // Security, blocked and permissions are direct children of the settings
  // root; the old standalone notifications page no longer exists.
  for (const page of ["security", "blocked", "permissions"] as const) {
    assert.deepEqual(settingsBackAction(page), {
      type: "page",
      page: "root",
    });
  }
  // Face ID Manage opens Lock & password from App permissions; backing out
  // returns to the page that opened it, while ordinary Security entry returns
  // to the settings root.
  assert.deepEqual(
    settingsBackAction("security", { securityReturn: "permissions" }),
    { type: "page", page: "permissions" },
  );
  assert.deepEqual(
    settingsBackAction("security", { securityReturn: "root" }),
    { type: "page", page: "root" },
  );
  assert.deepEqual(settingsBackAction("storage"), {
    type: "page",
    page: "root",
  });
  // Membership is a direct child of the root, like Storage — not a Security
  // subpage, so the ← button and the system back key must agree.
  assert.deepEqual(settingsBackAction("membership"), {
    type: "page",
    page: "root",
  });
  assert.deepEqual(settingsBackAction("about"), {
    type: "page",
    page: "root",
  });
  // The merged account page is a direct child of the root too.
  assert.deepEqual(settingsBackAction("account"), {
    type: "page",
    page: "root",
  });
});

test("root maps to the home action", () => {
  assert.deepEqual(settingsBackAction("root"), { type: "home" });
});

test("the subscription consumes page presses and can decline the root", () => {
  let handler: (() => boolean) | undefined;
  let page: SettingsPage = "permissions";
  const actions: string[] = [];
  let declineRoot = false;
  subscribeSettingsBack(
    (next) => {
      handler = next;
      return () => undefined;
    },
    () => page,
    (action) => {
      actions.push(JSON.stringify(action));
      return !(declineRoot && action.type === "home");
    },
  );
  assert.ok(handler);
  assert.equal(handler(), true);
  declineRoot = true;
  page = "root";
  assert.equal(handler(), false);
  assert.deepEqual(actions, [
    JSON.stringify({ type: "page", page: "root" }),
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
    () => true,
  );
  assert.equal(released, 0);
  stop();
  assert.equal(released, 1);
});
