import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";

import { STRINGS } from "../src/i18n.ts";
import {
  APP_ACTIVE_DEBOUNCE_MS,
  createNetworkPermission,
  registerNetworkPermission,
  retryNetworkPermission,
} from "../src/networkPermission.ts";

function read(file: string): string {
  return readFileSync(new URL(`../src/${file}`, import.meta.url), "utf8");
}

function createPromptStore(initial = false) {
  let spent = initial;
  const calls = { spent: 0, spend: 0, clear: 0 };
  return {
    store: {
      spent() {
        calls.spent += 1;
        return spent;
      },
      spend() {
        calls.spend += 1;
        spent = true;
      },
      clear() {
        calls.clear += 1;
        spent = false;
      },
    },
    calls,
    get spent() {
      return spent;
    },
    setSpent(value: boolean) {
      spent = value;
    },
  };
}

function deferredProbe() {
  const resolvers: Array<(reachable: boolean) => void> = [];
  const calls = { count: 0 };
  return {
    calls,
    probe: () => {
      calls.count += 1;
      return new Promise<boolean>((resolve) => {
        resolvers.push(resolve);
      });
    },
    resolve(reachable: boolean) {
      const resolve = resolvers.shift();
      assert.ok(resolve, "a probe is in flight");
      resolve(reachable);
    },
    get pending() {
      return resolvers.length;
    },
  };
}

test("a reachable probe turns ready and fires one bootstrap", async () => {
  const gate = deferredProbe();
  let ready = 0;
  const machine = createNetworkPermission({
    probe: gate.probe,
    onReady: () => {
      ready += 1;
    },
  });
  assert.equal(machine.getView().state, "unknown");
  const started = machine.start();
  // Unlock probes without prompting: the dialog waits for a failed judgment.
  assert.equal(machine.getView().state, "probing");
  gate.resolve(true);
  await started;
  assert.deepEqual(machine.getView(), { state: "ready", dialogOpen: false });
  assert.equal(ready, 1);
});

test("a failed first check opens the neutral dialog once and Later keeps the judgment", async () => {
  const machine = createNetworkPermission({ probe: async () => false });
  await machine.start();
  assert.deepEqual(machine.getView(), { state: "prompting", dialogOpen: true });
  machine.dismiss();
  assert.deepEqual(machine.getView(), { state: "blocked", dialogOpen: false });
  // The automatic prompt is spent for this process.
  await machine.start();
  assert.deepEqual(machine.getView(), { state: "blocked", dialogOpen: false });
  // An explicit Retry may show it again.
  await machine.retry();
  assert.deepEqual(machine.getView(), { state: "prompting", dialogOpen: true });
});

test("Retry closes the dialog on success and reruns the bootstrap", async () => {
  let reachable = false;
  let ready = 0;
  const machine = createNetworkPermission({
    probe: async () => reachable,
    onReady: () => {
      ready += 1;
    },
  });
  await machine.start();
  assert.equal(machine.getView().dialogOpen, true);
  reachable = true;
  await machine.retry();
  assert.deepEqual(machine.getView(), { state: "ready", dialogOpen: false });
  assert.equal(ready, 1);
});

test("concurrent triggers share one probe", async () => {
  const gate = deferredProbe();
  const machine = createNetworkPermission({ probe: gate.probe });
  const first = machine.start();
  const second = machine.retry();
  assert.equal(gate.calls.count, 1);
  gate.resolve(true);
  await Promise.all([first, second]);
  assert.deepEqual(machine.getView(), { state: "ready", dialogOpen: false });
});

test("the settings return recheck is silent and only for failed states", async () => {
  let reachable = false;
  let ready = 0;
  const waits: number[] = [];
  const machine = createNetworkPermission({
    probe: async () => reachable,
    onReady: () => {
      ready += 1;
    },
    wait: async (ms) => {
      waits.push(ms);
    },
  });
  // Nothing to recheck before the first failure.
  await machine.onAppActive();
  assert.deepEqual(waits, []);

  await machine.start();
  assert.equal(machine.getView().dialogOpen, true);
  machine.dismiss();

  // A failed recheck keeps the judgment and never reopens the dialog.
  await machine.onAppActive();
  assert.deepEqual(waits, [APP_ACTIVE_DEBOUNCE_MS]);
  assert.deepEqual(machine.getView(), { state: "blocked", dialogOpen: false });

  // A successful one turns ready and triggers exactly one bootstrap.
  reachable = true;
  await machine.onAppActive();
  assert.deepEqual(machine.getView(), { state: "ready", dialogOpen: false });
  assert.equal(ready, 1);
});

