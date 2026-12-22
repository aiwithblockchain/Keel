import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import type {
  PermissionState,
  PermissionStatus,
  PushState,
} from "@keel/contracts";

import {
  NOTIFICATION_PROMPT_DISMISSED,
  PERMISSION_ROWS,
  buildPermissionCenterRows,
  canRequestPermission,
  fallbackNotificationPermission,
  isNotificationOn,
  isPermissionOn,
  isPermissionRowClickable,
  normalizePermissionStatus,
  permissionCenterRowKinds,
  permissionDisplayStatus,
  permissionNameKey,
  permissionReadKinds,
  permissionRowAction,
  permissionRowDecision,
  shouldFallbackNotificationRequest,
  visiblePermissionRows,
  withPushNotificationStatus,
  type PermissionCenterRow,
} from "../src/permissionCenter.ts";
import { SETTINGS_SECTIONS } from "../src/settingsSections.ts";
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
  return [
    t.notifications,
    t.notificationsOn,
    t.notificationsOff,
    t.network.title,
    t.network.openSettings,
    t.network.pathIos,
    t.network.pathAndroid,
    t.microphone,
    t.camera,
    t.faceId,
    t.action.manage,
    t.banner.updated("X"),
    t.banner.returnedAllowed("X"),
    t.banner.returnedStillOff("X"),
    t.banner.notAllowed("X"),
    t.banner.cancelled,
    t.banner.requesting,
    t.banner.d31Requesting,
    t.banner.openingSettings,
    t.banner.openingNotificationSettings,
  ];
}

test("platform rows include the stateless network handoff and exclude photos and cellularData", () => {
  assert.deepEqual(permissionCenterRowKinds("ios"), [
    "notifications",
    "network",
    "microphone",
    "camera",
    "faceId",
  ]);
  assert.deepEqual(permissionCenterRowKinds("android"), [
    "notifications",
    "network",
    "microphone",
    "camera",
  ]);
  assert.deepEqual(permissionCenterRowKinds("macos"), ["notifications"]);
  assert.deepEqual(permissionReadKinds("ios"), PERMISSION_ROWS);
  assert.deepEqual(PERMISSION_ROWS, [
    "notifications",
    "microphone",
    "camera",
    "faceId",
  ]);
  assert.deepEqual(permissionReadKinds("android"), [
    "notifications",
    "microphone",
    "camera",
  ]);
  assert.deepEqual(permissionReadKinds("macos"), ["notifications"]);
  for (const kinds of [
    permissionReadKinds("ios"),
    permissionReadKinds("android"),
    PERMISSION_ROWS,
  ]) {
    assert.ok(!kinds.includes("photos"));
    assert.ok(!kinds.includes("cellularData"));
    assert.ok(!(kinds as readonly string[]).includes("network"));
  }
  assert.match(settings, /permissionReadKinds\(platform\.kind\)/);
  assert.ok(!settings.includes('getPermission("photos")'));
  assert.ok(!settings.includes('getPermission("cellularData")'));
  assert.ok(!settings.includes('getPermission("network")'));
});

