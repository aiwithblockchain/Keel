import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import type { NetworkProbeResponse, PermissionState } from "@keel/contracts";

import { STRINGS } from "../src/i18n.ts";
import {
  ONBOARDING_NETWORK_PERMISSION_READ_DEADLINE_MS,
  createOnboardingNetworkPromptController,
  isOnboardingNetworkPromptVisible,
  onboardingNetworkPermissionDecision,
  onboardingNetworkPromptAvailable,
  type OnboardingNetworkPromptState,
} from "../src/onboardingNetworkPrompt.ts";

function source(path: string): string {
  return readFileSync(new URL(path, import.meta.url), "utf8");
}

function between(text: string, start: string, end: string): string {
  const from = text.indexOf(start);
  assert.ok(from >= 0, `missing start ${start}`);
  const to = text.indexOf(end, from + start.length);
  assert.ok(to > from, `missing end ${end}`);
  return text.slice(from, to + end.length);
}

function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function fakeTimers() {
  let nextId = 1;
  const tasks = new Map<number, { id: number; ms: number; fn: () => void }>();
  return {
    setTimer(fn: () => void, ms: number): number {
      const id = nextId;
      nextId += 1;
      tasks.set(id, { id, ms, fn });
      return id;
    },
    clearTimer(handle: unknown): void {
      tasks.delete(handle as number);
    },
    scheduled(ms: number): number {
      return [...tasks.values()].filter((task) => task.ms === ms).length;
    },
    active(): number {
      return tasks.size;
    },
    fire(ms: number): void {
      const due = [...tasks.values()].filter((task) => task.ms === ms);
      for (const task of due) {
        tasks.delete(task.id);
        task.fn();
      }
    },
  };
}

function deferredProbe() {
  const pending: Array<{
    resolve: (value: NetworkProbeResponse) => void;
    reject: (reason?: unknown) => void;
  }> = [];
  const calls = { count: 0 };
  return {
    calls,
    probe: () => {
      calls.count += 1;
      return new Promise<NetworkProbeResponse>((resolve, reject) => {
        pending.push({ resolve, reject });
      });
    },
    resolve(reachable: boolean): void {
      const item = pending.shift();
      assert.ok(item, "a probe is in flight");
      item.resolve({ reachable });
    },
    reject(error: unknown): void {
      const item = pending.shift();
      assert.ok(item, "a probe is in flight");
      item.reject(error);
    },
    get inFlight(): number {
      return pending.length;
    },
  };
}

function permission(
  status: PermissionState["status"],
  supported = true,
): PermissionState {
  return {
    kind: "cellularData",
    status,
    supported,
    canRequest: false,
  };
}

function machineWith(
  probe: () => Promise<NetworkProbeResponse>,
  options: { readPermission?: () => Promise<PermissionState> } = {},
) {
  const timers = fakeTimers();
  const changes: OnboardingNetworkPromptState[] = [];
  const permissionReads = { count: 0 };
  const readPermission =
    options.readPermission ?? (async () => permission("unknown"));
  const machine = createOnboardingNetworkPromptController({
    probe,
    readPermission: () => {
      permissionReads.count += 1;
      return readPermission();
    },
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });
  machine.subscribe(() => changes.push(machine.getState()));
  return { timers, changes, machine, permissionReads };
}

test("only iOS with an available probe enables the onboarding prompt", () => {
  const probe = async (): Promise<NetworkProbeResponse> => ({ reachable: true });
  assert.equal(onboardingNetworkPromptAvailable("ios", probe), true);
  assert.equal(onboardingNetworkPromptAvailable("ios", undefined), false);
  assert.equal(onboardingNetworkPromptAvailable("android", probe), false);
  assert.equal(onboardingNetworkPromptAvailable("macos", probe), false);
  assert.equal(onboardingNetworkPromptAvailable("windows", probe), false);
  assert.equal(isOnboardingNetworkPromptVisible("idle"), false);
  assert.equal(isOnboardingNetworkPromptVisible("done"), false);
  assert.equal(isOnboardingNetworkPromptVisible("intro"), true);
  assert.equal(onboardingNetworkPermissionDecision(permission("unknown")), "pending");
  assert.equal(onboardingNetworkPermissionDecision(permission("notDetermined")), "pending");
  assert.equal(onboardingNetworkPermissionDecision(permission("granted")), "granted");
  assert.equal(onboardingNetworkPermissionDecision(permission("restricted")), "restricted");
  assert.equal(onboardingNetworkPermissionDecision(permission("denied")), "restricted");
  assert.equal(onboardingNetworkPermissionDecision(permission("limited")), "unavailable");
  assert.equal(onboardingNetworkPermissionDecision(permission("unknown", false)), "unavailable");
  assert.equal(onboardingNetworkPermissionDecision(null), "unavailable");
  assert.equal(onboardingNetworkPermissionDecision(undefined), "unavailable");
});

