import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import type { PermissionState, PermissionStatus, PushState } from "@keel/contracts";

import {
  PERMISSION_ROWS,
  buildPermissionCenterRows,
  canRequestPermission,
  normalizePermissionStatus,
  notificationPreferenceView,
  permissionCenterRowKinds,
  permissionContextKey,
  permissionDisplayStatus,
  permissionHintKey,
  permissionNameKey,
  permissionReadKinds,
  permissionRowAction,
  permissionRowDecision,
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
    t.photos,
    t.microphone,
    t.camera,
    t.network,
    t.cellularData,
    t.faceId,
    ...Object.values(t.context),
    ...Object.values(t.status),
    ...Object.values(t.hint),
    t.action.manage,
    t.pref.title,
    t.pref.description,
    t.pref.loading,
    t.pref.loadFailed,
    ...Object.values(t.pref.hint),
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
    t.banner.notAllowed("X"),
    t.footnote,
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

test("Info rows are read-only system-managed facts with no action", () => {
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
  assert.equal(photos.status, "systemManaged");
  assert.equal(photos.action, "none");
  assert.deepEqual(permissionRowDecision(photos), { type: "none" });

  const androidRows = buildPermissionCenterRows({
    platformKind: "android",
    states: [state({ kind: "camera", status: "granted" })],
  });
  const network = androidRows.find((row) => row.kind === "network")!;
  assert.ok(network.info);
  assert.equal(network.status, "systemManaged");
  assert.equal(network.action, "none");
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
  assert.equal(STRINGS.en.permission.status.systemManaged, "System-managed");
  assert.equal(STRINGS["zh-Hans"].permission.status.systemManaged, "无需授权");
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

test("hints and copy keys cover platform-specific states", () => {
  assert.equal(
    permissionHintKey(
      state({ kind: "cellularData", status: "granted" }),
      "settings",
      "ios",
    ),
    "cellularAllowed",
  );
  assert.equal(
    permissionHintKey(
      state({ kind: "cellularData", status: "restricted" }),
      "settings",
      "ios",
    ),
    "cellularRestricted",
  );
  assert.equal(
    permissionHintKey(
      state({ kind: "cellularData", status: "unknown" }),
      "settings",
      "ios",
    ),
    "cellularUnknown",
  );
  assert.equal(
    permissionHintKey(state({ kind: "faceId", status: "granted" }), "manage", "ios"),
    "faceId",
  );
  assert.equal(
    permissionHintKey(
      state({ kind: "faceId", status: "notDetermined" }),
      "manage",
      "ios",
    ),
    "faceIdNotSetUp",
  );
  assert.equal(
    permissionHintKey(
      state({ kind: "faceId", status: "restricted" }),
      "manage",
      "ios",
    ),
    "faceIdRestricted",
  );
  assert.equal(
    permissionHintKey(
      state({ kind: "camera", status: "notDetermined", canRequest: true }),
      "request",
      "ios",
    ),
    "notAskedRequest",
  );
  assert.equal(
    permissionHintKey(
      state({ kind: "camera", status: "notDetermined", canRequest: false }),
      "settings",
      "ios",
    ),
    "notAskedSettings",
  );
  assert.equal(
    permissionHintKey(state({ kind: "camera", status: "granted" }), "none", "ios"),
    "allowed",
  );
  assert.equal(
    permissionHintKey(state({ kind: "camera", status: "denied" }), "settings", "ios"),
    "denied",
  );
  assert.equal(
    permissionHintKey(
      state({ kind: "camera", status: "denied", canRequest: false }),
      "settings",
      "android",
    ),
    "dontAskAgain",
  );
  assert.equal(
    permissionHintKey(
      state({ kind: "microphone", status: "restricted" }),
      "settings",
      "android",
    ),
    "restricted",
  );
  assert.equal(
    permissionHintKey(
      state({ kind: "camera", status: "unknown" }),
      "settings",
      "ios",
    ),
    "unknown",
  );
  assert.equal(STRINGS.en.permission.hint.unknown, "System-controlled · Tap for guidance");
  assert.equal(STRINGS["zh-Hans"].permission.hint.unknown, "由系统管理 · 点按查看设置引导");
  assert.equal(permissionNameKey("cellularData"), "network");
  assert.equal(permissionNameKey("network"), "network");
  assert.equal(permissionContextKey("photos"), "photos");
  assert.equal(permissionContextKey("network"), "androidNetwork");
  assert.equal(permissionContextKey("cellularData"), "cellularData");
});

test("in-app preference is never independently ON while system permission is off", () => {
  assert.deepEqual(notificationPreferenceView(null), {
    systemGranted: false,
    checked: false,
    hint: "systemOff",
    rowAction: "open-settings",
  });
  assert.deepEqual(
    notificationPreferenceView(push({ permission: "granted", enabled: true })),
    {
      systemGranted: true,
      checked: true,
      hint: "on",
      rowAction: "toggle",
    },
  );
  assert.deepEqual(
    notificationPreferenceView(push({ permission: "granted", enabled: false })),
    {
      systemGranted: true,
      checked: false,
      hint: "off",
      rowAction: "toggle",
    },
  );
  for (const permission of ["denied", "undetermined"] as const) {
    assert.deepEqual(
      notificationPreferenceView(push({ permission, enabled: true })),
      {
        systemGranted: false,
        checked: false,
        hint: "systemOff",
        rowAction: "open-settings",
      },
    );
  }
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

test("SettingsScreen wires the permission center and preference semantics", () => {
  // Read-only platform reads and row model.
  assert.match(settings, /permissionReadKinds\(platform\.kind\)/);
  assert.match(settings, /buildPermissionCenterRows\(\{/);
  assert.match(settings, /permissionRows\.map\(\(row\) => renderPermissionRow\(row\)\)/);
  assert.match(settings, /permissionRowDecision\(row\)/);
  assert.match(settings, /onClick=\{\(\) => void handlePermissionRow\(row\)\}/);
  assert.match(settings, /withPushNotificationStatus\(/);
  assert.match(settings, /notificationPreferenceView\(pushState\)/);
  assert.match(
    settings,
    /pushPrompt\?\.supported === true && supportsPushControls\(core\)/,
  );

  // D31-controlled notification request vs capability-free fallback.
  assert.match(settings, /outcome = await pushPrompt\.setEnabled\(true\)/);
  assert.match(settings, /await platform\.requestPermission\(decision\.kind\)/);
  assert.ok(!settings.includes("requestNotificationPermission"));
  assert.ok(!settings.includes("requestingNotifications"));
  assert.ok(!settings.includes("pushSwitchAction"));
  assert.ok(!settings.includes("effectivePushEnabled"));
  assert.match(settings, /t\.permission\.banner\.d31Requesting/);
  assert.match(settings, /t\.permission\.banner\.updated\(name\)/);
  assert.match(settings, /t\.permission\.banner\.returnedAllowed\(name\)/);
  assert.match(settings, /t\.permission\.banner\.returnedStillOff\(name\)/);
  assert.match(settings, /t\.permission\.banner\.returnedStillRestricted\(name\)/);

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
  const rowEnd = settings.indexOf("function renderNotificationPreference(", rowStart);
  assert.ok(rowStart > 0 && rowEnd > rowStart);
  const rowBlock = settings.slice(rowStart, rowEnd);
  assert.ok(!rowBlock.includes('role="switch"'));
  assert.ok(!rowBlock.includes("<input"));
  assert.match(rowBlock, /perm-pill \$\{row\.status\}/);
  assert.match(rowBlock, /permissionStatusGlyph\(row\.status\)/);
  assert.match(rowBlock, /permissionName\(row\.kind\)/);

  // In-app preference: granted -> switch button; not granted -> row button
  // with a purely visual aria-hidden switch span (no nested interactive).
  const prefStart = settings.indexOf("function renderNotificationPreference(");
  const prefEnd = settings.indexOf("function title(", prefStart);
  assert.ok(prefStart > 0 && prefEnd > prefStart);
  const prefBlock = settings.slice(prefStart, prefEnd);
  assert.match(prefBlock, /role="switch"/);
  assert.match(prefBlock, /aria-checked=\{view\.checked\}/);
  assert.match(prefBlock, /aria-disabled=\{false\}/);
  assert.match(prefBlock, /aria-hidden="true"[\s\S]*?<span className="switch-knob" \/>/);
  assert.match(prefBlock, /className="switch pref-visual" aria-hidden="true"/);
  assert.match(prefBlock, /\{systemOff \? \(\s*<button\s+className="pref-row"[\s\S]*?onClick=\{\(\) => void openPreferenceSettings\(\)\}/);
  assert.match(prefBlock, /t\.permission\.pref\.hint\[view\.hint\]/);
  assert.match(prefBlock, /t\.settings\.appPermissions\.inAppSection/);
  assert.match(prefBlock, /t\.settings\.appPermissions\.inAppOnly/);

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
    assert.equal(t.settings.appPermissions.inAppOnly === "", false);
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
  assert.deepEqual(
    shape(STRINGS.en.settings.appPermissions),
    shape(STRINGS["zh-Hans"].settings.appPermissions),
  );

  // Design §9 exact copy (critical strings).
  assert.equal(STRINGS.en.permission.photos, "Photos");
  assert.equal(STRINGS["zh-Hans"].permission.photos, "相册");
  assert.equal(
    STRINGS.en.permission.context.photos,
    "Pick photos with the system photo picker",
  );
  assert.equal(
    STRINGS["zh-Hans"].permission.context.photos,
    "使用系统照片选择器选择照片",
  );
  assert.equal(
    STRINGS.en.permission.context.androidNetwork,
    "No app permission needed · Managed by the system",
  );
  assert.equal(
    STRINGS["zh-Hans"].permission.context.androidNetwork,
    "无应用权限，由系统管理",
  );
  assert.equal(STRINGS.en.permission.status.notDetermined, "Not asked");
  assert.equal(STRINGS["zh-Hans"].permission.status.notDetermined, "未请求");
  assert.equal(STRINGS.en.permission.status.systemManaged, "System-managed");
  assert.equal(STRINGS["zh-Hans"].permission.status.systemManaged, "无需授权");
  assert.equal(
    STRINGS.en.permission.hint.dontAskAgain,
    "Don't ask again · Tap for system settings",
  );
  assert.equal(
    STRINGS["zh-Hans"].permission.hint.dontAskAgain,
    "不再询问 · 点按前往系统设置",
  );
  assert.equal(STRINGS.en.permission.action.manage, "Manage");
  assert.equal(STRINGS["zh-Hans"].permission.action.manage, "管理");
  assert.equal(
    STRINGS.en.permission.pref.description,
    "This is a Keel in-app preference, not a system permission. System notifications must be allowed above before alerts can arrive.",
  );
  assert.equal(
    STRINGS["zh-Hans"].permission.pref.description,
    "这是 Keel 应用内偏好，不是系统权限；系统通知需先在上方允许，提醒才会送达。",
  );
  assert.equal(
    STRINGS.en.permission.pref.hint.systemOff,
    "System notifications are not allowed. Allow them in system settings first.",
  );
  assert.equal(
    STRINGS["zh-Hans"].permission.pref.hint.systemOff,
    "系统通知权限未允许，请先允许系统通知。",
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
    STRINGS.en.permission.banner.returnedAllowed("Camera"),
    "Returned from system settings and rechecked: Camera is now allowed.",
  );
  assert.equal(
    STRINGS["zh-Hans"].permission.banner.returnedStillOff("相机"),
    "已从系统设置返回并重检：相机仍未允许。",
  );
  assert.equal(
    STRINGS.en.settings.appPermissions.systemControlled,
    "System-controlled; always matches system settings",
  );
  assert.equal(
    STRINGS["zh-Hans"].settings.appPermissions.systemControlled,
    "由系统管理；状态与系统设置实时一致",
  );
  assert.equal(STRINGS.en.settings.appPermissions.systemSection, "System permissions");
  assert.equal(STRINGS.en.settings.appPermissions.inAppSection, "In-app preference");
  assert.equal(STRINGS.en.settings.appPermissions.inAppOnly, "In-app only");
  assert.equal(STRINGS["zh-Hans"].settings.appPermissions.inAppOnly, "仅应用内");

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
    assert.ok(t.appPermissions.systemControlled.length > 0);
  }
  assert.ok(!i18n.includes("notificationsPage"));
  assert.ok(!i18n.includes("permissionsMedia"));
});

test("permission center CSS meets touch, token, motion and focus rules", () => {
  assert.ok(permissionCss.length > 0);
  assert.match(permissionCss, /\.perm-row \{[^}]*min-height:\s*64px;/);
  assert.match(permissionCss, /\.perm-pill\.granted \{[^}]*var\(--accent-dim\)/);
  assert.match(permissionCss, /\.perm-pill\.systemManaged \{[^}]*border-style:\s*dashed/);
  assert.match(permissionCss, /\.pref-card \{[^}]*border:\s*1px dashed/);
  assert.match(permissionCss, /\.pref-switch \{[^}]*min-height:\s*44px;/);
  assert.match(permissionCss, /focus-visible \{[^}]*outline:\s*2px solid var\(--focus-ring\)/);
  assert.match(permissionCss, /\.perm-row\.pulse \{[^}]*animation:\s*perm-recheck-pulse 1100ms/);
  assert.match(permissionCss, /prefers-reduced-motion:\s*reduce[\s\S]*?\.perm-row\.pulse \{\s*animation:\s*none;/);
  assert.match(permissionCss, /padding-bottom:\s*var\(--keel-safe-bottom/);
  // Semantic tokens only; no hard-coded colors in the permission center block.
  assert.ok(!/#[0-9a-fA-F]{3,8}/.test(permissionCss));
  assert.ok(!/rgba?\(/.test(permissionCss));
  void i18n;
});
