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
const appTabs = source("../src/AppTabs.tsx");
const chats = source("../src/ChatsScreen.tsx");

const ids = SETTINGS_SECTIONS.map((section) => section.id);

test("the root keeps five blocks in the fixed order with their rows", () => {
  assert.deepEqual(ids, ["membership", "general", "security", "help", "about"]);

  const rowIds = (id: (typeof ids)[number]) =>
    SETTINGS_SECTIONS.find((section) => section.id === id)!.entries.map(
      (entry) => entry.id,
    );

  assert.deepEqual(rowIds("membership"), ["membership"]);
  assert.deepEqual(rowIds("general"), ["storage"]);
  assert.deepEqual(rowIds("security"), ["security"]);
  assert.deepEqual(rowIds("help"), [
    "support",
    "reportAbuse",
    "communityReporting",
  ]);
  assert.deepEqual(rowIds("about"), ["about"]);

  // No sixth group, no collapse, no search.
  assert.equal(SETTINGS_SECTIONS.length, 5);
  assert.ok(!settings.includes("collapse"));
  assert.ok(!settings.includes("search"));
  // Each group head is a real heading, not a styled div.
  assert.match(settings, /<h2 className="settings-group-head">/);
});

test("placeholder rows and the storage off-cut section are gone", () => {
  for (const section of SETTINGS_SECTIONS) {
    for (const entry of section.entries) {
      const kind: string = entry.kind;
      assert.notEqual(kind, "pending");
    }
  }
  assert.ok(!sections.includes('id: "appearance"'));
  assert.ok(!sections.includes('id: "disappearing"'));
  assert.ok(!sections.includes('id: "push"'));
  assert.ok(!sections.includes('id: "preview"'));
  assert.ok(!sections.includes('id: "sound"'));
  // Storage is a row of General now, not a section below the groups.
  assert.ok(!settings.includes("settings-storage"));
});

test("the root renders the account card and never the address block", () => {
  assert.match(settings, /className="settings-account"/);
  assert.match(settings, /className="settings-account-main"/);
  // §6.1: empty nickname shows You; the badge follows the membership phase.
  assert.match(settings, /t\.settings\.account\.you/);
  assert.match(
    settings,
    /tier-badge \$\{membershipActive \? "plus" : "free"\}/,
  );
  assert.match(settings, /t\.settings\.account\.plus/);
  assert.match(settings, /t\.settings\.account\.free/);
  // Root must not show address, Copy/QR, export or delete (§6.1). The copy
  // helper itself is present for the external-link fallback; the address block
  // markers stay out of the root, and the account page keeps them.
  assert.ok(!settings.includes("settings-address"));
  assert.ok(!settings.includes("t.account.addressGroup"));
  assert.ok(!settings.includes("t.account.qrTitle"));
  assert.ok(!settings.includes("displayAddress("));
  assert.match(account, /settings-address/);
  assert.match(account, /t\.account\.addressGroup/);
});

test("the About group collapses to one row that opens the About page", () => {
  const about = SETTINGS_SECTIONS.find((section) => section.id === "about")!;
  assert.equal(about.entries.length, 1);
  const row = about.entries[0];
  assert.equal(row.kind, "page");
  if (row.kind === "page") {
    assert.equal(row.id, "about");
    assert.equal(row.page, "about");
    assert.equal(row.value, "version");
  }
  assert.match(settings, /page === "about"/);
  assert.match(settings, /t\.settings\.aboutPage\.version/);
  assert.match(settings, /setDoc\("productBoundary"\)/);
  // Version row is brand-named under a VERSION heading, not "Version" twice.
  assert.match(settings, /\{t\.brand\}/);
  // About headings share the root's heading element and style.
  assert.match(
    settings,
    /<h2 className="settings-group-head">\s*\{t\.settings\.aboutPage\.version\}/,
  );
  assert.match(
    settings,
    /<h2 className="settings-group-head">\{t\.settings\.aboutPage\.legal\}<\/h2>/,
  );
  assert.match(
    settings,
    /<h2 className="settings-group-head">\s*\{t\.settings\.aboutPage\.product\}/,
  );
  // Final document labels, not the old internal wording.
  assert.match(STRINGS.en.settings.rows.about, /About Keel/);
  assert.match(STRINGS.en.settings.rows.productBoundary, /What Keel is/);
  assert.equal(STRINGS.en.settings.rows.terms, "Terms of Service");
  assert.equal(STRINGS.en.settings.rows.privacy, "Privacy Policy");
});

