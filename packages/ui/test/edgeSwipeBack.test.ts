import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import type { PlatformAdapter } from "@keel/contracts";

import {
  activePage,
  createBackRouter,
  initialTabsState,
  openChatPage,
  openNewChatPage,
  openShareAddressPage,
  pushPage,
  selectTab,
} from "../src/backRouter.ts";
import {
  EDGE_SWIPE_GUARD_STATE,
  EDGE_SWIPE_TRIGGER_KEY,
  createEdgeSwipeBackController,
  createEdgeSwipeRuntime,
  deriveEdgeSwipeAllowed,
  edgeSwipeRouteCovered,
  exposeEdgeSwipeTrigger,
  type EdgeSwipeBackController,
  type EdgeSwipeEventTarget,
  type EdgeSwipeHistoryLike,
} from "../src/edgeSwipeBack.ts";

function source(path: string): string {
  return readFileSync(new URL(`../src/${path}`, import.meta.url), "utf8");
}

interface FakeEnvironment {
  history: EdgeSwipeHistoryLike;
  target: EdgeSwipeEventTarget;
  entries: unknown[];
  index: number;
  events: string[];
  enabledCalls: boolean[];
  backs: number;
  listenerCount: number;
  flushPopState(): void;
  simulateUserBack(): void;
  emitPopState(): void;
}

function createFakeEnvironment(): FakeEnvironment {
  const entries: unknown[] = [null];
  let index = 0;
  const pendingBacks: number[] = [];
  const events: string[] = [];
  const enabledCalls: boolean[] = [];
  let listener: (() => void) | null = null;

  const env: FakeEnvironment = {
    entries,
    get index() {
      return index;
    },
    set index(next: number) {
      index = next;
    },
    events,
    enabledCalls,
    backs: 0,
    get listenerCount() {
      return listener ? 1 : 0;
    },
    history: {
      pushState(state) {
        entries.splice(index + 1);
        entries.push(state);
        index += 1;
        events.push("push");
      },
      back() {
        env.backs += 1;
        events.push("back");
        pendingBacks.push(1);
      },
    },
    target: {
      addEventListener(_type, next) {
        listener = next;
      },
      removeEventListener(_type, next) {
        if (listener === next) {
          listener = null;
        }
      },
    },
    flushPopState() {
      if (pendingBacks.length === 0) {
        return;
      }
      pendingBacks.shift();
      if (index > 0) {
        index -= 1;
      }
      listener?.();
    },
    simulateUserBack() {
      assert.ok(index > 0, "user back needs a history entry behind the guard");
      index -= 1;
      listener?.();
    },
    emitPopState() {
      listener?.();
    },
  };
  return env;
}

function createController(
  env: FakeEnvironment,
  overrides: {
    setEnabled?: (enabled: boolean) => void | Promise<void>;
    onBack?: () => void;
    onGuardConsumed?: () => void;
  } = {},
): EdgeSwipeBackController {
  return createEdgeSwipeBackController({
    history: env.history,
    target: env.target,
    setEnabled(next) {
      env.enabledCalls.push(next);
      env.events.push(`enable:${next}`);
      overrides.setEnabled?.(next);
    },
    onBack: overrides.onBack ?? (() => undefined),
    onGuardConsumed: overrides.onGuardConsumed,
  });
}

test("D36 history: allowed pushes one guard before enabling, leaving pops it", () => {
  const env = createFakeEnvironment();
  let backCalls = 0;
  const controller = createController(env, {
    onBack: () => {
      backCalls += 1;
    },
  });

  controller.sync(false);
  assert.equal(controller.state, "idle");
  assert.deepEqual(env.enabledCalls, [false]);
  assert.equal(env.entries.length, 1);

  controller.sync(true);
  assert.equal(controller.state, "armed");
  assert.deepEqual(env.entries, [null, EDGE_SWIPE_GUARD_STATE]);
  assert.deepEqual(env.enabledCalls, [false, true]);
  // The guard entry exists before native is enabled.
  assert.deepEqual(env.events, ["enable:false", "push", "enable:true"]);

  // Still allowed: keep the same single guard and do not toggle native again.
  controller.sync(true);
  assert.equal(env.entries.length, 2);
  assert.deepEqual(env.enabledCalls, [false, true]);

  // Leaving disables first, then asks history.back() to remove the guard.
  controller.sync(false);
  assert.equal(controller.state, "disarming");
  assert.deepEqual(env.enabledCalls, [false, true, false]);
  assert.equal(env.backs, 1);
  assert.deepEqual(env.events, [
    "enable:false",
    "push",
    "enable:true",
    "enable:false",
    "back",
  ]);

  // The cleanup popstate is consumed without routing a back press.
  env.flushPopState();
  assert.equal(controller.state, "idle");
  assert.equal(backCalls, 0);
  assert.equal(env.index, 0);
  assert.notDeepEqual(env.entries[env.index], EDGE_SWIPE_GUARD_STATE);
  controller.dispose();
});