test("buildPermissionCenterRows emits fixed order with a stateless network row and no photos row", () => {
  const iosRows = buildPermissionCenterRows({
    platformKind: "ios",
    states: [
      state({ kind: "notifications", status: "granted" }),
      state({ kind: "microphone", status: "notDetermined", canRequest: true }),
      state({ kind: "camera", status: "denied" }),
      state({ kind: "faceId", status: "restricted" }),
      state({ kind: "photos", status: "limited" }),
      state({ kind: "cellularData", status: "unknown" }),
    ],
  });
  assert.deepEqual(
    iosRows.map((row) => row.kind),
    ["notifications", "network", "microphone", "camera", "faceId"],
  );
  assert.ok(!iosRows.some((row) => (row.kind as string) === "photos"));
  assert.ok(!iosRows.some((row) => (row.kind as string) === "cellularData"));
  const network = iosRows.find((row) => row.kind === "network")!;
  assert.equal(network.state, null);
  assert.equal(network.status, null);
  assert.equal(network.action, "settings");
  assert.ok(!("info" in network));
  assert.deepEqual(permissionRowDecision(network), {
    type: "open-settings",
    target: "app",
  });

  const androidRows = buildPermissionCenterRows({
    platformKind: "android",
    states: [
      state({ kind: "camera", status: "granted" }),
      state({ kind: "notifications", status: "denied" }),
      state({ kind: "photos", status: "denied" }),
      state({ kind: "cellularData", status: "unknown" }),
    ],
  });
  assert.deepEqual(
    androidRows.map((row) => row.kind),
    ["notifications", "network", "camera"],
  );
  assert.ok(!androidRows.some((row) => row.kind === "faceId"));
  assert.ok(!androidRows.some((row) => (row.kind as string) === "photos"));

  const desktop = buildPermissionCenterRows({
    platformKind: "macos",
    states: [state({ kind: "notifications", status: "granted" })],
  });
  assert.deepEqual(
    desktop.map((row) => row.kind),
    ["notifications"],
  );
});

test("unsupported rows are hidden while the stateless network row stays visible", () => {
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
  assert.ok(built.some((row) => row.kind === "network"));
});

test("limited is never rendered and normalizes to unknown", () => {
  assert.equal(normalizePermissionStatus("limited"), "unknown");
  for (const kind of ["camera", "microphone", "notifications"] as const) {
    const rowState = state({ kind, status: "limited", canRequest: true });
    assert.equal(permissionDisplayStatus(rowState), "unknown");
    assert.equal(permissionRowAction(rowState), "settings");
  }
  for (const locale of ["en", "zh-Hans"] as const) {
    assert.ok(!("status" in STRINGS[locale].permission));
    assert.ok(!("noPermission" in STRINGS[locale].permission));
  }
});

test("all permission rows expose only On or Off while preserving raw actions", () => {
  assert.equal(isPermissionOn("notifications", null), false);
  assert.equal(isPermissionOn("notifications", { status: "granted" }), true);
  assert.equal(isPermissionOn("notifications", { status: "limited" }), true);
  assert.equal(isPermissionOn("microphone", { status: "granted" }), true);
  assert.equal(isPermissionOn("microphone", { status: "limited" }), false);
  assert.equal(isPermissionOn("camera", { status: "granted" }), true);
  assert.equal(isPermissionOn("camera", { status: "unknown" }), false);
  assert.equal(isPermissionOn("faceId", { status: "granted" }), true);
  assert.equal(isPermissionOn("faceId", { status: "restricted" }), false);
  assert.equal(isPermissionOn("network", null), false);
  for (const status of [
    "notDetermined",
    "denied",
    "restricted",
    "unknown",
  ] as PermissionStatus[]) {
    assert.equal(isPermissionOn("notifications", { status }), false, status);
    assert.equal(isPermissionOn("camera", { status }), false, status);
  }

  const row = (
    kind: PermissionCenterRow["kind"],
    stateValue: PermissionCenterRow["state"],
    action: PermissionCenterRow["action"],
  ) => ({ kind, state: stateValue, action });

  assert.equal(
    isPermissionRowClickable(
      row("notifications", state({ kind: "notifications", status: "granted" }), "none"),
    ),
    false,
  );
  assert.equal(
    isPermissionRowClickable(
      row(
        "notifications",
        state({ kind: "notifications", status: "limited" }),
        "settings",
      ),
    ),
    false,
    "limited displays On and is read-only",
  );
  assert.equal(
    isPermissionRowClickable(
      row(
        "notifications",
        state({ kind: "notifications", status: "notDetermined", canRequest: true }),
        "d31-request",
      ),
    ),
    true,
  );
  assert.equal(
    isPermissionRowClickable(
      row(
        "camera",
        state({ kind: "camera", status: "denied" }),
        "settings",
      ),
    ),
    true,
  );
  assert.equal(
    isPermissionRowClickable(
      row(
        "camera",
        state({ kind: "camera", status: "granted" }),
        "none",
      ),
    ),
    false,
  );
  assert.equal(
    isPermissionRowClickable(
      row(
        "faceId",
        state({ kind: "faceId", status: "granted" }),
        "manage",
      ),
    ),
    true,
    "Face ID keeps Manage even when On",
  );
  assert.equal(
    isPermissionRowClickable(row("network", null, "settings")),
    true,
  );
});

