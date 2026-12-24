import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import test from "node:test";

import type {
  AppSettingsTarget,
  PermissionKind,
  PermissionState,
  PermissionStatus,
  PlatformKind,
  PushState,
} from "@keel/contracts";

import {
  NOTIFY_REQUEST_DEADLINE_MS,
  NETWORK_RECHECK_DEBOUNCE_MS,
  PROBE_DEADLINE_MS,
  createPermissionSetup,
  type PermissionSetupController,
  type PermissionSetupStage,
} from "../src/permissionSetup.ts";
import {
  createPermissionGuideStore,
  type PermissionGuideStorage,
} from "../src/permissionGuideStore.ts";
import {
  PUSH_PROMPT_COOLDOWN_MS,
  defaultPushPromptState,
  shouldShowStrongPrompt,
  shouldShowWeakPrompt,
  type PushPromptActionOutcome,
  type PushPromptState,
} from "../src/pushPrompt.ts";
import { STRINGS } from "../src/i18n.ts";

function source(path: string): string {
  return readFileSync(new URL(path, import.meta.url), "utf8");
}

const flush = () =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function fakeTimers() {
  let now = 0;
  let seq = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  return {
    setTimeout(fn: () => void, ms: number) {
      const id = ++seq;
      timers.set(id, { at: now + ms, fn });
      return id;
    },
    clearTimeout(handle: unknown) {
      timers.delete(handle as number);
    },
    advance(ms: number) {
      now += ms;
      for (let guard = 0; guard < 100; guard += 1) {
        const due = [...timers.entries()]
          .filter(([, timer]) => timer.at <= now)
          .sort((a, b) => a[1].at - b[1].at);
        if (due.length === 0) {
          break;
        }
        for (const [id, timer] of due) {
          if (timers.delete(id)) {
            timer.fn();
          }
        }
      }
    },
    get size() {
      return timers.size;
    },
  };
}

function permission(
  kind: PermissionKind,
  status: PermissionStatus = "notDetermined",
  canRequest = status === "notDetermined",
  supported = true,
): PermissionState {
  return { kind, status, supported, canRequest };
}

function push(overrides: Partial<PushState> = {}): PushState {
  return {
    enabled: true,
    permission: "undetermined",
    tokenAvailable: false,
    ...overrides,
  };
}

interface HarnessOptions {
  seed?: boolean;
  address?: string | null;
  platformKind?: PlatformKind;
  pushControlsSupported?: boolean;
  push?: PushState | null;
  notifications?: PermissionState;
  probeDeadlineMs?: number;
  notifyDeadlineMs?: number;
  appActiveDebounceMs?: number;
}

function memoryStorage(): PermissionGuideStorage & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (key) => (data.has(key) ? data.get(key)! : null),
    setItem: (key, value) => {
      data.set(key, value);
    },
    removeItem: (key) => {
      data.delete(key);
    },
  };
}

function createHarness(options: HarnessOptions = {}) {
  const storage = memoryStorage();
  const guideStore = createPermissionGuideStore(storage, () => 999);
  const control = {
    address: options.address === undefined ? "addr-1" : options.address,
    platformKind: options.platformKind ?? ("ios" as PlatformKind),
    pushControlsSupported: options.pushControlsSupported ?? true,
    push:
      options.push === undefined
        ? push({ enabled: true, permission: "undetermined" })
        : options.push,
    states: {
      notifications:
        options.notifications ?? permission("notifications", "notDetermined", true),
      microphone: permission("microphone", "notDetermined", true),
      camera: permission("camera", "notDetermined", true),
    } as Record<PermissionKind, PermissionState>,
    probe: async (): Promise<boolean> => true,
    readPushStatusImpl: null as null | (() => Promise<PushState | null>),
    readPermissionImpl: null as
      | null
      | ((kind: PermissionKind) => Promise<PermissionState>),
    requestImpl: null as
      | null
      | ((kind: PermissionKind) => Promise<PermissionState>),
    setPushEnabledImpl: null as
      | null
      | ((enabled: boolean) => Promise<PushPromptActionOutcome>),
    openSettingsImpl: null as
      | null
      | ((target: AppSettingsTarget) => Promise<boolean>),
    probeDeadlineMs: options.probeDeadlineMs,
    notifyDeadlineMs: options.notifyDeadlineMs,
    appActiveDebounceMs: options.appActiveDebounceMs,
    clock: { now: 1000 },
  };
  if (options.seed !== false) {
    guideStore.writePending("addr-1", 10);
  }
  let promptState: PushPromptState = defaultPushPromptState();
  const timers = fakeTimers();
  const calls = {
    probe: 0,
    readPushStatus: 0,
    readPermission: [] as PermissionKind[],
    requestPermission: [] as PermissionKind[],
    setPushEnabled: [] as boolean[],
    openAppSettings: [] as AppSettingsTarget[],
    promptWrites: [] as PushPromptState[],
  };
  const setup: PermissionSetupController = createPermissionSetup({
    probe: () => {
      calls.probe += 1;
      return control.probe();
    },
    getAddress: () => control.address,
    guideStore,
    platformKind: control.platformKind,
    pushControlsSupported: control.pushControlsSupported,
    readPushStatus: async () => {
      calls.readPushStatus += 1;
      if (control.readPushStatusImpl) {
        return control.readPushStatusImpl();
      }
      return control.push;
    },
    readPlatformPermission: async (kind) => {
      calls.readPermission.push(kind);
      if (control.readPermissionImpl) {
        return control.readPermissionImpl(kind);
      }
      const state = control.states[kind];
      return state
        ? { ...state, kind }
        : permission(kind, "unknown", false, false);
    },
    requestPlatformPermission: async (kind) => {
      calls.requestPermission.push(kind);
      if (control.requestImpl) {
        return control.requestImpl(kind);
      }
      const state = control.states[kind];
      return state ? { ...state, kind } : permission(kind, "unknown", false, false);
    },
    setPushEnabled: async (enabled) => {
      calls.setPushEnabled.push(enabled);
      if (control.setPushEnabledImpl) {
        return control.setPushEnabledImpl(enabled);
      }
      return { ok: false, denied: false, code: "UNEXPECTED_SET_ENABLED" };
    },
    openAppSettings: async (target) => {
      calls.openAppSettings.push(target);
      if (control.openSettingsImpl) {
        return control.openSettingsImpl(target);
      }
      return true;
    },
    readPushPromptState: () => promptState,
    writePushPromptState: (next) => {
      calls.promptWrites.push(next);
      promptState = next;
    },
    now: () => control.clock.now,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    probeDeadlineMs: control.probeDeadlineMs,
    notifyDeadlineMs: control.notifyDeadlineMs,
    appActiveDebounceMs: control.appActiveDebounceMs,
  });

  function traceStages(): PermissionSetupStage[] {
    const stages: PermissionSetupStage[] = [setup.getView().stage];
    setup.subscribe(() => {
      const stage = setup.getView().stage;
      if (stages[stages.length - 1] !== stage) {
        stages.push(stage);
      }
    });
    return stages;
  }

  return {
    setup,
    control,
    calls,
    guideStore,
    storage,
    timers,
    traceStages,
    get promptState() {
      return promptState;
    },
  };
}

async function enterNetworkGuide(h: ReturnType<typeof createHarness>) {
  let count = 0;
  h.control.probe = async () => {
    count += 1;
    return count > 2;
  };
  await h.setup.setupStart();
  assert.equal(h.setup.getView().stage, "networkGuide");
  assert.equal(h.setup.getView().active, true);
  assert.equal(h.setup.getView().busy, false);
}

test("constants match the frozen timing contract", () => {
  assert.equal(PROBE_DEADLINE_MS, 10000);
  assert.equal(NOTIFY_REQUEST_DEADLINE_MS, 30000);
  assert.equal(NETWORK_RECHECK_DEBOUNCE_MS, 300);
});

