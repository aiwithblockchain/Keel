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

test("a pending first-use wireless prompt suppresses the auto dialog without spending it", async () => {
  for (const [restricted, expected] of [
    [false, "blocked"],
    [true, "restricted"],
  ] as const) {
    let pending = true;
    const machine = createNetworkPermission({
      probe: async () => false,
      readRestricted: async () => restricted,
      wirelessPromptPending: async () => pending,
    });
    await machine.start();
    // A failed probe while the OS first-use prompt is unanswered is not a
    // conclusion: no dialog, and the judgment is recorded internally.
    assert.deepEqual(machine.getView(), { state: expected, dialogOpen: false });
    // The once-per-process automatic prompt was not spent: a later real
    // failure with the prompt answered may still open it once.
    pending = false;
    await machine.start();
    assert.deepEqual(machine.getView(), { state: "prompting", dialogOpen: true });
    machine.dismiss();
    await machine.start();
    assert.deepEqual(machine.getView(), { state: expected, dialogOpen: false });
  }
});

test("a prompt answered while the probe is in flight triggers one silent recheck", async () => {
  for (const [recheckReachable, restricted, expected] of [
    [true, false, "ready"],
    [false, true, "restricted"],
  ] as const) {
    const gate = deferredProbe();
    let pending = true;
    let probes = 0;
    let ready = 0;
    const machine = createNetworkPermission({
      probe: () => {
        probes += 1;
        if (probes === 1) {
          return gate.probe();
        }
        return Promise.resolve(recheckReachable);
      },
      readRestricted: async () => restricted,
      wirelessPromptPending: async () => pending,
      onReady: () => {
        ready += 1;
      },
    });
    const started = machine.start();
    // The first parallel read saw pending=true; the user answers before the
    // in-flight probe fails and the failed result is applied.
    pending = false;
    gate.resolve(false);
    await started;
    assert.deepEqual(machine.getView(), { state: expected, dialogOpen: false });
    assert.equal(probes, 2, "one silent active recheck ran");
    assert.equal(ready, expected === "ready" ? 1 : 0);
    if (expected !== "ready") {
      // The automatic prompt was not spent by the suppressed failure or the
      // silent recheck: a later real auto failure may still open it once.
      await machine.start();
      assert.deepEqual(machine.getView(), {
        state: "prompting",
        dialogOpen: true,
      });
    }
  }
});

test("a still-pending wireless prompt does not schedule a silent recheck", async () => {
  let probes = 0;
  let pendingReads = 0;
  const machine = createNetworkPermission({
    probe: async () => {
      probes += 1;
      return false;
    },
    readRestricted: async () => false,
    wirelessPromptPending: async () => {
      pendingReads += 1;
      return true;
    },
  });
  await machine.start();
  assert.deepEqual(machine.getView(), { state: "blocked", dialogOpen: false });
  assert.equal(probes, 1, "no active recheck probe ran");
  assert.equal(pendingReads, 2, "initial read plus one post-failure reread");
});

test("a lock during the post-failure reread prevents the silent recheck", async () => {
  let probes = 0;
  let pendingReads = 0;
  const rereadResolvers: Array<(value: boolean) => void> = [];
  const machine = createNetworkPermission({
    probe: async () => {
      probes += 1;
      return false;
    },
    readRestricted: async () => false,
    wirelessPromptPending: () => {
      pendingReads += 1;
      if (pendingReads === 1) {
        return Promise.resolve(true);
      }
      return new Promise<boolean>((resolve) => {
        rereadResolvers.push(resolve);
      });
    },
  });
  const started = machine.start();
  for (let i = 0; i < 20 && rereadResolvers.length === 0; i += 1) {
    await Promise.resolve();
  }
  assert.equal(rereadResolvers.length, 1, "the reread is in flight");
  assert.equal(probes, 1);
  // Lock invalidates the generation while the reread is pending.
  machine.reset();
  rereadResolvers[0](false);
  await started;
  assert.deepEqual(machine.getView(), { state: "unknown", dialogOpen: false });
  assert.equal(probes, 1, "no silent recheck after the generation changed");
  assert.equal(pendingReads, 2);
});