test("D36 popstate: a guard popstate routes through onBack and re-arms on resync", () => {
  const env = createFakeEnvironment();
  let backCalls = 0;
  let consumed = 0;
  const controller = createController(env, {
    onBack: () => {
      backCalls += 1;
    },
    onGuardConsumed: () => {
      consumed += 1;
    },
  });

  controller.sync(true);
  assert.equal(controller.state, "armed");

  // The user gesture consumes the guard entry and fires popstate.
  env.simulateUserBack();
  assert.equal(controller.state, "idle");
  assert.equal(backCalls, 1);
  assert.equal(consumed, 1);
  assert.equal(env.enabledCalls.at(-1), false);

  // The owner re-evaluates after React commits; still covered -> new guard.
  controller.sync(true);
  assert.equal(controller.state, "armed");
  assert.deepEqual(env.entries, [null, EDGE_SWIPE_GUARD_STATE]);
  assert.equal(env.enabledCalls.at(-1), true);

  // If the routed back landed on a disallowed page, resync stays idle/off.
  env.simulateUserBack();
  controller.sync(false);
  assert.equal(controller.state, "idle");
  assert.equal(env.enabledCalls.at(-1), false);
  assert.equal(env.backs, 0);
  controller.dispose();
});

test("D36 popstate: cleanup traversal is ignored and follows the latest allowed desire", () => {
  const env = createFakeEnvironment();
  let backCalls = 0;
  const controller = createController(env, {
    onBack: () => {
      backCalls += 1;
    },
  });

  controller.sync(true);
  controller.sync(false);
  assert.equal(controller.state, "disarming");

  // Allowed returns while the cleanup popstate is still in flight: wait for
  // the cleanup, then arm one fresh guard and enable native again.
  controller.sync(true);
  assert.equal(controller.state, "disarming");
  assert.equal(env.enabledCalls.at(-1), false);
  env.flushPopState();
  assert.equal(controller.state, "armed");
  assert.equal(env.enabledCalls.at(-1), true);
  assert.equal(backCalls, 0);
  assert.equal(env.entries.length, 2);
  controller.dispose();
});

test("D36 popstate: unexpected popstate while idle never dispatches back", () => {
  const env = createFakeEnvironment();
  let backCalls = 0;
  const controller = createController(env, {
    onBack: () => {
      backCalls += 1;
    },
  });

  controller.sync(false);
  env.emitPopState();
  assert.equal(controller.state, "idle");
  assert.equal(backCalls, 0);
  assert.equal(env.enabledCalls.at(-1), false);
  controller.dispose();
});

test("D36 history: pushState failure keeps the native gesture disabled", () => {
  const env = createFakeEnvironment();
  const failingHistory: EdgeSwipeHistoryLike = {
    pushState() {
      throw new Error("SecurityError");
    },
    back() {
      env.backs += 1;
    },
  };
  const controller = createEdgeSwipeBackController({
    history: failingHistory,
    target: env.target,
    setEnabled(next) {
      env.enabledCalls.push(next);
    },
    onBack() {
      assert.fail("no back dispatch without a guard");
    },
  });

  controller.sync(true);
  assert.equal(controller.state, "idle");
  assert.notEqual(env.enabledCalls.at(-1), true);
  controller.dispose();
});

test("D36 popstate: the guard dispatch goes through backRouter LIFO", () => {
  const env = createFakeEnvironment();
  const router = createBackRouter(() => {
    assert.fail("iOS router fallback must not run");
  });
  const calls: string[] = [];
  router.subscribe(() => {
    calls.push("page");
    return true;
  });
  router.subscribe(() => {
    calls.push("overlay");
    return true;
  });
  const controller = createController(env, {
    onBack: () => {
      router.tryDispatch();
    },
  });

  controller.sync(true);
  env.simulateUserBack();
  assert.deepEqual(calls, ["overlay"]);
  controller.dispose();
});

