import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import type { PermissionState, PermissionStatus } from "@keel/contracts";

import {
  APPEARANCE_OPTIONS,
  APPEARANCE_SETTING_ENABLED,
  SETTINGS_SECTIONS,
  biometryLabel,
  buildSettingsSections,
  normalizeBiometryKind,
  notificationRootValue,
  notificationRowKind,
  pushRootValue,
  readBiometryKind,
} from "../src/settingsSections.ts";
import { settingsBackAction } from "../src/settingsBack.ts";
import { DEFAULT_THEME_PREFERENCE } from "../src/theme.ts";
import { STRINGS } from "../src/i18n.ts";

function source(path: string): string {
  return readFileSync(new URL(path, import.meta.url), "utf8");
}

const settings = source("../src/SettingsScreen.tsx");
const keelApp = source("../src/KeelApp.tsx");
const account = source("../src/AccountPage.tsx");
const sections = source("../src/settingsSections.ts");
const appTabs = source("../src/AppTabs.tsx");
const chats = source("../src/ChatsScreen.tsx");

const ids = SETTINGS_SECTIONS.map((section) => section.id);

test("the root keeps four blocks in the fixed order with their rows", () => {
  assert.deepEqual(ids, ["membership", "general", "security", "help"]);

  const rowIds = (id: (typeof ids)[number]) =>
    SETTINGS_SECTIONS.find((section) => section.id === id)!.entries.map(
      (entry) => entry.id,
    );

  assert.deepEqual(rowIds("membership"), ["membership"]);
  assert.deepEqual(rowIds("general"), [
    "appearance",
    "notifications",
    "storage",
    "permissions",
  ]);
  assert.deepEqual(rowIds("security"), ["security", "disappearing", "blocked"]);
  assert.deepEqual(rowIds("help"), [
    "support",
    "reportAbuse",
    "communityReporting",
    "terms",
    "privacy",
    "about",
  ]);

  // No fifth group, no collapse, no search.
  assert.equal(SETTINGS_SECTIONS.length, 4);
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
  assert.equal(APPEARANCE_SETTING_ENABLED, true);
  assert.ok(
    SETTINGS_SECTIONS.some((section) =>
      section.entries.some((entry) => entry.id === "appearance"),
    ),
  );
  assert.ok(!SETTINGS_SECTIONS.some((section) => (section.id as string) === "disappearing"));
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
    /tier-badge \$\{membershipChecking \? "checking" : membershipActive \? "plus" : "free"\}/,
  );
  assert.match(settings, /membershipT\.badgeChecking/);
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

test("About is one row at the end of Help & legal that opens the About page", () => {
  const help = SETTINGS_SECTIONS.find((section) => section.id === "help")!;
  const row = help.entries[help.entries.length - 1];
  assert.equal(row.kind, "page");
  if (row.kind === "page") {
    assert.equal(row.id, "about");
    assert.equal(row.page, "about");
    assert.equal(row.value, "version");
  }
  assert.match(settings, /page === "about"/);
  assert.match(settings, /t\.settings\.aboutPage\.version/);
  assert.match(settings, /openDoc\("productBoundary"\)/);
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
  // Help group title replaces the old About group label.
  assert.equal(STRINGS.en.settings.groups.help, "Help & legal");
  assert.equal(STRINGS["zh-Hans"].settings.groups.help, "帮助与法律");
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
  assert.match(appTabs, /inert=\{lockFailed \|\| modalOpen\}/);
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

test("the membership row shows plan status, never a price", () => {
  // Membership root row value is only Free or the plan end wording; price
  // appears only on the membership page. Brass marks only active membership.
  assert.doesNotMatch(settings, /t\.settings\.rows\.manage/);
  assert.doesNotMatch(settings, /t\.settings\.rows\.upgrade/);
  assert.match(settings, /membershipT\.memberUntil\(/);
  assert.match(settings, /membershipT\.endsInDays\(membershipDaysLeft\)/);
  assert.match(settings, /membershipT\.checkingValue/);
  assert.match(settings, /t\.settings\.account\.free/);
  assert.match(settings, /const membershipChecking = membershipPhaseNow === "unknown";/);
  assert.match(settings, /const membershipActive = membershipPhaseNow === "active";/);
  assert.doesNotMatch(settings, /membershipT\.fromPrice/);
  assert.match(
    settings,
    /entry\.value === "membership" && membershipActive \? " brass" : ""/,
    "brass only marks an active membership; Free stays neutral",
  );
  assert.match(
    settings,
    /case "membership":\s*return membershipT\.pageTitle;/,
    "the page title reuses the membership strings already built",
  );
  for (const locale of ["en", "zh-Hans"] as const) {
    assert.ok(STRINGS[locale].settings.rows.membership.length > 0);
  }
});

test("the About page keeps version, licenses and product, not terms/privacy", () => {
  assert.match(settings, /openDoc\("licenses"\)/);
  const start = settings.indexOf('{page === "about" ? (');
  const end = settings.indexOf('page === "account"', start);
  assert.ok(start > 0 && end > start);
  const about = settings.slice(start, end);
  assert.ok(!about.includes('"terms"'));
  assert.ok(!about.includes('"privacy"'));
  assert.ok(about.indexOf("licenses") < about.indexOf("productBoundary"));
  // Terms and Privacy are direct rows in Help & legal now.
  const help = SETTINGS_SECTIONS.find((section) => section.id === "help")!;
  const terms = help.entries.find((entry) => entry.id === "terms")!;
  const privacy = help.entries.find((entry) => entry.id === "privacy")!;
  assert.equal(terms.kind, "document");
  assert.equal(privacy.kind, "document");
  if (terms.kind === "document" && privacy.kind === "document") {
    assert.equal(terms.doc, "terms");
    assert.equal(privacy.doc, "privacy");
  }
  // Membership page keeps its own Terms/Privacy links.
  assert.match(settings, /<MembershipPage[\s\S]*?onOpenDoc=\{openDoc\}/);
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
  // Closing the confirmation returns focus to the row that opened it, like the
  // QR, biometric, duress, doc and link dialogs.
  assert.match(
    account,
    /const logoutReturnRef = useRef<HTMLElement \| null>\(null\)/,
  );
  assert.match(account, /function openLogout\(\): void/);
  assert.match(account, /function closeLogout\(\): void/);
  assert.match(account, /onClick=\{openLogout\}/);
  assert.match(account, /onClick=\{closeLogout\}/);
  assert.match(account, /logoutReturnRef\.current\?\.focus\(\)/);
  assert.ok(!settings.includes("logoutConfirmTitle"));
  assert.ok(!settings.includes("sessionLogout"));
});

test("the account page keeps address and danger rows; recovery needs onExport", () => {
  // One address block, displayed uppercase; Copy and the QR sheet share the
  // canonical lowercase value the kernel handed us.
  assert.match(account, /\{displayAddress\(address\)\}/);
  assert.match(account, /copyAddressText\(address\)/);
  assert.ok(!account.includes("copyAddressText(displayAddress"));
  assert.ok(!settings.includes("displayAddress("));

  // Nickname edits inline, empty falls back to the shared peer title (trimmed
  // nickname or short address), and the counter is n/24.
  assert.match(account, /peerTitle\(nickname \?\? undefined, address\)/);
  assert.doesNotMatch(account, /t\.settings\.account\.you/);
  assert.match(account, /t\.profile\.nicknameCount\(count\)/);
  assert.match(account, /t\.account\.changeNickname/);
  assert.match(account, /t\.account\.changeAvatar/);

  // Recovery renders only when the E2 export callback is wired; both rows say
  // "Requires password" and the value never changes.
  const exportStart = account.indexOf("{onExport ? (");
  assert.ok(exportStart > 0, "the recovery group is conditional on onExport");
  const exportEnd = account.indexOf(") : null}", exportStart);
  assert.ok(exportEnd > exportStart, "the conditional group closes");
  const recovery = account.slice(exportStart, exportEnd);
  assert.match(recovery, /t\.account\.exportTitle/);
  assert.equal(recovery.match(/t\.account\.requiresPassword/g)?.length, 2);
  assert.match(recovery, /onExport\("mnemonic"\)/);
  assert.match(recovery, /onExport\("walletKey"\)/);

  // Delete is a danger row; logout keeps its muted value.
  assert.match(account, /className="settings-row danger"/);
  assert.match(account, /t\.account\.logoutKeeps/);
  assert.match(account, /t\.account\.deleteEntry/);

  // The merged profile page is gone: the root card opens the account.
  assert.ok(!settings.includes('page === "profile"'));
  assert.match(settings, /onClick=\{\(\) => setPage\("account"\)\}/);
});

test("the security group has lock, disappearing and blocked rows", () => {
  const security = SETTINGS_SECTIONS.find(
    (section) => section.id === "security",
  )!;
  assert.equal(security.entries.length, 3);
  const [lock, disappearing, blocked] = security.entries;
  assert.equal(lock.kind, "page");
  assert.equal(disappearing.kind, "expiry");
  assert.equal(blocked.kind, "page");
  if (lock.kind === "page" && blocked.kind === "page") {
    assert.equal(lock.page, "security");
    assert.equal(lock.value, undefined);
    assert.equal(blocked.page, "blocked");
    assert.equal(blocked.value, "blocked");
  }
  if (disappearing.kind === "expiry") {
    assert.equal(disappearing.id, "disappearing");
    assert.equal(disappearing.label(STRINGS.en), "Disappearing messages");
  }
  assert.match(settings, /t\.settings\.lockPassword/);
  // The root counts blocked accounts and leaves the value blank on failure.
  assert.match(settings, /core\.blockList\(\)/);
  assert.match(settings, /setBlockedCount\(undefined\)/);
  assert.match(settings, /String\(blockedCount\)/);
  // An empty list still shows "0": the row renders on any read value.
  assert.match(settings, /\{value !== undefined \? \(/);
  assert.ok(!settings.includes("{value ? ("));
});

test("notifications is one state row on General and in its own page", () => {
  const general = SETTINGS_SECTIONS.find(
    (section) => section.id === "general",
  )!;
  const [appearance, notifications, storage, permissions] = general.entries;
  assert.equal(appearance.kind, "page");
  assert.equal(notifications.kind, "page");
  assert.equal(storage.kind, "page");
  assert.equal(permissions.kind, "page");
  if (
    appearance.kind === "page" &&
    notifications.kind === "page" &&
    storage.kind === "page" &&
    permissions.kind === "page"
  ) {
    assert.equal(appearance.page, "appearance");
    assert.equal(appearance.id, "appearance");
    assert.equal(notifications.page, "notifications");
    assert.equal(notifications.value, "notifications");
    assert.equal(storage.page, "storage");
    assert.equal(permissions.page, "permissions");
    assert.equal(permissions.value, undefined);
  }
  // The root row resolves On / Not asked / System off from one read.
  assert.match(settings, /t\.settings\.notificationsPage\.on/);
  assert.match(settings, /t\.settings\.notificationsPage\.notAsked/);
  assert.match(settings, /t\.settings\.notificationsPage\.systemOff/);
  // The page asks only on an explicit tap, otherwise opens system settings.
  assert.match(settings, /platform\.requestNotificationPermission\(\)/);
  assert.match(settings, /openSystemSettings\("notifications"\)/);
  assert.match(settings, /t\.settings\.notificationsPage\.hint/);
  assert.match(settings, /t\.settings\.notificationsPage\.onHint/);
  assert.match(
    settings,
    /notificationKind === "on" \? \(\s*<p className="hint">\{t\.settings\.notificationsPage\.onHint\}<\/p>\s*\) : \(\s*<p className="hint">\{t\.settings\.notificationsPage\.hint\}<\/p>\s*\)/,
  );
  // Capability-gated D31 UI: the new controls use the optional core bridge;
  // the legacy single-row page remains when the shell lacks both commands.
  assert.match(settings, /pushSupported \? \(/);
  assert.match(settings, /pushPrompt\.setEnabled\(/);
  assert.match(settings, /t\.settings\.notificationsPage\.appSwitch/);
  assert.match(settings, /t\.settings\.notificationsPage\.permissionLabel/);
  assert.match(settings, /t\.settings\.notificationsPage\.openSettings/);
  assert.match(settings, /pushPrompt\?\.refresh/);
  assert.match(settings, /const next = await pushRefresh\(\);/);
  assert.ok(!settings.includes("Notification preview"));
  assert.ok(!settings.includes("previewHint"));
  // Permission states map onto the one row (design ruling 2026-12-15).
  const state = (
    status: PermissionStatus,
    supported = true,
  ): PermissionState => ({
    kind: "notifications",
    status,
    supported,
    canRequest: true,
  });
  assert.equal(notificationRowKind(state("granted")), "on");
  assert.equal(notificationRowKind(state("limited")), "on");
  assert.equal(notificationRowKind(state("notDetermined")), "request");
  assert.equal(notificationRowKind(state("denied")), "systemOff");
  assert.equal(notificationRowKind(state("restricted")), "systemOff");
  assert.equal(notificationRowKind(state("unknown")), "open");
  assert.equal(notificationRowKind(null), "unavailable");
  assert.equal(notificationRowKind(state("granted", false)), "unavailable");
  // Root row value: blank for unknown and unavailable.
  const t = STRINGS.en;
  assert.equal(notificationRootValue("on", t), t.settings.notificationsPage.on);
  assert.equal(
    notificationRootValue("request", t),
    t.settings.notificationsPage.notAsked,
  );
  assert.equal(
    notificationRootValue("systemOff", t),
    t.settings.notificationsPage.systemOff,
  );
  assert.equal(notificationRootValue("open", t), undefined);
  assert.equal(notificationRootValue("unavailable", t), undefined);
  // D31 root value mirrors effective PushState: system denial outranks intent.
  assert.equal(
    pushRootValue(
      { enabled: true, permission: "granted", tokenAvailable: true },
      t,
    ),
    t.settings.notificationsPage.on,
  );
  assert.equal(
    pushRootValue(
      { enabled: false, permission: "granted", tokenAvailable: true },
      t,
    ),
    t.settings.notificationsPage.off,
  );
  assert.equal(
    pushRootValue(
      { enabled: true, permission: "undetermined", tokenAvailable: false },
      t,
    ),
    t.settings.notificationsPage.notAsked,
  );
  assert.equal(
    pushRootValue(
      { enabled: false, permission: "undetermined", tokenAvailable: false },
      t,
    ),
    t.settings.notificationsPage.off,
  );
  assert.equal(
    pushRootValue(
      { enabled: true, permission: "denied", tokenAvailable: false },
      t,
    ),
    t.settings.notificationsPage.systemOff,
  );
  assert.equal(
    pushRootValue(
      { enabled: false, permission: "denied", tokenAvailable: false },
      t,
    ),
    t.settings.notificationsPage.systemOff,
  );
  assert.equal(pushRootValue(null, t), undefined);
  // The unavailable page still renders one system-status row plus the sentence.
  assert.match(
    settings,
    /notificationKind === "unavailable" \? \(\s*<div className="settings-row">\s*<span>\{t\.settings\.notificationsPage\.title\}<\/span>\s*<span className="settings-value">\s*\{t\.settings\.notificationsPage\.unavailableStatus\}\s*<\/span>\s*<\/div>\s*\)/,
  );
  assert.match(
    settings,
    /notificationKind === "unavailable" \? \(\s*<p className="hint">\s*\{t\.settings\.notificationsPage\.unavailable\}\s*<\/p>\s*\)/,
  );
  assert.match(settings, /notificationKind === "systemOff"/);
  assert.equal(
    STRINGS.en.settings.notificationsPage.unavailableStatus,
    "Unavailable",
  );
  assert.equal(
    STRINGS["zh-Hans"].settings.notificationsPage.unavailableStatus,
    "不可用",
  );
  assert.equal(
    STRINGS.en.settings.notificationsPage.onHint,
    "System-controlled; Keel can’t turn it off from here.",
  );
  assert.equal(
    STRINGS["zh-Hans"].settings.notificationsPage.onHint,
    "由系统控制，Keel 无法在此关闭。",
  );
  assert.equal(
    STRINGS.en.settings.notificationsPage.grantedHint,
    "Notifications are on. You can turn them off in Keel anytime.",
  );
  assert.equal(
    STRINGS["zh-Hans"].settings.notificationsPage.grantedHint,
    "通知已开启；你可以随时在应用内关闭。",
  );
  assert.equal(
    STRINGS.en.settings.notificationsPage.deniedHint,
    "System notifications are off, so Keel can’t alert you. Go to system settings to allow notifications.",
  );
  assert.equal(
    STRINGS["zh-Hans"].settings.notificationsPage.deniedHint,
    "系统通知已关闭，Keel 无法提醒你。前往系统设置允许通知。",
  );
  assert.equal(
    STRINGS.en.settings.notificationsPage.undeterminedHint,
    "Notifications are off until you allow system permission. Turn on notifications to get alerts for new messages.",
  );
  assert.equal(
    STRINGS["zh-Hans"].settings.notificationsPage.undeterminedHint,
    "尚未允许系统通知权限，开启后将请求权限，允许后即可收到新消息提醒。",
  );
});

test("Lock & password keeps one group and no explanatory copy", () => {
  assert.match(settings, /t\.settings\.securityGroups\.lock/);
  assert.ok(!settings.includes("securityGroups.privacy"));
  assert.ok(!settings.includes("securityGroups.system"));
  assert.ok(!settings.includes("securityLede"));
  assert.ok(!settings.includes("appLock"));
  // The biometric row is a real switch; its name follows the platform.
  assert.match(settings, /role="switch"/);
  assert.match(settings, /aria-checked=\{enabled\}/);
  assert.match(settings, /t\.settings\.biometryNotEnrolled/);
  assert.match(settings, /t\.settings\.biometryUnavailable/);
  // Change password has no prefilled value; duress keeps on/off + arrow.
  assert.match(settings, /t\.settings\.changePassword/);
  assert.match(settings, /t\.settings\.duressPassword/);
  // The footnote moved into the password confirmation.
  assert.match(
    settings,
    /t\.settings\.passwordPrompt[\s\S]{0,200}t\.settings\.biometricsHint/,
  );
});

test("the biometric switch confirms in a dialog, not inline on the card", () => {
  assert.match(settings, /useDialogFocus\(askingPassword, bioDialogRef/);
  assert.match(settings, /ref=\{bioSwitchRef\}/);
  assert.match(settings, /ref=\{bioDialogRef\}/);
  // Title and accessible name share the platform-aware question.
  assert.match(
    settings,
    /aria-label=\{t\.settings\.biometricConfirmTitle\(bioName, !enabled\)\}/,
  );
  assert.match(
    settings,
    /<h2>\{t\.settings\.biometricConfirmTitle\(bioName, !enabled\)\}<\/h2>/,
  );
  // Primary button names the direction; Cancel and Escape close it.
  assert.match(settings, /t\.settings\.biometricTurnOn/);
  assert.match(settings, /t\.settings\.biometricTurnOff/);
  assert.match(settings, /onClick=\{closeBiometricDialog\}/);
  // Errors surface inside the dialog, and focus returns to the switch.
  assert.match(settings, /function closeBiometricDialog\(\) \{/);
  assert.match(settings, /bioSwitchRef\.current\?\.focus\(\)/);
  // The Lock & password card itself carries no password field any more.
  const start = settings.indexOf('{page === "security" ? (');
  const end = settings.indexOf('page === "permissions"', start);
  assert.ok(start > 0 && end > start);
  const securityPage = settings.slice(start, end);
  assert.ok(!securityPage.includes("settings-password"));
  assert.ok(!securityPage.includes("<input"));
});

test("the duress row opens a confirmation dialog, not a third page", () => {
  assert.ok(!settings.includes('page === "duress"'));
  assert.match(settings, /useDialogFocus\(askingDuress, duressDialogRef/);
  assert.match(settings, /ref=\{duressRowRef\}/);
  assert.match(settings, /ref=\{duressDialogRef\}/);
  // The dialog title names the direction; the row keeps On/Off + arrow.
  assert.match(settings, /t\.settings\.duressConfirmOn/);
  assert.match(settings, /t\.settings\.duressConfirmOff/);
  assert.match(settings, /t\.settings\.duressTurnOn/);
  assert.match(settings, /t\.settings\.duressTurnOff/);
  assert.match(settings, /duressEnabled \? t\.settings\.duressOn : t\.settings\.duressOff/);
  // Explanations live only in the dialog.
  assert.match(settings, /t\.settings\.duressEnableNote/);
  assert.match(settings, /t\.settings\.duressDisableNote/);
  // Enable takes current + duress + confirm; disable takes the current one.
  assert.match(settings, /id="keel-duress-current-password"/);
  assert.match(settings, /id="keel-duress-password"/);
  assert.match(settings, /id="keel-duress-confirm"/);
  // Closing returns focus to the row, and the page starts clean on entry.
  assert.match(settings, /function closeDuressDialog\(\) \{/);
  assert.match(settings, /duressRowRef\.current\?\.focus\(\)/);
  assert.match(settings, /function openSettingsPage\(next: SettingsPage\)/);
  assert.match(settings, /resetForm\(\);\s*setNotice\(""\);/);
});

test("App permissions drops the lede, badge and subtitles", () => {
  assert.ok(!settings.includes("permissionsLede"));
  assert.ok(!settings.includes("systemControlled"));
  assert.ok(!settings.includes("perm-note"));
  assert.ok(!settings.includes("permissionTurnOn"));
  assert.ok(!settings.includes("permissionManage"));
  assert.match(settings, /t\.settings\.permissionsMedia/);
  assert.match(settings, /t\.settings\.groups\.notifications/);
  assert.match(settings, /t\.settings\.permissionOpenSettings/);
  // Denied/restricted rows are buttons; the badge only carries status.
  assert.match(settings, /className=\{`perm-status/);
  // Row label and page title share the App permissions wording in both locales.
  assert.equal(STRINGS.en.settings.permissions, "App permissions");
  assert.equal(STRINGS["zh-Hans"].settings.permissions, "应用权限");
  assert.match(settings, /case "permissions":\s*return t\.settings\.permissions;/);
  const general = SETTINGS_SECTIONS.find(
    (section) => section.id === "general",
  )!;
  const row = general.entries.find((entry) => entry.id === "permissions")!;
  assert.equal(row.label(STRINGS.en), STRINGS.en.settings.permissions);
  assert.equal(
    row.label(STRINGS["zh-Hans"]),
    STRINGS["zh-Hans"].settings.permissions,
  );
});

test("biometry names follow the platform", () => {
  for (const locale of ["en", "zh-Hans"] as const) {
    const t = STRINGS[locale];
    assert.equal(biometryLabel("ios", t), t.settings.biometryIos);
    assert.equal(biometryLabel("android", t), t.settings.biometryAndroid);
    assert.equal(biometryLabel("macos", t), t.settings.biometryMacos);
    assert.equal(biometryLabel("windows", t), t.settings.biometryWindows);
  }
});

test("only iOS touch switches to Touch ID; missing/failed reads keep Face ID", async () => {
  for (const locale of ["en", "zh-Hans"] as const) {
    const t = STRINGS[locale];
    assert.equal(t.settings.biometryTouchId, "Touch ID");
    assert.equal(t.settings.biometryTouchId, t.settings.biometryMacos);
    assert.equal(
      t.settings.biometryAndroid,
      locale === "en" ? "Fingerprint" : "指纹",
    );
    // iOS: face / none / missing all keep the existing Face ID copy.
    assert.equal(biometryLabel("ios", t, "face"), t.settings.biometryIos);
    assert.equal(biometryLabel("ios", t, "none"), t.settings.biometryIos);
    assert.equal(biometryLabel("ios", t, null), t.settings.biometryIos);
    assert.equal(biometryLabel("ios", t), t.settings.biometryIos);
    assert.equal(biometryLabel("ios", t, "touch"), t.settings.biometryTouchId);
    // Android and desktop labels do not change with the reported modality.
    for (const kind of ["face", "touch", "none"] as const) {
      assert.equal(biometryLabel("android", t, kind), t.settings.biometryAndroid);
      assert.equal(biometryLabel("macos", t, kind), t.settings.biometryMacos);
      assert.equal(biometryLabel("windows", t, kind), t.settings.biometryWindows);
    }
  }

  // Async read: valid kinds pass; missing, throwing and rejecting reads fall
  // back to "none" without an unhandled rejection.
  assert.equal(await readBiometryKind({ getBiometryKind: async () => "face" }), "face");
  assert.equal(await readBiometryKind({ getBiometryKind: async () => "touch" }), "touch");
  assert.equal(await readBiometryKind({ getBiometryKind: async () => "none" }), "none");
  assert.equal(await readBiometryKind({}), "none");
  assert.equal(
    await readBiometryKind({
      getBiometryKind: async () => {
        throw new Error("rejected");
      },
    }),
    "none",
  );
  assert.equal(
    await readBiometryKind({
      getBiometryKind: () => {
        throw new Error("sync throw");
      },
    }),
    "none",
  );
  assert.equal(normalizeBiometryKind(undefined), "none");
  assert.equal(normalizeBiometryKind(null), "none");
  assert.equal(normalizeBiometryKind("unknown"), "none");
  assert.equal(normalizeBiometryKind("face"), "face");
  assert.equal(normalizeBiometryKind("touch"), "touch");

  // SettingsScreen reads the modality in an effect, guards late results on
  // unmount/platform changes, and starts from the existing Face ID default.
  assert.match(sections, /platform\.getBiometryKind\?\.\(\)/);
  assert.match(
    settings,
    /const \[biometryKind, setBiometryKind\] = useState<BiometryKind>\("none"\)/,
  );
  assert.match(settings, /readBiometryKind\(platform\)/);
  assert.match(settings, /let alive = true;/);
  assert.match(
    settings,
    /\.then\(\(kind\) => \{\s*if \(alive\) \{\s*setBiometryKind\(kind\);\s*\}\s*\}\)/,
  );
  assert.match(
    settings,
    /\.catch\(\(\) => \{\s*if \(alive\) \{\s*setBiometryKind\("none"\);\s*\}\s*\}\)/,
  );
  assert.match(settings, /return \(\) => \{\s*alive = false;\s*\};/);
  assert.match(settings, /biometryLabel\(platform\.kind, t, biometryKind\)/);
});

test("the four groups and their labels exist in both locales", () => {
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
      t.settings.docs.communityReporting.blocks
        .map((block) =>
          block.kind === "list" ? block.items.join(" ") : block.text,
        )
        .join(" "),
      t.settings.securityGroups.lock,
      t.settings.lockPassword,
      t.settings.autoLock.title,
      t.settings.autoLock.hint,
      t.settings.autoLock.changed,
      t.settings.autoLock.describe(15),
      t.settings.autoLock.describe(60),
      t.settings.autoLock.describe(240),
      t.settings.autoLockValue(15),
      t.settings.autoLockValue(60),
      t.settings.autoLockValue(240),
      t.settings.permissionsMedia,
      t.settings.biometry,
      t.settings.biometryIos,
      t.settings.biometryTouchId,
      t.settings.biometryAndroid,
      t.settings.biometryMacos,
      t.settings.biometryWindows,
      t.settings.biometryUnavailable,
      t.settings.biometryNotEnrolled,
      t.settings.notificationsPage.title,
      t.settings.notificationsPage.systemOffTitle,
      t.settings.notificationsPage.on,
      t.settings.notificationsPage.notAsked,
      t.settings.notificationsPage.systemOff,
      t.settings.notificationsPage.unavailable,
      t.settings.notificationsPage.unavailableStatus,
      t.settings.notificationsPage.hint,
      t.settings.notificationsPage.onHint,
      t.settings.notificationsPage.off,
      t.settings.notificationsPage.appSwitch,
      t.settings.notificationsPage.appSwitchHint,
      t.settings.notificationsPage.permissionLabel,
      t.settings.notificationsPage.enable,
      t.settings.notificationsPage.openSettings,
      t.settings.notificationsPage.undeterminedHint,
      t.settings.notificationsPage.deniedHint,
      t.settings.notificationsPage.grantedHint,
      t.settings.notificationsPage.offHint,
      t.settings.notificationsPage.loadFailed,
      t.pushPrompt.strongTitle,
      t.pushPrompt.strongBody,
      t.pushPrompt.strongPrimary,
      t.pushPrompt.strongSecondary,
      t.pushPrompt.enableFailed,
      t.pushPrompt.weakTitleUndetermined,
      t.pushPrompt.weakBodyUndetermined,
      t.pushPrompt.weakTitleDenied,
      t.pushPrompt.weakBodyDenied,
      t.pushPrompt.weakTitleAppOff,
      t.pushPrompt.weakBodyAppOff,
      t.pushPrompt.weakEnable,
      t.pushPrompt.weakRetry,
      t.pushPrompt.weakOpenSettings,
      t.pushPrompt.weakDismiss,
      t.pushPrompt.weakEnableFailed,
      t.settings.biometricConfirmTitle(t.settings.biometry, true),
      t.settings.biometricConfirmTitle(t.settings.biometry, false),
      t.settings.biometricTurnOn,
      t.settings.biometricTurnOff,
      t.settings.duressConfirmOn,
      t.settings.duressConfirmOff,
      t.settings.duressTurnOn,
      t.settings.duressTurnOff,
    ]) {
      assert.ok(value.length > 0, `${locale} settings string is empty`);
    }
  }
});

test("the password page follows the three-page spec", () => {
  const start = settings.indexOf('{page === "password" ? (');
  assert.ok(start > 0, "the password branch exists");
  const end = settings.indexOf('{page === "demo"', start);
  assert.ok(end > start, "the branch ends before the demo page");
  const branch = settings.slice(start, end);

  // Hint sits under the new-password field and is wired to its input.
  assert.match(
    branch,
    /<p className="hint" id="keel-new-password-hint">\s*\{t\.settings\.passwordHint\}\s*<\/p>/,
  );
  assert.match(
    branch,
    /aria-describedby=\{\s*error\s*\?\s*"keel-new-password-hint keel-password-error"\s*:\s*"keel-new-password-hint"\s*\}/,
  );

  // The error line sits between the confirm field and the action row.
  const confirmAt = branch.indexOf('id="keel-confirm-password"');
  const errorAt = branch.indexOf('className="lock-error"');
  const actionsAt = branch.indexOf(
    'className="settings-actions page-actions"',
  );
  assert.ok(
    confirmAt > 0 && errorAt > confirmAt && errorAt < actionsAt,
    "the error renders above the actions",
  );
  assert.match(
    branch,
    /<p className="lock-error" role="alert" id="keel-password-error">/,
  );
  // Both outer inputs point at the error only while it exists.
  assert.equal(
    (branch.match(/aria-describedby=\{\s*error\s*\?\s*"keel-password-error"\s*:\s*undefined\s*\}/g) ?? [])
      .length,
    2,
    "current and confirm point at the error conditionally",
  );

  // Save, then Cancel, in the shared page-actions row.
  const saveAt = branch.indexOf("{t.settings.save}");
  const cancelAt = branch.indexOf("{t.settings.cancel}");
  assert.ok(saveAt > 0 && cancelAt > saveAt, "Cancel follows Save");
  assert.match(
    branch,
    /className="secondary"\s*type="button"\s*disabled=\{busy\}\s*onClick=\{backToSecurity\}/,
  );

  // Every input (and Cancel) is read-only while the change is in flight.
  assert.equal(
    (branch.match(/disabled=\{busy\}/g) ?? []).length,
    4,
    "three inputs plus Cancel",
  );

  // Enter on any field and the Save button share one guard.
  assert.equal(
    (branch.match(/void submitPasswordChange\(\)/g) ?? []).length,
    4,
    "three Enter handlers plus Save",
  );
  assert.match(
    settings,
    /busy \|\|\s*!currentPassword \|\|\s*!newPassword \|\|\s*!confirmPassword \|\|\s*!core\.vaultChangePassword/,
    "the guard matches the button's disabled condition",
  );

  // Page-local copy and success notice.
  assert.match(settings, /setNotice\(t\.settings\.passwordChanged\)/);
  assert.match(settings, /t\.settings\.passwordTooShort/);
  assert.match(settings, /t\.settings\.passwordMismatch/);
  assert.match(settings, /t\.settings\.passwordRejected/);
  assert.match(settings, /t\.settings\.wrongPassword/);
  // The kernel error maps AUTH_FAILED to "incorrect password", INVALID_INPUT
  // to the rejected copy, and anything else to the generic retry text.
  assert.match(
    settings,
    /code\s*===\s*"AUTH_FAILED"\s*\?\s*t\.settings\.wrongPassword\s*:\s*code\s*===\s*"INVALID_INPUT"\s*\?\s*t\.settings\.passwordRejected\s*:\s*t\.settings\.actionFailed/,
  );
  // Success notices (password and duress) are announced as status text.
  assert.match(
    settings,
    /\{notice \? \(\s*<p className="hint" role="status">/,
  );
});

test("the doc and link sheets trap focus and name their titles", () => {
  // Both sheets carry the dialog focus hook and point at their h2.
  assert.match(
    settings,
    /useDialogFocus\(doc !== null, docDialogRef, closeDoc\)/,
  );
  assert.match(
    settings,
    /useDialogFocus\(link !== null, linkDialogRef, closeLink\)/,
  );
  assert.match(settings, /aria-labelledby="keel-doc-title"/);
  assert.match(settings, /aria-labelledby="keel-link-title"/);
  assert.match(settings, /id="keel-doc-title"/);
  assert.match(settings, /id="keel-link-title"/);
  assert.match(settings, /ref=\{docDialogRef\}/);
  assert.match(settings, /ref=\{linkDialogRef\}/);

  // Openers record the returning row and close through the wrappers.
  assert.match(
    settings,
    /const sheetReturnRef = useRef<HTMLElement \| null>\(null\)/,
  );
  assert.match(settings, /function openDoc\(next: SettingsDocument\): void/);
  assert.match(settings, /function closeDoc\(\): void/);
  assert.match(settings, /function closeLink\(\): void/);
  assert.match(settings, /setDoc\(null\);\s*sheetReturnRef\.current\?\.focus\(\)/);
  assert.match(settings, /onOpenDoc=\{openDoc\}/);
  assert.doesNotMatch(settings, /onClick=\{\(\) => setDoc\(/);
  assert.doesNotMatch(settings, /onClick=\{\(\) => setLink\(/);
});

test("auto-lock is a three-option dialog saved through settings", () => {
  // One row on Lock & password, a dialog rather than a page.
  assert.match(settings, /t\.settings\.autoLock\.title/);
  assert.ok(!settings.includes('page === "autolock"'));
  // The options come from the contract, so the UI cannot drift from the core.
  assert.match(settings, /AUTO_LOCK_MINUTES_OPTIONS\.map/);
  assert.match(
    settings,
    /settingsUpdate\(\{\s*patch: \{ autoLockMinutes: minutes \}/,
  );
  // It cannot be turned off: no switch, and no "off" option.
  assert.ok(!settings.includes("autoLockEnabled"));
  assert.ok(!/auto-lock-option[^"]*off/.test(settings));
  // Each option shows the value plus its one-line description; the row stays
  // one button with aria-pressed and the check mark.
  assert.match(settings, /t\.settings\.autoLock\.describe\(option\)/);
  assert.match(settings, /className="auto-lock-option-text"/);
  assert.match(settings, /className="auto-lock-option-description"/);
  assert.match(settings, /aria-pressed=\{autoLock === option\}/);
  assert.match(settings, /className="auto-lock-check"/);
  assert.match(settings, /<p>\{t\.settings\.autoLock\.hint\}<\/p>/);
  const en = STRINGS.en;
  const zh = STRINGS["zh-Hans"];
  assert.equal(
    en.settings.autoLock.describe(15),
    "Locks sooner. Best on shared devices.",
  );
  assert.equal(en.settings.autoLock.describe(60), "Default.");
  assert.equal(
    en.settings.autoLock.describe(240),
    "Fewer password unlocks. Best on devices only you use.",
  );
  assert.equal(zh.settings.autoLock.describe(15), "更快锁定，适合共用设备。");
  assert.equal(zh.settings.autoLock.describe(60), "默认。");
  assert.equal(
    zh.settings.autoLock.describe(240),
    "减少输入密码次数，适合仅自己使用的设备。",
  );
  // Saving shows the next-background notice; back closes the dialog first.
  assert.match(settings, /setNotice\(t\.settings\.autoLock\.changed\)/);
  assert.match(
    settings,
    /if \(askingAutoLockRef\.current\) \{\s*closeAutoLockDialog\(\);\s*return true;/,
  );
});

test("page action rows use a full-width secondary Cancel", () => {
  const styles = source("../src/styles.css");
  const deletion = source("../src/AccountDeletionPage.tsx");
  // Save is the full-width primary at 48; Cancel is a full-width outlined
  // secondary at 44, and the two sit 12 apart.
  assert.match(
    styles,
    /\.settings-actions\.page-actions\s*\{\s*gap:\s*12px;/,
  );
  assert.match(
    styles,
    /\.settings-actions\.page-actions > \.primary\s*\{\s*min-height:\s*48px;/,
  );
  assert.match(
    styles,
    /\.settings-actions\.page-actions > \.secondary\s*\{[\s\S]*?min-height:\s*44px;/,
  );
  assert.match(
    styles,
    /\.settings-actions\.page-actions > \.secondary\s*\{[\s\S]*?width:\s*100%;/,
  );
  assert.doesNotMatch(styles, /\.settings-actions\.page-actions > \.ghost/);
  // The delete page's own action row takes the same Cancel.
  assert.match(
    deletion,
    /className="secondary" type="button" onClick=\{onBack\}/,
  );
});

test("Appearance is enabled end-to-end with the switch on by default", () => {
  assert.equal(APPEARANCE_SETTING_ENABLED, true);
  assert.match(
    sections,
    /export const APPEARANCE_SETTING_ENABLED = true;/,
  );
  assert.match(
    sections,
    /appearanceEnabled: boolean = APPEARANCE_SETTING_ENABLED/,
  );

  const generalIds = (list: readonly (typeof SETTINGS_SECTIONS)[number][]) =>
    list
      .find((section) => section.id === "general")!
      .entries.map((entry) => entry.id);

  // Default registry: General leads with Appearance and keeps the existing order.
  assert.deepEqual(generalIds(SETTINGS_SECTIONS), [
    "appearance",
    "notifications",
    "storage",
    "permissions",
  ]);

  // Explicit switch-off remains as a defensive regression path only.
  const hidden = buildSettingsSections(false);
  assert.deepEqual(hidden.map((section) => section.id), [
    "membership",
    "general",
    "security",
    "help",
  ]);
  assert.deepEqual(generalIds(hidden), [
    "notifications",
    "storage",
    "permissions",
  ]);

  const enabled = buildSettingsSections(true);
  assert.deepEqual(
    enabled.map((section) => section.id),
    ["membership", "general", "security", "help"],
  );
  assert.deepEqual(generalIds(enabled), [
    "appearance",
    "notifications",
    "storage",
    "permissions",
  ]);
  const general = enabled.find((section) => section.id === "general")!;
  const row = general.entries.find((entry) => entry.id === "appearance")!;
  assert.equal(row.kind, "page");
  if (row.kind === "page") {
    assert.equal(row.page, "appearance");
    assert.equal(row.label(STRINGS.en), "Appearance");
    assert.equal(row.label(STRINGS["zh-Hans"]), "外观");
  }
  assert.deepEqual(settingsBackAction("appearance"), {
    type: "page",
    page: "root",
  });

  // Three states, default system, both locales.
  assert.equal(DEFAULT_THEME_PREFERENCE, "system");
  assert.deepEqual(
    APPEARANCE_OPTIONS.map((option) => option.value),
    ["system", "light", "dark"],
  );
  assert.deepEqual(
    APPEARANCE_OPTIONS.map((option) => option.label(STRINGS.en)),
    ["System", "Light", "Dark"],
  );
  assert.deepEqual(
    APPEARANCE_OPTIONS.map((option) =>
      option.label(STRINGS["zh-Hans"]),
    ),
    ["跟随系统", "浅色", "深色"],
  );
  assert.equal(STRINGS.en.settings.appearance.title, "Appearance");
  assert.equal(STRINGS.en.settings.appearance.system, "System");
  assert.equal(STRINGS.en.settings.appearance.light, "Light");
  assert.equal(STRINGS.en.settings.appearance.dark, "Dark");
  assert.equal(STRINGS["zh-Hans"].settings.appearance.title, "外观");
  assert.equal(STRINGS["zh-Hans"].settings.appearance.system, "跟随系统");
  assert.equal(STRINGS["zh-Hans"].settings.appearance.light, "浅色");
  assert.equal(STRINGS["zh-Hans"].settings.appearance.dark, "深色");

  // Screen wiring: title, root-child back branch, radio group and immediate
  // persist/apply through theme.ts (state initializes from stored preference).
  assert.match(
    settings,
    /case "appearance":\s*return t\.settings\.appearance\.title;/,
  );
  assert.ok(
    (settings.match(/page === "appearance"/g) ?? []).length >= 2,
    "appearance has both the header back branch and the page render",
  );
  assert.match(settings, /role="radiogroup"/);
  assert.match(settings, /aria-label=\{t\.settings\.appearance\.title\}/);
  assert.match(settings, /role="radio"/);
  assert.match(settings, /aria-checked=\{selected\}/);
  assert.match(settings, /APPEARANCE_OPTIONS\.map/);
  assert.match(settings, /readThemePreference\(\)/);
  assert.match(
    settings,
    /setThemePreferenceState\(setThemePreference\(next\)\)/,
  );
  assert.match(
    settings,
    /onClick=\{\(\) => chooseThemePreference\(option\.value\)\}/,
  );
  // The root renders the enabled registry, so General exposes the Appearance
  // row as its first entry.
  assert.match(settings, /SETTINGS_SECTIONS/);
  // With the switch on, startup applies the stored/system theme through
  // initTheme(); the false branch stays only as a defensive fallback for the
  // explicit switch-off test path.
  assert.match(
    keelApp,
    /import \{ APPEARANCE_SETTING_ENABLED \} from "\.\/settingsSections\.ts";/,
  );
  assert.match(
    keelApp,
    /if \(APPEARANCE_SETTING_ENABLED && typeof window !== "undefined"\) \{\s*initTheme\(\);\s*\}/,
  );
  assert.match(
    keelApp,
    /else if \(typeof window !== "undefined"\) \{\s*forceDarkAppearance\(\);\s*\}/,
  );
  assert.equal((keelApp.match(/\binitTheme\(\)/g) ?? []).length, 1);
  // Only one definition of the switch exists in the UI sources.
  assert.equal((sections.match(/export const APPEARANCE_SETTING_ENABLED\b/g) ?? []).length, 1);
});



