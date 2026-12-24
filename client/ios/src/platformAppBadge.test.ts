import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  createIosPlatform,
  type AppStateEvents,
} from "./platform.ts";

interface FakeWebkit {
  messageHandlers?: Record<string, { postMessage?: (body: unknown) => void }>;
}

interface BadgeGlobals {
  webkit?: FakeWebkit;
  __keelAppBadgeAuthority?: unknown;
  __keelAppBadgeAuthorityChange?: (state: unknown) => void;
}

function createFakeAppStateEvents(initial: string = "background") {
  const listeners = new Map<string, (event: { payload: unknown }) => void>();
  const runtime: AppStateEvents = {
    listen<T>(event: string, handler: (event: { payload: T }) => void) {
      listeners.set(
        event,
        handler as (event: { payload: unknown }) => void,
      );
      return Promise.resolve(() => {});
    },
    invoke<T>(command: string) {
      assert.equal(command, "app_state_get");
      return Promise.resolve(initial as T);
    },
  };
  return {
    runtime,
    deliver(event: string) {
      listeners.get(event)?.({ payload: null });
    },
  };
}

function installBadgeHandler(posted: unknown[]) {
  const globals = globalThis as BadgeGlobals;
  globals.webkit = {
    messageHandlers: {
      keelAppBadge: {
        postMessage(body: unknown) {
          posted.push(body);
        },
      },
    },
  };
}

function emitBadgeAuthority(state: unknown) {
  const change = (globalThis as BadgeGlobals).__keelAppBadgeAuthorityChange;
  assert.equal(typeof change, "function");
  if (typeof change === "function") {
    change(state);
  }
}

function snapshotBadgeGlobals() {
  const globals = globalThis as BadgeGlobals;
  return {
    webkit: globals.webkit,
    authority: globals.__keelAppBadgeAuthority,
    change: globals.__keelAppBadgeAuthorityChange,
  };
}

function restoreBadgeGlobals(saved: ReturnType<typeof snapshotBadgeGlobals>) {
  const globals = globalThis as BadgeGlobals;
  globals.webkit = saved.webkit;
  if (saved.authority === undefined) {
    delete globals.__keelAppBadgeAuthority;
  } else {
    globals.__keelAppBadgeAuthority = saved.authority;
  }
  if (saved.change === undefined) {
    delete globals.__keelAppBadgeAuthorityChange;
  } else {
    globals.__keelAppBadgeAuthorityChange = saved.change;
  }
}

test("iOS cold start does not write 0 and setAppBadge posts captured generation", () => {
  const posted: unknown[] = [];
  const globals = globalThis as BadgeGlobals;
  const saved = snapshotBadgeGlobals();
  delete globals.__keelAppBadgeAuthority;
  delete globals.__keelAppBadgeAuthorityChange;
  installBadgeHandler(posted);
  try {
    const platform = createIosPlatform();
    assert.deepEqual(posted, []);
    assert.equal(platform.getAppBadgeGeneration(), null);
    // No native authority yet: fail closed, wait for the event.
    platform.setAppBadge?.(100);
    assert.deepEqual(posted, []);

    emitBadgeAuthority({
      generation: 7,
      armed: true,
    });
    assert.equal(platform.getAppBadgeGeneration(), 7);
    platform.setAppBadge?.(100);
    platform.setAppBadge?.(0);
    // Explicit generation capture posts even if a later authority changed;
    // native rejects a stale generation after reset/re-arm.
    platform.setAppBadgeForGeneration(5, 3);
    assert.deepEqual(posted, [
      { count: 100, generation: 7 },
      { count: 0, generation: 7 },
      { count: 5, generation: 3 },
    ]);

    const changes: unknown[] = [];
    const unsubscribe = platform.subscribeAppBadgeAuthority((state) => {
      changes.push(state);
    });
    emitBadgeAuthority({
      generation: 8,
      armed: false,
    });
    assert.deepEqual(changes, [{ generation: 8, armed: false }]);
    assert.equal(platform.getAppBadgeGeneration(), null);
    platform.setAppBadge?.(9);
    assert.equal(posted.length, 3, "unarmed generation must not post via legacy API");
    // An invalid authority payload clears any previous armed generation.
    emitBadgeAuthority({
      generation: 9,
      armed: true,
    });
    assert.equal(platform.getAppBadgeGeneration(), 9);
    emitBadgeAuthority({
      generation: 0,
      armed: true,
    });
    assert.equal(platform.getAppBadgeGeneration(), null);
    platform.setAppBadge?.(1);
    assert.equal(posted.length, 3, "malformed payload must clear old armed state");
    unsubscribe();
  } finally {
    restoreBadgeGlobals(saved);
  }
});

