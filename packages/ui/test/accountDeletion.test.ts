import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  deletionErrorText,
  effectiveDeleteServer,
  readOnline,
} from "../src/accountDeletion.ts";
import { createDevCoreClient } from "../src/devCoreClient.ts";
import { STRINGS } from "../src/i18n.ts";

function source(path: string): string {
  return readFileSync(new URL(path, import.meta.url), "utf8");
}

const account = source("../src/AccountPage.tsx");
const deletion = source("../src/AccountDeletionPage.tsx");
const settings = source("../src/SettingsScreen.tsx");
const sections = source("../src/settingsSections.ts");
const app = source("../src/KeelApp.tsx");

const WORDS = "abandon ability able about above absent absorb abstract absurd abuse access accident".split(
  " ",
);

async function unlockedClient() {
  const core = createDevCoreClient();
  await core.vaultImport({ words: WORDS, password: "devpass123" });
  return core;
}

test("offline forces a local-only deletion", () => {
  assert.equal(readOnline(null), true);
  assert.equal(readOnline({}), true);
  assert.equal(readOnline({ onLine: true }), true);
  assert.equal(readOnline({ onLine: false }), false);
  assert.equal(effectiveDeleteServer(true, true), true);
  assert.equal(effectiveDeleteServer(false, true), false);
  assert.equal(effectiveDeleteServer(true, false), false);
});

test("deletion failures map without leaking which check ran", () => {
  const t = STRINGS.en;
  assert.equal(deletionErrorText({ code: "AUTH_FAILED" }, t), t.account.wrongPassword);
  assert.equal(deletionErrorText({ code: "NETWORK" }, t), t.account.errorNetwork);
  assert.equal(
    deletionErrorText({ code: "INVALID_INPUT" }, t),
    t.account.errorInvalid,
  );
  assert.equal(deletionErrorText({ code: "INTERNAL" }, t), t.account.errorGeneric);
});

test("the dev client wipes locally and only reports a task when asked", async () => {
  const locked = createDevCoreClient();
  await assert.rejects(
    locked.accountDelete({ password: "devpass123", deleteServer: false }),
    (failure) => (failure as { code?: string }).code === "VAULT_LOCKED",
  );

  const wrong = await unlockedClient();
  await assert.rejects(
    wrong.accountDelete({ password: "nope", deleteServer: false }),
    (failure) => (failure as { code?: string }).code === "AUTH_FAILED",
  );
  // A failed password leaves the vault usable.
  assert.equal((await wrong.vaultStatus()).state, "unlocked");

  const local = await unlockedClient();
  const localReceipt = await local.accountDelete({
    password: "devpass123",
    deleteServer: false,
  });
  assert.equal(localReceipt.taskId, undefined);
  assert.equal((await local.vaultStatus()).state, "uninitialized");

  const server = await unlockedClient();
  const serverReceipt = await server.accountDelete({
    password: "devpass123",
    deleteServer: true,
  });
  assert.equal(typeof serverReceipt.taskId, "string");
  assert.equal(typeof serverReceipt.acceptedAt, "number");
});

test("fault and offline injection follow the kernel's contract", async () => {
  const flags = globalThis as unknown as {
    window?: Record<string, unknown>;
  };
  flags.window = {
    addEventListener() {},
    removeEventListener() {},
  };

  const failing = await unlockedClient();
  flags.window.__keelTestFailAccountDelete = true;
  await assert.rejects(
    failing.accountDelete({ password: "devpass123", deleteServer: true }),
    (failure) => (failure as { code?: string }).code === "NETWORK",
  );
  // A sent-then-failed request must not erase the key pair.
  assert.equal((await failing.vaultStatus()).state, "unlocked");
  delete flags.window.__keelTestFailAccountDelete;

  const offline = await unlockedClient();
  flags.window.__keelTestOffline = true;
  const offlineReceipt = await offline.accountDelete({
    password: "devpass123",
    deleteServer: true,
  });
  assert.equal(offlineReceipt.taskId, undefined);
  assert.equal((await offline.vaultStatus()).state, "uninitialized");

  delete flags.window;
});