test("the prompt starts idle and never probes or opens on its own", async () => {
  const gate = deferredProbe();
  const { timers, changes, machine, permissionReads } = machineWith(gate.probe);
  assert.equal(machine.getState(), "idle");
  assert.equal(gate.calls.count, 0);
  assert.equal(timers.active(), 0);
  assert.deepEqual(changes, []);

  assert.equal(await machine.requestEntry(), "intro");
  assert.equal(machine.getState(), "intro");
  assert.equal(await machine.requestEntry(), "intro");
  assert.equal(permissionReads.count, 1);
  assert.equal(gate.calls.count, 0);
  assert.equal(timers.active(), 0);
  assert.deepEqual(changes, ["intro"]);
});

test("Continue closes the card immediately and fires one fire-and-forget probe", async () => {
  for (const outcome of ["resolve", "reject"] as const) {
    const gate = deferredProbe();
    const { timers, changes, machine } = machineWith(gate.probe);
    await machine.requestEntry();
    machine.continueFromIntro();
    assert.equal(machine.getState(), "done", outcome);
    assert.equal(gate.calls.count, 1, outcome);
    assert.equal(timers.active(), 0, "no UI probe deadline or loading timer");
    assert.deepEqual(changes, ["intro", "done"], outcome);

    machine.continueFromIntro();
    machine.later();
    assert.equal(gate.calls.count, 1, "continue is single-shot");
    if (outcome === "resolve") {
      gate.resolve(true);
    } else {
      gate.reject(new Error("offline"));
    }
    await flush();
    assert.equal(machine.getState(), "done");
    assert.deepEqual(changes, ["intro", "done"]);
    assert.equal(await machine.requestEntry(), "proceed");
    assert.equal(gate.calls.count, 1);
    assert.equal(timers.active(), 0);
  }
});

test("probe answers and command errors are silently discarded in the done state", async () => {
  for (const outcome of ["false", "malformed", "never", "throw"] as const) {
    let calls = 0;
    const pending = new Promise<NetworkProbeResponse>(() => undefined);
    const { timers, changes, machine } = machineWith(async () => {
      calls += 1;
      if (outcome === "throw") {
        throw new Error("command failed");
      }
      if (outcome === "false") {
        return { reachable: false };
      }
      if (outcome === "malformed") {
        return {} as NetworkProbeResponse;
      }
      return pending;
    });
    await machine.requestEntry();
    machine.continueFromIntro();
    assert.equal(machine.getState(), "done", outcome);
    assert.equal(calls, 1, outcome);
    await flush();
    assert.equal(machine.getState(), "done", outcome);
    assert.deepEqual(changes, ["intro", "done"], outcome);
    assert.equal(timers.active(), 0, outcome);
  }

  // A throw from the probe call itself is swallowed after the card closes.
  const throwsSync = machineWith((() => {
    throw new Error("sync command error");
  }) as unknown as () => Promise<NetworkProbeResponse>);
  await throwsSync.machine.requestEntry();
  throwsSync.machine.continueFromIntro();
  assert.equal(throwsSync.machine.getState(), "done");
  assert.deepEqual(throwsSync.changes, ["intro", "done"]);
});

test("Later closes the intro card without probing and never re-shows", async () => {
  const gate = deferredProbe();
  const { timers, changes, machine, permissionReads } = machineWith(gate.probe);
  await machine.requestEntry();
  machine.later();
  assert.equal(machine.getState(), "done");
  assert.equal(gate.calls.count, 0);
  assert.equal(timers.active(), 0);
  assert.deepEqual(changes, ["intro", "done"]);

  machine.later();
  machine.continueFromIntro();
  assert.equal(gate.calls.count, 0);
  assert.equal(await machine.requestEntry(), "proceed");
  assert.equal(machine.getState(), "done");
  assert.equal(permissionReads.count, 1);
  assert.deepEqual(changes, ["intro", "done"]);
});