test("Lock now leaves Settings for the Chats header", () => {
  assert.ok(!settings.includes("t.settings.account.lockNow"));
  assert.ok(!settings.includes("settings-account-lock"));
  assert.ok(!settings.includes('vaultLock("manual")'));
  assert.ok(!account.includes("lockNow"));
  // Chats header button + shell overlay.
  assert.match(chats, /aria-label=\{t\.settings\.account\.lockNow\}/);
  assert.match(chats, /className="icon-btn chats-lock"/);
  assert.match(chats, /onLockNow/);
  assert.match(appTabs, /lockVault\(core\)/);
  assert.match(appTabs, /role="alertdialog"/);
  assert.match(appTabs, /t\.settings\.account\.lockStuckTitle/);
  // A failed lock swallows system back until a retry succeeds.
  assert.match(
    appTabs,
    /if \(lockFailedRef\.current\) \{\s*return true;\s*\}/,
  );
  // Keyboard and screen readers are blocked too: panels and tab bar go inert
  // and focus sits on the retry button.
  assert.match(appTabs, /inert=\{lockFailed\}/);
  assert.match(appTabs, /lockRetryRef\.current\?\.focus\(\)/);
  assert.match(appTabs, /ref=\{lockRetryRef\}/);
  // Tab stays inside the overlay, whose only control is the retry button.
  assert.match(appTabs, /event\.key !== "Tab"/);
  const overlayStart = appTabs.indexOf("{lockFailed ? (");
  const overlayEnd = appTabs.indexOf(") : null}", overlayStart);
  assert.ok(overlayStart > 0 && overlayEnd > overlayStart);
  const overlay = appTabs.slice(overlayStart, overlayEnd);
  assert.equal((overlay.match(/<button/g) ?? []).length, 1);
  assert.match(overlay, /lockStuckRetry/);
  assert.ok(!overlay.includes("close"));
});

test("the membership row labels the phase's action", () => {
  assert.match(settings, /t\.settings\.rows\.manage/);
  assert.match(settings, /t\.settings\.rows\.upgrade/);
  for (const locale of ["en", "zh-Hans"] as const) {
    assert.ok(STRINGS[locale].settings.rows.manage.length > 0);
    assert.ok(STRINGS[locale].settings.rows.upgrade.length > 0);
  }
});

test("the About page lists its four rows in order", () => {
  assert.match(settings, /\["terms", "privacy", "licenses"\] as const/);
  const start = settings.indexOf('{page === "about" ? (');
  const end = settings.indexOf('page === "account"', start);
  assert.ok(start > 0 && end > start);
  const about = settings.slice(start, end);
  assert.ok(about.indexOf("terms") < about.indexOf("privacy"));
  assert.ok(about.indexOf("privacy") < about.indexOf("licenses"));
  assert.ok(about.indexOf("licenses") < about.indexOf("productBoundary"));
});

test("external rows name where the link goes", () => {
  const entries = SETTINGS_SECTIONS.flatMap((section) => section.entries);
  const support = entries.find((entry) => entry.id === "support")!;
  const abuse = entries.find((entry) => entry.id === "reportAbuse")!;
  assert.equal(support.kind, "external");
  assert.equal(abuse.kind, "external");
  if (support.kind === "external" && abuse.kind === "external") {
    assert.equal(support.value, "keel.dessage.org");
    assert.equal(abuse.value, "omniwin@dessage.org");
  }
  assert.match(settings, /className="settings-value link"/);
});