test("the account page is mounted from the settings account card", () => {
  assert.match(sections, /export const SETTINGS_SECTIONS/);
  assert.match(sections, /page: "security"/);
  assert.match(settings, /SETTINGS_SECTIONS\.map/);
  assert.match(settings, /openSettingsPage\(entry\.page\)/);
  // §6.1: the card opens the page; no group entry opens it.
  assert.match(settings, /setPage\("account"\)/);
  assert.match(settings, /<AccountPage/);
  // No group entry opens the account page; the card is the only way in.
  // `accountEntry` is only the Chats empty / New chat "Share your address"
  // return-stack prop, not a settings-group route.
  assert.ok(!sections.includes("accountEntry"));
  assert.doesNotMatch(sections, /page:\s*"account"/);
  assert.ok(!settings.includes('openSettingsPage("account")'));
  assert.match(settings, /accountEntry\?:/);
  assert.match(settings, /onAccountShareBack\?:/);
  assert.match(settings, /if \(!accountEntry\) \{\s*return;/);
});

test("the deletion page follows the three steps with close-fail", () => {
  assert.match(deletion, /type Phase = "form" \| "progress" \| "done"/);
  assert.match(deletion, /const \[wantServer, setWantServer\] = useState\(false\)/);
  assert.match(deletion, /effectiveDeleteServer\(online, wantServer\)/);
  assert.match(deletion, /core\.accountDelete\(\{ password, deleteServer: server \}\)/);
  // Progress shows local erasure only; no server task is displayed or polled.
  assert.match(deletion, /t\.account\.progressLocal/);
  assert.match(deletion, /t\.account\.progressChecking/);
  assert.match(deletion, /t\.account\.progressSubmitting/);
  assert.match(deletion, /role="status"/);
  assert.ok(!deletion.includes("accountDeleteStatus"));
  assert.ok(!deletion.includes("taskId"));
  // No check mark and no "verified/accepted" claim before the call resolves.
  assert.match(deletion, /\{phase === "done" \? \(/);
  assert.ok(!deletion.includes("progressServerNote"));
  // A failure closes the fail: back to the form, password cleared.
  assert.match(deletion, /setPhase\("form"\)/);
  assert.match(deletion, /setPassword\(""\)/);
  assert.match(deletion, /deletionErrorText/);
  // Success hands the reset to the container.
  assert.match(deletion, /onDone\(\)/);
  // Offline copy is present in both directions.
  assert.match(deletion, /t\.account\.offlineNote/);
  assert.match(deletion, /t\.account\.offlineServerChoiceNote/);
});

test("deletion dialogs share Escape and focus with the rest of the app", () => {
  assert.match(deletion, /useDialogFocus\(confirming, dialogRef, closeConfirm\)/);
  assert.match(deletion, /deleteButtonRef\.current\?\.focus\(\)/);
  assert.match(deletion, /backRef\.current = \(\) =>/);
  // A wipe in flight cannot be interrupted.
  assert.match(deletion, /phase === "progress"/);
  assert.match(account, /export function AccountPage/);
  assert.match(account, /backRef\.current = \(\) => \{/);
  assert.match(account, /backFromDeletion\(\)/);
  // Both erase exits hand off to the same named reset.
  assert.match(app, /onAccountDeleted=\{resetAfterErase\}/);
  assert.match(app, /onDone=\{resetAfterErase\}/);
  // The shared reset pins every state the erased vault could leak into the
  // next one, in order: onboarding-created marker, cursor, outbox, the gate
  // flags, the terms record (re-read, never nulled), the network judgments,
  // the session address and the vault state itself. The gate-exit reset is
  // mandatory, not optional.
  assert.match(
    app,
    /function resetAfterErase\(\) \{\s*\n\s*onboardingCreatedRef\.current = false;\s*\n\s*syncCursor\.clear\(\);\s*\n\s*discardOutbox\(\);\s*\n\s*resetPromptForUninitialized\(\);\s*\n\s*setTermsDeleteOpen\(false\);\s*\n\s*void core\.termsStatus\(\)\.then\(setTermsRecord\)\.catch\(\(\) => undefined\);\s*\n\s*networkPermission\.reset\(\);\s*\n\s*setNetworkFailed\(false\);\s*\n\s*clearSessionView\(\);\s*\n\s*dispatch\(\{ type: "status", state: "uninitialized" \}\);\s*\n\s*setBioInvalid\(false\);\s*\n\s*\}/,
  );
});

test("account copy exists in both locales", () => {
  for (const locale of ["en", "zh-Hans"] as const) {
    const t = STRINGS[locale];
    const strings = [
      t.account.title,
      t.account.addressGroup,
      t.account.qrTitle,
      t.account.deleteEntry,
      t.account.deleteTitle,
      t.account.passwordLabel,
      t.account.understand,
      t.account.choiceLegend,
      t.account.choiceLocal,
      t.account.choiceServer,
      t.account.offlineNote,
      t.account.deleteLocal,
      t.account.deleteEverywhere,
      t.account.confirmTitle,
      t.account.confirmBody,
      t.account.progressPassword,
      t.account.progressLocal,
      t.account.progressChecking,
      t.account.progressSubmitting,
      t.account.progressNote,
      t.account.errorNetwork,
      t.account.errorInvalid,
      t.account.errorGeneric,
      t.account.retryHint,
      t.settings.account.you,
      t.settings.account.lockNow,
    ];
    for (const value of strings) {
      assert.ok(value.length > 0, `${locale} account string is empty`);
    }
    assert.ok(t.account.consequences.length >= 2);
  }
});
