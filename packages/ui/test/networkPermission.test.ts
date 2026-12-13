import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  APP_ACTIVE_DEBOUNCE_MS,
  createNetworkPermission,
  markNetworkReady,
  registerNetworkPermission,
  retryNetworkPermission,
} from "../src/networkPermission.ts";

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

test("a failed first check opens the neutral dialog once, restricted or not", async () => {
  for (const [restricted, judgment] of [
    [true, "restricted"],
    [false, "blocked"],
    [null, "blocked"],
  ] as const) {
    const machine = createNetworkPermission({
      probe: async () => false,
      readRestricted: async () => restricted,
    });
    await machine.start();
    // The same dialog is shown either way; the judgment is internal only.
    assert.deepEqual(machine.getView(), { state: "prompting", dialogOpen: true });
    // "Later" restores the judgment behind the dialog.
    machine.dismiss();
    assert.deepEqual(machine.getView(), { state: judgment, dialogOpen: false });
    // The automatic prompt is spent for this process.
    await machine.start();
    assert.deepEqual(machine.getView(), { state: judgment, dialogOpen: false });
    // An explicit Retry may show it again.
    await machine.retry();
    assert.deepEqual(machine.getView(), { state: "prompting", dialogOpen: true });
  }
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

test("a lock discards a probe in flight and keeps the prompt spent", async () => {
  const gate = deferredProbe();
  let calls = 0;
  const machine = createNetworkPermission({
    // The first probe is held open to test the lock; later ones settle.
    probe: () => {
      calls += 1;
      return calls === 1 ? gate.probe() : Promise.resolve(false);
    },
    readRestricted: async () => false,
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
  const machine = createNetworkPermission({
    probe: async () => !fail,
    readRestricted: async () => true,
  });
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

test("the machine never imports the session store or the outbox", () => {
  const source = readFileSync(
    new URL("../src/networkPermission.ts", import.meta.url),
    "utf8",
  );
  assert.doesNotMatch(
    source,
    /from "\.\/(sessionState|sharedQueue|sendQueue)\.ts"/,
  );
  assert.doesNotMatch(source, /from "\.\/outbox\.ts"/);
});

test("the neutral dialog is mounted once and copies both locales", () => {
  const read = (file: string) =>
    readFileSync(new URL(`../src/${file}`, import.meta.url), "utf8");
  const keel = read("KeelApp.tsx");
  const dialog = read("NetworkUnreachableDialog.tsx");
  const i18n = read("i18n.ts");
  // One app-level mount, driven by the state machine.
  assert.match(keel, /<NetworkUnreachableDialog/);
  assert.match(keel, /networkPermissionView\.dialogOpen/);
  assert.equal((keel.match(/<NetworkUnreachableDialog/g) ?? []).length, 1);
  assert.match(keel, /void networkPermission\.start\(\)/);
  assert.match(keel, /void networkPermission\.onAppActive\(\)/);
  assert.match(keel, /networkPermission\.reset\(\)/);
  // Settings go through the existing platform bridge; no new target needed.
  assert.match(dialog, /openAppSettings\("network"\)/);
  assert.doesNotMatch(dialog, /as AppSettingsTarget/);
  assert.match(dialog, /t\.network\.retry/);
  assert.match(dialog, /t\.network\.later/);
  // Both locales carry the neutral wording; no "permission denied" claim.
  assert.match(i18n, /"Can't connect"/);
  assert.match(i18n, /"无法连接网络"/);
  assert.equal((i18n.match(/network: \{/g) ?? []).length, 3);
  // A real NETWORK code is preserved by the screen.
  const chats = read("ChatsScreen.tsx");
  assert.match(chats, /setErrorCode\(outcome\.code \?\? "AUTH_FAILED"\)/);
  assert.match(chats, /notifyNetworkFailure\(\)/);
  assert.match(chats, /subscribeNetworkReady\(/);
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

test("both locales carry every network dialog key", () => {
  const i18n = readFileSync(
    new URL("../src/i18n.ts", import.meta.url),
    "utf8",
  );
  for (const key of ["unreachable: {", "iosPath:", "androidPath:", "openSettings:", "later:"]) {
    assert.ok(
      (i18n.match(new RegExp(key.replace("{", "\\{"), "g")) ?? []).length >= 2,
      key,
    );
  }
  assert.equal((i18n.match(/network: \{/g) ?? []).length, 3);
  assert.match(i18n, /"Can't connect"/);
  assert.match(i18n, /"无法连接网络"/);
  assert.match(i18n, /"Open Settings"/);
  assert.match(i18n, /"前往设置"/);
});

test("the in-chat error page retries through the registered machine", async () => {
  let reachable = false;
  const machine = createNetworkPermission({ probe: async () => reachable });
  registerNetworkPermission(machine);
  // The screen's Retry shares the dialog's probe path and opens the dialog.
  retryNetworkPermission();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(machine.getView(), { state: "prompting", dialogOpen: true });
  // A login result written straight through clears it.
  reachable = true;
  markNetworkReady();
  assert.deepEqual(machine.getView(), { state: "ready", dialogOpen: false });
  registerNetworkPermission(null);
  retryNetworkPermission();
  assert.deepEqual(machine.getView(), { state: "ready", dialogOpen: false });
  // Source wiring: error page uses the helper, login writes ready directly.
  const chats = readFileSync(
    new URL("../src/ChatsScreen.tsx", import.meta.url),
    "utf8",
  );
  assert.match(chats, /retryNetworkPermission\(\)/);
  assert.match(chats, /errorCode === "NETWORK"/);
  assert.match(chats, /markNetworkReady\(\)/);
  assert.match(
    chats,
    /updateSessionView\(outcome\.status\);\s*\/\/[^\n]*\n\s*markNetworkReady\(\);/,
  );
  const keel = readFileSync(
    new URL("../src/KeelApp.tsx", import.meta.url),
    "utf8",
  );
  assert.match(keel, /registerNetworkPermission\(networkPermission\)/);
  // A probe that cannot answer never prompts.
  assert.match(keel, /return null;/);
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

test("a login result voids a probe still in flight", async () => {
  const gate = deferredProbe();
  const machine = createNetworkPermission({
    probe: gate.probe,
    readRestricted: async () => true,
  });
  const started = machine.start();
  machine.markReady();
  assert.deepEqual(machine.getView(), { state: "ready", dialogOpen: false });
  gate.resolve(false);
  await started;
  // The late failure must neither flip the state nor open the dialog.
  assert.deepEqual(machine.getView(), { state: "ready", dialogOpen: false });
});
