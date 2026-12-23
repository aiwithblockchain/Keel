import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { build } from "esbuild";

import { isPossibleSpam } from "../src/spamFilter.ts";
import {
  DEMO_NAMESPACE,
  DEMO_PEERS,
  DEMO_REQUEST_PEERS,
  demoAccept,
  demoBlock,
  demoBlocked,
  demoConversations,
  demoReject,
  demoReport,
  demoReported,
  demoRequests,
  demoUnblock,
  isDemoAddress,
  resetDemoData,
  demoSubmitReport,
} from "../src/demo/demoStore.ts";
import { STRINGS } from "../src/i18n.ts";

const PREVIEWS = {
  carol: STRINGS.en.demo.requestPreview,
  dave: STRINGS.en.demo.spamPreview,
};

test("demo data lives under the keel-demo: namespace", () => {
  assert.equal(DEMO_NAMESPACE, "keel-demo:");
  const source = readFileSync(
    new URL("../src/demo/demoStore.ts", import.meta.url),
    "utf8",
  );
  assert.match(source, /const STORAGE_KEY = "keel-demo:state"/);
  // No derived module-level constants: esbuild treats a top-level template
  // literal or string concatenation as side-effectful and would keep the
  // whole module in production bundles.
  assert.doesNotMatch(source, /^const STORAGE_KEY = `|^const STORAGE_KEY = [A-Z]+\s*\+/m);
  // No kernel IPC and no network anywhere in the demo store.
  assert.ok(!source.includes("invoke("), "the demo store must not call the shell");
  assert.ok(!source.includes("fetch("), "the demo store must not touch the network");
  assert.ok(isDemoAddress(DEMO_PEERS.alice));
  assert.ok(!isDemoAddress("kl1realaddress"));
  // The literal request list must stay in step with the peer table.
  assert.deepEqual(
    [...DEMO_REQUEST_PEERS],
    [DEMO_PEERS.carol, DEMO_PEERS.dave],
  );
});

test("the seed world has chats, requests and a blocked peer", () => {
  resetDemoData();
  const conversations = demoConversations();
  assert.deepEqual(
    conversations.map((row) => row.address).sort(),
    [DEMO_PEERS.alice, DEMO_PEERS.bob].sort(),
  );
  assert.ok(conversations.every((row) => row.relation === "accepted"));
  // The demo has no read path, so no seeded row may carry an unread badge
  // that could never be cleared.
  assert.ok(conversations.every((row) => row.unread === 0));
  const requests = demoRequests(PREVIEWS);
  assert.deepEqual(
    requests.map((row) => row.peer).sort(),
    [DEMO_PEERS.carol, DEMO_PEERS.dave].sort(),
  );
  // The spam sample hits the existing filter table, so the demo shows a fold.
  assert.ok(isPossibleSpam(requests.find((row) => row.peer === DEMO_PEERS.dave)!));
  assert.ok(!isPossibleSpam(requests.find((row) => row.peer === DEMO_PEERS.carol)!));
  assert.deepEqual(
    demoBlocked().map((row) => row.address),
    [DEMO_PEERS.erin],
  );
});

test("accept, reject, block and unblock stay local", () => {
  resetDemoData();
  demoAccept(DEMO_PEERS.carol);
  assert.ok(demoConversations().some((row) => row.address === DEMO_PEERS.carol));
  assert.ok(!demoRequests(PREVIEWS).some((row) => row.peer === DEMO_PEERS.carol));

  demoReject(DEMO_PEERS.dave);
  assert.ok(demoBlocked().some((row) => row.address === DEMO_PEERS.dave));
  assert.ok(!demoRequests(PREVIEWS).some((row) => row.peer === DEMO_PEERS.dave));

  demoBlock(DEMO_PEERS.alice);
  assert.ok(!demoConversations().some((row) => row.address === DEMO_PEERS.alice));
  demoUnblock(DEMO_PEERS.alice);
  assert.ok(demoConversations().some((row) => row.address === DEMO_PEERS.alice));

  demoReport(DEMO_PEERS.carol);
  assert.ok(demoReported(DEMO_PEERS.carol));
  assert.ok(!demoReported(DEMO_PEERS.bob));
});

test("a demo report returns a local receipt without the kernel", () => {
  resetDemoData();
  const receipt = demoSubmitReport(DEMO_PEERS.carol);
  assert.ok(demoReported(DEMO_PEERS.carol));
  assert.ok(receipt.reportId.includes(DEMO_PEERS.carol));
  assert.ok(Number.isFinite(receipt.receivedAt));
});

test("reset restores the seed world", () => {
  resetDemoData();
  demoBlock(DEMO_PEERS.alice);
  demoAccept(DEMO_PEERS.carol);
  resetDemoData();
  assert.deepEqual(
    demoConversations().map((row) => row.address).sort(),
    [DEMO_PEERS.alice, DEMO_PEERS.bob].sort(),
  );
  assert.equal(demoRequests(PREVIEWS).length, 2);
  assert.deepEqual(
    demoBlocked().map((row) => row.address),
    [DEMO_PEERS.erin],
  );
});

test("production builds tree-shake the demo store", async () => {
  const dir = mkdtempSync(join(tmpdir(), "keel-demo-dce-"));
  try {
    const storePath = fileURLToPath(
      new URL("../src/demo/demoStore.ts", import.meta.url),
    );
    const entry = join(dir, "entry.ts");
    writeFileSync(
      entry,
      [
        `import { demoConversations } from ${JSON.stringify(storePath)};`,
        "declare const __KEEL_DEMO__: boolean;",
        "if (__KEEL_DEMO__ === true) {",
        "  console.log(demoConversations().length);",
        "}",
      ].join("\n"),
    );
    const bundle = async (value: string) => {
      const result = await build({
        entryPoints: [entry],
        bundle: true,
        write: false,
        minify: true,
        platform: "browser",
        format: "esm",
        logLevel: "silent",
        define: { __KEEL_DEMO__: value },
      });
      return result.outputFiles?.[0]?.text ?? "";
    };

    // The entry only touches the store inside the dead branch, so a
    // production bundle must contain no trace of it at all.
    const production = await bundle("false");
    assert.equal(production.trim(), "");
    assert.ok(!production.includes("keel-demo:"));

    // Positive control: the same entry keeps the store in a demo build.
    const demo = await bundle("true");
    assert.ok(demo.includes("keel-demo:"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("shared screens gate demo code behind the build flag", () => {
  const app = readFileSync(new URL("../src/AppTabs.tsx", import.meta.url), "utf8");
  assert.match(app, /__KEEL_DEMO__ === true && isDemoAddress\(page\.address\)/);
  assert.match(app, /<DemoChatScreen/);
  for (const file of [
    "ChatsScreen.tsx",
    "RequestsScreen.tsx",
    "BlockedAccounts.tsx",
    "SettingsScreen.tsx",
  ]) {
    const source = readFileSync(new URL(`../src/${file}`, import.meta.url), "utf8");
    assert.ok(
      source.includes("__KEEL_DEMO__ === true"),
      `${file} must keep its demo work behind the literal flag`,
    );
  }
  const settings = readFileSync(
    new URL("../src/SettingsScreen.tsx", import.meta.url),
    "utf8",
  );
  // The Demo row is registered only when the adapter also reports demo mode.
  assert.match(settings, /platform\.demoMode === true/);
  assert.match(settings, /demoSettingsEntry\(\)/);
  const staticSections = readFileSync(
    new URL("../src/settingsSections.ts", import.meta.url),
    "utf8",
  );
  assert.ok(!staticSections.includes('id: "demoMode"'));
});

test("the demo chat is read-only and never fakes a send", () => {
  const source = readFileSync(
    new URL("../src/demo/DemoChatScreen.tsx", import.meta.url),
    "utf8",
  );
  assert.ok(!source.includes("messageSend"));
  assert.ok(!source.includes("textarea"));
  assert.ok(source.includes("t.demo.chatNotice"));
  // The system back press must leave the chat, not the Activity.
  assert.ok(source.includes("subscribeBackButton"));
});

test("demo restart clears the demo world and report reuses the shared sheet", () => {
  const settings = readFileSync(
    new URL("../src/SettingsScreen.tsx", import.meta.url),
    "utf8",
  );
  // Restart = a fresh demo: the sample store resets before the app-wide
  // erase reset, which keeps the install-level terms record.
  assert.match(
    settings,
    /resetDemoData\(\);\s*\n\s*setRestartOpen\(false\);\s*\n\s*onAccountDeleted\(\);/,
  );

  const requests = readFileSync(
    new URL("../src/RequestsScreen.tsx", import.meta.url),
    "utf8",
  );
  // The demo report button opens the same sheet; the click lands nothing.
  assert.ok(!requests.includes("demoReport("));
  assert.match(requests, /setReportPeer\(request\.peer\)/);
  assert.match(requests, /demoSubmit=\{[\s\S]*?demoSubmitReport\(reportPeer\)/);
  assert.match(requests, /demoBlock=\{/);

  const sheet = readFileSync(
    new URL("../src/ReportSheet.tsx", import.meta.url),
    "utf8",
  );
  // One flow, one set of copy: only the submit/block target is swapped.
  assert.match(
    sheet,
    /submit: \(request\) =>\s*demoSubmit \? demoSubmit\(request\) : core\.reportSubmit\(request\)/,
  );
  assert.match(sheet, /const blockAdd = core\.blockAdd;/);
  assert.match(sheet, /demoBlock\s*\?\s*async \(peer\) => \{\s*await demoBlock\(peer\);/);
  assert.match(sheet, /await blockAdd\(\{ address: peer \}\)/);
});

test("demo copy exists in both locales", () => {
  for (const locale of ["en", "zh-Hans"] as const) {
    const t = STRINGS[locale];
    assert.ok(t.demo.badge.length > 0);
    assert.ok(t.demo.chatNotice.length > 0);
    assert.ok(t.demo.settingsRow.length > 0);
    assert.ok(t.demo.explain.length > 0);
    assert.ok(t.demo.restart.length > 0);
    assert.ok(t.demo.restartHint.length > 0);
    assert.ok(t.demo.reset.length > 0);
    assert.ok(t.demo.resetDone.length > 0);
    assert.ok(t.demo.reportedTag.length > 0);
    assert.ok(t.demo.incoming.length > 0);
    assert.ok(t.demo.outgoing.length > 0);
  }
});