test("a still-unknown permission after Continue or Later never reopens the card", async () => {
  for (const action of ["continue", "later"] as const) {
    const gate = deferredProbe();
    const { changes, machine, permissionReads } = machineWith(gate.probe, {
      readPermission: async () => permission("unknown"),
    });
    assert.equal(await machine.requestEntry(), "intro");
    if (action === "continue") {
      machine.continueFromIntro();
      assert.equal(gate.calls.count, 1);
    } else {
      machine.later();
      assert.equal(gate.calls.count, 0);
    }
    // Within this onboarding mount the prompt stays consumed even if the OS
    // still reports cellularData=unknown after the system prompt.
    assert.equal(await machine.requestEntry(), "proceed", action);
    assert.equal(await machine.requestEntry(), "proceed", action);
    assert.equal(machine.getState(), "done", action);
    assert.equal(permissionReads.count, 1, action);
    assert.deepEqual(changes, ["intro", "done"], action);
    if (action === "continue") {
      gate.resolve(false);
      await flush();
    }
    assert.equal(machine.getState(), "done", action);
  }
});

test("granted, restricted and denied permissions proceed locally without a card or probe", async () => {
  for (const status of ["granted", "restricted", "denied"] as const) {
    const gate = deferredProbe();
    const { timers, changes, machine, permissionReads } = machineWith(
      gate.probe,
      { readPermission: async () => permission(status) },
    );
    assert.equal(await machine.requestEntry(), "proceed", status);
    assert.equal(machine.getState(), "done", status);
    assert.equal(isOnboardingNetworkPromptVisible(machine.getState()), false);
    assert.deepEqual(changes, ["done"], status);
    assert.equal(gate.calls.count, 0, `${status} skips the intro probe`);
    assert.equal(timers.active(), 0, status);
    assert.equal(permissionReads.count, 1, status);

    // The decision is consumed for this onboarding mount.
    assert.equal(await machine.requestEntry(), "proceed", status);
    assert.equal(permissionReads.count, 1, status);
    machine.later();
    machine.continueFromIntro();
    assert.equal(gate.calls.count, 0, status);
    assert.equal(machine.getState(), "done", status);
  }
});

test("permission read failures and unsupported states degrade to local proceed without intro", async () => {
  const reads: Array<[string, () => Promise<PermissionState>]> = [
    ["reject", async () => Promise.reject(new Error("offline"))],
    [
      "sync-throw",
      () => {
        throw new Error("command failed");
      },
    ],
    ["unsupported", async () => permission("unknown", false)],
    ["limited", async () => permission("limited")],
  ];
  for (const [label, readPermission] of reads) {
    const gate = deferredProbe();
    const { timers, changes, machine, permissionReads } = machineWith(
      gate.probe,
      { readPermission },
    );
    assert.equal(await machine.requestEntry(), "proceed", label);
    assert.equal(machine.getState(), "done", label);
    assert.equal(isOnboardingNetworkPromptVisible(machine.getState()), false, label);
    assert.deepEqual(changes, ["done"], label);
    assert.equal(gate.calls.count, 0, label);
    assert.equal(timers.active(), 0, label);
    assert.equal(permissionReads.count, 1, label);
  }
});

test("an async unknown permission shows intro only after the answer and stays single-flight", async () => {
  let resolvePermission: ((state: PermissionState) => void) | undefined;
  const gate = deferredProbe();
  const { timers, changes, machine, permissionReads } = machineWith(gate.probe, {
    readPermission: () =>
      new Promise<PermissionState>((resolve) => {
        resolvePermission = resolve;
      }),
  });
  const first = machine.requestEntry();
  const second = machine.requestEntry();
  assert.equal(machine.getState(), "idle", "no intro flashes while reading");
  assert.deepEqual(changes, []);
  assert.equal(timers.scheduled(ONBOARDING_NETWORK_PERMISSION_READ_DEADLINE_MS), 1);

  resolvePermission?.(permission("unknown"));
  assert.equal(await first, "intro");
  assert.equal(await second, "intro");
  assert.equal(permissionReads.count, 1, "the entry read is single-flight");
  assert.equal(timers.active(), 0);
  assert.equal(machine.getState(), "intro");
  assert.deepEqual(changes, ["intro"]);
  assert.equal(gate.calls.count, 0);

  machine.continueFromIntro();
  assert.equal(machine.getState(), "done");
  assert.equal(gate.calls.count, 1);
  gate.resolve(false);
  await flush();
  assert.equal(machine.getState(), "done");
  assert.deepEqual(changes, ["intro", "done"]);
});