test("the foreground recheck ignores the prompting state", async () => {
  let probes = 0;
  let waits = 0;
  const machine = createNetworkPermission({
    probe: async () => {
      probes += 1;
      return false;
    },
    wait: async () => {
      waits += 1;
    },
  });
  await machine.start();
  assert.equal(machine.getView().dialogOpen, true);
  const probesAfterStart = probes;
  await machine.onAppActive();
  assert.equal(probes, probesAfterStart);
  assert.equal(waits, 0);
  assert.deepEqual(machine.getView(), { state: "prompting", dialogOpen: true });
});

test("a lock discards a probe in flight and keeps the prompt spent", async () => {
  const gate = deferredProbe();
  let calls = 0;
  const machine = createNetworkPermission({
    probe: () => {
      calls += 1;
      return calls === 1 ? gate.probe() : Promise.resolve(false);
    },
  });
  const started = machine.start();
  machine.reset();
  assert.deepEqual(machine.getView(), { state: "unknown", dialogOpen: false });
  gate.resolve(false);
  await started;
  // The late failure must not resurrect the dialog after the lock.
  assert.deepEqual(machine.getView(), { state: "unknown", dialogOpen: false });

  // The prompt was never shown before the lock, so the next unlock may show
  // it once; after that the process never auto-prompts again.
  await machine.start();
  assert.deepEqual(machine.getView(), { state: "prompting", dialogOpen: true });
  machine.dismiss();
  machine.reset();
  await machine.start();
  assert.deepEqual(machine.getView(), { state: "blocked", dialogOpen: false });
});

test("a real NETWORK failure after ready re-judges without stacking dialogs", async () => {
  let fail = false;
  const machine = createNetworkPermission({ probe: async () => !fail });
  await machine.start();
  assert.deepEqual(machine.getView(), { state: "ready", dialogOpen: false });
  fail = true;
  await machine.noteNetworkFailure();
  assert.deepEqual(machine.getView(), { state: "prompting", dialogOpen: true });
  await machine.noteNetworkFailure();
  assert.deepEqual(machine.getView(), { state: "prompting", dialogOpen: true });
});

test("a business success marks ready and closes the dialog", async () => {
  const machine = createNetworkPermission({ probe: async () => false });
  await machine.start();
  assert.equal(machine.getView().dialogOpen, true);
  machine.markReady();
  assert.deepEqual(machine.getView(), { state: "ready", dialogOpen: false });
});

test("a persisted auto-prompt marker survives reset and process restart", async () => {
  const state = createPromptStore(false);
  const first = createNetworkPermission({
    probe: async () => false,
    autoPromptStore: state.store,
  });
  await first.start();
  assert.deepEqual(first.getView(), { state: "prompting", dialogOpen: true });
  assert.equal(state.spent, true);
  assert.equal(state.calls.spend, 1);
  first.dismiss();
  first.reset();
  await first.start();
  assert.deepEqual(first.getView(), { state: "blocked", dialogOpen: false });
  assert.equal(state.calls.spend, 1);

  const second = createNetworkPermission({
    probe: async () => false,
    autoPromptStore: state.store,
  });
  await second.start();
  assert.deepEqual(second.getView(), { state: "blocked", dialogOpen: false });
  assert.equal(state.calls.spend, 1);
  await second.retry();
  assert.deepEqual(second.getView(), { state: "prompting", dialogOpen: true });
  assert.equal(state.calls.spend, 1, "Retry never spends the auto marker");
});

test("markReady is ignored while suspended and leaves the persisted marker intact", async () => {
  const state = createPromptStore(true);
  let ready = 0;
  const machine = createNetworkPermission({
    probe: async () => false,
    autoPromptStore: state.store,
    onReady: () => {
      ready += 1;
    },
  });
  machine.suspend();
  const clearsBefore = state.calls.clear;
  machine.markReady();
  assert.deepEqual(machine.getView(), { state: "unknown", dialogOpen: false });
  assert.equal(state.spent, true);
  assert.equal(state.calls.clear, clearsBefore);
  assert.equal(ready, 0);

  machine.resume();
  await machine.start();
  assert.deepEqual(machine.getView(), { state: "blocked", dialogOpen: false });
  assert.equal(state.calls.spend, 0);
  assert.equal(state.spent, true);
});

test("reachable probes and markReady keep the persisted auto-prompt marker spent", async () => {
  const state = createPromptStore(true);
  const machine = createNetworkPermission({
    probe: async () => true,
    autoPromptStore: state.store,
  });
  await machine.start();
  assert.deepEqual(machine.getView(), { state: "ready", dialogOpen: false });
  assert.equal(state.spent, true);
  assert.equal(state.calls.clear, 0);

  machine.markReady();
  assert.equal(state.spent, true);
  assert.equal(state.calls.clear, 0);

  // A later process with a failed probe stays silent once the marker was spent.
  const restarted = createNetworkPermission({
    probe: async () => false,
    autoPromptStore: state.store,
  });
  await restarted.start();
  assert.deepEqual(restarted.getView(), { state: "blocked", dialogOpen: false });
  assert.equal(state.calls.spend, 0);
});