test("D36 dispose removes the listener, disables native and removes an armed guard", () => {
  const env = createFakeEnvironment();
  let backCalls = 0;
  const controller = createController(env, {
    onBack: () => {
      backCalls += 1;
    },
  });
  controller.sync(true);
  assert.equal(env.listenerCount, 1);

  controller.dispose();
  assert.equal(env.listenerCount, 0);
  assert.equal(controller.state, "idle");
  assert.equal(env.enabledCalls.at(-1), false);
  assert.equal(env.backs, 1);

  env.emitPopState();
  assert.equal(backCalls, 0);
});

test("D36 route scope: chat, new chat, share address and Settings subpages only", () => {
  const root = initialTabsState();
  assert.equal(edgeSwipeRouteCovered(root, false), false);
  assert.equal(edgeSwipeRouteCovered(root, true), false);

  const chat = openChatPage(root, "kl1peer");
  assert.equal(edgeSwipeRouteCovered(chat, false), true);

  const requests = pushPage(chat, "chats", { kind: "requests" });
  assert.equal(activePage(requests)?.kind, "requests");
  assert.equal(edgeSwipeRouteCovered(requests, false), false);

  const newChat = openNewChatPage(requests);
  assert.equal(activePage(newChat)?.kind, "new");
  assert.equal(edgeSwipeRouteCovered(newChat, false), true);

  const shareAddress = openShareAddressPage(requests);
  assert.equal(activePage(shareAddress)?.kind, "shareAddress");
  assert.equal(edgeSwipeRouteCovered(shareAddress, false), true);

  const settingsRoot = selectTab(root, "settings");
  assert.equal(edgeSwipeRouteCovered(settingsRoot, false), false);
  assert.equal(edgeSwipeRouteCovered(settingsRoot, true), true);
  // Stale Settings state never covers the Chats root.
  assert.equal(edgeSwipeRouteCovered(root, true), false);
});

test("D36 allowed owner: lock, boot, background, global overlays and blockers fail closed", () => {
  const base = {
    supported: true,
    ready: true,
    unlocked: true,
    foreground: true,
    globalBlocked: false,
    routeCovered: true,
    surfaceBlocked: false,
  };
  assert.equal(deriveEdgeSwipeAllowed(base), true);

  for (const patch of [
    { supported: false },
    { ready: false }, // boot / loading / failed
    { unlocked: false }, // lock screen / locked vault
    { foreground: false }, // background or hidden document
    { globalBlocked: true }, // scan, strong prompt, network dialog, terms
    { routeCovered: false }, // root, Requests or other excluded page
    { surfaceBlocked: true }, // MediaViewer / chat modal / recording
  ]) {
    assert.equal(
      deriveEdgeSwipeAllowed({ ...base, ...patch }),
      false,
      JSON.stringify(patch),
    );
  }
});

test("D36 runtime: only iOS with the optional setter wraps back routing", async () => {
  const hostCalls: boolean[] = [];
  const iosHost = {
    kind: "ios",
    subscribeBackButton() {
      return () => undefined;
    },
    setEdgeSwipeBackEnabled(enabled: boolean) {
      hostCalls.push(enabled);
      return Promise.resolve();
    },
  } as unknown as PlatformAdapter;

  const ios = createEdgeSwipeRuntime(iosHost);
  assert.equal(ios.supported, true);
  assert.notEqual(ios.platform, iosHost);
  assert.equal(ios.router?.size, 0);
  const order: string[] = [];
  ios.platform.subscribeBackButton(() => {
    order.push("page");
    return false;
  });
  ios.platform.subscribeBackButton(() => {
    order.push("overlay");
    return true;
  });
  assert.equal(ios.router?.tryDispatch(), true);
  assert.deepEqual(order, ["overlay"]);
  assert.ok(ios.setEdgeSwipeBackEnabled);
  await ios.setEdgeSwipeBackEnabled(true);
  assert.deepEqual(hostCalls, [true]);
});