test("iOS setAppBadge rejects invalid counts and generations before posting", () => {
  const posted: unknown[] = [];
  const globals = globalThis as BadgeGlobals;
  const saved = snapshotBadgeGlobals();
  delete globals.__keelAppBadgeAuthority;
  delete globals.__keelAppBadgeAuthorityChange;
  installBadgeHandler(posted);
  try {
    const platform = createIosPlatform();
    emitBadgeAuthority({
      generation: 4,
      armed: true,
    });
    platform.setAppBadge?.(-1);
    platform.setAppBadge?.(1.5);
    platform.setAppBadge?.(Number.NaN);
    platform.setAppBadge?.(Number.POSITIVE_INFINITY);
    platform.setAppBadge?.(Number.MAX_SAFE_INTEGER + 1);
    platform.setAppBadgeForGeneration(-1, 4);
    platform.setAppBadgeForGeneration(1.5, 4);
    platform.setAppBadgeForGeneration(Number.MAX_SAFE_INTEGER + 1, 4);
    platform.setAppBadgeForGeneration(1, 0);
    platform.setAppBadgeForGeneration(1, -1);
    platform.setAppBadgeForGeneration(1, 1.5);
    platform.setAppBadgeForGeneration(1, Number.NaN);
    platform.setAppBadgeForGeneration(1, Number.MAX_SAFE_INTEGER + 1);
    assert.deepEqual(posted, []);
    platform.setAppBadge?.(Number.MAX_SAFE_INTEGER);
    platform.setAppBadgeForGeneration(Number.MAX_SAFE_INTEGER, 4);
    assert.deepEqual(posted, [
      { count: Number.MAX_SAFE_INTEGER, generation: 4 },
      { count: Number.MAX_SAFE_INTEGER, generation: 4 },
    ]);
  } finally {
    restoreBadgeGlobals(saved);
  }
});

test("iOS setAppBadge is a synchronous no-op when the handler is absent or throws", () => {
  const globals = globalThis as BadgeGlobals;
  const saved = snapshotBadgeGlobals();
  delete globals.__keelAppBadgeAuthority;
  delete globals.__keelAppBadgeAuthorityChange;
  try {
    globals.webkit = undefined;
    const platform = createIosPlatform();
    emitBadgeAuthority({
      generation: 4,
      armed: true,
    });
    assert.doesNotThrow(() => platform.setAppBadge?.(4));

    globals.webkit = {
      messageHandlers: {
        keelAppBadge: {
          postMessage() {
            throw new Error("bridge unavailable");
          },
        },
      },
    };
    assert.doesNotThrow(() => platform.setAppBadge?.(5));
  } finally {
    restoreBadgeGlobals(saved);
  }
});

test("iOS foreground never resends a cached badge count", async () => {
  const posted: unknown[] = [];
  const globals = globalThis as BadgeGlobals;
  const saved = snapshotBadgeGlobals();
  delete globals.__keelAppBadgeAuthority;
  delete globals.__keelAppBadgeAuthorityChange;
  globals.webkit = undefined;
  try {
    const fake = createFakeAppStateEvents();
    const platform = createIosPlatform(fake.runtime);
    installBadgeHandler(posted);
    emitBadgeAuthority({
      generation: 7,
      armed: true,
    });
    platform.setAppBadge?.(42);
    assert.deepEqual(posted, [{ count: 42, generation: 7 }]);

    const stop = platform.subscribeAppState(() => {});
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    fake.deliver("keel:app-background");
    fake.deliver("keel:app-active");
    // Background preserves the native baseline; foreground waits for the
    // UI's authoritative recalibration rather than replaying a JS cache.
    assert.deepEqual(posted, [{ count: 42, generation: 7 }]);
    stop();
  } finally {
    restoreBadgeGlobals(saved);
  }
});