test("setupStart requires a matching pending marker and never runs for completed or mismatched records", async () => {
  const h = createHarness({ seed: false });
  h.traceStages();
  await h.setup.setupStart();
  assert.equal(h.setup.getView().stage, "permissionSetupIdle");
  assert.equal(h.calls.probe, 0);

  h.guideStore.writeCompleted("addr-1", 20);
  await h.setup.setupStart();
  assert.equal(h.setup.getView().stage, "permissionSetupIdle");
  assert.equal(h.calls.probe, 0);
  // Writing pending for a completed same-address record stays completed.
  h.guideStore.writePending("addr-1", 30);
  assert.equal(h.guideStore.read()?.state, "completed");
  await h.setup.setupStart();
  assert.equal(h.setup.getView().stage, "permissionSetupIdle");
  assert.equal(h.calls.probe, 0);

  // A pending marker for another address does not trigger this session.
  h.guideStore.writePending("addr-2", 40);
  await h.setup.setupStart();
  assert.equal(h.setup.getView().stage, "permissionSetupIdle");
  assert.equal(h.calls.probe, 0);
  h.control.address = null;
  await h.setup.setupStart();
  assert.equal(h.setup.getView().stage, "permissionSetupIdle");
  assert.equal(h.calls.probe, 0);

  h.control.address = "addr-2";
  h.guideStore.writeCompleted("addr-2", 50);
  h.guideStore.writePending("addr-2", 60);
  await h.setup.setupStart();
  assert.equal(h.setup.getView().stage, "permissionSetupIdle");
  assert.equal(h.calls.probe, 0);
});

test("probe1 success runs the notification check through D31 and then finishes with completed", async () => {
  const h = createHarness();
  const gate = deferred<PushPromptActionOutcome>();
  h.control.setPushEnabledImpl = () => gate.promise;
  const stages = h.traceStages();
  const started = h.setup.setupStart();
  assert.equal(h.setup.getView().stage, "probe1");
  assert.equal(h.setup.getView().active, true);
  assert.equal(h.setup.getView().busy, true);
  await flush();
  assert.equal(h.setup.getView().stage, "notify");
  assert.equal(h.setup.getView().active, true);
  assert.equal(h.setup.getView().busy, true);
  assert.equal(h.setup.getView().notifySource, "probe1Ok");
  assert.equal(h.calls.probe, 1);
  assert.deepEqual(h.calls.setPushEnabled, [true]);
  assert.deepEqual(h.calls.requestPermission, []);
  assert.deepEqual(h.calls.promptWrites, []);
  // Duplicate setupStart while notify is active is a no-op.
  const duplicate = h.setup.setupStart();
  await Promise.all([started, duplicate]);
  assert.equal(h.calls.probe, 1);
  assert.deepEqual(h.calls.setPushEnabled, [true]);

  h.control.push = push({ permission: "granted" });
  gate.resolve({
    ok: true,
    denied: false,
    state: push({ permission: "granted" }),
  });
  await flush();
  assert.deepEqual(stages, [
    "permissionSetupIdle",
    "probe1",
    "notify",
    "done",
  ]);
  assert.equal(h.setup.getView().stage, "done");
  assert.equal(h.setup.getView().active, false);
  assert.equal(h.setup.getView().busy, false);
  assert.equal(h.setup.getView().notifySource, null);
  assert.equal(h.calls.probe, 1);
  assert.deepEqual(h.calls.setPushEnabled, [true]);
  assert.deepEqual(h.calls.requestPermission, []);
  assert.equal(h.calls.promptWrites.length, 1);
  assert.equal(h.promptState.strongShown, true);
  assert.equal(h.promptState.lastPromptAt, 1000);
  assert.equal(h.guideStore.read()?.state, "completed");
  assert.equal(h.guideStore.read()?.address, "addr-1");
});

test("probe1 success finishes completed for denied and dismissed notification requests", async () => {
  for (const [name, outcome, promptState] of [
    [
      "denied",
      {
        ok: false,
        denied: true,
        code: "NOTIFICATION_DENIED",
        state: push({ permission: "denied" }),
      },
      "denied",
    ],
    [
      "dismissed",
      { ok: false, denied: false, code: "NOTIFICATION_PROMPT_DISMISSED" },
      "dismiss",
    ],
  ] as const) {
    const h = createHarness();
    h.control.setPushEnabledImpl = async () => {
      if (outcome.denied) {
        h.control.push = push({ permission: "denied" });
      }
      return outcome;
    };
    const stages = h.traceStages();
    await h.setup.setupStart();
    await flush();
    assert.deepEqual(
      stages,
      ["permissionSetupIdle", "probe1", "notify", "done"],
      name,
    );
    assert.equal(h.setup.getView().stage, "done", name);
    assert.equal(h.setup.getView().notifySource, null, name);
    assert.equal(h.calls.probe, 1, name);
    assert.deepEqual(h.calls.setPushEnabled, [true], name);
    assert.equal(h.promptState.strongShown, promptState === "dismiss", name);
    assert.equal(h.promptState.cooldownUntil, 1000 + PUSH_PROMPT_COOLDOWN_MS, name);
    assert.equal(h.promptState.ignores, promptState === "dismiss" ? 1 : 0, name);
    assert.equal(h.guideStore.read()?.state, "completed", name);
  }
});

test("probe1 success with non-requestable or decided notification states skips the system request and finishes completed", async () => {
  const cases: Array<{
    name: string;
    options: HarnessOptions;
    expected: "shown" | "denied" | "dismiss";
  }> = [
    {
      name: "already granted via push",
      options: { pushControlsSupported: true, push: push({ permission: "granted" }) },
      expected: "shown",
    },
    {
      name: "already denied via push",
      options: { pushControlsSupported: true, push: push({ permission: "denied" }) },
      expected: "denied",
    },
    {
      name: "restricted platform status",
      options: {
        pushControlsSupported: false,
        notifications: permission("notifications", "restricted", false),
      },
      expected: "denied",
    },
    {
      name: "notDetermined but cannot request",
      options: {
        pushControlsSupported: false,
        notifications: permission("notifications", "notDetermined", false),
      },
      expected: "dismiss",
    },
  ];
  for (const item of cases) {
    const h = createHarness(item.options);
    const stages = h.traceStages();
    await h.setup.setupStart();
    await flush();
    assert.deepEqual(
      stages,
      ["permissionSetupIdle", "probe1", "notify", "done"],
      item.name,
    );
    assert.equal(h.setup.getView().stage, "done", item.name);
    assert.equal(h.calls.probe, 1, item.name);
    assert.deepEqual(h.calls.requestPermission, [], item.name);
    assert.deepEqual(h.calls.setPushEnabled, [], item.name);
    assert.equal(h.calls.promptWrites.length, 1, item.name);
    const state = h.promptState;
    if (item.expected === "shown") {
      assert.equal(state.strongShown, true, item.name);
      assert.equal(state.lastPromptAt, 1000, item.name);
      assert.equal(state.ignores, 0, item.name);
    } else if (item.expected === "denied") {
      assert.equal(state.strongShown, false, item.name);
      assert.equal(state.ignores, 0, item.name);
      assert.equal(
        state.cooldownUntil,
        1000 + PUSH_PROMPT_COOLDOWN_MS,
        item.name,
      );
    } else {
      assert.equal(state.strongShown, true, item.name);
      assert.equal(state.ignores, 1, item.name);
      assert.equal(
        state.cooldownUntil,
        1000 + PUSH_PROMPT_COOLDOWN_MS,
        item.name,
      );
    }
    assert.equal(h.guideStore.read()?.state, "completed", item.name);
  }
});