test("a hanging permission read times out to local proceed and ignores a late answer", async () => {
  let resolvePermission: ((state: PermissionState) => void) | undefined;
  const gate = deferredProbe();
  const { timers, changes, machine, permissionReads } = machineWith(gate.probe, {
    readPermission: () =>
      new Promise<PermissionState>((resolve) => {
        resolvePermission = resolve;
      }),
  });
  const pending = machine.requestEntry();
  assert.equal(machine.getState(), "idle");
  assert.deepEqual(changes, []);
  assert.equal(
    timers.scheduled(ONBOARDING_NETWORK_PERMISSION_READ_DEADLINE_MS),
    1,
  );
  timers.fire(ONBOARDING_NETWORK_PERMISSION_READ_DEADLINE_MS);
  assert.equal(await pending, "proceed");
  assert.equal(machine.getState(), "done");
  assert.deepEqual(changes, ["done"]);
  assert.equal(gate.calls.count, 0);
  assert.equal(timers.active(), 0);

  resolvePermission?.(permission("unknown"));
  await flush();
  assert.equal(machine.getState(), "done", "late answer cannot reopen intro");
  assert.equal(await machine.requestEntry(), "proceed");
  assert.equal(permissionReads.count, 1);
});

test("dispose cancels a pending permission read without publishing intro", async () => {
  let resolvePermission: ((state: PermissionState) => void) | undefined;
  const gate = deferredProbe();
  const { timers, changes, machine } = machineWith(gate.probe, {
    readPermission: () =>
      new Promise<PermissionState>((resolve) => {
        resolvePermission = resolve;
      }),
  });
  const pending = machine.requestEntry();
  machine.dispose();
  assert.equal(timers.active(), 0);
  resolvePermission?.(permission("unknown"));
  assert.equal(await pending, "proceed");
  assert.equal(machine.getState(), "idle");
  assert.deepEqual(changes, []);
  assert.equal(gate.calls.count, 0);
});

test("the onboarding prompt keeps no probing or unreachable failure path", () => {
  const machine = source("../src/onboardingNetworkPrompt.ts");
  const component = source("../src/OnboardingNetworkPrompt.tsx");
  assert.doesNotMatch(
    machine,
    /"probing"|"unreachable"|"dismissed"|"skipped"|retry\(|onAppState|ONBOARDING_NETWORK_PROBE_DEADLINE|APP_ACTIVE_DEBOUNCE/,
  );
  assert.doesNotMatch(
    component,
    /probing|unreachable|onRetry|openAppSettings|checking|network-dialog-path/,
  );
});

test("the onboarding network prompt copy is exact and stays neutral in both locales", () => {
  const en = STRINGS.en.network.onboarding;
  const zh = STRINGS["zh-Hans"].network.onboarding;
  assert.deepEqual(en, {
    title: "Turn on network access",
    body: "Keel needs network access to send messages and sync. After you tap Continue, the system may ask whether Keel can use wireless data — please allow it. You can change this later in Settings.",
    continue: "Continue",
  });
  assert.deepEqual(zh, {
    title: "开启网络访问",
    body: "Keel 需要联网来收发消息和同步。点「继续」后，系统可能询问是否允许 Keel 使用无线数据，请选择允许；之后可在系统设置中调整。",
    continue: "继续",
  });
  assert.equal("checking" in en, false);
  assert.equal("checking" in zh, false);
  for (const locale of ["en", "zh-Hans"] as const) {
    const network = STRINGS[locale].network;
    const combined = `${network.onboarding.title} ${network.onboarding.body} ${network.unreachable.title} ${network.unreachable.body} ${network.unreachable.iosFirstUse} ${network.unreachable.iosPath}`;
    assert.doesNotMatch(combined, /permission denied|权限被拒|拒绝权限|无权限/i);
  }
});

test("the iOS probe forwards are read-only and carry no request payload", () => {
  const commands = source("../../../client/ios/src-tauri/src/commands.rs");
  const command = between(
    commands,
    "pub async fn network_probe()",
    "\n}\n",
  );
  assert.match(command, /let base_url = crate::messaging::messaging_base_url\(\)\?;/);
  assert.match(
    command,
    /Ok\(keel_session::messaging::probe::network_probe\(&base_url\)\.await\)/,
  );
  assert.doesNotMatch(
    command,
    /State<|network_enable|vault_|session_|emit|push|ws_/i,
  );

  const probeSource = source(
    "../../../crates/keel-session/src/messaging/probe.rs",
  );
  const production = probeSource.slice(0, probeSource.indexOf("#[cfg(test)]"));
  assert.match(
    production,
    /pub const PROBE_DEADLINE: Duration = Duration::from_secs\(5\);/,
  );
  assert.match(
    production,
    /HttpRequest::new\(HttpMethod::Get, url_join\(base_url, "\/v1\/health"\)\)/,
  );
  assert.match(production, /request\.deadline = Some\(PROBE_DEADLINE\);/);
  assert.match(production, /request\.follow_redirects = false;/);
  assert.doesNotMatch(
    production,
    /request\.(bearer|body)\s*=|request\.headers\.(insert|push)|Authorization/i,
  );
});