test("a throwing post-failure reread counts as false and rechecks silently", async () => {
  let probes = 0;
  let pendingReads = 0;
  const machine = createNetworkPermission({
    probe: async () => {
      probes += 1;
      return false;
    },
    readRestricted: async () => true,
    wirelessPromptPending: async () => {
      pendingReads += 1;
      if (pendingReads === 1) {
        return true;
      }
      throw new Error("permission read failed");
    },
  });
  await machine.start();
  assert.deepEqual(machine.getView(), {
    state: "restricted",
    dialogOpen: false,
  });
  assert.equal(probes, 2);
  assert.equal(pendingReads, 3);
});

test("a false or absent wirelessPromptPending keeps the existing auto dialog", async () => {
  for (const provider of [undefined, async () => false]) {
    const machine = createNetworkPermission({
      probe: async () => false,
      wirelessPromptPending: provider,
    });
    await machine.start();
    assert.deepEqual(machine.getView(), {
      state: "prompting",
      dialogOpen: true,
    });
  }
});

test("Retry still opens the dialog while the wireless prompt is pending", async () => {
  const machine = createNetworkPermission({
    probe: async () => false,
    readRestricted: async () => false,
    wirelessPromptPending: async () => true,
  });
  await machine.retry();
  assert.deepEqual(machine.getView(), { state: "prompting", dialogOpen: true });
});

test("a reachable probe ignores a pending wireless prompt", async () => {
  let ready = 0;
  let pendingReads = 0;
  const machine = createNetworkPermission({
    probe: async () => true,
    wirelessPromptPending: async () => {
      pendingReads += 1;
      return true;
    },
    onReady: () => {
      ready += 1;
    },
  });
  await machine.start();
  assert.deepEqual(machine.getView(), { state: "ready", dialogOpen: false });
  assert.equal(ready, 1);
  // The signal is read in parallel with the probe, not after its failure.
  assert.equal(pendingReads, 1);
});

test("a throwing wirelessPromptPending is treated as false", async () => {
  const machine = createNetworkPermission({
    probe: async () => false,
    wirelessPromptPending: async () => {
      throw new Error("permission read failed");
    },
  });
  await machine.start();
  assert.deepEqual(machine.getView(), { state: "prompting", dialogOpen: true });
});