test("D36 Android and dev are untouched even if a setter is present", () => {
  for (const kind of ["android", "macos", "windows", "linux"] as const) {
    const host = {
      kind,
      subscribeBackButton() {
        return () => undefined;
      },
      setEdgeSwipeBackEnabled() {
        assert.fail("non-iOS must never wire the edge-swipe setter");
        return Promise.resolve();
      },
    } as unknown as PlatformAdapter;
    const runtime = createEdgeSwipeRuntime(host);
    assert.equal(runtime.supported, false);
    assert.equal(runtime.platform, host);
    assert.equal(runtime.router, null);
    assert.equal(runtime.setEdgeSwipeBackEnabled, null);
  }

  // An older iOS shell without the optional contract member also stays as-is.
  const olderIos = {
    kind: "ios",
    subscribeBackButton() {
      return () => undefined;
    },
  } as unknown as PlatformAdapter;
  const runtime = createEdgeSwipeRuntime(olderIos);
  assert.equal(runtime.supported, false);
  assert.equal(runtime.platform, olderIos);
  assert.equal(runtime.router, null);
});

test("D36 trigger: idle, disarming and disposed states reject without history.back", () => {
  const idleEnv = createFakeEnvironment();
  const idle = createController(idleEnv);
  idle.sync(false);
  assert.equal(idle.trigger(), false);
  assert.equal(idleEnv.backs, 0);
  assert.equal(idle.state, "idle");
  idle.dispose();
  assert.equal(idle.trigger(), false);
  assert.equal(idleEnv.backs, 0);

  const disarmingEnv = createFakeEnvironment();
  let disarmingBacks = 0;
  const disarming = createController(disarmingEnv, {
    onBack: () => {
      disarmingBacks += 1;
    },
  });
  disarming.sync(true);
  disarming.sync(false);
  assert.equal(disarming.state, "disarming");
  assert.equal(disarmingEnv.backs, 1);
  assert.equal(disarming.trigger(), false);
  assert.equal(disarmingEnv.backs, 1);
  assert.equal(disarming.state, "disarming");
  disarmingEnv.flushPopState();
  assert.equal(disarming.state, "idle");
  assert.equal(disarming.trigger(), false);
  assert.equal(disarmingEnv.backs, 1);
  assert.equal(disarmingBacks, 0);
  disarming.dispose();

  const disposedEnv = createFakeEnvironment();
  const disposed = createController(disposedEnv);
  disposed.sync(true);
  disposed.dispose();
  assert.equal(disposedEnv.backs, 1);
  assert.equal(disposed.trigger(), false);
  assert.equal(disposedEnv.backs, 1);
  assert.equal(disposed.state, "idle");
});

test("D36 trigger: armed consumes the guard once and popstate routes the back", () => {
  const env = createFakeEnvironment();
  let backCalls = 0;
  let consumed = 0;
  const controller = createController(env, {
    onBack: () => {
      backCalls += 1;
    },
    onGuardConsumed: () => {
      consumed += 1;
    },
  });

  controller.sync(true);
  assert.equal(controller.state, "armed");
  assert.equal(env.backs, 0);

  assert.equal(controller.trigger(), true);
  assert.equal(controller.state, "consuming");
  assert.equal(env.backs, 1);
  assert.equal(backCalls, 0);
  assert.equal(consumed, 0);

  // Repeated triggers while consuming are rejected without another back().
  assert.equal(controller.trigger(), false);
  assert.equal(controller.trigger(), false);
  assert.equal(env.backs, 1);
  assert.equal(controller.state, "consuming");

  env.flushPopState();
  assert.equal(controller.state, "idle");
  assert.equal(backCalls, 1);
  assert.equal(consumed, 1);
  assert.equal(env.enabledCalls.at(-1), false);
  // No extra traversal: the guard popstate returned to the base entry.
  assert.equal(env.index, 0);
  assert.notDeepEqual(env.entries[env.index], EDGE_SWIPE_GUARD_STATE);
  controller.dispose();
});