test("NativeChromeBridge calibrates through the ledger and syncs authority", () => {
  const bridge = readFileSync(
    new URL(
      "../src-tauri/gen/apple/Sources/keel-ios/NativeChromeBridge.mm",
      import.meta.url,
    ),
    "utf8",
  );
  assert.match(bridge, /#import "AppBadgeDisplayReset\.h"/);
  assert.match(bridge, /kKeelAppBadgeHandlerName = @"keelAppBadge"/);
  const installStart = bridge.indexOf("KeelEnsureHandlerInstalledOnMain");
  const installEnd = bridge.indexOf("KeelInstallAttemptOnMain", installStart);
  assert.ok(installStart >= 0 && installEnd > installStart);
  const install = bridge.slice(installStart, installEnd);
  assert.match(
    install,
    /addScriptMessageHandler:gKeelChromeController\s+name:kKeelChromeHandlerName/,
  );
  assert.match(
    install,
    /addScriptMessageHandler:gKeelChromeController\s+name:kKeelAppBadgeHandlerName/,
  );

  assert.match(
    bridge,
    /if \(\[message\.name isEqualToString:kKeelAppBadgeHandlerName\]\)/,
  );
  assert.match(bridge, /KeelParseBadgeRequest\(message\.body, &count, &generation\)/);
  assert.match(bridge, /CFBooleanGetTypeID/);
  assert.match(bridge, /!isfinite\(raw\) \|\| raw < 0\.0 \|\| floor\(raw\) != raw/);
  assert.match(bridge, /raw > 9007199254740991\.0/);
  assert.match(bridge, /generationRaw < 1\.0/);
  assert.match(bridge, /generationRaw > 9007199254740991\.0/);
  assert.doesNotMatch(bridge, /\(double\)NSIntegerMax/);

  const handlerStart = bridge.indexOf(
    "if ([message.name isEqualToString:kKeelAppBadgeHandlerName])",
  );
  const handlerEnd = bridge.indexOf(
    "if (![message.name isEqualToString:kKeelChromeHandlerName])",
    handlerStart,
  );
  const handler = bridge.slice(handlerStart, handlerEnd);
  assert.match(handler, /keel_app_badge_calibrate_and_apply\(/);
  assert.match(handler, /KeelApplyAppBadgeOnMainNow\(\(NSInteger\)badge\)/);
  assert.match(handler, /dispatch_async\(dispatch_get_main_queue\(\), \^\{/);
  assert.match(handler, /KeelAppBadgeForegroundAllowsCalibration\(\)/);
  assert.equal(
    handler.match(/KeelAppBadgeForegroundAllowsCalibration\(\)/g)?.length,
    2,
  );
  assert.doesNotMatch(handler, /dispatch_sync|dispatch_semaphore|semaphore_wait/);
  assert.doesNotMatch(handler, /keel_app_badge_calibrate\(/);
  assert.doesNotMatch(handler, /KeelApplyAppBadgeOnMain\(/);

  const gateStart = bridge.indexOf(
    "static BOOL KeelAppBadgeForegroundAllowsCalibration",
  );
  const gateEnd = bridge.indexOf(
    "static void KeelApplyAppBadgeOnMainNow",
    gateStart,
  );
  assert.ok(gateStart >= 0 && gateEnd > gateStart);
  const gate = bridge.slice(gateStart, gateEnd);
  assert.match(gate, /\[NSThread isMainThread\]/);
  assert.match(gate, /\[UIApplication sharedApplication\]\.applicationState == UIApplicationStateActive/);

  assert.match(
    bridge,
    /if \(@available\(iOS 16\.0, \*\)\) \{[\s\S]{0,220}setBadgeCount:count/,
  );
  assert.match(bridge, /applicationIconBadgeNumber = count/);
  const applyStart = bridge.indexOf("static void KeelApplyAppBadgeOnMainNow");
  const applyEnd = bridge.indexOf("static void KeelSendEvent", applyStart);
  assert.ok(applyStart >= 0 && applyEnd > applyStart);
  const apply = bridge.slice(applyStart, applyEnd);
  assert.match(apply, /if \(!\[NSThread isMainThread\] \|\| count < 0\)/);
  assert.doesNotMatch(apply, /dispatch_sync|dispatch_semaphore|semaphore_wait/);
  // Badge permission is already requested by PushBridge; this bridge only
  // writes counts and must not add another authorization prompt.
  assert.doesNotMatch(bridge, /requestAuthorizationWithOptions/);

  const syncStart = bridge.indexOf("static void KeelSyncAppBadgeAuthorityOnMain");
  const syncEnd = bridge.indexOf("void keel_native_app_badge_sync_state", syncStart);
  assert.ok(syncStart >= 0 && syncEnd > syncStart);
  const sync = bridge.slice(syncStart, syncEnd);
  assert.match(sync, /keel_app_badge_current_generation\(\)/);
  assert.match(sync, /keel_app_badge_armed_generation\(\)/);
  assert.match(sync, /window\.__keelAppBadgeAuthority/);
  assert.match(sync, /window\.__keelAppBadgeAuthorityChange/);
  assert.match(bridge, /void keel_native_app_badge_sync_state\(void\)/);
  const attemptStart = bridge.indexOf("static void KeelInstallAttemptOnMain(void) {");
  assert.ok(attemptStart >= 0);
  const attemptEnd = bridge.indexOf("static void KeelScheduleChromeRetryOnMain", attemptStart);
  assert.ok(attemptStart >= 0 && attemptEnd > attemptStart);
  assert.match(
    bridge.slice(attemptStart, attemptEnd),
    /KeelSyncAppBadgeAuthorityOnMain\(\)/,
  );
  assert.match(bridge, /UIApplicationDidEnterBackgroundNotification/);
  assert.match(bridge, /keel_app_badge_mark_inactive\(\)/);
});

test("NativeChromeBridge badge parser bounds at JS MAX_SAFE_INTEGER", () => {
  const bridge = readFileSync(
    new URL(
      "../src-tauri/gen/apple/Sources/keel-ios/NativeChromeBridge.mm",
      import.meta.url,
    ),
    "utf8",
  );
  const start = bridge.indexOf("static BOOL KeelParseBadgeRequest");
  const end = bridge.indexOf("static void KeelApplyAppBadgeOnMainNow", start);
  assert.ok(start >= 0 && end > start);
  const parser = bridge.slice(start, end);
  assert.match(parser, /!isfinite\(raw\)/);
  assert.match(parser, /raw < 0\.0/);
  assert.match(parser, /floor\(raw\) != raw/);
  assert.match(parser, /raw > 9007199254740991\.0/);
  assert.match(parser, /generationRaw < 1\.0/);
  assert.match(parser, /generationRaw > 9007199254740991\.0/);
  assert.doesNotMatch(parser, /NSIntegerMax/);

  const accepts = (raw: number) =>
    Number.isFinite(raw) &&
    !(raw < 0.0) &&
    Math.floor(raw) === raw &&
    !(raw > 9007199254740991.0);
  assert.equal(accepts(Number.MAX_SAFE_INTEGER), true);
  assert.equal(accepts(9007199254740992), false);
  assert.equal(accepts(-1), false);
  assert.equal(accepts(1.5), false);
  assert.equal(accepts(Number.NaN), false);
  assert.equal(accepts(Number.POSITIVE_INFINITY), false);
});