test("a throwing auto-prompt store degrades to the in-memory guard", async () => {
  let storeCalls = 0;
  const store = {
    spent() {
      storeCalls += 1;
      throw new Error("read blocked");
    },
    spend() {
      storeCalls += 1;
      throw new Error("write blocked");
    },
    clear() {
      storeCalls += 1;
      throw new Error("remove blocked");
    },
  };
  const machine = createNetworkPermission({
    probe: async () => false,
    autoPromptStore: store,
  });
  await machine.start();
  assert.deepEqual(machine.getView(), { state: "prompting", dialogOpen: true });
  machine.dismiss();
  machine.reset();
  await machine.start();
  assert.deepEqual(machine.getView(), { state: "blocked", dialogOpen: false });
  machine.markReady();
  assert.deepEqual(machine.getView(), { state: "ready", dialogOpen: false });
  assert.ok(storeCalls > 0);
});

test("suspend pauses probes and never spends the auto marker while the guide is active", async () => {
  const state = createPromptStore(false);
  let probes = 0;
  let ready = 0;
  const machine = createNetworkPermission({
    probe: async () => {
      probes += 1;
      return false;
    },
    autoPromptStore: state.store,
    onReady: () => {
      ready += 1;
    },
  });
  machine.suspend();
  await machine.start();
  await machine.retry();
  await machine.noteNetworkFailure();
  await machine.onAppActive();
  assert.equal(probes, 0);
  assert.equal(ready, 0);
  assert.deepEqual(machine.getView(), { state: "unknown", dialogOpen: false });
  assert.equal(state.calls.spend, 0);
  assert.equal(state.spent, false);

  machine.resume();
  await machine.start();
  assert.equal(probes, 2, "a failed automatic probe is confirmed once before prompting");
  assert.deepEqual(machine.getView(), { state: "prompting", dialogOpen: true });
  assert.equal(state.spent, true);
  assert.equal(state.calls.spend, 1);
});

test("a transient automatic probe failure is confirmed without flashing the dialog", async () => {
  const gate = deferredProbe();
  const machine = createNetworkPermission({ probe: gate.probe });
  const started = machine.start();
  assert.equal(gate.calls.count, 1);
  gate.resolve(false);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(gate.calls.count, 2, "the failed auto probe is confirmed");
  assert.deepEqual(machine.getView(), { state: "probing", dialogOpen: false });
  // A business success while the confirmation is in flight voids the attempt.
  machine.markReady();
  gate.resolve(false);
  await started;
  assert.deepEqual(machine.getView(), { state: "ready", dialogOpen: false });
});

test("a recovered confirmation probe turns ready without ever opening the dialog", async () => {
  let ready = 0;
  let probes = 0;
  const machine = createNetworkPermission({
    probe: async () => {
      probes += 1;
      return probes > 1;
    },
    onReady: () => {
      ready += 1;
    },
  });
  await machine.start();
  assert.equal(probes, 2);
  assert.deepEqual(machine.getView(), { state: "ready", dialogOpen: false });
  assert.equal(ready, 1);
});

test("suspend invalidates an in-flight probe without publishing or spending", async () => {
  const gate = deferredProbe();
  const state = createPromptStore(false);
  let ready = 0;
  const machine = createNetworkPermission({
    probe: gate.probe,
    autoPromptStore: state.store,
    onReady: () => {
      ready += 1;
    },
  });
  const started = machine.start();
  assert.equal(machine.getView().state, "probing");
  machine.suspend();
  assert.deepEqual(machine.getView(), { state: "unknown", dialogOpen: false });
  gate.resolve(false);
  await started;
  assert.deepEqual(machine.getView(), { state: "unknown", dialogOpen: false });
  assert.equal(ready, 0);
  assert.equal(state.calls.spend, 0);
  assert.equal(state.spent, false);

  machine.resume();
  const next = machine.start();
  assert.equal(machine.getView().state, "probing");
  gate.resolve(false);
  while (gate.pending === 0) {
    await Promise.resolve();
  }
  gate.resolve(false);
  await next;
  assert.deepEqual(machine.getView(), { state: "prompting", dialogOpen: true });
  assert.equal(state.spent, true);
});

