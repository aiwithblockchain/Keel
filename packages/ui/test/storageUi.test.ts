import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { STRINGS } from "../src/i18n.ts";
import { createDevCoreClient } from "../src/devCoreClient.ts";

const srcDir = fileURLToPath(new URL("../src/", import.meta.url));

test("cache and settings work while the vault is locked", async () => {
  // A fresh dev client has never run coreInit: the vault is uninitialized and
  // locked. Cache stats/cleanup and the interval setting must still work.
  const core = createDevCoreClient();
  try {
    const stats = await core.cacheStatsGet();
    assert.ok(stats);
    assert.ok((stats?.totalBytes ?? 0) > 0);

    const settings = await core.settingsGet();
    assert.equal(settings?.cacheCleanupInterval, "daily");
    const updated = await core.settingsUpdate({
      patch: { cacheCleanupInterval: "monthly" },
    });
    assert.equal(updated?.cacheCleanupInterval, "monthly");
    assert.equal((await core.settingsGet()).cacheCleanupInterval, "monthly");

    const cleared = await core.cacheClear({});
    assert.equal(cleared?.freedBytes, 1_835_008);
    assert.equal((await core.cacheStatsGet()).totalBytes, 0);
    // User data is reported either way; clearing never touches it.
    assert.equal(
      (await core.cacheStatsGet()).userData.databaseBytes,
      8_388_608,
    );
  } finally {
    core.dispose();
  }
});

test("partial success copy keeps the freed size", () => {
  assert.equal(
    STRINGS.en.settings.storage.partial("1 MB"),
    "Freed 1 MB; some cache couldn’t be cleared. Try again later.",
  );
  assert.match(STRINGS["zh-Hans"].settings.storage.partial("1 MB"), /已释放 1 MB/);
});

// The storage page is plain JSX without a DOM test runner, so the stateful
// parts ("disabled while clearing", dialog semantics, Esc) are pinned by
// source guards, like the conversation-list checks in chats.test.ts.
const storageSource = () => readFileSync(`${srcDir}StoragePage.tsx`, "utf8");
const settingsSource = () => readFileSync(`${srcDir}SettingsScreen.tsx`, "utf8");

test("the clear entry and confirm button disable while clearing", () => {
  const source = storageSource();
  assert.match(
    source,
    /ref=\{clearButtonRef\}[\s\S]{0,160}disabled=\{clearing\}/,
    "the clear entry must be disabled while clearing",
  );
  assert.match(source, /disabled=\{clearing\}/, "dialog buttons disable");
  assert.match(source, /t\.settings\.storage\.clearing/, "progress copy is wired");
});

test("the confirm dialog traps focus and cancels on Escape", () => {
  const source = storageSource();
  assert.match(source, /role="dialog"/);
  assert.match(source, /aria-modal="true"/);
  assert.match(source, /aria-label=\{t\.settings\.storage\.confirmTitle\}/);
  assert.match(source, /event\.key === "Escape"/);
  assert.match(source, /nextFocusIndex\(/, "Tab is trapped inside the dialog");
});

test("the storage page is reachable without an unlocked vault", () => {
  const settings = settingsSource();
  assert.match(
    settings,
    /page === "storage" \? \(\s*<StoragePage core=\{core\} t=\{t\} backRef=\{storageBackRef\} \/>/,
    "SettingsScreen renders StoragePage from page state only",
  );
  const pageProps = settings.split("<StoragePage")[1] ?? "";
  const tag = pageProps.slice(0, pageProps.indexOf("/>"));
  assert.doesNotMatch(tag, /current|status/, "no vault-state gating on the page");
});

test("a failed clear keeps the dialog open for a retry", () => {
  const source = storageSource();
  // The failed branch reports the error and returns without setConfirming(false).
  assert.match(
    source,
    /outcome\.kind === "failed"\) \{\s*setClearError\(t\.settings\.storage\.failed\);\s*return;/,
    "failure returns with the dialog still open",
  );
  const dialog = source.split('role="dialog"')[1] ?? "";
  assert.match(
    dialog.split("dialog-actions")[0] ?? "",
    /clearError \? \(\s*<p className="lock-error" role="alert">/,
    "the dialog shows the failure inline",
  );
  assert.match(
    dialog,
    /className="primary"[\s\S]{0,160}onClick=\{\(\) => void clearCache\(\)\}/,
    "the confirm button retries the clear",
  );
});

test("back closes the dialog before leaving the storage page", () => {
  const settings = settingsSource();
  assert.match(
    settings,
    /page === "storage"\) \{\s*\/\/[\s\S]{0,200}if \(!storageBackRef\.current\?\.\(\)\) \{\s*showPage\("root"\);\s*\}/,
    "the header back consults the page before leaving",
  );
  const source = storageSource();
  assert.match(
    source,
    /backRef\.current = \(\) => \{\s*if \(!confirming\) \{\s*return false;\s*\}\s*if \(!clearing\) \{[\s\S]{0,120}\}\s*return true;/,
    "back consumes the press while the dialog is open and blocks while clearing",
  );
});

test("media ciphertext storage shows only once the shell reports bytes", () => {
  const source = storageSource();
  // Older shells omit the additive field; the row must not appear as "0 B".
  assert.match(
    source,
    /stats && \(stats\.userData\.mediaObjectsBytes \?\? 0\) > 0 \?/,
    "the media row hides on a missing or zero total",
  );
  assert.match(
    source,
    /stats\.userData\.mediaObjectsBytes \?\? 0,\s*stats\.precise,/,
    "the media row honours the imprecise measurement",
  );
  assert.match(source, /\{t\.settings\.storage\.mediaStoreNote\}/);
  assert.ok(STRINGS.en.settings.storage.mediaStore.length > 0);
  assert.ok(STRINGS["zh-Hans"].settings.storage.mediaStore.length > 0);
});