test("notifications expose a two-state display while actions keep raw permission semantics", () => {
  assert.equal(isNotificationOn(null), false);
  assert.equal(isNotificationOn({ status: "granted" }), true);
  assert.equal(isNotificationOn({ status: "limited" }), true);
  for (const status of [
    "notDetermined",
    "denied",
    "restricted",
    "unknown",
  ] as PermissionStatus[]) {
    assert.equal(isNotificationOn({ status }), false, status);
  }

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
  assert.equal(
    permissionRowAction(
      state({ kind: "notifications", status: "granted", supported: false }),
    ),
    "none",
  );
});

test("permission center rows map every permission to On or Off and keep Face ID Manage", () => {
  const rows = buildPermissionCenterRows({
    platformKind: "ios",
    states: [
      state({ kind: "notifications", status: "granted" }),
      state({ kind: "microphone", status: "denied" }),
      state({ kind: "camera", status: "granted" }),
      state({ kind: "faceId", status: "restricted" }),
    ],
  });
  assert.deepEqual(
    rows.map((row) => [
      row.kind,
      row.kind === "network" ? null : isPermissionOn(row.kind, row.state),
    ]),
    [
      ["notifications", true],
      ["network", null],
      ["microphone", false],
      ["camera", true],
      ["faceId", false],
    ],
  );
  const faceId = rows.find((row) => row.kind === "faceId")!;
  assert.equal(isPermissionRowClickable(faceId), true);
  assert.deepEqual(permissionRowDecision(faceId), { type: "manage" });
  const faceIdOn = buildPermissionCenterRows({
    platformKind: "ios",
    states: [state({ kind: "faceId", status: "granted" })],
  }).find((row) => row.kind === "faceId")!;
  assert.equal(isPermissionOn("faceId", faceIdOn.state), true);
  assert.equal(isPermissionRowClickable(faceIdOn), true);
  assert.deepEqual(permissionRowDecision(faceIdOn), { type: "manage" });
});

test("permission display statuses stay generic for remaining rows", () => {
  for (const kind of ["notifications", "microphone", "camera", "faceId"] as const) {
    assert.equal(
      permissionDisplayStatus(state({ kind, status: "unknown" })),
      "unknown",
      `${kind} unknown stays unknown`,
    );
  }
  for (const status of ["granted", "restricted"] as PermissionStatus[]) {
    assert.equal(
      permissionDisplayStatus(state({ kind: "camera", status })),
      status,
    );
  }
  const rows = buildPermissionCenterRows({
    platformKind: "ios",
    states: [
      state({ kind: "notifications", status: "unknown" }),
      state({ kind: "camera", status: "granted" }),
      state({ kind: "faceId", status: "restricted" }),
    ],
  });
  assert.equal(rows.find((row) => row.kind === "notifications")!.status, "unknown");
  assert.equal(rows.find((row) => row.kind === "camera")!.status, "granted");
  assert.equal(rows.find((row) => row.kind === "faceId")!.status, "restricted");
  assert.equal(rows.find((row) => row.kind === "network")!.status, null);
  assert.ok(!rows.some((row) => (row.kind as string) === "photos"));
});

