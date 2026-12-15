import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";

import {
  APP_ACTIVE_DEBOUNCE_MS,
  createNetworkPermission,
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

test("the network dialog keeps platform shape, button order and back handling", () => {
  const read = (file: string) =>
    readFileSync(new URL(`../src/${file}`, import.meta.url), "utf8");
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
    /\.network-dialog\.is-ios\s*\{[^}]*max-width:\s*320px;[^}]*border-radius:\s*16px;[^}]*border:\s*1px solid var\(--line-strong\);/,
  );
  // The button block clears the navigation strip the page publishes
  // (0/absent when there is none, hence the fallback).
  assert.match(
    styles,
    /\.network-dialog\s*\{[^}]*padding-bottom:\s*calc\(22px \+ var\(--keel-nav-safe-bottom, 0px\)\);/,
  );
  // No new copy: the dialog uses only the existing network keys.
  const used = [...dialog.matchAll(/t\.network(?:\.unreachable)?\.(\w+)/g)].map(
    (match) => match[1],
  );
  assert.deepEqual([...new Set(used)].sort(), [
    "androidPath",
    "body",
    "iosPath",
    "later",
    "openSettings",
    "retry",
    "title",
  ]);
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
  const machine = createNetworkPermission({ probe: async () => false });
  registerNetworkPermission(machine);
  // The screen's Retry shares the dialog's probe path and opens the dialog.
  retryNetworkPermission();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(machine.getView(), { state: "prompting", dialogOpen: true });
  // Unregistering only detaches the helper; the judgment stays as it was.
  registerNetworkPermission(null);
  retryNetworkPermission();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(machine.getView(), { state: "prompting", dialogOpen: true });
  // Source wiring: the error page uses the helper; login is not evidence.
  const chats = readFileSync(
    new URL("../src/ChatsScreen.tsx", import.meta.url),
    "utf8",
  );
  assert.match(chats, /retryNetworkPermission\(\)/);
  assert.match(chats, /errorCode === "NETWORK"/);
  assert.doesNotMatch(chats, /markNetworkReady\(\)/);
  assert.doesNotMatch(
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

test("an automatic check never drifts after it settles", async () => {
  const blocked = createNetworkPermission({ probe: async () => false });
  await blocked.start();
  assert.deepEqual(blocked.getView(), { state: "prompting", dialogOpen: true });
  await new Promise((resolve) => setTimeout(resolve, 0));
  // Nothing closes the dialog on its own; only an event moves the machine.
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

test("local session events and login results never mark ready", () => {
  const dir = new URL("../src/", import.meta.url);
  for (const entry of readdirSync(dir)) {
    if (entry === "networkPermission.ts" || !/\.(ts|tsx)$/.test(entry)) {
      continue;
    }
    const source = readFileSync(new URL(entry, dir), "utf8");
    assert.doesNotMatch(source, /markNetworkReady\(/, entry);
  }
  const keel = readFileSync(
    new URL("../src/KeelApp.tsx", import.meta.url),
    "utf8",
  );
  const start = keel.indexOf('core.subscribeUiEvent("session-updated"');
  assert.ok(start >= 0, "session-updated subscription exists");
  const end = keel.indexOf("}),", start);
  assert.ok(end > start, "session-updated block is bounded");
  assert.doesNotMatch(keel.slice(start, end), /markReady/);
});

test("a confirmed success voids a probe still in flight", async () => {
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
