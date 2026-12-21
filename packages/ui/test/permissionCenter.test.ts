import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import type { PermissionState, PermissionStatus, PushState } from "@keel/contracts";

import {
  NOTIFICATION_PROMPT_DISMISSED,
  PERMISSION_ROWS,
  buildPermissionCenterRows,
  canRequestPermission,
  normalizePermissionStatus,
  permissionCenterRowKinds,
  permissionDisplayStatus,
  permissionNameKey,
  permissionReadKinds,
  permissionRowAction,
  permissionRowDecision,
  fallbackNotificationPermission,
  shouldFallbackNotificationRequest,
  visiblePermissionRows,
  withPushNotificationStatus,
} from "../src/permissionCenter.ts";
import {
  SETTINGS_SECTIONS,
} from "../src/settingsSections.ts";
import { settingsBackAction } from "../src/settingsBack.ts";
import { STRINGS } from "../src/i18n.ts";

function source(path: string): string {
  return readFileSync(new URL(path, import.meta.url), "utf8");
}

const settings = source("../src/SettingsScreen.tsx");
const styles = source("../src/styles.css");
const i18n = source("../src/i18n.ts");
const permissionCss = styles.slice(
  styles.indexOf("/* App permissions center"),
  styles.indexOf("/* CH-00 conversation list."),
);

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

function push(overrides: Partial<PushState> = {}): PushState {
  return {
    enabled: true,
    permission: "undetermined",
    tokenAvailable: false,
    ...overrides,
  };
}

function allPermissionStrings(locale: "en" | "zh-Hans"): string[] {
  const t = STRINGS[locale].permission;
  const values: string[] = [
    t.notifications,
    t.photos.name,
    t.photos.pickerNote,
    t.microphone,
    t.camera,
    t.network,
    t.cellularData,
    t.faceId,
    ...Object.values(t.info),
    ...Object.values(t.status),
    t.action.manage,
    t.banner.cancelled,
    t.banner.requesting,
    t.banner.d31Requesting,
    t.banner.openingSettings,
    t.banner.openingAppSettings,
    t.banner.openingNotificationSettings,
    t.banner.updated("X"),
    t.banner.returnedAllowed("X"),
    t.banner.returnedStillOff("X"),
    t.banner.returnedStillRestricted("X"),
    t.banner.returnedCellularNeutral,
    t.banner.notAllowed("X"),
  ];
  return values;
}

test("platform rows follow the fixed design order with Info rows added", () => {
  assert.deepEqual(permissionCenterRowKinds("ios"), [
    "notifications",
    "photos",
    "microphone",
    "camera",
    "cellularData",
    "faceId",
  ]);
  assert.deepEqual(permissionCenterRowKinds("android"), [
    "notifications",
    "photos",
    "microphone",
    "camera",
    "network",
  ]);
  assert.deepEqual(permissionReadKinds("ios"), PERMISSION_ROWS);
  assert.deepEqual(permissionReadKinds("android"), [
    "notifications",
    "microphone",
    "camera",
  ]);
  // Photos is never read from the platform bridge (getPermission("photos")
  // stays unsupported; the shared UI renders the factual Info row).
  assert.ok(!PERMISSION_ROWS.includes("photos"));
  assert.ok(!permissionReadKinds("ios").includes("photos"));
  assert.ok(!permissionReadKinds("android").includes("photos"));
  assert.match(settings, /permissionReadKinds\(platform\.kind\)/);
  assert.ok(!settings.includes('getPermission("photos")'));
});

test("Photos and Android Network are read-only info rows with no action", () => {
  const iosRows = buildPermissionCenterRows({
    platformKind: "ios",
    states: [
      state({ kind: "notifications", status: "granted" }),
      state({ kind: "microphone", status: "notDetermined", canRequest: true }),
    ],
  });
  const photos = iosRows.find((row) => row.kind === "photos")!;
  assert.ok(photos.info);
  assert.equal(photos.state, null);
  assert.equal(photos.status, "noPermission");
  assert.equal(photos.action, "none");
  assert.deepEqual(permissionRowDecision(photos), { type: "none" });

  const androidRows = buildPermissionCenterRows({
    platformKind: "android",
    states: [
      state({ kind: "camera", status: "granted" }),
      state({ kind: "notifications", status: "denied" }),
    ],
  });
  assert.deepEqual(
    androidRows.map((row) => row.kind),
    ["notifications", "photos", "camera", "network"],
  );
  const network = androidRows.find((row) => row.kind === "network")!;
  assert.ok(network.info);
  assert.equal(network.state, null);
  assert.equal(network.status, "noAppPermission");
  assert.equal(network.action, "none");
  assert.deepEqual(permissionRowDecision(network), { type: "none" });
  assert.ok(androidRows.find((row) => row.kind === "photos")!.info);
  assert.ok(!androidRows.some((row) => row.kind === "faceId"));
  assert.ok(!androidRows.some((row) => row.kind === "cellularData"));
});