test("permission center source and copy contain no removed photos or legacy network remnants", () => {
  const permissionSource = source("../src/permissionCenter.ts");
  const removedCopy = [
    "无线局域网与蜂窝网络",
    "Wi-Fi & Cellular Data",
    "以系统设置为准",
    "Check in Settings",
    "No app permission",
    "returnedStillRestricted",
    "returnedCellularNeutral",
    "openingAppSettings",
    "androidNetwork",
  ];
  for (const banned of removedCopy) {
    assert.ok(!i18n.includes(banned), `i18n still contains ${banned}`);
    assert.ok(!settings.includes(banned), `SettingsScreen still contains ${banned}`);
  }
  for (const banned of [
    "cellularData",
    "checkInSettings",
    "noAppPermission",
    "permission.photos",
    "noPermission",
  ]) {
    assert.ok(
      !permissionSource.includes(banned),
      `permissionCenter still contains ${banned}`,
    );
  }
  assert.equal(
    canRequestPermission(
      state({
        kind: "cellularData",
        status: "notDetermined",
        canRequest: true,
      }),
    ),
    false,
    "cellularData stays non-requestable even though no row exists",
  );
  for (const banned of [
    "cellularData",
    "checkInSettings",
    "noAppPermission",
    "openingAppSettings",
    "returnedStillRestricted",
    "returnedCellularNeutral",
    "permission.photos",
    "noPermission",
    "pickerNote",
  ]) {
    assert.ok(!settings.includes(banned), `SettingsScreen still contains ${banned}`);
  }
  const finishStart = settings.indexOf("const finishPendingReturn");
  const finishEnd = settings.indexOf("// Reading status never prompts", finishStart);
  const finishBlock = settings.slice(finishStart, finishEnd);
  assert.match(
    finishBlock,
    /if \(status === "granted"\) \{\s*setPermissionBanner\(\{\s*tone: "success",\s*text: t\.permission\.banner\.returnedAllowed\(name\),/,
  );
  assert.match(
    finishBlock,
    /\} else \{\s*setPermissionBanner\(\{\s*tone: "neutral",\s*text: t\.permission\.banner\.returnedStillOff\(name\),/,
  );
  assert.ok(!finishBlock.includes("cellularData"));
});

test("only PUSH_UNAVAILABLE notification requests fall back to the system request", () => {
  const unavailable = { ok: false, denied: false, code: "PUSH_UNAVAILABLE" };
  assert.equal(shouldFallbackNotificationRequest(unavailable, "notifications"), true);
  for (const kind of ["microphone", "camera", "network", "faceId"] as const) {
    assert.equal(shouldFallbackNotificationRequest(unavailable, kind), false);
  }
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

test("camera, microphone and Face ID actions cover every state", () => {
  for (const kind of ["camera", "microphone"] as const) {
    assert.equal(
      permissionRowAction(
        state({ kind, status: "notDetermined", canRequest: true }),
        { pushControlsSupported: true },
      ),
      "request",
    );
    assert.equal(permissionRowAction(state({ kind, status: "granted" })), "none");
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

  // Photos is never queried or rendered; an unsupported kind has no action.
  assert.equal(
    permissionRowAction(state({ kind: "photos", status: "denied" })),
    "settings",
  );
  assert.equal(
    permissionRowAction(
      state({ kind: "photos", status: "denied", supported: false }),
    ),
    "none",
  );
});

test("row decisions select official targets and the network row is a stateless app-settings handoff", () => {
  const row = (
    kind: Parameters<typeof permissionRowDecision>[0]["kind"],
    action: Parameters<typeof permissionRowDecision>[0]["action"],
  ) => ({ kind, action });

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
  assert.deepEqual(permissionRowDecision(row("faceId", "manage")), {
    type: "manage",
  });
  assert.deepEqual(permissionRowDecision(row("camera", "none")), {
    type: "none",
  });
  for (const action of ["settings", "none", "request", "d31-request"] as const) {
    assert.deepEqual(permissionRowDecision(row("network", action)), {
      type: "open-settings",
      target: "app",
    });
  }
});

test("pushStatus permission is authoritatively mapped onto the notification row", () => {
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
  assert.deepEqual(
    granted.map((row) => row.kind),
    ["notifications", "network"],
  );
  const grantedRow = granted.find((row) => row.kind === "notifications")!;
  assert.equal(grantedRow.status, "granted");
  assert.equal(grantedRow.action, "none");
  assert.equal(isNotificationOn(grantedRow.state), true);

  const undecided = buildPermissionCenterRows({
    platformKind: "ios",
    states: base,
    push: push({ permission: "undetermined" }),
    pushControlsSupported: true,
  });
  const undecidedRow = undecided.find((row) => row.kind === "notifications")!;
  assert.equal(undecidedRow.status, "notDetermined");
  assert.equal(undecidedRow.action, "d31-request");
  assert.equal(isNotificationOn(undecidedRow.state), false);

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

test("permission names cover the current visible rows only", () => {
  for (const kind of [
    "notifications",
    "network",
    "microphone",
    "camera",
    "faceId",
  ] as const) {
    assert.equal(permissionNameKey(kind), kind);
  }
  for (const permission of [
    STRINGS.en.permission,
    STRINGS["zh-Hans"].permission,
  ]) {
    assert.ok("network" in permission);
    assert.ok(!("photos" in permission));
    assert.ok(!("cellularData" in permission));
    assert.ok(!("info" in permission));
  }
});

test("permission center wires binary row labels and read-only On state", () => {
  assert.match(settings, /isPermissionOn\(row\.kind, row\.state\)/);
  assert.match(settings, /isPermissionRowClickable\(row\)/);
  assert.ok(!settings.includes("permissionStatusLabel"));
  assert.ok(!settings.includes("permission.status"));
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

test("SettingsScreen wires the permission center with a stateless network row, two-state notifications and no photos", () => {
  // Read-only platform reads and row model.
  assert.match(settings, /permissionReadKinds\(platform\.kind\)/);
  assert.match(settings, /buildPermissionCenterRows\(\{/);
  assert.match(
    settings,
    /permissionRows\.map\(\(row\) => renderPermissionRow\(row\)\)/,
  );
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

  // Official settings targets only, including the stateless network row.
  assert.match(settings, /platform\.openAppSettings\("notifications"\)/);
  assert.match(settings, /platform\.openAppSettings\("app"\)/);
  assert.match(settings, /openSystemSettings\(decision\.target, row\.kind\)/);
  const networkStart = settings.indexOf('if (row.kind === "network") {');
  const networkEnd = settings.indexOf("setPermissionBanner({", networkStart);
  assert.ok(networkStart > 0 && networkEnd > networkStart);
  const networkBlock = settings.slice(networkStart, networkEnd);
  const handlerStart = settings.indexOf("async function handlePermissionRow(");
  assert.ok(handlerStart > 0 && handlerStart < networkStart);
  assert.match(
    settings.slice(handlerStart, networkStart),
    /if \(permissionBusyKind !== null\) \{\s*return;\s*\}/,
  );
  assert.match(networkBlock, /const opened = await platform\s*\.openAppSettings\("app"\)\s*\.catch\(\(\) => false\);/);
  assert.match(
    networkBlock,
    /if \(!opened\) \{\s*permissionErrorSourceRef\.current = "action";\s*setPermissionError\(t\.settings\.actionFailed\);\s*\}/,
  );
  assert.ok(!networkBlock.includes("getPermission"));
  assert.ok(!networkBlock.includes("pendingReturnRef"));
  assert.ok(!networkBlock.includes("refreshPermissions"));
  assert.ok(!networkBlock.includes("cellularData"));

  // Foreground recheck + banner/pulse semantics.
  assert.match(
    settings,
    /platform\.subscribeAppState\(\(state\) => \{\s*if \(state === "active"\) \{\s*void read\(\);/,
  );
  assert.match(settings, /role="status"\s+aria-live="polite"/);
  assert.match(
    settings,
    /setTimeout\(\(\) => \{[\s\S]*?setPermissionPulseKind\(null\);[\s\S]*?\}, 1100\)/,
  );
  assert.match(settings, /aria-busy=\{busy\}/);
  assert.match(settings, /disabled=\{busy\}/);

  // Face ID Manage opens Lock & password and records the return page.
  assert.match(
    settings,
    /securityReturnRef\.current = "permissions";\s*openSettingsPage\("security"\);/,
  );
  assert.match(
    settings,
    /settingsBackAction\("security", \{\s*securityReturn: securityReturnRef\.current,/,
  );
  assert.match(settings, /\(\{ securityReturn: securityReturnRef\.current \}\)/);

  // System permission rows never contain a switch.
  const rowStart = settings.indexOf("function renderPermissionRow(");
  const rowEnd = settings.indexOf("function docContent(", rowStart);
  const rowBlock = settings.slice(rowStart, rowEnd);
  assert.ok(rowStart > 0 && rowEnd > rowStart);
  assert.ok(!rowBlock.includes('role="switch"'));
  assert.ok(!rowBlock.includes("<input"));
  assert.match(rowBlock, /perm-status/);
  assert.match(rowBlock, /isPermissionOn\(row\.kind, row\.state\)/);
  assert.match(rowBlock, /isPermissionRowClickable\(row\)/);
  assert.match(rowBlock, /permissionName\(row\.kind\)/);
  assert.match(rowBlock, /t\.permission\.notificationsOn/);
  assert.match(rowBlock, /t\.permission\.notificationsOff/);
  assert.ok(!rowBlock.includes("permission.status"));
  assert.ok(!rowBlock.includes("permissionStatusLabel"));
  assert.match(rowBlock, /row\.kind === "network"/);
  assert.match(rowBlock, /t\.permission\.network\.openSettings/);
  assert.match(rowBlock, /t\.permission\.network\.pathIos/);
  assert.match(rowBlock, /t\.permission\.network\.pathAndroid/);
  assert.match(rowBlock, /network-row/);
  assert.ok(!rowBlock.includes("permission.photos"));
  assert.ok(!rowBlock.includes("noPermission"));
  assert.ok(!rowBlock.includes("pickerNote"));
  assert.match(rowBlock, /const className = `perm-row/);
  assert.ok(!rowBlock.includes("perm-pill"));
  assert.ok(!rowBlock.includes("permissionStatusGlyph"));
  assert.ok(!rowBlock.includes("permissionInfoLabel"));

  // The rejected in-app preference concept and old legacy sections are gone.
  for (const banned of [
    "renderNotificationPreference",
    "notificationPreferenceView",
    "handlePreferenceToggle",
    "openPreferenceSettings",
    "togglePush",
    "permission.pref",
    "inAppSection",
    "inAppOnly",
    "pref-card",
    "pref-section",
    "pref-switch",
    "pref-row",
    "perm-legend",
    "permission-footnote",
    "perm-section-head",
    "perm-section-title",
    "perm-pill",
    "appPermissions",
    "t.permission.info",
    "systemManaged",
    "permissionStatusGlyph",
    "systemControlled",
    "permission.hint",
    "permission.context",
  ]) {
    assert.ok(!settings.includes(banned), banned);
  }

  // Inline SVG glyphs (no emoji), including the network globe.
  assert.match(settings, /function PermissionGlyph/);
  assert.match(settings, /aria-hidden="true"\s+focusable="false"/);
  assert.match(settings, /case "network":\s*return "network";/);
  assert.ok(!/[\u{1F300}-\u{1FAFF}]/u.test(settings));
});

test("i18n permission copy matches the frozen two-state and network copy in both locales", () => {
  for (const locale of ["en", "zh-Hans"] as const) {
    const t = STRINGS[locale];
    for (const value of allPermissionStrings(locale)) {
      assert.ok(value.length > 0, `${locale} empty permission copy`);
    }
    assert.ok(t.permissionSetup.checkingNetwork.length > 0);
  }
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
  assert.deepEqual(
    shape(STRINGS.en.permission),
    shape(STRINGS["zh-Hans"].permission),
  );
  assert.deepEqual(
    shape(STRINGS.en.permissionSetup),
    shape(STRINGS["zh-Hans"].permissionSetup),
  );
  assert.ok(!("appPermissions" in STRINGS.en.settings));
  assert.ok(!("appPermissions" in STRINGS["zh-Hans"].settings));

  const en = STRINGS.en;
  const zh = STRINGS["zh-Hans"];
  assert.equal(en.permission.notifications, "Notifications");
  assert.equal(zh.permission.notifications, "新消息通知");
  assert.equal(en.permission.notificationsOn, "On");
  assert.equal(zh.permission.notificationsOn, "已开启");
  assert.equal(en.permission.notificationsOff, "Off");
  assert.equal(zh.permission.notificationsOff, "未开启");
  assert.equal(en.permission.network.title, "Network");
  assert.equal(zh.permission.network.title, "网络");
  assert.equal(en.permission.network.openSettings, "Open Settings");
  assert.equal(zh.permission.network.openSettings, "前往设置");
  assert.equal(
    en.permission.network.pathIos,
    "Adjust in Settings → Cellular → Keel → Wireless Data",
  );
  assert.equal(
    zh.permission.network.pathIos,
    "在 设置 → 蜂窝网络 → Keel → 无线数据 中调整",
  );
  assert.equal(
    en.permission.network.pathAndroid,
    "Adjust in system app settings or data usage (varies by device)",
  );
  assert.equal(
    zh.permission.network.pathAndroid,
    "在系统应用设置或流量使用中调整（因机型而异）",
  );
  assert.equal(en.permission.microphone, "Recording & microphone");
  assert.equal(zh.permission.microphone, "录音与麦克风");
  assert.equal(en.permission.camera, "Camera");
  assert.equal(zh.permission.camera, "相机");
  assert.equal(en.permission.faceId, "Face ID");
  assert.equal(zh.permission.faceId, "Face ID");

  assert.equal(en.permission.action.manage, "Manage");
  assert.equal(zh.permission.action.manage, "管理");

  for (const permission of [en.permission, zh.permission]) {
    assert.ok(!("hint" in permission));
    assert.ok(!("context" in permission));
    assert.ok(!("footnote" in permission));
    assert.ok(!("photos" in permission));
    assert.ok(!("info" in permission));
    assert.ok(!("cellularData" in permission));
    assert.ok(!("status" in permission));
    assert.ok(!("noPermission" in permission));
    assert.ok(!("returnedStillRestricted" in permission.banner));
    assert.ok(!("returnedCellularNeutral" in permission.banner));
    assert.ok(!("openingAppSettings" in permission.banner));
    assert.ok(!("pref" in permission));
    assert.ok("network" in permission);
    assert.ok("notificationsOn" in permission);
    assert.ok("notificationsOff" in permission);
  }
  assert.equal(
    en.permission.banner.updated("Camera"),
    "Permission updated: Camera is now allowed.",
  );
  assert.equal(
    zh.permission.banner.updated("相机"),
    "权限已更新：相机已允许。",
  );
  assert.equal(
    en.permission.banner.d31Requesting,
    "Requesting notification permission…",
  );
  assert.equal(
    zh.permission.banner.d31Requesting,
    "正在请求通知权限…",
  );
  assert.equal(
    en.permission.banner.notAllowed("Camera"),
    "Camera is off. Tap again to open system settings.",
  );
  assert.equal(
    zh.permission.banner.notAllowed("相机"),
    "未允许相机。可再次点按前往系统设置。",
  );
  for (const locale of ["en", "zh-Hans"] as const) {
    const banner = STRINGS[locale].permission.banner;
    assert.doesNotMatch(banner.d31Requesting, /D31|gate|门控/i);
    assert.doesNotMatch(banner.notAllowed("Camera"), /row|整行/i);
  }
  assert.equal(
    en.permission.banner.returnedAllowed("Camera"),
    "Returned from system settings and rechecked: Camera is now allowed.",
  );
  assert.equal(
    zh.permission.banner.returnedStillOff("相机"),
    "已从系统设置返回并重检：相机仍未允许。",
  );
  for (const locale of ["en", "zh-Hans"] as const) {
    const serialized = JSON.stringify(STRINGS[locale].permission);
    assert.doesNotMatch(
      serialized,
      /in-app preference|应用内偏好|仅应用内|In-app only/i,
    );
  }

  // Old onboarding network prompt copy and keys are gone.
  assert.ok(!("onboarding" in en.network));
  assert.ok(!("onboarding" in zh.network));
  assert.ok(!i18n.includes("network.onboarding"));
  assert.ok(!i18n.includes('"onboarding": {\n      "title"'));

  // Complete terminology migration for duress remains intact.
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

test("permission setup copy matches the frozen table in both locales", () => {
  const pairs: Array<
    [keyof typeof STRINGS.en.permissionSetup, string, string]
  > = [
    ["checkingNetwork", "Checking your network", "正在检查网络连接"],
    [
      "checkingNetworkHint",
      "If your system asks, choose Allow.",
      "如果系统询问，请选择允许。",
    ],
    [
      "checkingNetworkAgain",
      "Confirming your connection",
      "正在确认网络连接",
    ],
    ["networkTitle", "Turn on network access", "开启网络访问"],
    [
      "networkBody",
      "Keel needs network access to send messages and sync. Allow Keel to use wireless data, then come back and try again.",
      "Keel 需要联网来收发消息和同步。请允许 Keel 使用无线数据，然后返回重试。",
    ],
    [
      "iosPath",
      "Settings → Cellular → Keel → Wireless Data → WLAN & Cellular Data",
      "设置 → 蜂窝网络 → Keel → 无线数据 → WLAN 与蜂窝网络",
    ],
    [
      "androidPath",
      "Settings → Apps → Keel → Data usage (varies by device)",
      "设置 → 应用 → Keel → 流量使用（因机型而异）",
    ],
    ["openSettings", "Open Settings", "前往设置"],
    ["retry", "Retry", "重试"],
    ["later", "Later", "稍后"],
    ["stillOffline", "Still can’t connect", "仍无法连接网络"],
  ];
  assert.deepEqual(
    Object.keys(STRINGS.en.permissionSetup).sort(),
    pairs.map(([key]) => key).sort(),
  );
  for (const [key, enValue, zhValue] of pairs) {
    assert.equal(STRINGS.en.permissionSetup[key], enValue, `${key} en`);
    assert.equal(
      STRINGS["zh-Hans"].permissionSetup[key],
      zhValue,
      `${key} zh`,
    );
  }
});

test("permission center CSS meets touch, token, motion and focus rules", () => {
  assert.ok(permissionCss.length > 0);
  assert.match(permissionCss, /\.perm-row \{[^}]*min-height:\s*64px;/);
  assert.match(permissionCss, /\.perm-status \{[^}]*color:\s*var\(--text-muted\);/);
  assert.match(permissionCss, /\.perm-status \{[^}]*font-weight:\s*400;/);
  assert.match(permissionCss, /\.perm-sub \{/);
  assert.match(permissionCss, /\.perm-manage \{/);
  assert.match(permissionCss, /\.perm-row\.network-row/);
  assert.match(permissionCss, /\.permission-setup-layer \{/);
  assert.ok(!/\.perm-pill/.test(permissionCss));
  assert.ok(!/\.perm-legend/.test(permissionCss));
  assert.ok(!/\.perm-section-head/.test(permissionCss));
  assert.ok(!/\.permission-footnote/.test(permissionCss));
  assert.ok(!/\.pref-/.test(permissionCss));
  assert.ok(!/1px dashed/.test(permissionCss));
  assert.ok(!/\.perm-section-tag/.test(permissionCss));
  assert.match(
    permissionCss,
    /focus-visible \{[^}]*outline:\s*2px solid var\(--focus-ring\)/,
  );
  assert.match(
    permissionCss,
    /\.perm-row\.pulse \{[^}]*animation:\s*perm-recheck-pulse 1100ms/,
  );
  assert.match(
    permissionCss,
    /prefers-reduced-motion:\s*reduce[\s\S]*?\.perm-row\.pulse \{\s*animation:\s*none;/,
  );
  assert.match(permissionCss, /padding-bottom:\s*var\(--keel-safe-bottom/);
  // Semantic tokens only; no hard-coded colors in the permission center block.
  assert.ok(!/#[0-9a-fA-F]{3,8}/.test(permissionCss));
  assert.ok(!/rgba?\(/.test(permissionCss));
});