test("suspend after a spent auto prompt preserves the persisted marker and leaves restart eligible", async () => {
  const state = createPromptStore(false);
  const machine = createNetworkPermission({
    probe: async () => false,
    autoPromptStore: state.store,
  });
  await machine.start();
  assert.deepEqual(machine.getView(), { state: "prompting", dialogOpen: true });
  assert.equal(state.spent, true);
  machine.suspend();
  assert.deepEqual(machine.getView(), { state: "unknown", dialogOpen: false });
  assert.equal(state.spent, true);
  assert.equal(state.calls.spend, 1);
  machine.resume();
  await machine.start();
  assert.deepEqual(machine.getView(), { state: "blocked", dialogOpen: false });
  assert.equal(state.calls.spend, 1);
  assert.equal(state.spent, true);
});

test("retryNetworkPermission reports the probe conclusion", async () => {
  registerNetworkPermission(null);
  assert.equal(await retryNetworkPermission(), "unavailable");

  const ready = createNetworkPermission({ probe: async () => true });
  registerNetworkPermission(ready);
  try {
    assert.equal(await retryNetworkPermission(), "ready");
    assert.deepEqual(ready.getView(), { state: "ready", dialogOpen: false });
  } finally {
    registerNetworkPermission(null);
  }

  const failed = createNetworkPermission({ probe: async () => false });
  registerNetworkPermission(failed);
  try {
    assert.equal(await retryNetworkPermission(), "failed");
    assert.deepEqual(failed.getView(), { state: "prompting", dialogOpen: true });
  } finally {
    registerNetworkPermission(null);
  }

  const unknown = createNetworkPermission({ probe: async () => null });
  registerNetworkPermission(unknown);
  try {
    assert.equal(await retryNetworkPermission(), "unknown");
    assert.deepEqual(unknown.getView(), { state: "unknown", dialogOpen: false });
  } finally {
    registerNetworkPermission(null);
  }

  const thrown = createNetworkPermission({
    probe: async () => {
      throw new Error("invoke failed");
    },
  });
  registerNetworkPermission(thrown);
  try {
    assert.equal(await retryNetworkPermission(), "unknown");
    assert.deepEqual(thrown.getView(), { state: "unknown", dialogOpen: false });
  } finally {
    registerNetworkPermission(null);
  }
});

test("a probe error is unknown, not unreachable", async () => {
  let ready = 0;
  const machine = createNetworkPermission({
    probe: async () => {
      throw new Error("invoke failed");
    },
    onReady: () => {
      ready += 1;
    },
  });
  await machine.start();
  assert.deepEqual(machine.getView(), { state: "unknown", dialogOpen: false });
  assert.equal(ready, 0);
});

test("an automatic check never drifts after it settles", async () => {
  const blocked = createNetworkPermission({ probe: async () => false });
  await blocked.start();
  assert.deepEqual(blocked.getView(), { state: "prompting", dialogOpen: true });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(blocked.getView(), { state: "prompting", dialogOpen: true });

  let ready = 0;
  const reachable = createNetworkPermission({
    probe: async () => true,
    onReady: () => {
      ready += 1;
    },
  });
  await reachable.start();
  assert.deepEqual(reachable.getView(), { state: "ready", dialogOpen: false });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(reachable.getView(), { state: "ready", dialogOpen: false });
  assert.equal(ready, 1);
});

test("a confirmed success voids a probe still in flight", async () => {
  const gate = deferredProbe();
  const machine = createNetworkPermission({ probe: gate.probe });
  const started = machine.start();
  machine.markReady();
  assert.deepEqual(machine.getView(), { state: "ready", dialogOpen: false });
  gate.resolve(false);
  await started;
  assert.deepEqual(machine.getView(), { state: "ready", dialogOpen: false });
});

test("the machine never imports the session store or the outbox", () => {
  const source = read("networkPermission.ts");
  assert.doesNotMatch(
    source,
    /from "\.\/(sessionState|sharedQueue|sendQueue)\.ts"/,
  );
  assert.doesNotMatch(source, /from "\.\/outbox\.ts"/);
  assert.ok(!source.includes("cellularData"));
  assert.ok(!source.includes("readRestricted"));
  assert.ok(!source.includes("wirelessPromptPending"));
  assert.ok(!source.includes('"restricted"'));
});