test("D36 trigger: a throwing history.back restores armed and can trigger again", () => {
  const env = createFakeEnvironment();
  let attempts = 0;
  let backCalls = 0;
  let consumed = 0;
  const history: EdgeSwipeHistoryLike = {
    pushState(state) {
      env.history.pushState(state, "");
    },
    back() {
      attempts += 1;
      if (attempts === 1) {
        throw new Error("history back failed");
      }
      env.history.back();
    },
  };
  const controller = createEdgeSwipeBackController({
    history,
    target: env.target,
    setEnabled(next) {
      env.enabledCalls.push(next);
    },
    onBack: () => {
      backCalls += 1;
    },
    onGuardConsumed: () => {
      consumed += 1;
    },
  });

  controller.sync(true);
  assert.equal(controller.trigger(), false);
  assert.equal(controller.state, "armed");
  assert.equal(attempts, 1);
  assert.equal(env.backs, 0);
  assert.equal(backCalls, 0);

  assert.equal(controller.trigger(), true);
  assert.equal(controller.state, "consuming");
  assert.equal(attempts, 2);
  assert.equal(env.backs, 1);
  env.flushPopState();
  assert.equal(backCalls, 1);
  assert.equal(consumed, 1);
  assert.equal(controller.state, "idle");
  controller.dispose();
});

test("D36 trigger: sync waits during consuming and popstate still completes the back", () => {
  const env = createFakeEnvironment();
  let backCalls = 0;
  let consumed = 0;
  const controller = createController(env, {
    onBack: () => {
      backCalls += 1;
    },
    onGuardConsumed: () => {
      consumed += 1;
    },
  });

  controller.sync(true);
  assert.equal(controller.trigger(), true);
  assert.equal(controller.state, "consuming");
  assert.equal(env.backs, 1);
  const enabledBefore = env.enabledCalls.length;

  controller.sync(false);
  controller.sync(true);
  assert.equal(controller.state, "consuming");
  assert.equal(env.backs, 1);
  assert.equal(env.enabledCalls.length, enabledBefore);
  assert.equal(backCalls, 0);

  env.flushPopState();
  assert.equal(controller.state, "idle");
  assert.equal(backCalls, 1);
  assert.equal(consumed, 1);
  assert.equal(env.enabledCalls.at(-1), false);
  controller.dispose();
});

test("D36 trigger: dispose only removes history for armed, never for consuming", () => {
  const armedEnv = createFakeEnvironment();
  const armed = createController(armedEnv);
  armed.sync(true);
  armed.dispose();
  assert.equal(armedEnv.backs, 1);
  assert.equal(armedEnv.listenerCount, 0);
  assert.equal(armed.state, "idle");
  assert.equal(armedEnv.enabledCalls.at(-1), false);

  const consumingEnv = createFakeEnvironment();
  let backCalls = 0;
  const consuming = createController(consumingEnv, {
    onBack: () => {
      backCalls += 1;
    },
  });
  consuming.sync(true);
  assert.equal(consuming.trigger(), true);
  assert.equal(consumingEnv.backs, 1);
  consuming.dispose();
  assert.equal(consumingEnv.backs, 1);
  assert.equal(consumingEnv.listenerCount, 0);
  assert.equal(consuming.state, "idle");
  assert.equal(consumingEnv.enabledCalls.at(-1), false);

  consumingEnv.flushPopState();
  assert.equal(backCalls, 0);
  assert.equal(consumingEnv.backs, 1);
});

test("D36 expose helper installs the window trigger and clears only its own handler", () => {
  const env = createFakeEnvironment();
  let backCalls = 0;
  const controller = createController(env, {
    onBack: () => {
      backCalls += 1;
    },
  });
  controller.sync(true);
  const target: Record<string, unknown> = {};
  const cleanup = exposeEdgeSwipeTrigger(target, controller);

  assert.equal(typeof target[EDGE_SWIPE_TRIGGER_KEY], "function");
  const installed = target[EDGE_SWIPE_TRIGGER_KEY] as () => boolean;
  assert.equal(installed(), true);
  assert.equal(controller.state, "consuming");
  assert.equal(env.backs, 1);
  cleanup();
  assert.equal(EDGE_SWIPE_TRIGGER_KEY in target, false);
  env.flushPopState();
  assert.equal(backCalls, 1);
  controller.dispose();

  const otherTarget: Record<string, unknown> = {};
  let fakeTriggerCalls = 0;
  const fakeController = {
    trigger() {
      fakeTriggerCalls += 1;
      return false;
    },
  } as unknown as EdgeSwipeBackController;
  const cleanupOther = exposeEdgeSwipeTrigger(otherTarget, fakeController);
  const replacement = () => true;
  otherTarget[EDGE_SWIPE_TRIGGER_KEY] = replacement;
  cleanupOther();
  assert.equal(otherTarget[EDGE_SWIPE_TRIGGER_KEY], replacement);
  assert.equal((otherTarget[EDGE_SWIPE_TRIGGER_KEY] as () => boolean)(), true);
  assert.equal(fakeTriggerCalls, 0);
});