test("probe1 success notify timeout re-reads, finishes completed and ignores the late outcome", async () => {
  const h = createHarness();
  const gate = deferred<PushPromptActionOutcome>();
  h.control.setPushEnabledImpl = () => gate.promise;
  const stages = h.traceStages();
  const started = h.setup.setupStart();
  await flush();
  assert.equal(h.setup.getView().stage, "notify");
  assert.equal(h.setup.getView().notifySource, "probe1Ok");
  assert.equal(h.setup.getView().busy, true);
  h.timers.advance(30000);
  await flush();
  assert.deepEqual(stages, [
    "permissionSetupIdle",
    "probe1",
    "notify",
    "done",
  ]);
  assert.equal(h.setup.getView().stage, "done");
  assert.equal(h.setup.getView().notifySource, null);
  assert.equal(h.calls.probe, 1);
  assert.deepEqual(h.calls.setPushEnabled, [true]);
  assert.equal(h.calls.promptWrites.length, 1);
  assert.equal(h.promptState.ignores, 1);
  assert.equal(h.guideStore.read()?.state, "completed");

  h.control.push = push({ permission: "granted" });
  gate.resolve({
    ok: true,
    denied: false,
    state: push({ permission: "granted" }),
  });
  await flush();
  await started;
  assert.equal(h.setup.getView().stage, "done");
  assert.equal(h.calls.probe, 1);
  assert.equal(h.calls.promptWrites.length, 1);
  assert.equal(h.guideStore.read()?.state, "completed");
});

test("probe1 success with platform notification fallback requests once and finishes without probe2", async () => {
  const h = createHarness({
    pushControlsSupported: false,
    notifications: permission("notifications", "notDetermined", true),
  });
  h.control.requestImpl = async (kind) => {
    assert.equal(kind, "notifications");
    h.control.states.notifications = permission("notifications", "granted", false);
    return h.control.states.notifications;
  };
  const stages = h.traceStages();
  await h.setup.setupStart();
  await flush();
  assert.deepEqual(stages, [
    "permissionSetupIdle",
    "probe1",
    "notify",
    "done",
  ]);
  assert.equal(h.setup.getView().stage, "done");
  assert.deepEqual(h.calls.requestPermission, ["notifications"]);
  assert.deepEqual(h.calls.setPushEnabled, []);
  assert.equal(h.calls.probe, 1);
  assert.equal(h.promptState.strongShown, true);
  assert.equal(h.guideStore.read()?.state, "completed");
});

test("probe1 false, reject, non-true and timeout all continue to probe2 and finish", async () => {
  for (const failure of ["false", "reject", "nonboolean"] as const) {
    const h = createHarness({
      pushControlsSupported: false,
      notifications: permission("notifications", "granted", false),
    });
    let probes = 0;
    h.control.probe =
      failure === "reject"
        ? async () => {
            probes += 1;
            if (probes === 1) {
              throw new Error("probe failed");
            }
            return true;
          }
        : failure === "nonboolean"
          ? async () => {
              probes += 1;
              return probes === 1 ? ("yes" as unknown as boolean) : true;
            }
          : async () => {
              probes += 1;
              return probes > 1;
            };
    const stages = h.traceStages();
    await h.setup.setupStart();
    assert.deepEqual(stages, [
      "permissionSetupIdle",
      "probe1",
      "notify",
      "probe2",
      "done",
    ]);
    assert.equal(h.calls.probe, 2);
    assert.equal(h.setup.getView().stage, "done");
    assert.equal(h.guideStore.read()?.state, "completed");
  }

  // Timeout with fake timers: the 5 s deadline fails probe1 and probe2 starts
  // as a fresh request, never reusing probe1.
  const h = createHarness({
    pushControlsSupported: false,
    notifications: permission("notifications", "granted", false),
    probeDeadlineMs: 50,
  });
  const held: Array<(value: boolean) => void> = [];
  h.control.probe = () =>
    new Promise<boolean>((resolve) => {
      held.push(resolve);
    });
  const stages = h.traceStages();
  const started = h.setup.setupStart();
  await flush();
  assert.equal(h.setup.getView().stage, "probe1");
  h.timers.advance(49);
  await flush();
  assert.equal(h.setup.getView().stage, "probe1");
  h.timers.advance(1);
  await flush();
  assert.equal(h.setup.getView().stage, "probe2");
  assert.equal(h.calls.probe, 2);
  assert.equal(held.length, 2);
  held[1](true);
  await started;
  assert.equal(h.setup.getView().stage, "done");
  assert.deepEqual(stages, [
    "permissionSetupIdle",
    "probe1",
    "notify",
    "probe2",
    "done",
  ]);
});

test("probe2 success finishes and probe2 failure enters networkGuide", async () => {
  for (const probe2Reachable of [true, false]) {
    const h = createHarness({
      pushControlsSupported: false,
      notifications: permission("notifications", "granted", false),
    });
    let probes = 0;
    h.control.probe = async () => {
      probes += 1;
      return probes === 1 ? false : probe2Reachable;
    };
    const stages = h.traceStages();
    await h.setup.setupStart();
    assert.equal(h.calls.probe, 2);
    assert.deepEqual(stages, [
      "permissionSetupIdle",
      "probe1",
      "notify",
      "probe2",
      probe2Reachable ? "done" : "networkGuide",
    ]);
    assert.equal(
      h.setup.getView().stage,
      probe2Reachable ? "done" : "networkGuide",
    );
    if (probe2Reachable) {
      assert.equal(h.setup.getView().active, false);
      assert.equal(h.guideStore.read()?.state, "completed");
    } else {
      assert.equal(h.setup.getView().active, true);
      assert.equal(h.guideStore.read()?.state, "pending");
    }
  }
});

test("silent notification branches write D31 prompt state and always continue to probe2", async () => {
  const cases: Array<{
    name: string;
    options: HarnessOptions;
    expected: "shown" | "denied" | "dismiss";
  }> = [
    {
      name: "already granted via push",
      options: { pushControlsSupported: true, push: push({ permission: "granted" }) },
      expected: "shown",
    },
    {
      name: "already denied via push",
      options: { pushControlsSupported: true, push: push({ permission: "denied" }) },
      expected: "denied",
    },
    {
      name: "restricted platform status",
      options: {
        pushControlsSupported: false,
        notifications: permission("notifications", "restricted", false),
      },
      expected: "denied",
    },
    {
      name: "unknown platform status",
      options: {
        pushControlsSupported: false,
        notifications: permission("notifications", "unknown", false),
      },
      expected: "dismiss",
    },
    {
      name: "notDetermined but cannot request",
      options: {
        pushControlsSupported: false,
        notifications: permission("notifications", "notDetermined", false),
      },
      expected: "dismiss",
    },
  ];
  for (const item of cases) {
    const h = createHarness(item.options);
    let probes = 0;
    h.control.probe = async () => {
      probes += 1;
      return probes > 1;
    };
    const stages = h.traceStages();
    await h.setup.setupStart();
    assert.deepEqual(
      stages,
      ["permissionSetupIdle", "probe1", "notify", "probe2", "done"],
      item.name,
    );
    assert.equal(h.calls.probe, 2, item.name);
    assert.deepEqual(h.calls.requestPermission, [], item.name);
    assert.deepEqual(h.calls.setPushEnabled, [], item.name);
    assert.equal(h.calls.promptWrites.length, 1, item.name);
    const state = h.promptState;
    if (item.expected === "shown") {
      assert.equal(state.strongShown, true, item.name);
      assert.equal(state.lastPromptAt, 1000, item.name);
      assert.equal(state.ignores, 0, item.name);
    } else if (item.expected === "denied") {
      assert.equal(state.strongShown, false, item.name);
      assert.equal(state.ignores, 0, item.name);
      assert.equal(
        state.cooldownUntil,
        1000 + PUSH_PROMPT_COOLDOWN_MS,
        item.name,
      );
    } else {
      assert.equal(state.strongShown, true, item.name);
      assert.equal(state.ignores, 1, item.name);
      assert.equal(
        state.cooldownUntil,
        1000 + PUSH_PROMPT_COOLDOWN_MS,
        item.name,
      );
    }
  }
});