test("KeelApp wires the neutral dialog once, keeps platform shape and suppresses it during permission setup", () => {
  const keel = read("KeelApp.tsx");
  const dialog = read("NetworkUnreachableDialog.tsx");
  const onboarding = read("Onboarding.tsx");
  const i18n = read("i18n.ts");
  assert.match(keel, /<NetworkUnreachableDialog/);
  assert.match(keel, /networkPermissionView\.dialogOpen/);
  assert.equal((keel.match(/<NetworkUnreachableDialog/g) ?? []).length, 1);
  assert.match(keel, /void networkPermission\.start\(\)/);
  assert.match(keel, /void networkPermission\.onAppActive\(\)/);
  assert.match(keel, /networkPermission\.reset\(\)/);
  assert.match(keel, /networkPermission\.suspend\(\)/);
  assert.match(keel, /networkPermission\.resume\(\)/);
  assert.match(keel, /const permissionSetupActive = permissionSetupView\.active;/);
  const renderGuardEnd = keel.indexOf("<NetworkUnreachableDialog");
  const renderGuard = keel.slice(
    keel.lastIndexOf("? (", renderGuardEnd) - 400,
    renderGuardEnd,
  );
  assert.match(renderGuard, /!permissionSetupActive/);
  assert.ok(!keel.includes("cellularData"));
  assert.ok(!keel.includes("wirelessPromptPending"));
  assert.ok(!keel.includes("readRestricted"));
  assert.ok(!keel.includes("OnboardingNetworkPrompt"));
  assert.ok(!onboarding.includes("cellularData"));
  assert.ok(!onboarding.includes("OnboardingNetworkPrompt"));
  assert.ok(!onboarding.includes("networkProbe"));
  // Settings go through the existing platform bridge; no new target needed.
  assert.match(dialog, /openAppSettings\("network"\)/);
  assert.doesNotMatch(dialog, /as AppSettingsTarget/);
  assert.match(dialog, /t\.network\.retry/);
  assert.match(dialog, /t\.network\.later/);
  // Both locales carry the neutral wording; no "permission denied" claim.
  assert.match(i18n, /"Can't connect"/);
  assert.match(i18n, /"无法连接网络"/);
  assert.ok((i18n.match(/network: \{/g) ?? []).length >= 4);
  assert.match(
    dialog,
    /ios \? \(\s*<p className="hint">\{t\.network\.unreachable\.iosFirstUse\}<\/p>\s*\) : null/,
    "the iOS first-use sentence is its own paragraph and is not evaluated on Android",
  );
  for (const locale of ["en", "zh-Hans"] as const) {
    const unreachable = STRINGS[locale].network.unreachable;
    assert.ok(unreachable.body.trim().length > 0, locale);
    assert.ok(unreachable.iosFirstUse.trim().length > 0, locale);
    assert.doesNotMatch(
      `${unreachable.body} ${unreachable.iosFirstUse} ${unreachable.iosPath} ${unreachable.androidPath}`,
      /权限|permission/i,
      `${locale} stays neutral about permission`,
    );
    assert.doesNotMatch(
      unreachable.androidPath,
      /权限|permission/i,
      `${locale} androidPath stays neutral about permission`,
    );
    assert.doesNotMatch(
      STRINGS[locale].permissionSetup.androidPath,
      /权限|permission/i,
      `${locale} permissionSetup androidPath stays neutral about permission`,
    );
  }
  assert.equal(
    STRINGS.en.network.unreachable.androidPath,
    "Settings → Apps → Keel → Data usage (varies by device)",
  );
  assert.equal(
    STRINGS["zh-Hans"].network.unreachable.androidPath,
    "设置 → 应用 → Keel → 流量使用（因机型而异）",
  );
  assert.equal(STRINGS.en.network.unreachable.title, "Can't connect");
  assert.equal(STRINGS["zh-Hans"].network.unreachable.title, "无法连接网络");
  assert.equal(STRINGS.en.network.openSettings, "Open Settings");
  assert.equal(STRINGS.en.network.retry, "Retry");
  assert.equal(STRINGS.en.network.later, "Later");
  assert.equal(STRINGS["zh-Hans"].network.openSettings, "前往设置");
  assert.equal(STRINGS["zh-Hans"].network.retry, "重试");
  assert.equal(STRINGS["zh-Hans"].network.later, "稍后");
  assert.doesNotMatch(STRINGS.en.network.unreachable.body, /first use|system prompt/i);
  assert.doesNotMatch(STRINGS["zh-Hans"].network.unreachable.body, /首次使用|系统弹窗/);
  assert.match(STRINGS.en.network.unreachable.iosFirstUse, /first use/i);
  assert.match(STRINGS["zh-Hans"].network.unreachable.iosFirstUse, /首次使用/);
  // The runtime dialog copy remains; legacy onboarding network prompt copy is gone.
  for (const locale of ["en", "zh-Hans"] as const) {
    assert.ok(!("onboarding" in STRINGS[locale].network));
  }
  const chats = read("ChatsScreen.tsx");
  assert.match(chats, /setErrorCode\(outcome\.code \?\? "AUTH_FAILED"\)/);
  assert.match(chats, /notifyNetworkFailure\(\)/);
  assert.match(chats, /subscribeNetworkReady\(/);
});

test("opening settings awaits the bridge and dismisses only when it opens", () => {
  const dialog = read("NetworkUnreachableDialog.tsx");
  assert.match(
    dialog,
    /async function openSettings\(\): Promise<void> \{[\s\S]*?if \(openingSettingsRef\.current\) \{\s*return;\s*\}/,
  );
  assert.match(
    dialog,
    /const opened = await platform\.openAppSettings\("network"\);\s*if \(opened && mountedRef\.current\) \{[\s\S]*?onLaterRef\.current\(\);/,
  );
  assert.match(
    dialog,
    /catch \{\s*\/\/ Opening Settings failed: keep the dialog open\.\s*\}/,
  );
  assert.match(dialog, /disabled=\{openingSettings\}/);
  assert.match(dialog, /aria-busy=\{openingSettings \|\| undefined\}/);
  assert.match(dialog, /onClick=\{\(\) => void openSettings\(\)\}/);
});

test("KeelApp injects a localStorage-backed auto-prompt marker with safe fallbacks", () => {
  const keel = read("KeelApp.tsx");
  assert.match(
    keel,
    /const NETWORK_AUTO_PROMPT_KEY = "keel\.networkAutoPrompt\.v1";/,
  );
  assert.match(
    keel,
    /function createLocalNetworkAutoPromptStore\(\): NetworkAutoPromptStore \{/,
  );
  assert.match(keel, /globalThis\.localStorage/);
  assert.match(keel, /storage\?\.getItem\(NETWORK_AUTO_PROMPT_KEY\) === "1"/);
  assert.match(keel, /storage\?\.setItem\(NETWORK_AUTO_PROMPT_KEY, "1"\)/);
  assert.match(keel, /storage\?\.removeItem\(NETWORK_AUTO_PROMPT_KEY\)/);
  assert.match(keel, /autoPromptStore: createLocalNetworkAutoPromptStore\(\)/);
  const fnStart = keel.indexOf("function createLocalNetworkAutoPromptStore");
  const fn = keel.slice(fnStart, fnStart + 950);
  assert.match(
    fn,
    /try \{\s*storage = globalThis\.localStorage \?\? null;\s*\} catch \{\s*storage = null;\s*\}/,
  );
  assert.match(fn, /spent\(\) \{\s*try \{[\s\S]*?return false;\s*\}\s*\}/);
  assert.match(fn, /spend\(\) \{\s*try \{[\s\S]*?\} catch \{/);
  assert.match(fn, /clear\(\) \{\s*try \{[\s\S]*?\} catch \{/);
});

test("the network dialog keeps platform shape, button order and back handling", () => {
  const dialog = read("NetworkUnreachableDialog.tsx");
  const styles = read("styles.css");
  // iOS gets a centered modal; Android keeps the bottom sheet.
  assert.match(dialog, /const ios = platform\.kind === "ios"/);
  assert.match(dialog, /`sheet-wrap show\$\{ios \? " network-modal" : ""\}`/);
  assert.match(dialog, /`sheet network-dialog\$\{ios \? " is-ios" : ""\}`/);
  // One action group, primary → retry → later, no ghost buttons.
  assert.match(dialog, /className="network-dialog-actions"/);
  const settings = dialog.indexOf("openAppSettings");
  const retry = dialog.indexOf("onClick={onRetry}");
  const later = dialog.indexOf("onClick={onLater}");
  assert.ok(settings >= 0 && settings < retry && retry < later);
  assert.match(dialog, /className="secondary" type="button" onClick=\{onRetry\}/);
  assert.match(dialog, /className="secondary" type="button" onClick=\{onLater\}/);
  assert.doesNotMatch(dialog, /ghost/);
  // Back consumes the press as "Later"; the API's unsubscribe cleans up.
  assert.match(dialog, /platform\.subscribeBackButton\(\(\) => \{/);
  assert.match(dialog, /onLaterRef\.current\(\);\s*return true;/);
  // Accessibility attributes stay.
  assert.match(dialog, /role="dialog"/);
  assert.match(dialog, /aria-modal="true"/);
  assert.match(dialog, /aria-labelledby="network-dialog-title"/);
  // Styles: column layout, full-width 48px actions, 44px on iOS.
  assert.match(
    styles,
    /\.network-dialog-actions\s*\{[^}]*display:\s*flex;[^}]*flex-direction:\s*column;[^}]*gap:\s*8px;/,
  );
  assert.match(
    styles,
    /\.network-dialog-actions > button\s*\{[^}]*width:\s*100%;[^}]*min-height:\s*48px;/,
  );
  assert.match(
    styles,
    /\.network-dialog\.is-ios \.network-dialog-actions > button\s*\{[^}]*min-height:\s*44px;/,
  );
  assert.match(
    styles,
    /\.sheet-wrap\.network-modal\s*\{[^}]*align-items:\s*center;[^}]*justify-content:\s*center;[^}]*padding:\s*24px;/,
  );
  assert.match(
    styles,
    /\.network-dialog\.is-ios\s*\{[^}]*max-width:\s*320px;[^}]*border-radius:\s*16px;[^}]*border:\s*1px solid var\(--border-control\);/,
  );
  // The button block clears the single effective bottom safe area.
  assert.match(
    styles,
    /\.network-dialog\s*\{[^}]*padding-bottom:\s*calc\(22px \+ var\(--keel-safe-bottom, 0px\)\);/,
  );
  assert.doesNotMatch(
    styles.match(/\.network-dialog\s*\{[^}]*\}/)?.[0] ?? "",
    /--keel-(env|nav-safe)-/,
  );
  // The shared network dialog body uses body-sized text on both cards.
  const bodyRule =
    styles.match(/\.network-dialog \.hint\s*\{[^}]*\}/)?.[0] ?? "";
  assert.match(bodyRule, /font-size:\s*15px;/);
  assert.match(bodyRule, /color:\s*var\(--text-body\);/);
  assert.match(bodyRule, /line-height:\s*1\.5;/);
  assert.match(
    dialog,
    /className=\{`sheet network-dialog\$\{ios \? " is-ios" : ""\}`\}[\s\S]*?<p className="hint">\{t\.network\.unreachable\.body\}<\/p>/,
  );
  assert.match(styles, /--text-body:\s*rgba\(233, 244, 242, 0\.84\);/);
  assert.match(styles, /--text-body:\s*#1F2A33;/);
  assert.match(
    styles,
    /\.network-dialog\.is-ios\s*\{[^}]*max-width:\s*320px;/,
  );
  // No new copy: the dialog uses only the existing network keys.
  const used = [...dialog.matchAll(/t\.network(?:\.unreachable)?\.(\w+)/g)].map(
    (match) => match[1],
  );
  assert.deepEqual([...new Set(used)].sort(), [
    "androidPath",
    "body",
    "iosFirstUse",
    "iosPath",
    "later",
    "openSettings",
    "retry",
    "title",
  ]);
});

test("both locales carry every network dialog key", () => {
  const i18n = read("i18n.ts");
  for (const key of [
    "unreachable: {",
    "body:",
    "iosFirstUse:",
    "iosPath:",
    "androidPath:",
    "openSettings:",
    "later:",
  ]) {
    assert.ok(
      (i18n.match(new RegExp(key.replace("{", "\\{"), "g")) ?? []).length >= 2,
      key,
    );
  }
  assert.ok((i18n.match(/network: \{/g) ?? []).length >= 4);
  assert.match(i18n, /"Can't connect"/);
  assert.match(i18n, /"无法连接网络"/);
  assert.match(i18n, /"Open Settings"/);
  assert.match(i18n, /"前往设置"/);
});

test("the Android shell only registers and forwards network_probe", () => {
  const at = (path: string) =>
    readFileSync(new URL(`../../../${path}`, import.meta.url), "utf8");
  const commands = at("client/android/src-tauri/src/commands.rs");
  const lib = at("client/android/src-tauri/src/lib.rs");
  const core = at("client/android/src-tauri/src/core.rs");
  const frontend = at("client/android/src/core.ts");
  assert.match(commands, /pub async fn network_probe\(/);
  const probeBody = commands.slice(
    commands.indexOf("pub async fn network_probe("),
    commands.indexOf("pub async fn network_probe(") + 400,
  );
  assert.match(probeBody, /state\.network_probe\(\)\.await/);
  // Forward only: no HTTP client in the shell command.
  assert.doesNotMatch(probeBody, /reqwest|v1\/health/);
  assert.equal((lib.match(/commands::network_probe,/g) ?? []).length, 2);
  assert.match(core, /keel_session::messaging::probe::network_probe\(&base_url\)/);
  assert.match(frontend, /invoke<NetworkProbeResponse>\("network_probe"\)/);
});

test("the in-chat error page retries through the registered machine", async () => {
  const machine = createNetworkPermission({ probe: async () => false });
  registerNetworkPermission(machine);
  retryNetworkPermission();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(machine.getView(), { state: "prompting", dialogOpen: true });
  registerNetworkPermission(null);
  retryNetworkPermission();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(machine.getView(), { state: "prompting", dialogOpen: true });
  const chats = read("ChatsScreen.tsx");
  assert.match(chats, /retryNetworkPermission\(\)/);
  assert.match(chats, /errorCode === "NETWORK"/);
  assert.match(
    chats,
    /core\s*\.requestList\(\)\s*\.then\(\(requests\) => \{[\s\S]*?markNetworkReady\(\);/,
  );
  assert.equal((chats.match(/markNetworkReady\(\)/g) ?? []).length, 1);
  assert.doesNotMatch(
    chats,
    /updateSessionView\(outcome\.status\);\s*\/\/[^\n]*\n\s*markNetworkReady\(\);/,
  );
  const keel = read("KeelApp.tsx");
  assert.match(keel, /registerNetworkPermission\(networkPermission\)/);
  assert.match(keel, /return null;/);
});

test("local session events and login results never mark ready", () => {
  const dir = new URL("../src/", import.meta.url);
  const confirmedCallers = new Map<string, number>([
    ["ChatsScreen.tsx", 1],
    ["RequestsScreen.tsx", 1],
  ]);
  for (const entry of readdirSync(dir)) {
    if (entry === "networkPermission.ts" || !/\.(ts|tsx)$/.test(entry)) {
      continue;
    }
    const source = readFileSync(new URL(entry, dir), "utf8");
    assert.equal(
      (source.match(/\bmarkNetworkReady\(\)/g) ?? []).length,
      confirmedCallers.get(entry) ?? 0,
      entry,
    );
  }
  const chats = read("ChatsScreen.tsx");
  assert.match(
    chats,
    /core\s*\.requestList\(\)\s*\.then\(\(requests\) => \{[\s\S]*?markNetworkReady\(\);/,
  );
  const requests = read("RequestsScreen.tsx");
  assert.match(
    requests,
    /const list = await core\.requestList\(\);\s*if \(!mounted\.current \|\| refreshEpoch !== refreshEpochRef\.current\) \{\s*return;\s*\}\s*markNetworkReady\(\);/,
  );
  assert.match(
    requests,
    /const refreshEpoch = refreshEpochRef\.current;/,
    "request responses carry the setting-switch generation guard",
  );
  assert.doesNotMatch(
    requests.slice(requests.indexOf("} catch (failure)")),
    /markNetworkReady\(\)/,
  );
  const keel = read("KeelApp.tsx");
  const start = keel.indexOf('core.subscribeUiEvent("session-updated"');
  assert.ok(start >= 0, "session-updated subscription exists");
  const end = keel.indexOf("}),", start);
  assert.ok(end > start, "session-updated block is bounded");
  assert.doesNotMatch(keel.slice(start, end), /markReady/);
});

test("guide-active setup suppresses runtime dialog, D31 prompts and banner painting", () => {
  const keel = read("KeelApp.tsx");
  // Strong prompt candidate and forced close include the interlock.
  const strongCandidate = keel.slice(
    keel.indexOf("const strongPromptCandidate ="),
    keel.indexOf("useEffect(() => {", keel.indexOf("const strongPromptCandidate =")),
  );
  assert.match(strongCandidate, /!permissionSetupActive/);
  assert.match(strongCandidate, /shouldShowStrongPrompt\(/);
  const weakEnvStart = keel.indexOf("weakPromptEnvRef.current = {");
  const weakEnv = keel.slice(
    weakEnvStart,
    keel.indexOf("};", weakEnvStart) + 2,
  );
  assert.match(weakEnv, /networkOpen:[\s\S]*?!permissionSetupActive/);
  // Banner visibility and dialog render gate on the setup suspension flag.
  const banner = keel.slice(
    keel.indexOf("const bannerVisible ="),
    keel.indexOf("const [pullTier", keel.indexOf("const bannerVisible =")),
  );
  assert.match(banner, /!permissionSetupActive/);
  const dialogGuard = keel.slice(
    keel.lastIndexOf("{", keel.indexOf("<NetworkUnreachableDialog")),
    keel.indexOf("<NetworkUnreachableDialog"),
  );
  assert.match(dialogGuard, /!permissionSetupActive/);
  // AppTabs receives the setup overlay as a modal.
  assert.match(keel, /modalOpen=\{strongOpen \|\| permissionSetupActive\}/);
  // The runtime machine suspends while setup is active and resumes after.
  const suspendEffect = keel.slice(
    keel.indexOf("if (permissionSetupActive) {"),
    keel.indexOf("}, [networkPermission, permissionSetupActive]);"),
  );
  assert.match(suspendEffect, /networkPermission\.suspend\(\);/);
  assert.match(suspendEffect, /networkPermission\.resume\(\);/);
  // Guide-active pending markers keep the runtime trigger off.
  assert.match(keel, /const setupPending =/);
  assert.match(keel, /if \(!setupPending\) \{\s*\/\/ Trigger ① runs beside the first login/);
});