test("D36 wiring: KeelApp is the single owner and excluded surfaces disable the gesture", () => {
  const keel = source("KeelApp.tsx");
  const appTabs = source("AppTabs.tsx");
  const chat = source("ChatScreen.tsx");
  const settings = source("SettingsScreen.tsx");

  assert.match(keel, /createEdgeSwipeRuntime\(/);
  assert.match(keel, /deriveEdgeSwipeAllowed\(/);
  assert.match(keel, /useEdgeSwipeBack\(edgeSwipeRuntime, edgeSwipeAllowed\)/);
  assert.match(keel, /!runtime\.supported \|\|/);
  assert.equal((keel.match(/runtime\.setEdgeSwipeBackEnabled/g) ?? []).length, 1);
  assert.match(keel, /exposeEdgeSwipeTrigger\(window, controller\)/);
  const exposeAt = keel.indexOf("exposeEdgeSwipeTrigger(window, controller)");
  const syncAt = keel.indexOf("controller.sync(allowedRef.current)", exposeAt);
  assert.ok(exposeAt > 0 && syncAt > exposeAt, "window trigger is bound before sync enables native");
  assert.match(keel, /removeTrigger\(\);/);
  assert.match(keel, /<PlatformProvider adapter=\{platform\}>/);
  assert.match(keel, /onEdgeSwipeRouteChange=\{handleEdgeSwipeRouteChange\}/);
  assert.match(keel, /ready: boot === "ready"/);
  assert.match(keel, /unlocked: vault === "unlocked" && !locked/);
  assert.match(keel, /foreground: appActiveState && pageVisible/);
  assert.match(keel, /termsDeleteOpen \|\|/);
  assert.match(keel, /scanActive \|\|/);
  assert.match(keel, /strongOpen \|\|/);
  assert.match(keel, /networkPermissionView\.dialogOpen/);

  // AppTabs reports route coverage/blockers and never touches history itself.
  assert.match(appTabs, /edgeSwipeRouteCovered\(tabs, settingsSubpage\)/);
  assert.match(appTabs, /edgeSwipeBlocked = lockFailed \|\| activeChatBlocked/);
  assert.match(appTabs, /onEdgeSwipeRouteChange\?: \(status: EdgeSwipeRouteStatus\) => void;/);
  assert.match(appTabs, /onEdgeSwipeRouteChangeRef\.current\?\.\(/);
  assert.match(appTabs, /onEdgeSwipeSubpageChange=\{setSettingsSubpage\}/);
  assert.match(
    appTabs,
    /if \(tabs\.active !== "chats" \|\| activeChatSourceKey === null\) \{\s*setChatEdgeSwipeBlock\(null\);/,
  );
  assert.match(appTabs, /onEdgeSwipeBlockChange=\{handleChatEdgeSwipeBlock\}/);
  assert.ok(!appTabs.includes("popstate"));
  assert.ok(!appTabs.includes("history.pushState"));

  // ChatScreen reports MediaViewer, overlays, paywall, recording and picker
  // blockers; the back handler closes overlays/paywall before leaving.
  assert.match(chat, /viewer !== null \|\|/);
  assert.match(chat, /paywallOpen \|\|/);
  assert.match(chat, /recording !== null \|\|/);
  assert.match(chat, /recordStarting \|\|/);
  assert.match(chat, /pickingImages \|\|/);
  assert.match(chat, /mediaFlow\.phase !== "idle"/);
  assert.match(chat, /if \(paywallOpenRef\.current\) \{\s*setPaywallOpen\(false\);/);
  assert.match(chat, /onEdgeSwipeBlockChangeRef\.current\?\.\(/);

  // SettingsScreen reports only subpages (anything but root).
  assert.match(settings, /onEdgeSwipeSubpageChangeRef\.current\?\.\(page !== "root"\)/);
});