test("notification reads fall back to the platform when pushStatus is unavailable or fails", async () => {
  for (const mode of ["null", "throw"] as const) {
    const h = createHarness({
      pushControlsSupported: true,
      push: push({ permission: "undetermined" }),
      notifications: permission("notifications", "granted", false),
    });
    if (mode === "throw") {
      h.control.readPushStatusImpl = async () => {
        throw new Error("push status failed");
      };
    } else {
      h.control.push = null;
    }
    let probes = 0;
    h.control.probe = async () => {
      probes += 1;
      return probes > 1;
    };
    await h.setup.setupStart();
    assert.equal(h.calls.probe, 2, mode);
    assert.deepEqual(h.calls.requestPermission, [], mode);
    assert.ok(
      h.calls.readPermission.includes("notifications"),
      `${mode} falls back to platform read`,
    );
    assert.equal(h.promptState.strongShown, true, mode);
    assert.equal(h.guideStore.read()?.state, "completed");
  }
});

test("probe1 failure automatically requests notification permission in notify through D31 once and waits for it before probe2", async () => {
  const h = createHarness();
  const gate = deferred<PushPromptActionOutcome>();
  h.control.setPushEnabledImpl = () => gate.promise;
  let probes = 0;
  h.control.probe = async () => {
    probes += 1;
    return probes > 1;
  };
  await h.setup.setupStart();
  assert.equal(h.setup.getView().stage, "notify");
  assert.equal(h.setup.getView().notifySource, "probe1Fail");
  assert.equal(h.setup.getView().active, true);
  assert.equal(h.setup.getView().busy, true);
  assert.equal(h.calls.probe, 1);
  assert.deepEqual(h.calls.setPushEnabled, [true]);
  assert.deepEqual(h.calls.requestPermission, []);
  assert.deepEqual(h.calls.promptWrites, []);
  // Duplicate setupStart stays a no-op while notify is active.
  await h.setup.setupStart();
  assert.deepEqual(h.calls.setPushEnabled, [true]);

  h.control.push = push({ permission: "granted" });
  gate.resolve({
    ok: true,
    denied: false,
    state: push({ permission: "granted" }),
  });
  await flush();
  assert.equal(h.setup.getView().stage, "done");
  assert.equal(h.setup.getView().notifySource, null);
  assert.equal(h.setup.getView().busy, false);
  assert.equal(h.calls.probe, 2);
  assert.deepEqual(h.calls.requestPermission, []);
  assert.equal(h.calls.promptWrites.length, 1);
  assert.equal(h.promptState.strongShown, true);
  assert.equal(h.promptState.lastPromptAt, 1000);
  assert.equal(h.guideStore.read()?.state, "completed");
});

test("D31 denial and dismissal outcomes update prompt state and continue to probe2", async () => {
  for (const [outcome, expected] of [
    [
      {
        ok: false,
        denied: true,
        code: "NOTIFICATION_DENIED",
        state: push({ permission: "denied" }),
      },
      "denied",
    ],
    [
      { ok: false, denied: false, code: "NOTIFICATION_PROMPT_DISMISSED" },
      "dismiss",
    ],
  ] as const) {
    const h = createHarness();
    let probes = 0;
    h.control.probe = async () => {
      probes += 1;
      return probes === 1 ? false : false;
    };
    h.control.setPushEnabledImpl = async () => {
      if (outcome.denied) {
        h.control.push = push({ permission: "denied" });
      }
      return outcome;
    };
    await h.setup.setupStart();
    await flush();
    assert.equal(h.setup.getView().stage, "networkGuide");
    assert.equal(h.calls.probe, 2);
    assert.deepEqual(h.calls.requestPermission, []);
    assert.equal(h.calls.setPushEnabled.length, 1);
    const state = h.promptState;
    if (expected === "denied") {
      assert.equal(state.cooldownUntil, 1000 + PUSH_PROMPT_COOLDOWN_MS);
      assert.equal(state.strongShown, false);
    } else {
      assert.equal(state.strongShown, true);
      assert.equal(state.ignores, 1);
      assert.equal(state.cooldownUntil, 1000 + PUSH_PROMPT_COOLDOWN_MS);
    }
  }
});

test("PUSH_UNAVAILABLE falls back to requestPermission notifications and respects refreshed status", async () => {
  for (const caseValue of [
    {
      name: "granted without authoritative refresh",
      refreshed: null,
      requested: permission("notifications", "granted", false),
      expectedPrompt: "shown",
    },
    {
      name: "denied without authoritative refresh",
      refreshed: null,
      requested: permission("notifications", "denied", false),
      expectedPrompt: "denied",
    },
    {
      name: "refresh wins over requested result",
      refreshed: push({ permission: "granted" }),
      requested: permission("notifications", "denied", false),
      expectedPrompt: "shown",
    },
  ]) {
    const h = createHarness({
      pushControlsSupported: true,
      push: null,
      notifications: permission("notifications", "notDetermined", true),
    });
    let fallbackStarted = false;
    h.control.readPushStatusImpl = async () =>
      fallbackStarted ? caseValue.refreshed : null;
    h.control.setPushEnabledImpl = async () => ({
      ok: false,
      denied: false,
      code: "PUSH_UNAVAILABLE",
    });
    h.control.requestImpl = async (kind) => {
      assert.equal(kind, "notifications");
      fallbackStarted = true;
      return caseValue.requested;
    };
    let probes = 0;
    h.control.probe = async () => {
      probes += 1;
      return probes > 1;
    };
    await h.setup.setupStart();
    await flush();
    assert.equal(h.setup.getView().stage, "done", caseValue.name);
    assert.deepEqual(
      h.calls.requestPermission,
      ["notifications"],
      caseValue.name,
    );
    assert.deepEqual(h.calls.setPushEnabled, [true], caseValue.name);
    assert.equal(h.calls.promptWrites.length, 1, caseValue.name);
    if (caseValue.expectedPrompt === "shown") {
      assert.equal(h.promptState.strongShown, true, caseValue.name);
    } else {
      assert.equal(
        h.promptState.cooldownUntil,
        1000 + PUSH_PROMPT_COOLDOWN_MS,
        caseValue.name,
      );
      assert.equal(h.promptState.ignores, 0, caseValue.name);
    }
  }
});

test("PUSH_UNAVAILABLE fallback failure does not trigger a second notification request", async () => {
  const h = createHarness();
  h.control.setPushEnabledImpl = async () => {
    h.control.push = push({ permission: "granted" });
    return {
      ok: false,
      denied: false,
      code: "NOTIFICATION_REQUEST_FAILED",
    };
  };
  await h.setup.setupStart();
  await flush();
  assert.equal(h.setup.getView().stage, "done");
  assert.deepEqual(h.calls.setPushEnabled, [true]);
  assert.deepEqual(h.calls.requestPermission, []);
  assert.equal(h.calls.readPushStatus, 2);
  assert.equal(h.promptState.strongShown, true);
  assert.equal(h.guideStore.read()?.state, "completed");
});

test("notify TIMEOUT outcomes re-read push status before resolving", async () => {
  for (const status of ["granted", "denied"] as const) {
    const h = createHarness();
    h.control.setPushEnabledImpl = async () => {
      h.control.push = push({ permission: status });
      return { ok: false, denied: false, code: "PROMPT_TIMEOUT" };
    };
    await h.setup.setupStart();
    await flush();
    assert.equal(h.setup.getView().stage, "done", status);
    assert.equal(h.calls.readPushStatus, 2, status);
    assert.equal(h.calls.promptWrites.length, 1, status);
    if (status === "granted") {
      assert.equal(h.promptState.strongShown, true, status);
      assert.equal(h.promptState.ignores, 0, status);
    } else {
      assert.equal(h.promptState.strongShown, false, status);
      assert.equal(h.promptState.ignores, 0, status);
    }
  }
});

