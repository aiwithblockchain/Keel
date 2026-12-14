import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { SETTINGS_SECTIONS } from "../src/settingsSections.ts";
import { STRINGS } from "../src/i18n.ts";

function source(path: string): string {
  return readFileSync(new URL(path, import.meta.url), "utf8");
}

const settings = source("../src/SettingsScreen.tsx");
const account = source("../src/AccountPage.tsx");
const sections = source("../src/settingsSections.ts");

const ids = SETTINGS_SECTIONS.map((section) => section.id);

test("the root keeps the six groups in the fixed order with their rows", () => {
  assert.deepEqual(ids, [
    "general",
    "security",
    "notifications",
    "membership",
    "help",
    "about",
  ]);

  const rowIds = (id: (typeof ids)[number]) =>
    SETTINGS_SECTIONS.find((section) => section.id === id)!.entries.map(
      (entry) => entry.id,
    );

  assert.deepEqual(rowIds("general"), ["appearance", "disappearing"]);
  assert.deepEqual(rowIds("security"), ["security", "logout"]);
  assert.deepEqual(rowIds("notifications"), ["push", "preview", "sound"]);
  assert.deepEqual(rowIds("membership"), ["membership"]);
  assert.deepEqual(rowIds("help"), [
    "support",
    "reportAbuse",
    "communityGuidelines",
    "howReportingWorks",
  ]);
  assert.deepEqual(rowIds("about"), [
    "version",
    "terms",
    "privacy",
    "licenses",
    "productBoundary",
  ]);

  // No seventh group, no collapse, no search.
  assert.equal(SETTINGS_SECTIONS.length, 6);
  assert.ok(!settings.includes("collapse"));
  assert.ok(!settings.includes("search"));
  // Each group head is a real heading, not a styled div.
  assert.match(settings, /<h2 className="settings-group-head">/);
});

test("the root renders the account card and never the address block", () => {
  assert.match(settings, /className="settings-account"/);
  assert.match(settings, /className="settings-account-main"/);
  // §6.1: empty nickname shows You and a Free badge; the card opens the page.
  assert.match(settings, /t\.settings\.account\.you/);
  assert.match(settings, /tier-badge free/);
  assert.match(settings, /setPage\("account"\)/);
  // Root must not show address, Copy/QR, export or delete (§6.1). The copy
  // helper itself is present for the external-link fallback; the address block
  // markers stay out of the root, and the account page keeps them.
  assert.ok(!settings.includes("settings-address"));
  assert.ok(!settings.includes("t.account.addressTitle"));
  assert.ok(!settings.includes("displayAddress("));
  assert.match(account, /settings-address/);
  assert.match(account, /t\.account\.addressTitle/);
  assert.ok(!settings.includes("deleteEntry"));
  assert.ok(!settings.includes("accountDelete"));
  assert.ok(!settings.includes("QRCode"));
  assert.ok(!settings.includes("showQr"));
  // Storage sits apart from the six groups (ui.md:790), behind a divider.
  assert.match(settings, /className="settings-section settings-storage"/);
});

test("lock now is a one-tap hard lock on the card, not navigation", () => {
  assert.match(settings, /t\.settings\.account\.lockNow/);
  assert.match(settings, /core\.vaultLock\("manual"\)/);
  assert.match(
    settings,
    /await attempt\(\)\.catch\(\(\) => attempt\(\)\);\s*onLocked\?\.\(\);/,
  );
  // The account page no longer carries a Lock now row.
  assert.ok(!account.includes("lockNow"));
});

test("pending rows render disabled with a coming later tag", () => {
  for (const section of SETTINGS_SECTIONS) {
    for (const entry of section.entries) {
      if (entry.kind !== "pending") {
        continue;
      }
      assert.ok(entry.label(STRINGS.en).length > 0);
      assert.ok(entry.label(STRINGS["zh-Hans"]).length > 0);
    }
  }
  assert.match(settings, /entry\.kind === "pending"/);
  assert.match(settings, /disabled\s*\n\s*aria-disabled="true"/);
  assert.match(settings, /t\.settings\.account\.comingLater/);
  // Demo mode belongs to the demo package only and is not registered here.
  assert.ok(!sections.includes('id: "demoMode"'));
});

test("the security group's Log out only shows while signed in", () => {
  const logout = SETTINGS_SECTIONS.find(
    (section) => section.id === "security",
  )!.entries.find((entry) => entry.kind === "action")!;
  assert.equal(logout.kind, "action");
  if (logout.kind === "action") {
    assert.equal(logout.action, "logout");
    assert.equal(logout.requiresSession, true);
  }
  assert.match(settings, /entry\.requiresSession && !loggedIn/);
  assert.match(settings, /setConfirmingLogout\(true\)/);
  // The existing confirmation dialog and failure copy stay in place.
  assert.match(settings, /t\.settings\.logoutConfirmTitle/);
  assert.match(settings, /t\.settings\.logoutFailed/);
});

test("security and privacy hosts three labelled sub-groups", () => {
  assert.match(settings, /t\.settings\.securityGroups\.lock/);
  assert.match(settings, /t\.settings\.securityGroups\.privacy/);
  assert.match(settings, /t\.settings\.securityGroups\.system/);
  // App lock exists as a disabled row; the working rows keep their commands.
  assert.match(settings, /t\.settings\.appLock/);
  assert.match(settings, /t\.settings\.biometrics/);
  assert.match(settings, /t\.settings\.changePassword/);
  assert.match(settings, /t\.settings\.duressPassword/);
  assert.match(settings, /t\.settings\.blockedAccounts/);
  assert.match(settings, /t\.settings\.permissions/);
  // Lock group first, then Privacy, then System permissions in DOM order.
  const lock = settings.indexOf("securityGroups.lock");
  const privacy = settings.indexOf("securityGroups.privacy");
  const system = settings.indexOf("securityGroups.system");
  assert.ok(lock > 0 && lock < privacy && privacy < system);
});

test("the six groups and their labels exist in both locales", () => {
  for (const locale of ["en", "zh-Hans"] as const) {
    const t = STRINGS[locale];
    for (const section of SETTINGS_SECTIONS) {
      assert.ok(section.title(t).length > 0, `${locale} ${section.id} title`);
    }
    for (const value of [
      t.settings.account.you,
      t.settings.account.free,
      t.settings.account.plus,
      t.settings.account.lockNow,
      t.settings.account.comingLater,
      t.settings.securityGroups.lock,
      t.settings.securityGroups.privacy,
      t.settings.securityGroups.system,
      t.settings.appLock,
    ]) {
      assert.ok(value.length > 0, `${locale} settings string is empty`);
    }
  }
});
