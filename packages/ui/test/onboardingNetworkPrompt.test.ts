import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import type { NetworkProbeResponse } from "@keel/contracts";

import { STRINGS } from "../src/i18n.ts";
import {
  ONBOARDING_NETWORK_APP_ACTIVE_DEBOUNCE_MS,
  ONBOARDING_NETWORK_PROBE_DEADLINE_MS,
  createOnboardingNetworkPromptController,
  isOnboardingNetworkPromptVisible,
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

function machineWith(probe: () => Promise<NetworkProbeResponse>) {
  const timers = fakeTimers();
  const changes: OnboardingNetworkPromptState[] = [];
  const machine = createOnboardingNetworkPromptController({
    probe,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });
  machine.subscribe(() => changes.push(machine.getState()));
  return { timers, changes, machine };
}

test("only iOS with an available probe enables the onboarding prompt", () => {
  const probe = async (): Promise<NetworkProbeResponse> => ({ reachable: true });
  assert.equal(onboardingNetworkPromptAvailable("ios", probe), true);
  assert.equal(onboardingNetworkPromptAvailable("ios", undefined), false);
  assert.equal(onboardingNetworkPromptAvailable("android", probe), false);
  assert.equal(onboardingNetworkPromptAvailable("macos", probe), false);
  assert.equal(onboardingNetworkPromptAvailable("windows", probe), false);
  assert.equal(isOnboardingNetworkPromptVisible("idle"), false);
  assert.equal(isOnboardingNetworkPromptVisible("reachable"), false);
  assert.equal(isOnboardingNetworkPromptVisible("dismissed"), false);
  assert.equal(isOnboardingNetworkPromptVisible("intro"), true);
  assert.equal(isOnboardingNetworkPromptVisible("probing"), true);
  assert.equal(isOnboardingNetworkPromptVisible("unreachable"), true);
});

test("the prompt starts idle and never probes or opens on its own", async () => {
  const gate = deferredProbe();
  const { timers, changes, machine } = machineWith(gate.probe);
  assert.equal(machine.getState(), "idle");
  assert.equal(gate.calls.count, 0);
  assert.equal(timers.active(), 0);

  machine.onAppState("active");
  machine.onAppState("background");
  machine.onAppState("active");
  assert.equal(machine.getState(), "idle");
  assert.equal(gate.calls.count, 0);
  assert.equal(timers.active(), 0);
  assert.deepEqual(changes, []);

  assert.equal(machine.requestIntro(), true);
  assert.equal(machine.getState(), "intro");
  assert.equal(machine.requestIntro(), false);
  assert.equal(gate.calls.count, 0);
  assert.deepEqual(changes, ["intro"]);
});

test("Continue starts one single-flight probe and reaches reachable without awaiting", async () => {
  const gate = deferredProbe();
  const { timers, changes, machine } = machineWith(gate.probe);
  machine.requestIntro();
  machine.continueFromIntro();
  assert.equal(machine.getState(), "probing");
  assert.equal(gate.calls.count, 1);
  assert.equal(timers.scheduled(ONBOARDING_NETWORK_PROBE_DEADLINE_MS), 1);
  assert.deepEqual(changes, ["intro", "probing"]);

  machine.continueFromIntro();
  machine.retry();
  assert.equal(gate.calls.count, 1, "concurrent triggers share the in-flight probe");

  gate.resolve(true);
  await flush();
  assert.equal(machine.getState(), "reachable");
  assert.equal(timers.active(), 0);
  assert.deepEqual(changes, ["intro", "probing", "reachable"]);

  // Reachable is terminal for the flow: no re-show and no further probe.
  assert.equal(machine.requestIntro(), false);
  machine.onAppState("background");
  machine.onAppState("active");
  assert.equal(gate.calls.count, 1);
  assert.equal(timers.active(), 0);
});

test("false, malformed and rejected probes all land in the same unreachable state", async () => {
  for (const outcome of ["false", "malformed", "reject"] as const) {
    const { machine } = machineWith(async () => {
      if (outcome === "false") {
        return { reachable: false };
      }
      if (outcome === "malformed") {
        return {} as NetworkProbeResponse;
      }
      throw new Error("command failed");
    });
    machine.requestIntro();
    machine.continueFromIntro();
    await flush();
    assert.equal(machine.getState(), "unreachable", outcome);
  }
});

test("the 5s deadline lands in unreachable and ignores a late probe answer", async () => {
  const gate = deferredProbe();
  const { timers, machine } = machineWith(gate.probe);
  machine.requestIntro();
  machine.continueFromIntro();
  assert.equal(machine.getState(), "probing");
  timers.fire(ONBOARDING_NETWORK_PROBE_DEADLINE_MS);
  await flush();
  assert.equal(machine.getState(), "unreachable");
  assert.equal(timers.active(), 0);

  gate.resolve(true);
  await flush();
  assert.equal(machine.getState(), "unreachable");
});

test("Later dismisses intro, probing and unreachable and never re-shows in this flow", async () => {
  {
    const gate = deferredProbe();
    const { machine } = machineWith(gate.probe);
    machine.requestIntro();
    machine.later();
    assert.equal(machine.getState(), "dismissed");
    assert.equal(gate.calls.count, 0);
    assert.equal(machine.requestIntro(), false);
  }
  {
    const gate = deferredProbe();
    const { timers, machine } = machineWith(gate.probe);
    machine.requestIntro();
    machine.continueFromIntro();
    machine.later();
    assert.equal(machine.getState(), "dismissed");
    assert.equal(timers.active(), 0);
    gate.resolve(true);
    await flush();
    assert.equal(machine.getState(), "dismissed");
    assert.equal(machine.requestIntro(), false);
  }
  {
    const gate = deferredProbe();
    const { timers, machine } = machineWith(gate.probe);
    machine.requestIntro();
    machine.continueFromIntro();
    gate.resolve(false);
    await flush();
    assert.equal(machine.getState(), "unreachable");
    machine.later();
    assert.equal(machine.getState(), "dismissed");
    machine.onAppState("background");
    machine.onAppState("active");
    assert.equal(timers.active(), 0);
    assert.equal(gate.calls.count, 1);
    assert.equal(machine.requestIntro(), false);
  }
});

test("Retry single-flights from unreachable and returns to probing or stays unreachable", async () => {
  const gate = deferredProbe();
  const { machine } = machineWith(gate.probe);
  machine.requestIntro();
  machine.continueFromIntro();
  gate.resolve(false);
  await flush();
  assert.equal(machine.getState(), "unreachable");

  machine.retry();
  assert.equal(machine.getState(), "probing");
  assert.equal(gate.calls.count, 2);
  machine.retry();
  assert.equal(gate.calls.count, 2);
  gate.resolve(true);
  await flush();
  assert.equal(machine.getState(), "reachable");

  const failing = deferredProbe();
  const second = machineWith(failing.probe);
  second.machine.requestIntro();
  second.machine.continueFromIntro();
  failing.resolve(false);
  await flush();
  second.machine.retry();
  assert.equal(second.machine.getState(), "probing");
  failing.reject(new Error("offline"));
  await flush();
  assert.equal(second.machine.getState(), "unreachable");
});

test("returning from Settings debounces one silent single-flight recheck", async () => {
  const gate = deferredProbe();
  const { timers, machine } = machineWith(gate.probe);
  machine.onAppState("active");
  machine.requestIntro();
  machine.continueFromIntro();
  gate.resolve(false);
  await flush();
  assert.equal(machine.getState(), "unreachable");

  machine.onAppState("background");
  machine.onAppState("active");
  assert.equal(gate.calls.count, 1);
  assert.equal(timers.scheduled(ONBOARDING_NETWORK_APP_ACTIVE_DEBOUNCE_MS), 1);

  timers.fire(ONBOARDING_NETWORK_APP_ACTIVE_DEBOUNCE_MS);
  assert.equal(gate.calls.count, 2);
  assert.equal(machine.getState(), "unreachable", "the recheck stays silent");

  // Another background/active return joins the in-flight recheck.
  machine.onAppState("background");
  machine.onAppState("active");
  timers.fire(ONBOARDING_NETWORK_APP_ACTIVE_DEBOUNCE_MS);
  assert.equal(gate.calls.count, 2);

  gate.resolve(true);
  await flush();
  assert.equal(machine.getState(), "reachable");
  assert.equal(timers.active(), 0);
});

test("a failed Settings recheck stays unreachable without reopening or repeating", async () => {
  const gate = deferredProbe();
  const { timers, machine } = machineWith(gate.probe);
  machine.onAppState("active");
  machine.requestIntro();
  machine.continueFromIntro();
  gate.resolve(false);
  await flush();
  machine.onAppState("background");
  machine.onAppState("active");
  timers.fire(ONBOARDING_NETWORK_APP_ACTIVE_DEBOUNCE_MS);
  assert.equal(gate.calls.count, 2);
  gate.resolve(false);
  await flush();
  assert.equal(machine.getState(), "unreachable");
  assert.equal(timers.active(), 0);

  // A plain active event without an inactive transition and a dismissed
  // prompt never triggers another automatic probe.
  machine.onAppState("active");
  assert.equal(timers.scheduled(ONBOARDING_NETWORK_APP_ACTIVE_DEBOUNCE_MS), 0);
  machine.later();
  machine.onAppState("background");
  machine.onAppState("active");
  assert.equal(gate.calls.count, 2);
  assert.equal(timers.active(), 0);
});

test("explicit Retry joins a silent recheck instead of stacking probes", async () => {
  const gate = deferredProbe();
  const { timers, machine } = machineWith(gate.probe);
  machine.onAppState("active");
  machine.requestIntro();
  machine.continueFromIntro();
  gate.resolve(false);
  await flush();
  machine.onAppState("background");
  machine.onAppState("active");
  timers.fire(ONBOARDING_NETWORK_APP_ACTIVE_DEBOUNCE_MS);
  assert.equal(gate.calls.count, 2);
  machine.retry();
  assert.equal(machine.getState(), "probing");
  assert.equal(gate.calls.count, 2);
  gate.resolve(false);
  await flush();
  assert.equal(machine.getState(), "unreachable");
});

test("dispose cancels timers and discards a probe still in flight", async () => {
  const gate = deferredProbe();
  const { timers, machine } = machineWith(gate.probe);
  machine.onAppState("active");
  machine.requestIntro();
  machine.continueFromIntro();
  machine.dispose();
  assert.equal(timers.active(), 0);
  gate.resolve(true);
  await flush();
  assert.equal(machine.getState(), "probing");

  const second = deferredProbe();
  const run = machineWith(second.probe);
  run.machine.onAppState("active");
  run.machine.requestIntro();
  run.machine.continueFromIntro();
  second.resolve(false);
  await flush();
  run.machine.onAppState("background");
  run.machine.onAppState("active");
  assert.equal(
    run.timers.scheduled(ONBOARDING_NETWORK_APP_ACTIVE_DEBOUNCE_MS),
    1,
  );
  run.machine.dispose();
  assert.equal(run.timers.active(), 0);
});

test("the onboarding network prompt copy is exact and stays neutral in both locales", () => {
  const en = STRINGS.en.network.onboarding;
  const zh = STRINGS["zh-Hans"].network.onboarding;
  assert.deepEqual(en, {
    title: "Turn on network access",
    body: "Keel needs network access to send messages and sync. Next, the system may ask whether Keel can use wireless data — please allow it. You can change this later in Settings.",
    continue: "Continue",
    checking: "Checking network…",
  });
  assert.deepEqual(zh, {
    title: "开启网络访问",
    body: "Keel 需要联网来收发消息和同步。接下来系统可能会询问是否允许 Keel 使用无线数据，请选择允许；你也可以稍后在系统设置中调整。",
    continue: "继续",
    checking: "正在检查网络…",
  });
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