test("notifyResolved is a public event that resolves notify once and ignores late outcomes", async () => {
  for (const source of ["probe1Ok", "probe1Fail"] as const) {
    const h = createHarness();
    h.control.probe = async () => source === "probe1Ok";
    const gate = deferred<PushPromptActionOutcome>();
    h.control.setPushEnabledImpl = () => gate.promise;
    await h.setup.setupStart();
    await flush();
    assert.equal(h.setup.getView().stage, "notify", source);
    assert.equal(h.setup.getView().notifySource, source);
    await h.setup.dispatch({
      type: "notifyResolved",
      resolution: "granted",
    });
    const expected = source === "probe1Ok" ? "done" : "networkGuide";
    assert.equal(h.setup.getView().stage, expected, source);
    assert.equal(h.calls.probe, source === "probe1Ok" ? 1 : 2, source);
    assert.equal(h.calls.promptWrites.length, 1, source);
    assert.equal(h.promptState.strongShown, true, source);

    gate.resolve({
      ok: true,
      denied: false,
      state: push({ permission: "granted" }),
    });
    await flush();
    assert.equal(h.setup.getView().stage, expected, source);
    assert.equal(h.calls.probe, source === "probe1Ok" ? 1 : 2, source);
    assert.equal(h.calls.promptWrites.length, 1, source);
  }
});

test("without push controls automatic notification request uses the platform permission", async () => {
  const h = createHarness({
    pushControlsSupported: false,
    notifications: permission("notifications", "notDetermined", true),
  });
  h.control.requestImpl = async (kind) => {
    assert.equal(kind, "notifications");
    h.control.states.notifications = permission("notifications", "granted", false);
    return h.control.states.notifications;
  };
  let probes = 0;
  h.control.probe = async () => {
    probes += 1;
    return probes > 1;
  };
  await h.setup.setupStart();
  await flush();
  assert.deepEqual(h.calls.requestPermission, ["notifications"]);
  assert.deepEqual(h.calls.setPushEnabled, []);
  assert.equal(h.calls.probe, 2);
  assert.equal(h.setup.getView().stage, "done");
  assert.equal(h.promptState.strongShown, true);
  assert.equal(h.promptState.lastPromptAt, 1000);
  assert.equal(h.guideStore.read()?.state, "completed");
});

test("platform request undetermined and unknown continue without a second request", async () => {
  for (const mode of ["undetermined", "unknown"] as const) {
    const h = createHarness({
      pushControlsSupported: false,
      notifications: permission("notifications", "notDetermined", true),
    });
    h.control.requestImpl = async () => {
      const next =
        mode === "undetermined"
          ? permission("notifications", "notDetermined", true)
          : permission("notifications", "unknown", false);
      h.control.states.notifications = next;
      return next;
    };
    let probes = 0;
    h.control.probe = async () => {
      probes += 1;
      return probes > 1;
    };
    await h.setup.setupStart();
    await flush();
    assert.equal(h.setup.getView().stage, "done", mode);
    assert.deepEqual(h.calls.requestPermission, ["notifications"], mode);
    assert.equal(h.promptState.strongShown, true, mode);
    assert.equal(h.promptState.ignores, 1, mode);
    assert.equal(h.calls.probe, 2, mode);
  }
});

test("a throwing platform request re-reads the permission and continues", async () => {
  const h = createHarness({
    pushControlsSupported: false,
    notifications: permission("notifications", "notDetermined", true),
  });
  h.control.requestImpl = async () => {
    h.control.states.notifications = permission("notifications", "granted", false);
    throw new Error("prompt closed");
  };
  let probes = 0;
  h.control.probe = async () => {
    probes += 1;
    return probes > 1;
  };
  await h.setup.setupStart();
  await flush();
  assert.equal(h.setup.getView().stage, "done");
  assert.deepEqual(h.calls.requestPermission, ["notifications"]);
  assert.equal(h.promptState.strongShown, true);
});

test("30 s notify timeout re-reads status, downgrades unknown to timeout, writes dismiss and continues to probe2", async () => {
  assert.equal(NOTIFY_REQUEST_DEADLINE_MS, 30000);
  const h = createHarness();
  let probes = 0;
  h.control.probe = async () => {
    probes += 1;
    return probes > 1;
  };
  const gate = deferred<PushPromptActionOutcome>();
  h.control.setPushEnabledImpl = () => gate.promise;
  await h.setup.setupStart();
  assert.equal(h.setup.getView().stage, "notify");
  assert.equal(h.setup.getView().notifySource, "probe1Fail");
  assert.equal(h.setup.getView().busy, true);
  h.timers.advance(29999);
  await flush();
  assert.equal(h.setup.getView().stage, "notify");
  assert.equal(h.setup.getView().notifySource, "probe1Fail");
  assert.equal(h.setup.getView().busy, true);
  assert.equal(h.calls.probe, 1);

  h.timers.advance(1);
  await flush();
  assert.equal(h.setup.getView().stage, "done");
  assert.equal(h.setup.getView().notifySource, null);
  assert.equal(h.setup.getView().busy, false);
  assert.equal(h.calls.probe, 2);
  assert.deepEqual(h.calls.requestPermission, []);
  assert.deepEqual(h.calls.setPushEnabled, [true]);
  assert.equal(h.calls.promptWrites.length, 1);
  assert.equal(h.promptState.strongShown, true);
  assert.equal(h.promptState.ignores, 1);
  assert.equal(h.promptState.cooldownUntil, 1000 + PUSH_PROMPT_COOLDOWN_MS);

  // A late resolution is ignored: no state machine movement, no extra probe.
  h.control.push = push({ permission: "granted" });
  gate.resolve({
    ok: true,
    denied: false,
    state: push({ permission: "granted" }),
  });
  await flush();
  assert.equal(h.setup.getView().stage, "done");
  assert.equal(h.calls.probe, 2);
  assert.equal(h.calls.promptWrites.length, 1);
});

test("notify timeout uses the re-read granted or denied status instead of timing out", async () => {
  for (const [permissionValue, finalStage] of [
    ["granted", "done"],
    ["denied", "networkGuide"],
  ] as const) {
    const h = createHarness();
    let probes = 0;
    h.control.probe = async () => {
      probes += 1;
      return probes === 1 ? false : finalStage === "done";
    };
    h.control.setPushEnabledImpl = () => new Promise<PushPromptActionOutcome>(() => {});
    await h.setup.setupStart();
    h.control.push = push({ permission: permissionValue });
    h.timers.advance(30000);
    await flush();
    assert.equal(h.setup.getView().stage, finalStage, permissionValue);
    assert.equal(h.calls.probe, 2, permissionValue);
    assert.equal(h.calls.promptWrites.length, 1, permissionValue);
    if (permissionValue === "granted") {
      assert.equal(h.promptState.strongShown, true);
      assert.equal(h.promptState.ignores, 0);
    } else {
      assert.equal(h.promptState.strongShown, false);
      assert.equal(h.promptState.ignores, 0);
      assert.equal(h.promptState.cooldownUntil, 1000 + PUSH_PROMPT_COOLDOWN_MS);
    }
  }
});

test("probe1 success notify timeout re-read keeps completion for granted and denied statuses without probe2", async () => {
  for (const permissionValue of ["granted", "denied"] as const) {
    const h = createHarness();
    h.control.setPushEnabledImpl = () => new Promise<PushPromptActionOutcome>(() => {});
    await h.setup.setupStart();
    assert.equal(h.setup.getView().stage, "notify");
    assert.equal(h.setup.getView().notifySource, "probe1Ok");
    h.control.push = push({ permission: permissionValue });
    h.timers.advance(30000);
    await flush();
    assert.equal(h.setup.getView().stage, "done", permissionValue);
    assert.equal(h.setup.getView().notifySource, null, permissionValue);
    assert.equal(h.calls.probe, 1, permissionValue);
    assert.equal(h.calls.promptWrites.length, 1, permissionValue);
    if (permissionValue === "granted") {
      assert.equal(h.promptState.strongShown, true);
      assert.equal(h.promptState.ignores, 0);
    } else {
      assert.equal(h.promptState.strongShown, false);
      assert.equal(h.promptState.ignores, 0);
      assert.equal(h.promptState.cooldownUntil, 1000 + PUSH_PROMPT_COOLDOWN_MS);
    }
    assert.equal(h.guideStore.read()?.state, "completed", permissionValue);
  }
});