test("unsupported rows are hidden", () => {
  const rows = visiblePermissionRows([
    state({ kind: "notifications", status: "granted" }),
    state({ kind: "camera", supported: false }),
    state({ kind: "photos", supported: false }),
    state({ kind: "microphone", supported: false }),
  ]);
  assert.deepEqual(
    rows.map((row) => row.kind),
    ["notifications"],
  );
  const built = buildPermissionCenterRows({
    platformKind: "android",
    states: [
      state({ kind: "notifications", status: "granted" }),
      state({ kind: "camera", supported: false }),
    ],
  });
  assert.ok(!built.some((row) => row.kind === "camera"));
  assert.ok(built.some((row) => row.kind === "notifications"));
});

test("limited is never rendered and normalizes to unknown", () => {
  assert.equal(normalizePermissionStatus("limited"), "unknown");
  for (const kind of ["camera", "microphone", "notifications"] as const) {
    const rowState = state({ kind, status: "limited", canRequest: true });
    assert.equal(permissionDisplayStatus(rowState), "unknown");
    assert.equal(permissionRowAction(rowState), "settings");
  }
  for (const locale of ["en", "zh-Hans"] as const) {
    for (const value of Object.values(STRINGS[locale].permission.status)) {
      assert.doesNotMatch(value, /limited|部分允许/i);
    }
  }
  assert.equal(STRINGS.en.permission.status.noPermission, "No permission needed");
  assert.equal(STRINGS["zh-Hans"].permission.status.noPermission, "无需授权");
  assert.equal(STRINGS.en.permission.info.androidNetwork, "No app permission");
  assert.equal(STRINGS["zh-Hans"].permission.info.androidNetwork, "无应用权限");
});

test("iOS cellularData unknown shows Check in Settings while other rows keep Unknown", () => {
  for (const status of ["granted", "restricted"] as PermissionStatus[]) {
    assert.equal(
      permissionDisplayStatus(state({ kind: "cellularData", status })),
      status,
    );
  }
  const unknownCellular = state({ kind: "cellularData", status: "unknown" });
  assert.equal(permissionDisplayStatus(unknownCellular), "checkInSettings");
  assert.equal(
    permissionDisplayStatus(state({ kind: "cellularData", status: "limited" })),
    "checkInSettings",
  );
  // Every other row, including Info rows, keeps its existing status mapping.
  for (const kind of [
    "notifications",
    "photos",
    "microphone",
    "camera",
    "faceId",
  ] as const) {
    assert.equal(
      permissionDisplayStatus(state({ kind, status: "unknown" })),
      "unknown",
      `${kind} unknown must stay unknown`,
    );
  }
  const rows = buildPermissionCenterRows({
    platformKind: "ios",
    states: [
      state({ kind: "notifications", status: "unknown" }),
      state({ kind: "cellularData", status: "unknown" }),
      state({ kind: "camera", status: "granted" }),
    ],
  });
  assert.equal(
    rows.find((row) => row.kind === "notifications")!.status,
    "unknown",
  );
  assert.equal(
    rows.find((row) => row.kind === "cellularData")!.status,
    "checkInSettings",
  );
  assert.equal(rows.find((row) => row.kind === "camera")!.status, "granted");
  const androidRows = buildPermissionCenterRows({
    platformKind: "android",
    states: [state({ kind: "notifications", status: "unknown" })],
  });
  assert.equal(
    androidRows.find((row) => row.kind === "notifications")!.status,
    "unknown",
  );
  assert.equal(
    androidRows.find((row) => row.kind === "network")!.status,
    "noAppPermission",
  );
  assert.equal(
    androidRows.find((row) => row.kind === "photos")!.status,
    "noPermission",
  );
  // cellularData remains settings-only (app settings), never requested.
  assert.equal(permissionRowAction(unknownCellular), "settings");
  assert.equal(canRequestPermission(unknownCellular), false);
  assert.deepEqual(permissionRowDecision({ kind: "cellularData", action: "settings", info: false }), {
    type: "open-settings",
    target: "app",
  });
});