test("Log out lives on the account page, not in the security registry", () => {
  for (const section of SETTINGS_SECTIONS) {
    for (const entry of section.entries) {
      assert.notEqual(entry.id, "logout");
      assert.notEqual((entry as { kind: string }).kind, "action");
    }
  }
  // The account page owns the confirmation, the failure copy and the lock.
  assert.match(account, /core\.sessionLogout\(\)/);
  assert.match(account, /t\.settings\.logoutConfirmTitle/);
  assert.match(account, /t\.settings\.logoutFailed/);
  assert.match(account, /t\.settings\.account\.lockFailed/);
  assert.match(account, /lockVault\(core\)/);
  // Only a signed-in session sees the row.
  assert.match(account, /loggedIn \? \(/);
  assert.ok(!settings.includes("logoutConfirmTitle"));
  assert.ok(!settings.includes("sessionLogout"));
});

test("the account page keeps the address, recovery and danger rows", () => {
  // One address block, displayed uppercase; Copy and the QR sheet share the
  // canonical lowercase value the kernel handed us.
  assert.match(account, /\{displayAddress\(address\)\}/);
  assert.match(account, /copyAddressText\(address\)/);
  assert.ok(!account.includes("copyAddressText(displayAddress"));
  assert.ok(!settings.includes("displayAddress("));

  // Nickname edits inline, empty falls back to You, and the counter is n/24.
  assert.match(account, /t\.settings\.account\.you/);
  assert.match(account, /t\.profile\.nicknameCount\(count\)/);
  assert.match(account, /t\.account\.changeNickname/);
  assert.match(account, /t\.account\.changeAvatar/);

  // Recovery rows: both say "Requires password"; the E2 flow lands behind
  // the export callback, so the value never changes.
  assert.equal(account.match(/t\.account\.requiresPassword/g)?.length, 2);
  assert.match(account, /onExport\("mnemonic"\)/);
  assert.match(account, /onExport\("walletKey"\)/);

  // Delete is a danger row; logout keeps its muted value.
  assert.match(account, /className="settings-row danger"/);
  assert.match(account, /t\.account\.logoutKeeps/);
  assert.match(account, /t\.account\.deleteEntry/);

  // The merged profile page is gone: the root card opens the account.
  assert.ok(!settings.includes('page === "profile"'));
  assert.match(settings, /onClick=\{\(\) => setPage\("account"\)\}/);
});

test("security and privacy hosts three labelled sub-groups", () => {
  assert.match(settings, /t\.settings\.securityGroups\.lock/);
  assert.match(settings, /t\.settings\.securityGroups\.privacy/);
  assert.match(settings, /t\.settings\.securityGroups\.system/);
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

test("the five groups and their labels exist in both locales", () => {
  for (const locale of ["en", "zh-Hans"] as const) {
    const t = STRINGS[locale];
    for (const section of SETTINGS_SECTIONS) {
      assert.ok(section.title(t).length > 0, `${locale} ${section.id} title`);
    }
    for (const value of [
      t.settings.account.you,
      t.settings.account.free,
      t.settings.account.plus,
      t.settings.account.lockStuckTitle,
      t.settings.account.lockStuckBody,
      t.settings.account.lockStuckRetry,
      t.settings.rows.about,
      t.settings.rows.communityReporting,
      t.settings.aboutPage.version,
      t.settings.aboutPage.legal,
      t.settings.aboutPage.product,
      t.settings.docs.communityReporting.title,
      t.settings.docs.communityReporting.body,
      t.settings.securityGroups.lock,
      t.settings.securityGroups.privacy,
      t.settings.securityGroups.system,
      t.settings.appLock,
    ]) {
      assert.ok(value.length > 0, `${locale} settings string is empty`);
    }
  }
});