test("a late rejection after the notify timeout does not drive the state machine", async () => {
  const h = createHarness();
  let probes = 0;
  h.control.probe = async () => {
    probes += 1;
    return false;
  };
  const gate = deferred<PushPromptActionOutcome>();
  h.control.setPushEnabledImpl = () => gate.promise;
  await h.setup.setupStart();
  assert.equal(h.setup.getView().stage, "notify");
  assert.equal(h.setup.getView().notifySource, "probe1Fail");
  h.timers.advance(30000);
  await flush();
  assert.equal(h.setup.getView().stage, "networkGuide");
  assert.equal(h.setup.getView().notifySource, null);
  assert.equal(h.calls.probe, 2);
  assert.equal(h.calls.promptWrites.length, 1);
  gate.reject(new Error("late rejection"));
  await flush();
  assert.equal(h.setup.getView().stage, "networkGuide");
  assert.equal(h.setup.getView().notifySource, null);
  assert.equal(h.calls.probe, 2);
  assert.equal(h.calls.promptWrites.length, 1);
});

test("notification timeout suppresses immediate D31 strong and weak prompts", async () => {
  const h = createHarness();
  let probes = 0;
  h.control.probe = async () => {
    probes += 1;
    return probes > 1;
  };
  h.control.setPushEnabledImpl = () => new Promise<PushPromptActionOutcome>(() => {});
  await h.setup.setupStart();
  h.timers.advance(30000);
  await flush();
  await flush();
  const state = h.promptState;
  assert.equal(state.strongShown, true);
  assert.equal(state.ignores, 1);
  assert.equal(state.cooldownUntil, 1000 + PUSH_PROMPT_COOLDOWN_MS);
  const currentPush = push({ enabled: true, permission: "undetermined" });
  assert.equal(
    shouldShowStrongPrompt(currentPush, state, {
      unlocked: true,
      appActive: true,
      networkOpen: true,
      mainReady: true,
      now: 1000,
    }),
    false,
  );
  assert.equal(
    shouldShowWeakPrompt(currentPush, state, {
      now: 1000,
      sessionWeakShown: false,
    }),
    null,
  );
});

test("networkRetry returns to a fresh probe2 and finishes with completed on success", async () => {
  const h = createHarness({
    pushControlsSupported: false,
    notifications: permission("notifications", "granted", false),
  });
  let probes = 0;
  const third = deferred<boolean>();
  h.control.probe = () => {
    probes += 1;
    if (probes <= 2) {
      return Promise.resolve(false);
    }
    if (probes === 3) {
      return third.promise;
    }
    return Promise.resolve(true);
  };
  await h.setup.setupStart();
  assert.equal(h.setup.getView().stage, "networkGuide");
  assert.equal(h.calls.probe, 2);

  const firstRetry = h.setup.networkRetry();
  assert.equal(h.setup.getView().stage, "probe2");
  assert.equal(h.setup.getView().busy, true);
  // Duplicate retry while probing is single-flight.
  await h.setup.networkRetry();
  assert.equal(h.calls.probe, 3);
  third.resolve(false);
  await firstRetry;
  assert.equal(h.setup.getView().stage, "networkGuide");
  assert.equal(h.setup.getView().busy, false);
  assert.equal(h.guideStore.read()?.state, "pending");

  await h.setup.networkRetry();
  assert.equal(h.setup.getView().stage, "done");
  assert.equal(h.setup.getView().active, false);
  assert.equal(h.calls.probe, 4);
  assert.equal(h.guideStore.read()?.state, "completed");
});

test("networkOpenSettings success arms exactly one debounced, single-flight active recheck and completes on success", async () => {
  const h = createHarness({
    pushControlsSupported: false,
    notifications: permission("notifications", "granted", false),
  });
  await enterNetworkGuide(h);
  h.control.openSettingsImpl = async (target) => {
    assert.equal(target, "network");
    return true;
  };
  await h.setup.networkOpenSettings();
  assert.deepEqual(h.calls.openAppSettings, ["network"]);
  assert.equal(h.setup.getView().busy, false);
  assert.equal(h.setup.getView().settingsReturnPending, true);
  assert.equal(h.setup.getView().error, null);

  const beforeProbe = h.calls.probe;
  h.control.probe = async () => true;
  const firstActive = h.setup.appActive();
  assert.equal(h.setup.getView().busy, true);
  assert.equal(h.setup.getView().rechecking, true);
  // A second active event while the debounce is pending is ignored.
  const secondActive = h.setup.appActive();
  await secondActive;
  assert.equal(h.calls.probe, beforeProbe);
  h.timers.advance(NETWORK_RECHECK_DEBOUNCE_MS - 1);
  await flush();
  assert.equal(h.calls.probe, beforeProbe);
  assert.equal(h.setup.getView().stage, "networkGuide");
  h.timers.advance(1);
  await firstActive;
  assert.equal(h.calls.probe, beforeProbe + 1);
  assert.equal(h.setup.getView().stage, "done");
  assert.equal(h.setup.getView().active, false);
  assert.equal(h.setup.getView().settingsReturnPending, false);
  assert.equal(h.setup.getView().busy, false);
  assert.equal(h.setup.getView().rechecking, false);
  assert.equal(h.guideStore.read()?.state, "completed");
  // The return flag is consumed; later active events do nothing.
  await h.setup.appActive();
  assert.equal(h.calls.probe, beforeProbe + 1);
});

test("a failed settings-return recheck clears the flag, stays on networkGuide and does not auto-probe again", async () => {
  const h = createHarness({
    pushControlsSupported: false,
    notifications: permission("notifications", "granted", false),
  });
  await enterNetworkGuide(h);
  h.control.openSettingsImpl = async () => true;
  await h.setup.networkOpenSettings();
  const beforeProbe = h.calls.probe;
  h.control.probe = async () => false;
  const active = h.setup.appActive();
  h.timers.advance(NETWORK_RECHECK_DEBOUNCE_MS);
  await active;
  assert.equal(h.setup.getView().stage, "networkGuide");
  assert.equal(h.setup.getView().busy, false);
  assert.equal(h.setup.getView().rechecking, false);
  assert.equal(h.setup.getView().settingsReturnPending, false);
  assert.equal(h.setup.getView().error, "probe");
  assert.equal(h.calls.probe, beforeProbe + 1);
  assert.equal(h.guideStore.read()?.state, "pending");
  // No automatic new probe or system prompt after the failed recheck.
  await h.setup.appActive();
  await flush();
  assert.equal(h.calls.probe, beforeProbe + 1);
  assert.equal(h.timers.size, 0);
});

test("appActive without a successful settings click never probes", async () => {
  const h = createHarness({
    pushControlsSupported: false,
    notifications: permission("notifications", "granted", false),
  });
  await enterNetworkGuide(h);
  const beforeProbe = h.calls.probe;
  await h.setup.appActive();
  await flush();
  assert.equal(h.calls.probe, beforeProbe);
  assert.equal(h.timers.size, 0);
  assert.equal(h.setup.getView().stage, "networkGuide");

  for (const outcome of ["false", "throw"] as const) {
    h.control.openSettingsImpl = async () => {
      if (outcome === "throw") {
        throw new Error("open failed");
      }
      return false;
    };
    await h.setup.networkOpenSettings();
    assert.equal(h.setup.getView().busy, false);
    assert.equal(h.setup.getView().settingsReturnPending, false);
    assert.equal(h.setup.getView().error, "settings");
    await h.setup.appActive();
    await flush();
    assert.equal(h.calls.probe, beforeProbe, outcome);
    assert.equal(h.timers.size, 0, outcome);
  }
  // Failure is retryable: a later successful open arms the return flag again.
  h.control.openSettingsImpl = async () => true;
  await h.setup.networkOpenSettings();
  assert.equal(h.setup.getView().settingsReturnPending, true);
  assert.equal(h.setup.getView().error, null);
  assert.equal(h.setup.getView().stage, "networkGuide");
});