test("the foreground recheck after the wireless prompt settles updates silently", async () => {
  const waits: number[] = [];
  let pending = true;
  const machine = createNetworkPermission({
    probe: async () => false,
    readRestricted: async () => true,
    wirelessPromptPending: async () => pending,
    wait: async (ms) => {
      waits.push(ms);
    },
  });
  await machine.start();
  assert.deepEqual(machine.getView(), {
    state: "restricted",
    dialogOpen: false,
  });
  pending = false;
  await machine.onAppActive();
  assert.deepEqual(waits, [APP_ACTIVE_DEBOUNCE_MS]);
  assert.deepEqual(machine.getView(), {
    state: "restricted",
    dialogOpen: false,
  });

  let reachable = false;
  let pending2 = true;
  let ready = 0;
  const machine2 = createNetworkPermission({
    probe: async () => reachable,
    readRestricted: async () => false,
    wirelessPromptPending: async () => pending2,
    wait: async () => undefined,
    onReady: () => {
      ready += 1;
    },
  });
  await machine2.start();
  assert.deepEqual(machine2.getView(), { state: "blocked", dialogOpen: false });
  pending2 = false;
  reachable = true;
  await machine2.onAppActive();
  assert.deepEqual(machine2.getView(), { state: "ready", dialogOpen: false });
  assert.equal(ready, 1);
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
  // iOS reads the first-use wireless prompt signal from cellularData's
  // unknown state; other platforms report false and never call getPermission.
  assert.match(
    keel,
    /wirelessPromptPending: async \(\) => \{\s*if \(platform\.kind !== "ios"\) \{\s*return false;\s*\}[\s\S]*?platform\.getPermission\("cellularData"\);\s*return state\.supported && state\.status === "unknown";/,
  );
  // Settings go through the existing platform bridge; no new target needed.
  assert.match(dialog, /openAppSettings\("network"\)/);
  assert.doesNotMatch(dialog, /as AppSettingsTarget/);
  assert.match(dialog, /t\.network\.retry/);
  assert.match(dialog, /t\.network\.later/);
  // Both locales carry the neutral wording; no "permission denied" claim.
  assert.match(i18n, /"Can't connect"/);
  assert.match(i18n, /"无法连接网络"/);
  assert.equal((i18n.match(/network: \{/g) ?? []).length, 3);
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
      `${unreachable.body} ${unreachable.iosFirstUse}`,
      /权限|permission/i,
      `${locale} stays neutral about permission`,
    );
  }
  const enUnreachable = STRINGS.en.network.unreachable;
  const zhUnreachable = STRINGS["zh-Hans"].network.unreachable;
  assert.equal(enUnreachable.title, "Can't connect");
  assert.equal(zhUnreachable.title, "无法连接网络");
  assert.equal(STRINGS.en.network.openSettings, "Open Settings");
  assert.equal(STRINGS.en.network.retry, "Retry");
  assert.equal(STRINGS.en.network.later, "Later");
  assert.equal(STRINGS["zh-Hans"].network.openSettings, "前往设置");
  assert.equal(STRINGS["zh-Hans"].network.retry, "重试");
  assert.equal(STRINGS["zh-Hans"].network.later, "稍后");
  assert.doesNotMatch(enUnreachable.body, /first use|system prompt/i);
  assert.doesNotMatch(zhUnreachable.body, /首次使用|系统弹窗/);
  assert.match(enUnreachable.iosFirstUse, /first use/i);
  assert.match(zhUnreachable.iosFirstUse, /首次使用/);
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

test("the onboarding network prompt is separate, single-card and neutral", () => {
  const read = (file: string) =>
    readFileSync(new URL(`../src/${file}`, import.meta.url), "utf8");
  const prompt = read("OnboardingNetworkPrompt.tsx");
  const machine = read("onboardingNetworkPrompt.ts");
  const onboarding = read("Onboarding.tsx");
  const i18n = read("i18n.ts");

  // The onboarding flow owns its own state machine; it never reaches the
  // post-unlock network machine, session store, outbox or enable/login path.
  assert.match(onboarding, /createOnboardingNetworkPromptController\(/);
  assert.match(
    onboarding,
    /readPermission: \(\) => platform\.getPermission\("cellularData"\),/,
  );
  assert.doesNotMatch(onboarding, /requestIntro/);
  assert.match(machine, /onboardingNetworkPermissionDecision/);
  assert.doesNotMatch(
    machine,
    /from "\.\/(networkPermission|sessionState|outbox|sharedQueue|sendQueue)\.ts"/,
  );
  assert.doesNotMatch(
    machine,
    /vaultCommit|vaultImport|networkEnable|network_enable|sessionLogin|subscribeUiEvent/,
  );
  assert.doesNotMatch(machine, /fetch\(|XMLHttpRequest|WebSocket/);
  assert.match(machine, /onboardingNetworkPromptAvailable/);
  assert.match(machine, /kind === "ios" && typeof probe === "function"/);
  assert.doesNotMatch(
    machine,
    /"probing"|"unreachable"|"dismissed"|"skipped"|onAppState|ONBOARDING_NETWORK_PROBE_DEADLINE|ONBOARDING_NETWORK_APP_ACTIVE_DEBOUNCE/,
  );
  assert.match(
    machine,
    /publish\("done"\);\s*try \{\s*const probe = deps\.probe\(\);\s*void Promise\.resolve\(probe\)\.catch\(\(\) => undefined\);/,
  );

  // The card is iOS-only and renders only the intro; Android renders no
  // iOS-only copy and never probes.
  assert.match(prompt, /const ios = platform\.kind === "ios";/);
  assert.match(prompt, /if \(!ios\) \{\s*return null;\s*\}/);
  assert.doesNotMatch(prompt, /androidPath/);
  assert.doesNotMatch(
    prompt,
    /probing|unreachable|onRetry|openAppSettings|checking|network-dialog-path/,
  );
  assert.match(prompt, /t\.network\.onboarding\.title/);
  assert.match(prompt, /t\.network\.onboarding\.body/);
  assert.match(prompt, /t\.network\.onboarding\.continue/);
  assert.match(
    prompt,
    /<p className="hint">\{t\.network\.onboarding\.body\}<\/p>/,
  );

  // Intro: Continue then Later; no failure layer, retry or settings action.
  const introContinue = prompt.indexOf("onClick={onContinue}");
  const introLater = prompt.indexOf("onClick={onLater}");
  assert.ok(introContinue >= 0 && introContinue < introLater);
  assert.match(
    prompt,
    /className="primary" type="button" onClick=\{onContinue\}[\s\S]*?\{t\.network\.onboarding\.continue\}/,
  );
  assert.match(
    prompt,
    /className="secondary" type="button" onClick=\{onLater\}[\s\S]*?\{t\.network\.later\}/,
  );
  assert.doesNotMatch(prompt, /role="status"|aria-busy/);

  // Back is Later; focus trap + Escape use the existing dialog helper.
  assert.match(prompt, /useDialogFocus\(ios, dialogRef, onLater\)/);
  assert.match(
    prompt,
    /platform\.subscribeBackButton\(\(\) => \{\s*onLaterRef\.current\(\);\s*return true;/,
  );
  assert.match(prompt, /role="dialog"/);
  assert.match(prompt, /aria-modal="true"/);

  // Added copy exists once per locale and does not enlarge the old dialog key
  // contract; both locales remain neutral.
  assert.equal((i18n.match(/^    onboarding: \{/gm) ?? []).length, 3);
  assert.equal((i18n.match(/network: \{/g) ?? []).length, 3);
  for (const locale of ["en", "zh-Hans"] as const) {
    const onboardingCopy = STRINGS[locale].network.onboarding;
    assert.ok(onboardingCopy.title.trim().length > 0, locale);
    assert.ok(onboardingCopy.body.trim().length > 0, locale);
    assert.ok(onboardingCopy.continue.trim().length > 0, locale);
    assert.equal("checking" in onboardingCopy, false, locale);
    assert.doesNotMatch(
      `${onboardingCopy.title} ${onboardingCopy.body}`,
      /permission denied|权限被拒|拒绝权限|无权限/i,
    );
  }
});

test("the shared network dialog body uses body-sized text on both cards", () => {
  const read = (file: string) =>
    readFileSync(new URL(`../src/${file}`, import.meta.url), "utf8");
  const styles = read("styles.css");
  const bodyRule =
    styles.match(/\.network-dialog \.hint\s*\{[^}]*\}/)?.[0] ?? "";
  assert.match(bodyRule, /font-size:\s*13px;/);
  assert.match(bodyRule, /color:\s*var\(--text-body\);/);
  assert.match(bodyRule, /line-height:\s*1\.5;/);
  // The same shared rule covers the onboarding intro and the post-unlock
  // neutral dialog; the path helper stays a neutral dialog paragraph too.
  const prompt = read("OnboardingNetworkPrompt.tsx");
  const dialog = read("NetworkUnreachableDialog.tsx");
  assert.match(
    prompt,
    /className="sheet network-dialog is-ios"[\s\S]*?<p className="hint">\{t\.network\.onboarding\.body\}<\/p>/,
  );
  assert.match(
    dialog,
    /className=\{`sheet network-dialog\$\{ios \? " is-ios" : ""\}`\}[\s\S]*?<p className="hint">\{t\.network\.unreachable\.body\}<\/p>/,
  );
  // Shared tokens keep light/dark contrast and the iOS width stays bounded.
  assert.match(styles, /--text-body:\s*rgba\(233, 244, 242, 0\.84\);/);
  assert.match(styles, /--text-body:\s*#1F2A33;/);
  assert.match(
    styles,
    /\.network-dialog\.is-ios\s*\{[^}]*max-width:\s*320px;/,
  );
});

test("retryNetworkPermission reports the probe conclusion", async () => {
  // No shared machine: nothing can probe, so the screen falls back locally.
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