test("cellularData return banner is success only when granted and neutral otherwise", () => {
  const start = settings.indexOf("const finishPendingReturn");
  const end = settings.indexOf("// Reading status never prompts", start);
  assert.ok(start > 0 && end > start);
  const finishBlock = settings.slice(start, end);
  assert.match(
    finishBlock,
    /if \(status === "granted"\) \{\s*setPermissionBanner\(\{\s*tone: "success",\s*text: t\.permission\.banner\.returnedAllowed\(name\),/,
  );
  assert.match(
    finishBlock,
    /\} else if \(pending\.kind === "cellularData"\) \{\s*setPermissionBanner\(\{\s*tone: "neutral",\s*text: t\.permission\.banner\.returnedCellularNeutral,/,
  );
  assert.ok(
    !finishBlock.includes("returnedStillRestricted"),
    "cellularData unknown/restricted must not use the still-restricted banner",
  );
  assert.match(
    finishBlock,
    /\} else \{\s*setPermissionBanner\(\{\s*tone: "neutral",\s*text: t\.permission\.banner\.returnedStillOff\(name\),/,
  );
  // Label mapping for the cellularData-only display status.
  assert.match(
    settings,
    /case "checkInSettings":\s*return t\.permission\.status\.checkInSettings;/,
  );
});

test("only PUSH_UNAVAILABLE notification requests fall back to the system request", () => {
  const unavailable = { ok: false, denied: false, code: "PUSH_UNAVAILABLE" };
  assert.equal(shouldFallbackNotificationRequest(unavailable, "notifications"), true);
  assert.equal(shouldFallbackNotificationRequest(unavailable, "microphone"), false);
  assert.equal(shouldFallbackNotificationRequest(unavailable, "camera"), false);
  assert.equal(
    shouldFallbackNotificationRequest(
      { ok: false, denied: false, code: "NOTIFICATION_DENIED" },
      "notifications",
    ),
    false,
  );
  assert.equal(
    shouldFallbackNotificationRequest(
      { ok: false, denied: false, code: "OTHER" },
      "notifications",
    ),
    false,
  );
  assert.equal(
    shouldFallbackNotificationRequest(
      { ok: true, denied: false, code: "PUSH_UNAVAILABLE" },
      "notifications",
    ),
    false,
  );
  assert.equal(
    shouldFallbackNotificationRequest(
      { ok: false, denied: true, code: "PUSH_UNAVAILABLE" },
      "notifications",
    ),
    false,
  );
});

test("PUSH_UNAVAILABLE fallback maps system request results fail-closed", () => {
  assert.equal(NOTIFICATION_PROMPT_DISMISSED, "NOTIFICATION_PROMPT_DISMISSED");
  const requested = (
    status: PermissionState["status"],
    supported = true,
  ): Pick<PermissionState, "status" | "supported"> => ({ status, supported });
  const refreshed: PushState = {
    enabled: true,
    permission: "granted",
    tokenAvailable: false,
  };
  // requestPermission result decides when refreshPushStatus is unavailable.
  assert.equal(fallbackNotificationPermission(requested("granted"), null), "granted");
  assert.equal(fallbackNotificationPermission(requested("limited"), null), "granted");
  assert.equal(fallbackNotificationPermission(requested("denied"), null), "denied");
  assert.equal(fallbackNotificationPermission(requested("restricted"), null), "denied");
  assert.equal(
    fallbackNotificationPermission(requested("notDetermined"), null),
    "undetermined",
  );
  assert.equal(fallbackNotificationPermission(requested("unknown"), null), "undetermined");
  assert.equal(
    fallbackNotificationPermission(requested("granted", false), null),
    "undetermined",
  );
  // A successful push_status refresh is authoritative.
  assert.equal(
    fallbackNotificationPermission(requested("denied"), refreshed),
    "granted",
  );
  assert.equal(
    fallbackNotificationPermission(
      requested("granted"),
      { enabled: true, permission: "denied", tokenAvailable: false },
    ),
    "denied",
  );
  assert.equal(
    fallbackNotificationPermission(
      requested("granted"),
      { enabled: true, permission: "undetermined", tokenAvailable: false },
    ),
    "undetermined",
  );
});

test("row actions cover every permission state and D31 capability branch", () => {
  const notifUndecided = state({
    kind: "notifications",
    status: "notDetermined",
    canRequest: true,
  });
  // Fallback without push controls -> platform.requestPermission fallback.
  assert.equal(permissionRowAction(notifUndecided), "request");
  // Push capability present -> the controlled D31 gate, never a bare request.
  assert.equal(
    permissionRowAction(notifUndecided, { pushControlsSupported: true }),
    "d31-request",
  );
  assert.equal(
    permissionRowAction(
      state({
        kind: "notifications",
        status: "notDetermined",
        canRequest: false,
      }),
      { pushControlsSupported: true },
    ),
    "settings",
  );
  for (const status of [
    "denied",
    "restricted",
    "limited",
    "unknown",
  ] as PermissionStatus[]) {
    assert.equal(
      permissionRowAction(
        state({ kind: "notifications", status, canRequest: true }),
        { pushControlsSupported: true },
      ),
      "settings",
    );
  }
  assert.equal(
    permissionRowAction(state({ kind: "notifications", status: "granted" })),
    "none",
  );

  for (const kind of ["camera", "microphone"] as const) {
    assert.equal(
      permissionRowAction(
        state({ kind, status: "notDetermined", canRequest: true }),
        { pushControlsSupported: true },
      ),
      "request",
    );
    assert.equal(
      permissionRowAction(state({ kind, status: "granted" })),
      "none",
    );
    for (const status of [
      "denied",
      "restricted",
      "limited",
      "unknown",
    ] as PermissionStatus[]) {
      assert.equal(
        permissionRowAction(state({ kind, status, canRequest: true })),
        "settings",
      );
    }
    assert.equal(
      permissionRowAction(
        state({ kind, status: "notDetermined", canRequest: false }),
      ),
      "settings",
    );
    assert.equal(
      permissionRowAction(state({ kind, status: "granted", supported: false })),
      "none",
    );
  }

  // Face ID is read-only + Manage on every status, never requestable.
  for (const status of [
    "granted",
    "notDetermined",
    "denied",
    "restricted",
    "unknown",
  ] as PermissionStatus[]) {
    const faceId = state({ kind: "faceId", status, canRequest: true });
    assert.equal(permissionRowAction(faceId), "manage");
    assert.equal(canRequestPermission(faceId), false);
  }

  // Cellular data is read-only CoreTelephony state; tapping only opens app
  // settings even when the OS reports allowed.
  for (const status of [
    "granted",
    "notDetermined",
    "denied",
    "restricted",
    "unknown",
  ] as PermissionStatus[]) {
    const cellular = state({
      kind: "cellularData",
      status,
      canRequest: true,
    });
    assert.equal(permissionRowAction(cellular), "settings");
    assert.equal(canRequestPermission(cellular), false);
  }
  assert.equal(
    permissionRowAction(state({ kind: "photos", status: "denied" })),
    "none",
  );
});

test("row decisions select the official target and never bypass D31", () => {
  const row = (
    kind: Parameters<typeof permissionRowDecision>[0]["kind"],
    action: Parameters<typeof permissionRowDecision>[0]["action"],
    info = false,
  ) => ({ kind, action, info });

  assert.deepEqual(row("notifications", "d31-request"), {
    kind: "notifications",
    action: "d31-request",
    info: false,
  });
  assert.deepEqual(permissionRowDecision(row("notifications", "d31-request")), {
    type: "d31-request",
  });
  assert.deepEqual(permissionRowDecision(row("notifications", "request")), {
    type: "request",
    kind: "notifications",
  });
  assert.deepEqual(permissionRowDecision(row("notifications", "settings")), {
    type: "open-settings",
    target: "notifications",
  });
  assert.deepEqual(permissionRowDecision(row("camera", "request")), {
    type: "request",
    kind: "camera",
  });
  assert.deepEqual(permissionRowDecision(row("microphone", "request")), {
    type: "request",
    kind: "microphone",
  });
  assert.deepEqual(permissionRowDecision(row("camera", "settings")), {
    type: "open-settings",
    target: "app",
  });
  assert.deepEqual(permissionRowDecision(row("microphone", "settings")), {
    type: "open-settings",
    target: "app",
  });
  assert.deepEqual(permissionRowDecision(row("cellularData", "settings")), {
    type: "open-settings",
    target: "app",
  });
  assert.deepEqual(permissionRowDecision(row("faceId", "manage")), {
    type: "manage",
  });
  assert.deepEqual(permissionRowDecision(row("photos", "none", true)), {
    type: "none",
  });
  assert.deepEqual(permissionRowDecision(row("camera", "none")), {
    type: "none",
  });
});

test("pushStatus permission is the notification row's authoritative status", () => {
  const base = [
    state({ kind: "notifications", status: "notDetermined", canRequest: true }),
  ];
  const denied = push({ permission: "denied", enabled: true });
  assert.equal(
    withPushNotificationStatus(base, denied)[0].status,
    "denied",
  );
  const granted = buildPermissionCenterRows({
    platformKind: "ios",
    states: base,
    push: push({ permission: "granted", enabled: false }),
    pushControlsSupported: true,
  });
  const grantedRow = granted.find((row) => row.kind === "notifications")!;
  assert.equal(grantedRow.status, "granted");
  assert.equal(grantedRow.action, "none");

  const undecided = buildPermissionCenterRows({
    platformKind: "ios",
    states: base,
    push: push({ permission: "undetermined" }),
    pushControlsSupported: true,
  });
  const undecidedRow = undecided.find((row) => row.kind === "notifications")!;
  assert.equal(undecidedRow.status, "notDetermined");
  assert.equal(undecidedRow.action, "d31-request");

  const fallback = buildPermissionCenterRows({
    platformKind: "ios",
    states: base,
    push: null,
    pushControlsSupported: false,
  });
  assert.equal(
    fallback.find((row) => row.kind === "notifications")!.action,
    "request",
  );
});

test("iOS cellularData and Android network have separate name keys and copy", () => {
  assert.equal(permissionNameKey("cellularData"), "cellularData");
  assert.equal(permissionNameKey("network"), "network");
  assert.equal(permissionNameKey("notifications"), "notifications");
  assert.equal(permissionNameKey("faceId"), "faceId");
  assert.equal(STRINGS.en.permission.cellularData, "Wi-Fi & Cellular Data");
  assert.equal(STRINGS["zh-Hans"].permission.cellularData, "无线局域网与蜂窝网络");
  assert.equal(STRINGS.en.permission.network, "Network");
  assert.equal(STRINGS["zh-Hans"].permission.network, "网络");
});

test("Settings General has three rows and notifications page is removed", () => {
  const general = SETTINGS_SECTIONS.find(
    (section) => section.id === "general",
  )!;
  assert.deepEqual(
    general.entries.map((entry) => entry.id),
    ["appearance", "storage", "permissions"],
  );
  assert.ok(
    !SETTINGS_SECTIONS.some((section) =>
      section.entries.some((entry) => entry.id === "notifications"),
    ),
  );
  assert.ok(!settings.includes('page === "notifications"'));
  assert.ok(!settings.includes("notificationsPage"));
  assert.ok(!settings.includes("notificationRootValue"));
  assert.ok(!("notificationsPage" in STRINGS.en.settings));
  assert.ok(!("notifications" in STRINGS.en.settings.groups));
  assert.equal(STRINGS.en.settings.permissions, "App permissions");
  assert.equal(STRINGS["zh-Hans"].settings.permissions, "应用权限");
  // Face ID Manage returns to App permissions; other security entries return
  // to the settings root; password editing still returns to Lock & password.
  assert.deepEqual(settingsBackAction("permissions"), {
    type: "page",
    page: "root",
  });
  assert.deepEqual(settingsBackAction("security"), {
    type: "page",
    page: "root",
  });
  assert.deepEqual(
    settingsBackAction("security", { securityReturn: "permissions" }),
    { type: "page", page: "permissions" },
  );
  assert.deepEqual(settingsBackAction("password"), {
    type: "page",
    page: "security",
  });
});

test("SettingsScreen wires the permission center without an in-app preference", () => {
  // Read-only platform reads and row model.
  assert.match(settings, /permissionReadKinds\(platform\.kind\)/);
  assert.match(settings, /buildPermissionCenterRows\(\{/);
  assert.match(settings, /permissionRows\.map\(\(row\) => renderPermissionRow\(row\)\)/);
  assert.match(settings, /permissionRowDecision\(row\)/);
  assert.match(settings, /onClick=\{\(\) => void handlePermissionRow\(row\)\}/);
  assert.match(settings, /withPushNotificationStatus\(/);
  assert.match(
    settings,
    /pushPrompt\?\.supported === true && supportsPushControls\(core\)/,
  );

  // D31-controlled notification request vs capability-free fallback.
  assert.match(settings, /outcome = await pushPrompt\.setEnabled\(true\)/);
  assert.match(settings, /await platform\.requestPermission\(decision\.kind\)/);
  const d31Start = settings.indexOf('if (decision.type === "d31-request") {');
  const d31End = settings.indexOf(
    'if (decision.type === "request") {',
    d31Start,
  );
  assert.ok(d31Start > 0 && d31End > d31Start);
  const d31Block = settings.slice(d31Start, d31End);
  assert.match(d31Block, /outcome = await pushPrompt\.setEnabled\(true\)/);
  assert.match(d31Block, /const next = await refreshPermissions\(\)/);
  assert.match(d31Block, /outcome\.state\?\.permission === "granted"/);
  assert.match(d31Block, /status === "denied" \|\|/);
  assert.match(d31Block, /status === "restricted"/);
  assert.match(d31Block, /outcome\.code === NOTIFICATION_PROMPT_DISMISSED/);
  assert.match(d31Block, /t\.permission\.banner\.updated\(name\)/);
  assert.match(d31Block, /t\.permission\.banner\.notAllowed\(name\)/);
  assert.match(d31Block, /t\.permission\.banner\.cancelled/);
  assert.match(d31Block, /setPermissionError\(t\.settings\.actionFailed\)/);
  assert.ok(!d31Block.includes("requestPermission"));
  assert.ok(!d31Block.includes("pushPrompt.refresh()"));
  assert.ok(!settings.includes("shouldFallbackNotificationRequest"));
  assert.ok(!settings.includes("requestNotificationPermission"));
  assert.ok(!settings.includes("requestingNotifications"));
  assert.ok(!settings.includes("pushSwitchAction"));
  assert.ok(!settings.includes("effectivePushEnabled"));
  assert.match(settings, /t\.permission\.banner\.d31Requesting/);
  assert.match(settings, /t\.permission\.banner\.updated\(name\)/);
  assert.match(settings, /t\.permission\.banner\.returnedAllowed\(name\)/);
  assert.match(settings, /t\.permission\.banner\.returnedStillOff\(name\)/);
  assert.match(settings, /t\.permission\.banner\.returnedCellularNeutral/);
  assert.ok(
    !settings.includes("t.permission.banner.returnedStillRestricted"),
    "cellularData return must not use the misleading still-restricted copy",
  );

  // Official settings targets only.
  assert.match(settings, /platform\.openAppSettings\("notifications"\)/);
  assert.match(settings, /platform\.openAppSettings\("app"\)/);
  assert.match(settings, /openSystemSettings\(decision\.target, row\.kind\)/);

  // Foreground recheck + banner/pulse semantics.
  assert.match(settings, /platform\.subscribeAppState\(\(state\) => \{\s*if \(state === "active"\) \{\s*void read\(\);/);
  assert.match(settings, /role="status"\s+aria-live="polite"/);
  assert.match(settings, /setTimeout\(\(\) => \{[\s\S]*?setPermissionPulseKind\(null\);[\s\S]*?\}, 1100\)/);
  assert.match(settings, /aria-busy=\{busy\}/);

  // Face ID Manage opens Lock & password and records the return page.
  assert.match(settings, /securityReturnRef\.current = "permissions";\s*openSettingsPage\("security"\);/);
  assert.match(settings, /settingsBackAction\("security", \{\s*securityReturn: securityReturnRef\.current,/);
  assert.match(settings, /\(\{ securityReturn: securityReturnRef\.current \}\)/);

  // System permission rows never contain a switch.
  const rowStart = settings.indexOf("function renderPermissionRow(");
  const rowEnd = settings.indexOf("function docContent(", rowStart);
  assert.ok(rowStart > 0 && rowEnd > rowStart);
  const rowBlock = settings.slice(rowStart, rowEnd);
  assert.ok(!rowBlock.includes('role="switch"'));
  assert.ok(!rowBlock.includes("<input"));
  assert.match(rowBlock, /perm-status/);
  assert.match(rowBlock, /permissionStatusLabel\(row\.status\)/);
  assert.match(rowBlock, /permissionName\(row\.kind\)/);
  assert.match(rowBlock, /t\.permission\.photos\.pickerNote/);
  assert.match(rowBlock, /row\.kind === "photos"/);
  assert.match(rowBlock, /<span className="perm-status">/);
  assert.ok(!rowBlock.includes("perm-pill"));
  assert.ok(!rowBlock.includes("permissionStatusGlyph"));
  assert.ok(!rowBlock.includes("permissionInfoLabel"));
  assert.match(rowBlock, /const className = `perm-row/);

  // The rejected in-app preference concept is gone from the permission page.
  assert.ok(!settings.includes("renderNotificationPreference"));
  assert.ok(!settings.includes("notificationPreferenceView"));
  assert.ok(!settings.includes("handlePreferenceToggle"));
  assert.ok(!settings.includes("openPreferenceSettings"));
  assert.ok(!settings.includes("togglePush"));
  assert.ok(!settings.includes("permission.pref"));
  assert.ok(!settings.includes("inAppSection"));
  assert.ok(!settings.includes("inAppOnly"));
  assert.ok(!settings.includes("pref-card"));
  assert.ok(!settings.includes("pref-section"));
  assert.ok(!settings.includes("pref-switch"));
  assert.ok(!settings.includes("pref-row"));
  assert.ok(!settings.includes("perm-legend"));
  assert.ok(!settings.includes("permission-footnote"));
  assert.ok(!settings.includes("perm-section-head"));
  assert.ok(!settings.includes("perm-section-title"));
  assert.ok(!settings.includes("perm-pill"));
  assert.ok(!settings.includes("appPermissions"));
  assert.match(settings, /t\.permission\.info\.androidNetwork/);
  assert.ok(!settings.includes("systemManaged"));
  assert.ok(!settings.includes("permissionStatusGlyph"));
  assert.ok(!settings.includes("systemControlled"));
  assert.ok(!settings.includes("permission.hint"));
  assert.ok(!settings.includes("permission.context"));

  // System permission rows use inline SVG glyphs (no emoji), accessible pills.
  assert.match(settings, /function PermissionGlyph/);
  assert.match(settings, /aria-hidden="true"\s+focusable="false"/);
  assert.ok(!/[😀-🙏]/u.test(settings));
});

test("i18n permission copy, terminology and preserved legacy keys", () => {
  for (const locale of ["en", "zh-Hans"] as const) {
    const t = STRINGS[locale];
    const values = allPermissionStrings(locale);
    for (const value of values) {
      assert.ok(value.length > 0, `${locale} empty permission copy`);
    }
    assert.ok(t.permission.notifications.length > 0);
  }
  // Same key shape in both locales.
  const shape = (value: unknown): unknown => {
    if (typeof value === "function") {
      return "fn";
    }
    if (value !== null && typeof value === "object") {
      return Object.fromEntries(
        Object.entries(value as Record<string, unknown>)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([key, item]) => [key, shape(item)]),
      );
    }
    return typeof value;
  };
  assert.deepEqual(shape(STRINGS.en.permission), shape(STRINGS["zh-Hans"].permission));
  assert.ok(!("appPermissions" in STRINGS.en.settings));
  assert.ok(!("appPermissions" in STRINGS["zh-Hans"].settings));

  // Simplified permission center copy: row name + plain status, one Info line.
  assert.equal(STRINGS.en.permission.notifications, "Notifications");
  assert.equal(STRINGS["zh-Hans"].permission.notifications, "新消息通知");
  assert.equal(STRINGS.en.permission.photos.name, "Photos");
  assert.equal(STRINGS["zh-Hans"].permission.photos.name, "相册");
  assert.equal(
    STRINGS.en.permission.photos.pickerNote,
    "Pick photos with the system photo picker",
  );
  assert.equal(
    STRINGS["zh-Hans"].permission.photos.pickerNote,
    "使用系统照片选择器选择照片",
  );
  assert.equal(STRINGS.en.permission.status.granted, "Allowed");
  assert.equal(STRINGS["zh-Hans"].permission.status.granted, "已允许");
  assert.equal(STRINGS.en.permission.status.notDetermined, "Not asked");
  assert.equal(STRINGS["zh-Hans"].permission.status.notDetermined, "未询问");
  assert.equal(STRINGS.en.permission.status.denied, "Denied");
  assert.equal(STRINGS["zh-Hans"].permission.status.denied, "已拒绝");
  assert.equal(STRINGS.en.permission.status.restricted, "Restricted");
  assert.equal(STRINGS["zh-Hans"].permission.status.restricted, "受限");
  assert.equal(STRINGS.en.permission.status.noPermission, "No permission needed");
  assert.equal(STRINGS["zh-Hans"].permission.status.noPermission, "无需授权");
  assert.equal(STRINGS.en.permission.status.checkInSettings, "Check in Settings");
  assert.equal(
    STRINGS["zh-Hans"].permission.status.checkInSettings,
    "以系统设置为准",
  );
  assert.equal(STRINGS.en.permission.info.androidNetwork, "No app permission");
  assert.equal(STRINGS["zh-Hans"].permission.info.androidNetwork, "无应用权限");
  assert.equal(STRINGS.en.permission.action.manage, "Manage");
  assert.equal(STRINGS["zh-Hans"].permission.action.manage, "管理");
  for (const permission of [
    STRINGS.en.permission,
    STRINGS["zh-Hans"].permission,
  ]) {
    assert.ok(!("hint" in permission));
    assert.ok(!("context" in permission));
    assert.ok(!("footnote" in permission));
    assert.ok("cellularData" in permission);
    assert.ok(!("systemManaged" in permission.status));
  }
  assert.equal(
    STRINGS.en.permission.banner.returnedCellularNeutral,
    "Returned from system settings; check network permissions in Settings.",
  );
  assert.equal(
    STRINGS["zh-Hans"].permission.banner.returnedCellularNeutral,
    "已从系统设置返回；网络权限请以系统设置为准。",
  );
  assert.equal(
    STRINGS.en.permission.banner.updated("Camera"),
    "Permission updated: Camera is now allowed.",
  );
  assert.equal(
    STRINGS["zh-Hans"].permission.banner.updated("相机"),
    "权限已更新：相机已允许。",
  );
  assert.equal(
    STRINGS.en.permission.banner.d31Requesting,
    "Requesting notification permission…",
  );
  assert.equal(
    STRINGS["zh-Hans"].permission.banner.d31Requesting,
    "正在请求通知权限…",
  );
  assert.equal(
    STRINGS.en.permission.banner.notAllowed("Camera"),
    "Camera is off. Tap again to open system settings.",
  );
  assert.equal(
    STRINGS["zh-Hans"].permission.banner.notAllowed("相机"),
    "未允许相机。可再次点按前往系统设置。",
  );
  for (const locale of ["en", "zh-Hans"] as const) {
    const banner = STRINGS[locale].permission.banner;
    assert.doesNotMatch(banner.d31Requesting, /D31|gate|门控/i);
    assert.doesNotMatch(banner.notAllowed("Camera"), /row|整行/i);
  }
  assert.equal(
    STRINGS.en.permission.banner.returnedAllowed("Camera"),
    "Returned from system settings and rechecked: Camera is now allowed.",
  );
  assert.equal(
    STRINGS["zh-Hans"].permission.banner.returnedStillOff("相机"),
    "已从系统设置返回并重检：相机仍未允许。",
  );
  assert.ok(!("appPermissions" in STRINGS.en.settings));
  assert.ok(!("appPermissions" in STRINGS["zh-Hans"].settings));
  assert.ok(!("pref" in STRINGS.en.permission));
  assert.ok(!("pref" in STRINGS["zh-Hans"].permission));
  for (const locale of ["en", "zh-Hans"] as const) {
    const serialized = JSON.stringify(STRINGS[locale].permission);
    assert.doesNotMatch(serialized, /in-app preference|应用内偏好|仅应用内|In-app only/i);
  }

  // Complete terminology migration: user copy says Self-destruct password /
  // 自毁密码; internal duress* keys and legacy ChatScreen keys stay.
  for (const locale of ["en", "zh-Hans"] as const) {
    const t = STRINGS[locale].settings;
    const duressCopy = [
      t.duressPassword,
      t.duressLabel,
      t.duressConfirmLabel,
      t.duressEnableNote,
      t.duressDisableNote,
      t.duressConfirmOn,
      t.duressConfirmOff,
      t.duressSameAsPassword,
    ];
    for (const value of duressCopy) {
      assert.doesNotMatch(value, /duress|胁迫/i);
    }
    if (locale === "en") {
      for (const value of duressCopy) {
        assert.match(value, /Self-destruct password/i);
      }
    } else {
      for (const value of duressCopy) {
        assert.match(value, /自毁密码/);
      }
    }
    assert.ok(t.permissionDenied.length > 0);
    assert.ok(t.permissionRestricted.length > 0);
    assert.ok(t.permissionOpenSettings.length > 0);
    assert.ok(t.permissionReadFailed.length > 0);
  }
  assert.ok(!i18n.includes("notificationsPage"));
  assert.ok(!i18n.includes("permissionsMedia"));
});

test("permission center CSS meets touch, token, motion and focus rules", () => {
  assert.ok(permissionCss.length > 0);
  assert.match(permissionCss, /\.perm-row \{[^}]*min-height:\s*64px;/);
  assert.match(permissionCss, /\.perm-status \{[^}]*color:\s*var\(--text-muted\);/);
  assert.match(permissionCss, /\.perm-status \{[^}]*font-weight:\s*400;/);
  assert.match(permissionCss, /\.perm-sub \{/);
  assert.ok(!/\.perm-pill/.test(permissionCss));
  assert.ok(!/\.perm-legend/.test(permissionCss));
  assert.ok(!/\.perm-section-head/.test(permissionCss));
  assert.ok(!/\.permission-footnote/.test(permissionCss));
  assert.ok(!/\.pref-/.test(permissionCss));
  assert.ok(!/1px dashed/.test(permissionCss));
  assert.ok(!/\.perm-section-tag/.test(permissionCss));
  assert.match(permissionCss, /focus-visible \{[^}]*outline:\s*2px solid var\(--focus-ring\)/);
  assert.match(permissionCss, /\.perm-row\.pulse \{[^}]*animation:\s*perm-recheck-pulse 1100ms/);
  assert.match(permissionCss, /prefers-reduced-motion:\s*reduce[\s\S]*?\.perm-row\.pulse \{\s*animation:\s*none;/);
  assert.match(permissionCss, /padding-bottom:\s*var\(--keel-safe-bottom/);
  // Semantic tokens only; no hard-coded colors in the permission center block.
  assert.ok(!/#[0-9a-fA-F]{3,8}/.test(permissionCss));
  assert.ok(!/rgba?\(/.test(permissionCss));
  void i18n;
});