test("networkOpenSettings blocks duplicate taps while opening", async () => {
  const h = createHarness({
    pushControlsSupported: false,
    notifications: permission("notifications", "granted", false),
  });
  await enterNetworkGuide(h);
  const gate = deferred<boolean>();
  h.control.openSettingsImpl = () => gate.promise;
  const first = h.setup.networkOpenSettings();
  assert.equal(h.setup.getView().busy, true);
  await h.setup.networkOpenSettings();
  assert.equal(h.calls.openAppSettings.length, 1);
  gate.resolve(true);
  await first;
  assert.equal(h.setup.getView().settingsReturnPending, true);
});

test("networkLater finishes with completed and no extra probe", async () => {
  const h = createHarness({
    pushControlsSupported: false,
    notifications: permission("notifications", "granted", false),
  });
  await enterNetworkGuide(h);
  const beforeProbe = h.calls.probe;
  await h.setup.networkLater();
  const view = h.setup.getView();
  assert.equal(view.stage, "done");
  assert.equal(view.active, false);
  assert.equal(view.busy, false);
  assert.equal(h.calls.probe, beforeProbe);
  assert.equal(h.guideStore.read()?.state, "completed");
  assert.equal(h.guideStore.read()?.address, "addr-1");
});

test("setupCancel discards in-flight work without writing completed and preserves pending", async () => {
  // Cancel during probe1: late probe result is ignored, pending survives.
  {
    const h = createHarness();
    const gate = deferred<boolean>();
    h.control.probe = () => gate.promise;
    const started = h.setup.setupStart();
    assert.equal(h.setup.getView().stage, "probe1");
    h.setup.setupCancel();
    assert.equal(h.setup.getView().stage, "permissionSetupIdle");
    assert.equal(h.setup.getView().active, false);
    gate.resolve(false);
    await started;
    assert.equal(h.setup.getView().stage, "permissionSetupIdle");
    assert.equal(h.setup.getView().active, false);
    assert.equal(h.guideStore.read()?.state, "pending");
    assert.equal(h.guideStore.read()?.address, "addr-1");
    assert.equal(h.calls.probe, 1);

    // Next setupStart resumes from probe1 with a fresh probe.
    h.control.probe = async () => true;
    h.control.push = push({ permission: "granted" });
    await h.setup.setupStart();
    assert.equal(h.setup.getView().stage, "done");
    assert.equal(h.calls.probe, 2);
    assert.equal(h.guideStore.read()?.state, "completed");
  }
  // Cancel while the automatic notification request is in flight clears its
  // deadline, ignores the late outcome and preserves pending.
  {
    const h = createHarness();
    let probes = 0;
    h.control.probe = async () => {
      probes += 1;
      return probes > 1;
    };
    const gate = deferred<PushPromptActionOutcome>();
    h.control.setPushEnabledImpl = () => gate.promise;
    await h.setup.setupStart();
    assert.equal(h.setup.getView().stage, "notify");
    assert.equal(h.setup.getView().busy, true);
    h.setup.setupCancel();
    assert.equal(h.setup.getView().stage, "permissionSetupIdle");
    assert.equal(h.timers.size, 0);
    gate.resolve({
      ok: true,
      denied: false,
      state: push({ permission: "granted" }),
    });
    await flush();
    assert.equal(h.setup.getView().stage, "permissionSetupIdle");
    assert.equal(h.calls.probe, 1);
    assert.equal(h.calls.promptWrites.length, 0);
    assert.equal(h.guideStore.read()?.state, "pending");
  }
  // Cancel during the active recheck debounce invalidates the pending probe.
  {
    const h = createHarness({
      pushControlsSupported: false,
      notifications: permission("notifications", "granted", false),
    });
    await enterNetworkGuide(h);
    h.control.openSettingsImpl = async () => true;
    await h.setup.networkOpenSettings();
    const beforeProbe = h.calls.probe;
    const active = h.setup.appActive();
    h.setup.setupCancel();
    assert.equal(h.setup.getView().stage, "permissionSetupIdle");
    h.timers.advance(NETWORK_RECHECK_DEBOUNCE_MS);
    await active;
    assert.equal(h.calls.probe, beforeProbe);
    assert.equal(h.setup.getView().stage, "permissionSetupIdle");
    assert.equal(h.guideStore.read()?.state, "pending");
  }
});

test("system back follows stage semantics", async () => {
  // probe1 ignores back and stays active.
  {
    const h = createHarness();
    const gate = deferred<boolean>();
    h.control.probe = () => gate.promise;
    const started = h.setup.setupStart();
    assert.equal(h.setup.back(), true);
    assert.equal(h.setup.getView().stage, "probe1");
    h.setup.setupCancel();
    gate.resolve(false);
    await started;
  }
  // notify ignores back and stays active.
  {
    const h = createHarness();
    const gate = deferred<PushPromptActionOutcome>();
    h.control.setPushEnabledImpl = () => gate.promise;
    const started = h.setup.setupStart();
    await flush();
    assert.equal(h.setup.getView().stage, "notify");
    assert.equal(h.setup.back(), true);
    assert.equal(h.setup.getView().stage, "notify");
    h.setup.setupCancel();
    gate.resolve({
      ok: true,
      denied: false,
      state: push({ permission: "granted" }),
    });
    await flush();
    await started;
    assert.equal(h.setup.getView().stage, "permissionSetupIdle");
    assert.equal(h.guideStore.read()?.state, "pending");
  }
  // probe2 ignores back and stays active.
  {
    const h = createHarness({
      pushControlsSupported: false,
      notifications: permission("notifications", "granted", false),
    });
    let probes = 0;
    const second = deferred<boolean>();
    h.control.probe = () => {
      probes += 1;
      return probes === 1 ? Promise.resolve(false) : second.promise;
    };
    const started = h.setup.setupStart();
    await flush();
    assert.equal(h.setup.getView().stage, "probe2");
    assert.equal(h.setup.back(), true);
    assert.equal(h.setup.getView().stage, "probe2");
    h.setup.setupCancel();
    second.resolve(false);
    await started;
  }
  // networkGuide back acts as Later -> done with completed.
  {
    const h = createHarness({
      pushControlsSupported: false,
      notifications: permission("notifications", "granted", false),
    });
    await enterNetworkGuide(h);
    assert.equal(h.setup.back(), true);
    await flush();
    assert.equal(h.setup.getView().stage, "done");
    assert.equal(h.setup.getView().active, false);
    assert.equal(h.guideStore.read()?.state, "completed");
    assert.equal(h.setup.back(), false);
  }
  // idle back is not consumed.
  {
    const h = createHarness({ seed: false });
    assert.equal(h.setup.back(), false);
  }
});

test("source and integration wiring match the final permissions flow", () => {
  const ui = (file: string) => source(`../src/${file}`);
  const onboarding = ui("Onboarding.tsx");
  const keel = ui("KeelApp.tsx");
  const setup = ui("permissionSetup.ts");
  const setupView = ui("PermissionSetup.tsx");
  const settings = ui("SettingsScreen.tsx");
  const i18n = ui("i18n.ts");
  const styles = ui("styles.css");
  const devAdapter = ui("devAdapter.ts");

  assert.equal(existsSync(new URL("../src/OnboardingNetworkPrompt.tsx", import.meta.url)), false);
  assert.equal(existsSync(new URL("../src/onboardingNetworkPrompt.ts", import.meta.url)), false);
  assert.equal(existsSync(new URL("./onboardingNetworkPrompt.test.ts", import.meta.url)), false);
  assert.ok(!onboarding.includes("OnboardingNetworkPrompt"));
  assert.ok(!onboarding.includes("onboardingNetworkPrompt"));
  assert.ok(!onboarding.includes("cellularData"));
  assert.ok(!onboarding.includes("networkProbe"));
  assert.ok(!onboarding.includes("networkPrompt"));
  assert.ok(!onboarding.includes("createOnboardingNetworkPromptController"));
  assert.match(onboarding, /void enterMode\(next\)/);

  // Unified setup integration and interlocks in KeelApp.
  assert.match(keel, /createPermissionSetup\(\{/);
  assert.match(keel, /guideStore: permissionGuideStore/);
  assert.match(keel, /<PermissionSetup[\s\S]*?setup=\{permissionSetup\}/);
  assert.match(keel, /writePermissionGuidePending\(address\)/);
  assert.match(keel, /clearPermissionGuideState\(\)/);
  assert.match(keel, /permissionSetup\.setupCancel\(\)/);
  assert.match(keel, /permissionSetup\.appActive\(\)/);
  assert.ok(!keel.includes("permissionStateRefresh"));
  assert.match(keel, /networkPermission\.suspend\(\)/);
  assert.match(keel, /networkPermission\.resume\(\)/);
  assert.match(keel, /!permissionSetupActive/);
  assert.ok(!keel.includes("cellularData"));
  assert.ok(!keel.includes("wirelessPromptPending"));
  assert.ok(!keel.includes("readRestricted"));
  assert.ok(!keel.includes("OnboardingNetworkPrompt"));

  // Controller no longer contains a permissions list page or custom notify UI;
  // notify is only the internal system-permission stage.
  assert.ok(!setup.includes("permissionsDone"));
  assert.ok(!setup.includes("permissionStateRefresh"));
  assert.ok(!setup.includes("permissionAction"));
  assert.ok(!setup.includes("guideRow"));
  assert.ok(!setup.includes("readPermissionSnapshot"));
  assert.ok(!setup.includes("notifyDecision"));
  assert.ok(!setup.includes("requestNotifyPermission"));
  assert.ok(!setup.includes("skipNotify"));
  assert.match(setup, /stage: "notify"/);
  assert.match(setup, /notifySource: NotifySource \| null/);
  assert.match(setup, /notifySource: source/);
  assert.match(setup, /"probe1Ok" \| "probe1Fail"/);
  assert.match(
    setup,
    /\| \{ type: "notifyResolved"; resolution: NotifyResolution \}/,
  );
  assert.match(setup, /case "notifyResolved":/);
  assert.match(
    setup,
    /result\.resolution !== "unavailable" &&\s*result\.resolution !== "timeout"/,
  );
  assert.ok(!setup.includes('stage: "permissions"'));
  assert.match(setup, /stage: "probe2"/);
  assert.match(setup, /finishNotificationPhase/);
  assert.ok(!setup.includes('"microphone"'));
  assert.ok(!setup.includes('"camera"'));
  assert.ok(!setup.includes('"photos"'));
  assert.equal(
    (setup.match(/deps\.requestPlatformPermission\("notifications"\)/g) ?? [])
      .length,
    2,
  );

  // Setup UI only renders probe progress and the network guide.
  assert.match(setupView, /permissionSetup\.checkingNetwork/);
  assert.match(setupView, /permissionSetup\.checkingNetworkAgain/);
  assert.match(setupView, /permissionSetup\.networkTitle/);
  assert.match(setupView, /permissionSetup\.iosPath/);
  assert.match(setupView, /permissionSetup\.androidPath/);
  assert.match(setupView, /permissionSetup\.openSettings/);
  assert.match(setupView, /permissionSetup\.retry/);
  assert.match(setupView, /permissionSetup\.later/);
  assert.match(setupView, /permissionSetup\.stillOffline/);
  assert.match(setupView, /setup\.networkOpenSettings\(\)/);
  assert.match(setupView, /setup\.networkRetry\(\)/);
  assert.match(setupView, /setup\.networkLater\(\)/);
  assert.match(setupView, /role="dialog"/);
  assert.match(setupView, /aria-modal="true"/);
  assert.match(setupView, /aria-busy/);
  assert.match(setupView, /useDialogFocus/);
  assert.ok(!setupView.includes('view.stage === "notify"'));
  assert.ok(!setupView.includes("t.permissionSetup.notify"));
  for (const removed of [
    "permissionSetup.title",
    "permissionSetup.footer",
    "permissionSetup.continue",
    "permissionsDone",
    "setup.permissionAction",
    "requestNotifyPermission",
    "skipNotify",
    "permission.status",
    "permission.network",
    "photos",
    "cellularData",
  ]) {
    assert.ok(!setupView.includes(removed), `setup UI still has ${removed}`);
  }
  assert.ok(!/[\u{1F300}-\u{1FAFF}]/u.test(setupView));

  // Permission center: stateless network row, binary labels, no photos.
  assert.match(settings, /row\.kind === "network"/);
  assert.match(settings, /platform\s*\n?\s*\.openAppSettings\("app"\)/);
  assert.match(settings, /t\.permission\.network\.openSettings/);
  assert.match(settings, /t\.permission\.network\.pathIos/);
  assert.match(settings, /t\.permission\.network\.pathAndroid/);
  assert.match(settings, /isPermissionOn\(row\.kind, row\.state\)/);
  assert.match(settings, /isPermissionRowClickable\(row\)/);
  assert.match(settings, /t\.permission\.notificationsOn/);
  assert.match(settings, /t\.permission\.notificationsOff/);
  assert.ok(!settings.includes("permission.status"));
  assert.ok(!settings.includes("permissionStatusLabel"));
  assert.ok(!settings.includes("permission.photos"));
  assert.ok(!settings.includes("noPermission"));
  assert.ok(!settings.includes("cellularData"));
  assert.ok(!settings.includes("getPermission(\"network\")"));
  assert.ok(!settings.includes("getPermission(\"photos\")"));
  assert.ok(styles.includes(".permission-setup-layer"));
  assert.ok(styles.includes(".perm-row.network-row"));

  // No forbidden old permission/network remnants anywhere in UI source.
  const sourceRoot = new URL("../src/", import.meta.url);
  const sourceFiles = readdirSync(sourceRoot, { recursive: true })
    .map(String)
    .filter((name) => name.endsWith(".ts") || name.endsWith(".tsx"))
    .sort();
  assert.ok(sourceFiles.length > 11);
  for (const file of sourceFiles) {
    const text = ui(file);
    assert.ok(
      !text.includes('getPermission("cellularData")'),
      `${file} reads cellularData`,
    );
    assert.ok(
      !text.includes('getPermission("photos")'),
      `${file} reads photos permission`,
    );
    assert.ok(
      !text.includes("permission.photos"),
      `${file} still uses permission.photos`,
    );
    assert.ok(
      !text.includes("permission.status"),
      `${file} still renders raw permission status copy`,
    );
  }
  assert.ok(!("onboarding" in STRINGS.en.network));
  assert.ok(!("photos" in STRINGS.en.permission));
  assert.ok(!("status" in STRINGS.en.permission));
  assert.ok(!("status" in STRINGS["zh-Hans"].permission));
  assert.ok(!("noPermission" in STRINGS.en.permission));
  assert.ok(!("title" in STRINGS.en.permissionSetup));
  assert.ok(!("footer" in STRINGS.en.permissionSetup));
  assert.ok(!("continue" in STRINGS.en.permissionSetup));
  assert.ok(i18n.includes("checkingNetwork"));
  assert.ok(i18n.includes("stillOffline"));
  assert.ok(devAdapter.includes("camera"));
});
