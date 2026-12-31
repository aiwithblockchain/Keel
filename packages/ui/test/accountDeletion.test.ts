import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test, { afterEach } from "node:test";

import {
  ACCOUNT_DELETE_MAX_TRANSIENT_RETRIES,
  ACCOUNT_DELETE_POLL_DELAYS_MS,
  accountDeleteFailureReason,
  accountDeleteGateFromFailure,
  accountDeleteGateFromStatus,
  accountDeleteRetryDelay,
  accountDeleteStatusErrorText,
  accountDeleteStatusOutcome,
  accountDeletionHasSubscriptionRisk,
  accountDeletionStoreName,
  classifyAccountDeleteStatusFailure,
  deletionErrorText,
  isAccountDeleteGateBlocking,
  isTransientAccountDeleteFailure,
  isValidAccountDeleteStatus,
  nextAccountDeletePollDelay,
  readOnline,
} from "../src/accountDeletion.ts";
import { createDevCoreClient } from "../src/devCoreClient.ts";
import { STRINGS } from "../src/i18n.ts";
import { MEMBERSHIP_STRINGS } from "../src/membershipI18n.ts";

function source(path: string): string {
  return readFileSync(new URL(path, import.meta.url), "utf8");
}

const account = source("../src/AccountPage.tsx");
const deletion = source("../src/AccountDeletionPage.tsx");
const settings = source("../src/SettingsScreen.tsx");
const sections = source("../src/settingsSections.ts");
const app = source("../src/KeelApp.tsx");
const styles = source("../src/styles.css");
const types = source("../src/types.ts");
const dev = source("../src/devCoreClient.ts");
const i18nSource = source("../src/i18n.ts");
const accountDeletionSource = source("../src/accountDeletion.ts");

const WORDS = "abandon ability able about above absent absorb abstract absurd abuse access accident".split(
  " ",
);

const globalWindow = globalThis as unknown as {
  window?: Record<string, unknown>;
};

function installWindow(flags: Record<string, unknown> = {}): Record<string, unknown> {
  const win: Record<string, unknown> = {
    addEventListener() {},
    removeEventListener() {},
    ...flags,
  };
  globalWindow.window = win;
  return win;
}

afterEach(() => {
  delete globalWindow.window;
});

async function unlockedClient(password = "devpass123") {
  const core = createDevCoreClient();
  await core.vaultImport({ words: WORDS, password });
  return core;
}

async function expectCode(promise: Promise<unknown>, code: string) {
  await assert.rejects(promise, (failure) => {
    assert.equal((failure as { code?: string }).code, code);
    return true;
  });
}

type RecoveryCore = {
  accountDelete(request: {
    password: string;
    deleteServer: boolean;
  }): Promise<unknown>;
  accountDeleteUnlock(password: string): Promise<unknown>;
  networkEnable?(): Promise<unknown>;
};

// Load the real recovery helper from the TSX source so behavior tests exercise
// the production call sequence without a DOM/React runtime.
function productionAccountDeleteWithUnlock(): (
  core: RecoveryCore,
  password: string,
) => Promise<unknown> {
  const start = deletion.indexOf("async function accountDeleteWithUnlock(");
  const endMarker = "\n}\n";
  const end = deletion.indexOf(endMarker, start);
  assert.ok(start > 0 && end > start);
  const raw = deletion.slice(start, end + endMarker.length);
  const source = raw.replace(
    /async function accountDeleteWithUnlock\(\s*core: VaultCoreClient,\s*password: string,\s*\)/,
    "async function accountDeleteWithUnlock(core, password)",
  );
  assert.ok(!source.includes("VaultCoreClient"));
  const errorCode = (failure: unknown) =>
    (failure as { code?: string } | null | undefined)?.code;
  return new Function(
    "errorCode",
    `${source}\nreturn accountDeleteWithUnlock;`,
  )(errorCode) as (core: RecoveryCore, password: string) => Promise<unknown>;
}

test("offline is only a signal; server deletion never downgrades to local", () => {
  assert.equal(readOnline(null), true);
  assert.equal(readOnline({}), true);
  assert.equal(readOnline({ onLine: true }), true);
  assert.equal(readOnline({ onLine: false }), false);
  assert.ok(!deletion.includes("effectiveDeleteServer"));
  assert.ok(!deletion.includes("offline && wantServer"));
  assert.match(deletion, /core\.accountDelete\(\{ password, deleteServer: true \}\)/);
  assert.match(deletion, /core\.accountDelete\(\{ password, deleteServer: false \}\)/);
});

test("deletion failures map without leaking which check ran", () => {
  const t = STRINGS.en;
  assert.equal(deletionErrorText({ code: "AUTH_FAILED" }, t), t.account.wrongPassword);
  assert.equal(deletionErrorText({ code: "NETWORK" }, t), t.account.errorNetwork);
  assert.equal(
    deletionErrorText({ code: "INVALID_INPUT" }, t),
    t.account.errorInvalid,
  );
  assert.equal(deletionErrorText({ code: "FORBIDDEN" }, t), t.account.errorGeneric);
  assert.equal(deletionErrorText({ code: "INTERNAL" }, t), t.account.errorGeneric);
});

test("poll cadence is immediate then 1s, 2s, 4s and 8s capped", () => {
  assert.deepEqual([...ACCOUNT_DELETE_POLL_DELAYS_MS], [1000, 2000, 4000, 8000]);
  assert.equal(nextAccountDeletePollDelay(0), 0);
  assert.equal(nextAccountDeletePollDelay(1), 1000);
  assert.equal(nextAccountDeletePollDelay(2), 2000);
  assert.equal(nextAccountDeletePollDelay(3), 4000);
  assert.equal(nextAccountDeletePollDelay(4), 8000);
  assert.equal(nextAccountDeletePollDelay(5), 8000);
  assert.equal(nextAccountDeletePollDelay(50), 8000);
  assert.equal(accountDeleteRetryDelay({ code: "NETWORK" }, 1), 1000);
  assert.equal(accountDeleteRetryDelay({ code: "RATE_LIMITED" }, 2), 2000);
  assert.equal(
    accountDeleteRetryDelay({ code: "RATE_LIMITED", retryAfterMs: 6500 }, 1),
    6500,
  );
  assert.equal(
    accountDeleteRetryDelay({ code: "RATE_LIMITED", retryAfterMs: 60_000 }, 1),
    10_000,
  );
  assert.equal(ACCOUNT_DELETE_MAX_TRANSIENT_RETRIES, 3);
  assert.equal(isTransientAccountDeleteFailure({ code: "NETWORK" }), true);
  assert.equal(isTransientAccountDeleteFailure({ code: "RATE_LIMITED" }), true);
  assert.equal(isTransientAccountDeleteFailure({ code: "INTERNAL" }), false);
  assert.equal(isTransientAccountDeleteFailure({ code: "AUTH_FAILED" }), false);
});

test("status validation and gate conversion fail closed, never as none", () => {
  for (const phase of [
    "none",
    "pending",
    "running",
    "done",
    "failed",
    "unconfirmed",
  ]) {
    assert.equal(isValidAccountDeleteStatus({ phase }), true, phase);
  }
  for (const value of [
    null,
    undefined,
    "none",
    {},
    { phase: "unknown" },
    { phase: 1 },
  ]) {
    assert.equal(isValidAccountDeleteStatus(value), false);
    const gate = accountDeleteGateFromStatus(value);
    assert.equal(gate.kind, "recovery");
    assert.equal(gate.reason, "status");
    assert.equal(gate.hadStatus, false);
    assert.notEqual(gate.kind, "idle");
  }
  assert.deepEqual(accountDeleteGateFromStatus({ phase: "none" }), { kind: "idle" });
  assert.equal(accountDeleteGateFromStatus({ phase: "pending" }).kind, "active");
  assert.equal(accountDeleteGateFromStatus({ phase: "running" }).kind, "active");
  assert.equal(accountDeleteGateFromStatus({ phase: "done" }).kind, "completed");
  for (const phase of ["failed", "unconfirmed"] as const) {
    const gate = accountDeleteGateFromStatus({ phase });
    assert.equal(gate.kind, "recovery");
    if (gate.kind === "recovery") {
      assert.equal(gate.reason, phase);
      assert.equal(gate.hadStatus, true);
    }
  }
  assert.equal(accountDeleteGateFromFailure({ code: "NETWORK" }).kind, "recovery");
  assert.equal(
    (accountDeleteGateFromFailure({ code: "NETWORK" }) as { reason: string }).reason,
    "offline",
  );
  assert.equal(
    (accountDeleteGateFromFailure({ code: "RATE_LIMITED" }) as { reason: string }).reason,
    "timeout",
  );
  assert.equal(
    (accountDeleteGateFromFailure({ code: "INTERNAL" }) as { reason: string }).reason,
    "internal",
  );
  assert.equal(
    accountDeleteGateFromFailure({ code: "FORBIDDEN" }).kind,
    "recovery",
  );
  assert.equal(isAccountDeleteGateBlocking({ kind: "idle" }), false);
  assert.equal(
    isAccountDeleteGateBlocking({ kind: "active", status: { phase: "pending" } }),
    true,
  );
  assert.equal(isAccountDeleteGateBlocking(accountDeleteGateFromFailure(null)), true);
});

test("status failure classification keeps INTERNAL as generic recovery", () => {
  assert.deepEqual(
    classifyAccountDeleteStatusFailure({ code: "NETWORK" }),
    { kind: "transient", reason: "offline" },
  );
  assert.deepEqual(
    classifyAccountDeleteStatusFailure({ code: "RATE_LIMITED" }),
    { kind: "transient", reason: "timeout" },
  );
  assert.deepEqual(
    classifyAccountDeleteStatusFailure({ code: "INTERNAL" }),
    { kind: "fatal", reason: "internal" },
  );
  assert.deepEqual(
    classifyAccountDeleteStatusFailure({ code: "FORBIDDEN" }),
    { kind: "fatal", reason: "generic" },
  );
  assert.deepEqual(
    classifyAccountDeleteStatusFailure({ code: "AUTH_FAILED" }),
    { kind: "fatal", reason: "generic" },
  );
  assert.equal(accountDeleteFailureReason({ code: "NETWORK" }), "offline");
  assert.equal(accountDeleteFailureReason({ code: "RATE_LIMITED" }), "timeout");
  assert.equal(accountDeleteFailureReason({ code: "INTERNAL" }), "internal");
  const t = STRINGS.en;
  assert.equal(
    accountDeleteStatusErrorText(t, "offline"),
    t.account.deleteErrorOffline,
  );
  assert.equal(
    accountDeleteStatusErrorText(t, "timeout"),
    t.account.deleteErrorTimeout,
  );
  assert.equal(
    accountDeleteStatusErrorText(t, "internal"),
    t.account.deleteErrorBody,
  );
  assert.match(t.account.deleteErrorTitle, /Deletion hasn’t finished/);
  assert.match(t.account.deleteErrorBody, /Try again to check the deletion status/);
});

test("status outcome is shared and preserves receipt-aware none completion", () => {
  assert.deepEqual(accountDeleteStatusOutcome({ phase: "pending" }, true), {
    kind: "active",
    status: { phase: "pending" },
  });
  assert.deepEqual(accountDeleteStatusOutcome({ phase: "running" }, false), {
    kind: "active",
    status: { phase: "running" },
  });
  assert.deepEqual(accountDeleteStatusOutcome({ phase: "done" }, false), {
    kind: "completed",
    status: { phase: "done" },
  });
  assert.deepEqual(accountDeleteStatusOutcome({ phase: "failed" }, true), {
    kind: "failed",
    status: { phase: "failed" },
  });
  assert.deepEqual(accountDeleteStatusOutcome({ phase: "unconfirmed" }, true), {
    kind: "failed",
    status: { phase: "unconfirmed" },
  });
  assert.deepEqual(accountDeleteStatusOutcome({ phase: "none" }, true), {
    kind: "receipt-completed",
  });
  assert.deepEqual(accountDeleteStatusOutcome({ phase: "none" }, false), {
    kind: "none",
  });
});

test("subscription risk and store naming are conservative", () => {
  assert.equal(accountDeletionHasSubscriptionRisk("PLUS", "active", "unknown"), true);
  assert.equal(accountDeletionHasSubscriptionRisk("PROCESSING", "unknown", "unknown"), true);
  assert.equal(accountDeletionHasSubscriptionRisk("CHECKING", "unknown", "unknown"), true);
  assert.equal(accountDeletionHasSubscriptionRisk("CHECK_FAILED", "unknown", "unknown"), true);
  assert.equal(accountDeletionHasSubscriptionRisk("FREE", "active", "unknown"), true);
  assert.equal(accountDeletionHasSubscriptionRisk("FREE", "unknown", "unknown"), true);
  assert.equal(accountDeletionHasSubscriptionRisk("FREE", "expired", "app_store"), true);
  assert.equal(accountDeletionHasSubscriptionRisk("FREE", "expired", "google_play"), true);
  assert.equal(accountDeletionHasSubscriptionRisk("FREE", "expired", "unknown"), false);
  assert.equal(accountDeletionStoreName("app_store", "android"), "App Store");
  assert.equal(accountDeletionStoreName("google_play", "ios"), "Google Play");
  assert.equal(accountDeletionStoreName("unknown", "ios"), "App Store");
  assert.equal(accountDeletionStoreName("unknown", "android"), "Google Play");
  assert.equal(
    accountDeletionStoreName("unknown", "macos"),
    "App Store / Google Play",
  );
});

test("the dev client runs two phases and accepts without erasing local data", async () => {
  const core = await unlockedClient();
  assert.deepEqual(await core.accountDeleteStatus(), { phase: "none" });

  const receipt = await core.accountDelete({
    password: "devpass123",
    deleteServer: true,
  });
  assert.equal(typeof receipt.taskId, "string");
  assert.equal(typeof receipt.acceptedAt, "number");
  assert.equal(receipt.alreadyAccepted, false);
  assert.equal(typeof receipt.nonce, "string");
  // 2xx acceptance records the task; local data is untouched.
  assert.equal((await core.vaultStatus()).state, "unlocked");

  const first = await core.accountDeleteStatus();
  assert.equal(first.phase, "pending");
  assert.equal(first.taskId, receipt.taskId);
  const second = await core.accountDeleteStatus();
  assert.equal(second.phase, "running");
  assert.equal((await core.vaultStatus()).state, "unlocked");

  const third = await core.accountDeleteStatus();
  assert.equal(third.phase, "done");
  assert.equal(typeof third.completedAt, "number");
  assert.equal((await core.vaultStatus()).state, "uninitialized");
  assert.deepEqual(await core.accountDeleteStatus(), { phase: "none" });
});

test("locked vault can still query status and complete phase two", async () => {
  const core = await unlockedClient();
  const receipt = await core.accountDelete({
    password: "devpass123",
    deleteServer: true,
  });
  await core.vaultLock("manual");
  assert.equal((await core.vaultStatus()).state, "locked");
  assert.equal((await core.accountDeleteStatus()).phase, "pending");
  assert.equal((await core.accountDeleteStatus()).phase, "running");
  unknown: {
    const done = await core.accountDeleteStatus();
    assert.equal(done.phase, "done");
    assert.equal(done.taskId, receipt.taskId);
  }
  assert.equal((await core.vaultStatus()).state, "uninitialized");
  assert.deepEqual(await core.accountDeleteStatus(), { phase: "none" });
});

test("phase-two local erase failure keeps Confirmed and retries through status", async () => {
  const win = installWindow();
  const core = await unlockedClient();
  await core.accountDelete({ password: "devpass123", deleteServer: true });
  win.__keelTestAccountDeleteStatusPhase = "done";
  win.__keelTestFailAccountDeleteLocalErase = true;
  await expectCode(core.accountDeleteStatus(), "INTERNAL");
  assert.equal((await core.vaultStatus()).state, "unlocked");

  // Confirmed skips server polling and retries only local erase; still failing
  // keeps the marker.
  await expectCode(core.accountDeleteStatus(), "INTERNAL");
  assert.equal((await core.vaultStatus()).state, "unlocked");

  delete win.__keelTestAccountDeleteStatusPhase;
  delete win.__keelTestFailAccountDeleteLocalErase;
  const done = await core.accountDeleteStatus();
  assert.equal(done.phase, "done");
  assert.equal((await core.vaultStatus()).state, "uninitialized");
  assert.deepEqual(await core.accountDeleteStatus(), { phase: "none" });
});

test("INTERNAL status failures share one generic retryable recovery", async () => {
  const win = installWindow();
  const generic = classifyAccountDeleteStatusFailure({ code: "INTERNAL" });
  assert.deepEqual(generic, { kind: "fatal", reason: "internal" });

  // First done after acceptance: local erase failure returns INTERNAL and
  // keeps the Confirmed marker; the UI has no history-based special case.
  const core = await unlockedClient();
  await core.accountDelete({ password: "devpass123", deleteServer: true });
  win.__keelTestAccountDeleteStatusPhase = "done";
  win.__keelTestFailAccountDeleteLocalErase = true;
  await expectCode(core.accountDeleteStatus(), "INTERNAL");
  assert.equal((await core.vaultStatus()).state, "unlocked");
  assert.deepEqual(
    classifyAccountDeleteStatusFailure({ code: "INTERNAL" }),
    generic,
  );
  assert.equal(
    accountDeleteStatusErrorText(STRINGS.en, "internal"),
    STRINGS.en.account.deleteErrorBody,
  );

  // Cold-start Confirmed retry (no prior pending/running) gets the same
  // generic recovery; retrying rechecks status and completes once erase works.
  await expectCode(core.accountDeleteStatus(), "INTERNAL");
  assert.equal((await core.vaultStatus()).state, "unlocked");
  const coldStart = accountDeleteGateFromFailure({ code: "INTERNAL" });
  assert.equal(coldStart.kind, "recovery");
  if (coldStart.kind === "recovery") {
    assert.equal(coldStart.reason, "internal");
    assert.equal(coldStart.hadStatus, false);
  }
  delete win.__keelTestFailAccountDeleteLocalErase;
  delete win.__keelTestAccountDeleteStatusPhase;
  assert.equal((await core.accountDeleteStatus()).phase, "done");
  assert.equal((await core.vaultStatus()).state, "uninitialized");
  assert.deepEqual(await core.accountDeleteStatus(), { phase: "none" });

  // Seen pending/running, then 500/TLS (both INTERNAL) or Suspicious: same
  // generic recovery, and retry goes through normal accountDeleteStatus.
  for (const inject of [
    () => {
      win.__keelTestFailAccountDeleteStatus = "INTERNAL";
    },
    () => {
      win.__keelTestSuspiciousAccountDelete = true;
    },
  ]) {
    const later = await unlockedClient();
    await later.accountDelete({ password: "devpass123", deleteServer: true });
    assert.equal((await later.accountDeleteStatus()).phase, "pending");
    assert.equal((await later.accountDeleteStatus()).phase, "running");
    inject();
    await expectCode(later.accountDeleteStatus(), "INTERNAL");
    assert.deepEqual(
      classifyAccountDeleteStatusFailure({ code: "INTERNAL" }),
      generic,
    );
    assert.equal(
      accountDeleteStatusErrorText(STRINGS.en, "internal"),
      STRINGS.en.account.deleteErrorBody,
    );
    assert.equal((await later.vaultStatus()).state, "unlocked");
    delete win.__keelTestFailAccountDeleteStatus;
    delete win.__keelTestSuspiciousAccountDelete;
    const retried = await later.accountDeleteStatus();
    assert.equal(retried.phase, "done");
    assert.equal((await later.vaultStatus()).state, "uninitialized");
  }
});

test("Confirmed receipt survives status failure and completes on retried none", async () => {
  const win = installWindow();
  for (const failureCode of ["NETWORK", "INTERNAL"] as const) {
    const core = await unlockedClient();
    await core.accountDelete({ password: "devpass123", deleteServer: true });
    win.__keelTestAccountDeleteStatusPhase = "done";
    win.__keelTestFailAccountDeleteLocalErase = true;
    await expectCode(core.accountDeleteStatus(), "INTERNAL");
    delete win.__keelTestAccountDeleteStatusPhase;
    delete win.__keelTestFailAccountDeleteLocalErase;

    const receipt = await core.accountDelete({
      password: "devpass123",
      deleteServer: true,
    });
    assert.equal(receipt.alreadyAccepted, true);
    assert.equal((await core.vaultStatus()).state, "uninitialized");

    win.__keelTestFailAccountDeleteStatus = failureCode;
    await expectCode(core.accountDeleteStatus(), failureCode);
    delete win.__keelTestFailAccountDeleteStatus;

    const status = await core.accountDeleteStatus();
    assert.deepEqual(status, { phase: "none" });
    assert.deepEqual(
      accountDeleteStatusOutcome(
        status,
        receipt.alreadyAccepted === true,
      ),
      { kind: "receipt-completed" },
    );
    assert.deepEqual(
      accountDeleteStatusOutcome(status, false),
      { kind: "none" },
    );
  }
});

test("deleteServer=true offline/fault persists Intent and never downgrades", async () => {
  const win = installWindow();
  const core = await unlockedClient();
  win.__keelTestOffline = true;
  await expectCode(
    core.accountDelete({ password: "devpass123", deleteServer: true }),
    "NETWORK",
  );
  assert.equal((await core.vaultStatus()).state, "unlocked");
  assert.equal((await core.accountDeleteStatus()).phase, "unconfirmed");

  delete win.__keelTestOffline;
  const accepted = await core.accountDelete({
    password: "devpass123",
    deleteServer: true,
  });
  const acceptedNonce = accepted.nonce;
  assert.equal(typeof acceptedNonce, "string");
  assert.ok(acceptedNonce && acceptedNonce.length > 0);

  // A failed/unconfirmed Accepted retry reuses the same nonce.
  win.__keelTestAccountDeleteStatusPhase = "failed";
  assert.equal((await core.accountDeleteStatus()).phase, "failed");
  const retried = await core.accountDelete({
    password: "devpass123",
    deleteServer: true,
  });
  assert.equal(retried.nonce, accepted.nonce);
  delete win.__keelTestAccountDeleteStatusPhase;

  // Fault injection also keeps Intent / no local erase.
  const fault = await unlockedClient();
  win.__keelTestFailAccountDelete = true;
  await expectCode(
    fault.accountDelete({ password: "devpass123", deleteServer: true }),
    "NETWORK",
  );
  assert.equal((await fault.vaultStatus()).state, "unlocked");
  assert.equal((await fault.accountDeleteStatus()).phase, "unconfirmed");
});

test("deleteServer=false matrix follows marker states", async () => {
  const win = installWindow();

  // Accepted rejects local-only and preserves the marker.
  const accepted = await unlockedClient();
  await accepted.accountDelete({ password: "devpass123", deleteServer: true });
  await expectCode(
    accepted.accountDelete({ password: "devpass123", deleteServer: false }),
    "INVALID_INPUT",
  );
  assert.equal((await accepted.vaultStatus()).state, "unlocked");
  assert.equal((await accepted.accountDeleteStatus()).phase, "pending");

  // Intent allows explicit local-only erase and clears the marker.
  const intent = await unlockedClient();
  win.__keelTestOffline = true;
  await expectCode(
    intent.accountDelete({ password: "devpass123", deleteServer: true }),
    "NETWORK",
  );
  delete win.__keelTestOffline;
  assert.equal((await intent.accountDeleteStatus()).phase, "unconfirmed");
  assert.deepEqual(
    await intent.accountDelete({ password: "devpass123", deleteServer: false }),
    {},
  );
  assert.equal((await intent.vaultStatus()).state, "uninitialized");
  assert.deepEqual(await intent.accountDeleteStatus(), { phase: "none" });

  // Confirmed allows phase-two local erase clearing both markers.
  const confirmed = await unlockedClient();
  await confirmed.accountDelete({ password: "devpass123", deleteServer: true });
  win.__keelTestAccountDeleteStatusPhase = "done";
  win.__keelTestFailAccountDeleteLocalErase = true;
  await expectCode(confirmed.accountDeleteStatus(), "INTERNAL");
  delete win.__keelTestAccountDeleteStatusPhase;
  delete win.__keelTestFailAccountDeleteLocalErase;
  assert.deepEqual(
    await confirmed.accountDelete({ password: "devpass123", deleteServer: false }),
    {},
  );
  assert.equal((await confirmed.vaultStatus()).state, "uninitialized");
  assert.deepEqual(await confirmed.accountDeleteStatus(), { phase: "none" });

  // No marker: local-only erase clears local data and keeps status none.
  const fresh = await unlockedClient();
  assert.deepEqual(
    await fresh.accountDelete({ password: "devpass123", deleteServer: false }),
    {},
  );
  assert.equal((await fresh.vaultStatus()).state, "uninitialized");
  assert.deepEqual(await fresh.accountDeleteStatus(), { phase: "none" });
});

test("Confirmed allows deleteServer=true to retry local erase and return its receipt", async () => {
  const win = installWindow();
  const core = await unlockedClient();
  const accepted = await core.accountDelete({
    password: "devpass123",
    deleteServer: true,
  });
  win.__keelTestAccountDeleteStatusPhase = "done";
  win.__keelTestFailAccountDeleteLocalErase = true;
  await expectCode(core.accountDeleteStatus(), "INTERNAL");
  delete win.__keelTestAccountDeleteStatusPhase;
  delete win.__keelTestFailAccountDeleteLocalErase;
  const receipt = await core.accountDelete({
    password: "devpass123",
    deleteServer: true,
  });
  assert.equal(receipt.alreadyAccepted, true);
  assert.equal(receipt.taskId, accepted.taskId);
  assert.equal((await core.vaultStatus()).state, "uninitialized");
  assert.deepEqual(await core.accountDeleteStatus(), { phase: "none" });
});

test("Legacy markers stay unconfirmed and never auto-erase or delete", async () => {
  const win = installWindow();
  win.__keelTestLegacyAccountDelete = "accepted";
  const core = await unlockedClient();
  const legacy = await core.accountDeleteStatus();
  assert.equal(legacy.phase, "unconfirmed");
  assert.equal(legacy.taskId, "dev-legacy-task");
  assert.equal(typeof legacy.acceptedAt, "number");
  assert.equal((await core.vaultStatus()).state, "unlocked");
  // deleteServer=false rejects LegacyAccepted and preserves it.
  await expectCode(
    core.accountDelete({ password: "devpass123", deleteServer: false }),
    "INVALID_INPUT",
  );
  assert.equal((await core.accountDeleteStatus()).phase, "unconfirmed");
  // Retry with deleteServer=true starts a new flow with a new nonce.
  const retried = await core.accountDelete({
    password: "devpass123",
    deleteServer: true,
  });
  assert.equal(typeof retried.nonce, "string");
  assert.equal((await core.accountDeleteStatus()).phase, "pending");

  // LegacyIntent reports unconfirmed with no optional fields; local-only erase
  // is an explicit remediation and clears both markers.
  win.__keelTestLegacyAccountDelete = "intent";
  const intentCore = await unlockedClient();
  const legacyIntent = await intentCore.accountDeleteStatus();
  assert.deepEqual(legacyIntent, { phase: "unconfirmed" });
  assert.equal((await intentCore.vaultStatus()).state, "unlocked");
  assert.deepEqual(
    await intentCore.accountDelete({ password: "devpass123", deleteServer: false }),
    {},
  );
  assert.equal((await intentCore.vaultStatus()).state, "uninitialized");
  assert.deepEqual(await intentCore.accountDeleteStatus(), { phase: "none" });
});

test("Suspicious markers fail closed on status and both delete scopes", async () => {
  const win = installWindow();
  win.__keelTestSuspiciousAccountDelete = true;
  const core = await unlockedClient();
  await expectCode(core.accountDeleteStatus(), "INTERNAL");
  await expectCode(
    core.accountDelete({ password: "devpass123", deleteServer: false }),
    "INTERNAL",
  );
  await expectCode(
    core.accountDelete({ password: "devpass123", deleteServer: true }),
    "INTERNAL",
  );
  assert.equal((await core.vaultStatus()).state, "unlocked");
  // Still suspicious until repaired.
  await expectCode(core.accountDeleteStatus(), "INTERNAL");
});

test("duress and wrong passwords are rejected without network, erase or marker changes", async () => {
  const core = await unlockedClient();
  await core.vaultEnableDuress({
    password: "devpass123",
    duressPassword: "duresspass123",
  });
  assert.equal((await core.vaultStatus()).duressEnabled, true);
  for (const password of ["duresspass123", "wrongpass123"]) {
    await expectCode(
      core.accountDelete({ password, deleteServer: true }),
      "AUTH_FAILED",
    );
    await expectCode(
      core.accountDelete({ password, deleteServer: false }),
      "AUTH_FAILED",
    );
    assert.equal((await core.vaultStatus()).state, "unlocked");
    assert.deepEqual(await core.accountDeleteStatus(), { phase: "none" });
  }
  // A duress attempt after acceptance leaves the deletion marker intact.
  await core.accountDelete({ password: "devpass123", deleteServer: true });
  await expectCode(
    core.accountDelete({ password: "duresspass123", deleteServer: false }),
    "AUTH_FAILED",
  );
  assert.notEqual((await core.accountDeleteStatus()).phase, "none");
});

test("accountDeleteUnlock requires a valid or legacy marker and fails closed on suspicious or absent vault", async () => {
  const uninitialized = createDevCoreClient();
  await expectCode(
    uninitialized.accountDeleteUnlock("devpass123"),
    "FORBIDDEN",
  );

  const noMarker = await unlockedClient();
  await expectCode(noMarker.accountDeleteUnlock("devpass123"), "FORBIDDEN");
  assert.equal((await noMarker.vaultStatus()).state, "unlocked");

  const suspicious = await unlockedClient();
  await suspicious.accountDelete({
    password: "devpass123",
    deleteServer: true,
  });
  await suspicious.vaultLock("manual");
  const suspiciousWin = installWindow({
    __keelTestSuspiciousAccountDelete: true,
  });
  await expectCode(suspicious.accountDeleteUnlock("devpass123"), "INTERNAL");
  assert.equal((await suspicious.vaultStatus()).state, "locked");
  delete suspiciousWin.__keelTestSuspiciousAccountDelete;
  assert.notEqual((await suspicious.accountDeleteStatus()).phase, "none");

  installWindow({ __keelTestLegacyAccountDelete: "accepted" });
  const absent = createDevCoreClient();
  await expectCode(absent.accountDeleteUnlock("devpass123"), "VAULT_UNINITIALIZED");

  const legacy = await unlockedClient();
  await legacy.vaultLock("manual");
  assert.equal(
    (await legacy.accountDeleteUnlock("devpass123")).state,
    "unlocked",
  );
});

test("accountDeleteUnlock gate rejects duress/wrong while locked and resumes valid deletion", async () => {
  installWindow({ __keelTestAccountDeleteStatusPhase: "pending" });
  const core = await unlockedClient();
  await core.vaultEnableDuress({
    password: "devpass123",
    duressPassword: "duresspass123",
  });
  const receipt = await core.accountDelete({
    password: "devpass123",
    deleteServer: true,
  });
  await core.vaultLock("manual");
  await expectCode(
    core.accountDelete({ password: "devpass123", deleteServer: true }),
    "VAULT_LOCKED",
  );
  assert.notEqual((await core.accountDeleteStatus()).phase, "none");

  // Locked with a valid marker: duress/wrong reject without unlocking,
  // erasing the vault or clearing the marker.
  for (const password of ["duresspass123", "wrongpass123"]) {
    await expectCode(core.accountDeleteUnlock(password), "AUTH_FAILED");
    assert.equal((await core.vaultStatus()).state, "locked");
    assert.notEqual((await core.accountDeleteStatus()).phase, "none");
  }
  assert.equal((await core.vaultStatus()).state, "locked");

  const unlocked = await core.accountDeleteUnlock("devpass123");
  assert.equal(unlocked.state, "unlocked");
  assert.equal(unlocked.duressEnabled, true);
  const retried = await core.accountDelete({
    password: "devpass123",
    deleteServer: true,
  });
  assert.equal(retried.alreadyAccepted, true);
  assert.equal(retried.nonce, receipt.nonce);
});

test("accountDeleteUnlock rejects duress while already unlocked without wiping", async () => {
  const core = await unlockedClient();
  await core.vaultEnableDuress({
    password: "devpass123",
    duressPassword: "duresspass123",
  });
  await core.accountDelete({ password: "devpass123", deleteServer: true });
  assert.equal((await core.vaultStatus()).state, "unlocked");

  for (const password of ["duresspass123", "wrongpass123"]) {
    await expectCode(core.accountDeleteUnlock(password), "AUTH_FAILED");
    assert.equal((await core.vaultStatus()).state, "unlocked");
    assert.notEqual((await core.accountDeleteStatus()).phase, "none");
  }
  const stillUnlocked = await core.accountDeleteUnlock("devpass123");
  assert.equal(stillUnlocked.state, "unlocked");
  assert.equal(stillUnlocked.duressEnabled, true);
});

test("accountDeleteWithUnlock rejects duress/wrong without opening network and resumes normal recovery", async () => {
  installWindow({ __keelTestAccountDeleteStatusPhase: "pending" });
  const accountDeleteWithUnlock = productionAccountDeleteWithUnlock();
  const core = await unlockedClient();
  await core.vaultEnableDuress({
    password: "devpass123",
    duressPassword: "duresspass123",
  });
  const receipt = await core.accountDelete({
    password: "devpass123",
    deleteServer: true,
  });
  await core.vaultLock("manual");
  const calls: string[] = [];
  const wrapped: RecoveryCore = {
    accountDelete: async (request) => {
      calls.push(`accountDelete:${request.deleteServer}`);
      return core.accountDelete(request);
    },
    accountDeleteUnlock: async (password) => {
      calls.push(`accountDeleteUnlock:${password}`);
      return core.accountDeleteUnlock(password);
    },
    networkEnable: async () => {
      calls.push("networkEnable");
      return core.networkEnable?.();
    },
  };

  for (const password of ["duresspass123", "wrongpass123"]) {
    calls.length = 0;
    await expectCode(accountDeleteWithUnlock(wrapped, password), "AUTH_FAILED");
    assert.deepEqual(calls, [
      "accountDelete:true",
      `accountDeleteUnlock:${password}`,
    ]);
    assert.equal((await core.vaultStatus()).state, "locked");
    assert.notEqual((await core.accountDeleteStatus()).phase, "none");
  }

  // No 4409 gate: normal password unlocks, opens the network gate, then
  // retries deletion against the same accepted marker.
  calls.length = 0;
  const retried = (await accountDeleteWithUnlock(wrapped, "devpass123")) as {
    alreadyAccepted?: boolean;
    nonce?: string;
  };
  assert.deepEqual(calls, [
    "accountDelete:true",
    "accountDeleteUnlock:devpass123",
    "networkEnable",
    "accountDelete:true",
  ]);
  assert.equal(retried.alreadyAccepted, true);
  assert.equal(retried.nonce, receipt.nonce);
  assert.equal((await core.vaultStatus()).state, "unlocked");
});

test("accountDeleteWithUnlock tolerates no-op and missing networkEnable under 4409", async () => {
  const accountDeleteWithUnlock = productionAccountDeleteWithUnlock();
  for (const withNoop of [true, false]) {
    const calls: string[] = [];
    let unlocked = false;
    const core: RecoveryCore = {
      async accountDelete(request) {
        calls.push(`accountDelete:${request.deleteServer}`);
        if (!unlocked) {
          throw { code: "VAULT_LOCKED" };
        }
        return {
          taskId: "task-1",
          acceptedAt: 1,
          alreadyAccepted: false,
          nonce: "nonce-1",
        };
      },
      async accountDeleteUnlock(password) {
        calls.push(`accountDeleteUnlock:${password}`);
        unlocked = true;
        return { state: "unlocked" };
      },
      ...(withNoop
        ? {
            async networkEnable() {
              calls.push("networkEnable");
              // 4409 shell no-op reports enabled:false; the helper ignores it.
              return { enabled: false };
            },
          }
        : {}),
    };
    const result = await accountDeleteWithUnlock(core, "devpass123");
    assert.deepEqual(result, {
      taskId: "task-1",
      acceptedAt: 1,
      alreadyAccepted: false,
      nonce: "nonce-1",
    });
    assert.deepEqual(
      calls,
      withNoop
        ? [
            "accountDelete:true",
            "accountDeleteUnlock:devpass123",
            "networkEnable",
            "accountDelete:true",
          ]
        : [
            "accountDelete:true",
            "accountDeleteUnlock:devpass123",
            "accountDelete:true",
          ],
    );
  }
});

test("status errors never erase local data and can be injected", async () => {
  const win = installWindow();
  const core = await unlockedClient();
  await core.accountDelete({ password: "devpass123", deleteServer: true });
  win.__keelTestFailAccountDeleteStatus = {
    code: "RATE_LIMITED",
    retryAfterMs: 2000,
  };
  await assert.rejects(
    core.accountDeleteStatus(),
    (failure) => {
      const code = (failure as { code?: string }).code;
      const retryAfterMs = (failure as { retryAfterMs?: number }).retryAfterMs;
      assert.equal(code, "RATE_LIMITED");
      assert.equal(retryAfterMs, 2000);
      return true;
    },
  );
  assert.equal((await core.vaultStatus()).state, "unlocked");
  delete win.__keelTestFailAccountDeleteStatus;
  assert.equal((await core.accountDeleteStatus()).phase, "pending");

  const locked = createDevCoreClient();
  await expectCode(
    locked.accountDelete({ password: "devpass123", deleteServer: false }),
    "VAULT_LOCKED",
  );
});

test("the client type requires accountDeleteStatus and shells fail closed when missing", () => {
  assert.match(types, /AccountDeleteStatusResponse/);
  assert.match(
    types,
    /accountDeleteStatus\(\): Promise<AccountDeleteStatusResponse>;/,
  );
  assert.doesNotMatch(types, /accountDeleteStatus\?:/);
  assert.match(dev, /async accountDeleteStatus\(\): Promise<AccountDeleteStatusResponse>/);
  // KeelApp reads it during bootstrap and never turns a missing method or
  // rejection into `none`.
  assert.match(app, /typeof client\.accountDeleteStatus !== "function"/);
  assert.match(app, /return accountDeleteGateFromFailure\(\{ code: "INTERNAL" \}\);/);
  assert.match(app, /const deletionGate = await readAccountDeleteGate\(core\);/);
  assert.match(app, /\.then\(\(\{ response, session, deletionGate \}\) => \{/);
  assert.match(app, /if \(deletionGate\.kind === "completed"\)/);
  assert.match(app, /resetAfterErase\(\);/);
});

test("the client type requires accountDeleteUnlock without optional fallback", () => {
  assert.match(
    types,
    /accountDeleteUnlock\(password: string\): Promise<VaultStatus>;/,
  );
  assert.doesNotMatch(types, /accountDeleteUnlock\?:/);
  assert.match(
    dev,
    /async accountDeleteUnlock\(password: string\): Promise<VaultStatus>/,
  );
});

test("the deletion page implements two-phase polling, progress, errors and retry", () => {
  assert.match(deletion, /useAccountDeleteStatusPoll/);
  assert.match(deletion, /core\.accountDeleteStatus\(\)/);
  assert.match(deletion, /nextAccountDeletePollDelay/);
  assert.match(deletion, /accountDeleteRetryDelay/);
  assert.match(deletion, /ACCOUNT_DELETE_MAX_TRANSIENT_RETRIES/);
  assert.match(deletion, /classifyAccountDeleteStatusFailure/);
  assert.match(deletion, /isValidAccountDeleteStatus/);
  assert.match(deletion, /function handleStatus\(status: AccountDeleteStatusResponse\)/);
  assert.match(
    deletion,
    /const outcome = accountDeleteStatusOutcome\(\s*status,\s*receiptAlreadyAcceptedRef\.current,\s*\);/,
  );
  assert.match(
    deletion,
    /outcome\.kind === "completed" \|\|\s*outcome\.kind === "receipt-completed"[\s\S]*?clearVoicePlayed\(\);[\s\S]*?setPhase\("done"\);[\s\S]*?onDone\(\);/,
  );
  assert.match(deletion, /outcome\.kind === "failed"/);
  assert.match(deletion, /retryMode: "submit"/);
  assert.match(deletion, /retryMode: "status"/);
  // Never treat an active session's `none` as completion or a local clear,
  // except after a Confirmed-marker alreadyAccepted receipt cleared markers.
  assert.match(deletion, /receiptAlreadyAcceptedRef\.current = receipt\.alreadyAccepted === true;/);
  assert.match(deletion, /never becomes `none`/);
  assert.match(deletion, /setDeleteError\(\{ reason: "generic", retryMode: "status" \}\);/);
  // Form/retry uses the real scope; no offline force-local fallback.
  assert.match(deletion, /const server = submittedServer;/);
  assert.match(deletion, /await core\.accountDelete\(\{ password, deleteServer: true \}\)/);
  assert.match(deletion, /await core\.accountDelete\(\{ password, deleteServer: false \}\)/);
  assert.ok(!deletion.includes("progressPassword"));
  assert.ok(!deletion.includes("progressChecking"));
  assert.ok(!deletion.includes("progressSubmitting"));
  assert.ok(!deletion.includes("doneServer"));
  // Progress/error contract.
  assert.match(deletion, /role="status"/);
  assert.match(deletion, /aria-live="polite"/);
  assert.match(deletion, /aria-atomic="true"/);
  assert.match(deletion, /role="alert"/);
  assert.match(deletion, /t\.account\.progressServerTitle/);
  assert.match(deletion, /t\.account\.progressServerBody/);
  assert.match(deletion, /t\.account\.progressLocalTitle/);
  assert.match(deletion, /t\.account\.progressLocalOnlyTitle/);
  assert.match(deletion, /t\.account\.progressLocalOnlyBody/);
  assert.match(
    deletion,
    /localOnly\s*\?\s*t\.account\.progressLocalOnlyTitle\s*:\s*t\.account\.progressServerTitle/,
  );
  assert.match(
    deletion,
    /localOnly\s*\?\s*t\.account\.progressLocalOnlyBody\s*:\s*t\.account\.progressServerBody/,
  );
  assert.match(deletion, /t\.account\.progressSubscriptionNote/);
  assert.match(deletion, /t\.account\.deleteErrorRetry/);
  assert.match(deletion, /t\.account\.deleteErrorRetrying/);
  assert.match(deletion, /titleRef\.current\?\.focus\(\)/);
  assert.match(deletion, /DeletionSubscriptionReminder/);
  // No local-erase verdict/error branch or stale phase-history ref remains.
  assert.ok(!deletion.includes("progressLocalBody"));
  assert.ok(!deletion.includes("progressServerDoneStep"));
  assert.ok(!deletion.includes("localErase"));
  assert.ok(!deletion.includes("sawServerPhase"));
  assert.ok(!deletion.includes("local-erase"));
  assert.ok(!deletion.includes('kind: "local"'));
  assert.ok(!deletion.includes('kind: "server"'));
  assert.ok(!accountDeletionSource.includes("sawServerPhase"));
  assert.ok(!accountDeletionSource.includes("local-erase"));
  assert.match(
    accountDeletionSource,
    /classifyAccountDeleteStatusFailure\(\s*failure: unknown,?\s*\)/,
  );
  const retryFromErrorStart = deletion.indexOf("async function retryFromError()");
  const retryFromErrorEnd = deletion.indexOf(
    "useAppForeground(platform, () => {",
    retryFromErrorStart,
  );
  assert.ok(retryFromErrorStart > 0 && retryFromErrorEnd > retryFromErrorStart);
  const retryFromErrorSource = deletion.slice(
    retryFromErrorStart,
    retryFromErrorEnd,
  );
  assert.match(
    retryFromErrorSource,
    /if \(deleteError\.retryMode === "status"\) \{\s*setDeleteError\(null\);\s*setPhase\("progress"\);\s*setPollReady\(true\);/,
  );
  assert.match(
    retryFromErrorSource,
    /const status = await core\.accountDeleteStatus\(\);/,
  );
  assert.match(retryFromErrorSource, /const outcome = accountDeleteStatusOutcome\(status, false\);/);
  assert.match(
    retryFromErrorSource,
    /if \(outcome\.kind === "failed"\) \{\s*await retrySubmit\(\);/,
  );
  assert.ok(!retryFromErrorSource.includes("core.accountDelete("));
  assert.ok(!retryFromErrorSource.includes("receiptAlreadyAcceptedRef"));
  const pageSubmitSource = deletion.slice(
    deletion.indexOf("async function submit()"),
    deletion.indexOf("async function retrySubmit()"),
  );
  const pageRetrySubmitSource = deletion.slice(
    deletion.indexOf("async function retrySubmit()"),
    retryFromErrorStart,
  );
  assert.ok(
    pageSubmitSource.includes("receiptAlreadyAcceptedRef.current = false;"),
  );
  assert.ok(
    pageRetrySubmitSource.includes("receiptAlreadyAcceptedRef.current = false;"),
  );
  assert.ok(
    (deletion.match(
      /if \(outcome\.kind === "active"\) \{\s*receiptAlreadyAcceptedRef\.current = false;/g,
    ) ?? []).length >= 2,
  );
  assert.ok(
    (deletion.match(
      /if \(outcome\.kind === "failed"\) \{\s*receiptAlreadyAcceptedRef\.current = false;/g,
    ) ?? []).length >= 2,
  );
  // Back closes dialogs first, then blocks progress/error/done.
  assert.match(deletion, /phase === "progress" \|\| phase === "error" \|\| phase === "done"/);
  assert.match(deletion, /if \(confirming\) \{\s*closeConfirm\(\);\s*return true;/);
  assert.match(deletion, /if \(cancelPromptOpen\) \{\s*closeCancelPrompt\(\);\s*return true;/);
  assert.match(deletion, /useAppForeground/);
  assert.match(deletion, /refreshPoll\(\)/);
  // App background/resume re-aligns status without returning to form.
  assert.match(deletion, /\.accountDeleteStatus\(\)[\s\S]*?\.then\(\(status\) =>/);
});

test("deletion page keeps copy minimal and shows the subscription prompt only on review next", () => {
  assert.match(deletion, /t\.account\.consequenceSubscription/);
  // The persistent subscription card and manage entry are gone from the form.
  assert.ok(!deletion.includes("accountDeletionHasSubscriptionRisk"));
  assert.ok(!deletion.includes("subManage"));
  assert.ok(!deletion.includes("subWarningBody"));
  assert.ok(!deletion.includes("subAfterDelete"));
  assert.ok(!deletion.includes("account-manage"));
  const wizardStart = deletion.indexOf('<div className="account-wizard">');
  const promptStart = deletion.indexOf("{cancelPromptOpen ? (");
  assert.ok(wizardStart > 0 && promptStart > wizardStart);
  const wizardBlock = deletion.slice(wizardStart, promptStart);
  assert.ok(!wizardBlock.includes("account-sub-card"));
  assert.ok(!wizardBlock.includes("account-manage"));
  assert.ok(!wizardBlock.includes("cancelPromptOpen"));
  // Two large selectable radio cards with visible selected state.
  assert.match(
    wizardBlock,
    /className=\{`account-radio\$\{!wantServer \? " selected" : ""\}`\}/,
  );
  assert.match(
    wizardBlock,
    /className=\{`account-radio\$\{wantServer \? " selected" : ""\}`\}/,
  );
  assert.match(wizardBlock, /type="radio"/);
  assert.match(wizardBlock, /t\.account\.choiceLocalNote/);
  assert.match(wizardBlock, /t\.account\.choiceServerNote/);
  // Scope changes clear the acknowledgment only when the scope really changes;
  // the handler never opens the subscription prompt.
  assert.match(
    deletion,
    /function handleScopeChange\(server: boolean\) \{\s*if \(server === wantServer\) \{\s*return;\s*\}\s*setWantServer\(server\);\s*setUnderstood\(false\);\s*\}/,
  );
  const scopeChangeStart = deletion.indexOf("function handleScopeChange");
  const scopeChangeEnd = deletion.indexOf(
    "function handleScopeNext",
    scopeChangeStart,
  );
  assert.ok(scopeChangeStart > 0 && scopeChangeEnd > scopeChangeStart);
  const scopeChangeBlock = deletion.slice(scopeChangeStart, scopeChangeEnd);
  assert.ok(!scopeChangeBlock.includes("setCancelPromptOpen"));
  // Page 3 review next: local goes straight to final confirmation; server opens
  // the subscription prompt first.
  assert.match(
    deletion,
    /function handleReviewNext\(\) \{\s*if \(!password\.trim\(\) \|\| !understood \|\| phase !== "form"\) \{\s*return;\s*\}\s*if \(wantServer\) \{\s*setCancelPromptError\(""\);\s*setCancelPromptOpen\(true\);\s*return;\s*\}\s*openConfirm\(\);\s*\}/,
  );
  const reviewStart = deletion.indexOf("{wizardStep === 3 ? (");
  const reviewEnd = deletion.indexOf("{wizardStep === 4 ? (", reviewStart);
  assert.ok(reviewStart > 0 && reviewEnd > reviewStart);
  const reviewBlock = deletion.slice(reviewStart, reviewEnd);
  assert.match(reviewBlock, /onClick=\{handleReviewNext\}/);
  // Enter on page 2 only advances to review; it never requires the checkbox
  // and never opens the prompt or deletes.
  assert.match(
    deletion,
    /if \(\s*event\.key === "Enter" &&\s*password\.trim\(\) &&\s*phase === "form" &&\s*formStep === "password"\s*\) \{\s*handlePasswordNext\(\);\s*\}/,
  );
  assert.ok(!deletion.includes("handleDeleteClick"));
  const enterStart = deletion.indexOf('event.key === "Enter"');
  const enterEnd = deletion.indexOf("}}", enterStart);
  assert.ok(enterStart > 0 && enterEnd > enterStart);
  const enterBlock = deletion.slice(enterStart, enterEnd);
  assert.ok(!enterBlock.includes("handleReviewNext"));
  assert.ok(!enterBlock.includes("understood"));
  // Manage-subscription path is unchanged: success closes the prompt and stays
  // on page 3; failure stays in the prompt; Not now continues to page 4.
  assert.match(
    deletion,
    /await openMembershipManagement\(\{ purchases: platform\.purchases \}\);\s*setCancelPromptOpening\(false\);\s*closeCancelPrompt\(\);/,
  );
  assert.match(deletion, /setCancelPromptError\("openFailed"\)/);
  // No cancel/purchase/restore API from the deletion flow.
  for (const forbidden of [
    "purchaseMembershipPlan",
    "restoreMembershipPurchases",
    "drainPendingStoreTransactions",
    "cancelSubscription",
    ".manageSubscriptions(",
    ".purchase(",
    ".restore(",
  ]) {
    assert.ok(!deletion.includes(forbidden), `deletion must not call ${forbidden}`);
  }
  // "Not now" closes the simple prompt and continues into the existing
  // confirmation gate instead of deleting immediately.
  assert.match(
    deletion,
    /function continueAfterCancelPrompt\(\) \{\s*setCancelPromptOpen\(false\);\s*setCancelPromptOpening\(false\);\s*setCancelPromptError\(""\);\s*openConfirm\(\);\s*\}/,
  );
  assert.match(deletion, /t\.account\.cancelSubPromptTitle/);
  assert.match(deletion, /t\.account\.cancelSubPromptBody/);
  assert.match(deletion, /t\.account\.cancelSubPromptNow/);
  assert.match(deletion, /t\.account\.cancelSubPromptLater/);
  assert.match(deletion, /t\.account\.cancelSubPromptOpening/);
  assert.match(deletion, /t\.account\.cancelSubPromptOpenFailed/);
  assert.match(deletion, /t\.account\.cancelSubPromptRetry/);
  assert.match(deletion, /t\.account\.cancelSubPromptUnavailable/);
  assert.match(deletion, /t\.account\.cancelSubPromptOffline/);
  assert.ok(!deletion.includes("cancelSubPromptIos"));
  assert.ok(!deletion.includes("cancelSubPromptAndroid"));
  assert.ok(!deletion.includes("cancelSubPromptStillAvailable"));
  assert.match(
    deletion,
    /useDialogFocus\(cancelPromptOpen, promptDialogRef, \(\) => closeCancelPrompt\(\)\)/,
  );
  assert.match(deletion, /event\.target === event\.currentTarget\) \{\s*closeCancelPrompt\(\);/);
  assert.match(deletion, /disabled=\{\s*cancelPromptOpening \|\| !online \|\| !platform\.purchases\s*\}/);
  assert.match(
    deletion,
    /onClick=\{continueAfterCancelPrompt\}[\s\S]*?t\.account\.cancelSubPromptLater/,
  );
  // The old confirm sheet and its focus trap are gone; the subscription prompt
  // is the only dialog left.
  assert.ok(!deletion.includes("useDialogFocus(confirming"));
  assert.ok(!deletion.includes("dialogRef"));
  assert.ok(!deletion.includes("account-confirm-danger"));
  assert.ok(!deletion.includes("account-confirm-cancel"));
  assert.equal((deletion.match(/role="dialog"/g) ?? []).length, 1);
  assert.match(deletion, /aria-modal="true"/);
  assert.match(deletion, /aria-labelledby="keel-account-delete-cancel-sub-title"/);
  assert.match(deletion, /t\.account\.understandServer/);
  assert.match(deletion, /t\.account\.understandLocal/);
  assert.match(deletion, /t\.account\.offlineServerChoiceNote/);
});

test("deletion wizard uses four pages, gated steps, snapshot final page and explicit focus management", () => {
  // Pure view state; wizardStep is derived from formStep + confirming (page 4).
  assert.match(deletion, /type FormStep = "scope" \| "password" \| "review";/);
  assert.match(
    deletion,
    /const \[formStep, setFormStep\] = useState<FormStep>\("scope"\);/,
  );
  assert.match(
    deletion,
    /const wizardStep = confirming\s*\?\s*4\s*:\s*formStep === "scope"\s*\?\s*1\s*:\s*formStep === "password"\s*\?\s*2\s*:\s*3;/,
  );
  // Single in-flow wizard container prevents host .account-page gap stacking.
  assert.match(
    deletion,
    /return \(\s*<>\s*<div className="account-wizard">\s*<div className="account-wizard-progress">/,
  );
  assert.match(deletion, /<\/section>\s*<\/div>\s*\{cancelPromptOpen \? \(/);
  const wizardStart = deletion.indexOf('<div className="account-wizard">');
  const wizardEnd = deletion.indexOf("{cancelPromptOpen ? (");
  assert.ok(wizardStart > 0 && wizardEnd > wizardStart);
  const wizardBlock = deletion.slice(wizardStart, wizardEnd);
  // Progress text + 4 bars; H2 has the progress text as description.
  assert.match(
    deletion,
    /id="keel-account-delete-wizard-progress"\s+className="account-wizard-progress-text"\s*>\s*\{t\.account\.stepProgress\(wizardStep, 4\)\}/,
  );
  assert.match(
    deletion,
    /<ol className="account-wizard-progress-bars" aria-hidden="true">\s*\{\[1, 2, 3, 4\]\.map\(\(step\) => \(/,
  );
  assert.match(
    deletion,
    /<h2\s+id="keel-account-delete-wizard-title"\s+ref=\{titleRef\}\s+tabIndex=\{-1\}\s+className="account-wizard-title"\s+aria-describedby="keel-account-delete-wizard-progress"\s*>\s*\{wizardTitle\}\s*<\/h2>/,
  );
  // Step changes (and first mount) compare the previous step, focus the H2 and
  // scroll the nearest scrollable ancestor; StrictMode safe, no .content assumption.
  assert.match(
    deletion,
    /const previousStepRef = useRef<number \| null>\(null\);/,
  );
  assert.match(
    deletion,
    /if \(phase !== "form"\) \{\s*return;\s*\}\s*if \(previousStepRef\.current === wizardStep\) \{\s*return;\s*\}\s*previousStepRef\.current = wizardStep;/,
  );
  assert.match(
    deletion,
    /let scroller: HTMLElement \| null = titleRef\.current\?\.parentElement \?\? null;/,
  );
  assert.match(
    deletion,
    /if \(overflowY === "auto" \|\| overflowY === "scroll"\) \{\s*break;\s*\}/,
  );
  assert.match(
    deletion,
    /if \(scroller\) \{\s*scroller\.scrollTo\(\{ top: 0 \}\);\s*\} else \{\s*titleRef\.current\?\.scrollIntoView\(\{ block: "start" \}\);\s*\}/,
  );
  assert.match(
    deletion,
    /titleRef\.current\?\.focus\(\{ preventScroll: true \}\);/,
  );
  assert.match(
    deletion,
    /function closeConfirm\(\) \{\s*setConfirming\(false\);\s*\}/,
  );
  // Four page branches.
  assert.match(deletion, /\{wizardStep === 1 \? \(/);
  assert.match(deletion, /\{wizardStep === 2 \? \(/);
  assert.match(deletion, /\{wizardStep === 3 \? \(/);
  assert.match(deletion, /\{wizardStep === 4 \? \(/);
  // Page 1: offline notes, guard in both handler and disabled button; Next/Cancel.
  assert.match(
    wizardBlock,
    /id="keel-account-delete-offline-note"\s+className="account-wizard-note"\s+role="status"\s*>\s*<WizardIcon tone="info" \/>\s*<span>\{t\.account\.offlineNote\}<\/span>/,
  );
  assert.match(
    wizardBlock,
    /id="keel-account-delete-offline-server-note"[\s\S]*?\{t\.account\.offlineServerChoiceNote\}/,
  );
  assert.match(
    deletion,
    /function handleScopeNext\(\) \{\s*if \(!online && wantServer\) \{\s*return;\s*\}\s*setFormStep\("password"\);\s*\}/,
  );
  assert.match(deletion, /const scopeNextDisabled = !online && wantServer;/);
  assert.match(
    wizardBlock,
    /<fieldset className="account-choice">\s*<legend className="sr-only">\{t\.account\.choiceLegend\}<\/legend>/,
  );
  assert.match(
    wizardBlock,
    /disabled=\{scopeNextDisabled\}\s+aria-describedby=\{\s*scopeNextDisabled\s*\?\s*"keel-account-delete-offline-server-note"\s*:\s*undefined\s*\}\s+onClick=\{handleScopeNext\}/,
  );
  assert.match(
    wizardBlock,
    /<button\s+className="account-wizard-secondary"\s+type="button"\s+onClick=\{onBack\}\s*>\s*\{t\.account\.cancel\}/,
  );
  // Page 2: required badge, conditional hint/error, conditional aria-describedby.
  assert.match(
    wizardBlock,
    /<div className="account-field-label">\s*<label htmlFor="keel-account-delete-password">\s*\{t\.account\.passwordLabel\}\s*<\/label>\s*<span className="account-required">\{t\.account\.required\}<\/span>\s*<\/div>/,
  );
  assert.match(
    deletion,
    /const passwordRequirementId = formError\s*\?\s*"keel-account-delete-password-error"\s*:\s*hasPassword\s*\?\s*undefined\s*:\s*"keel-account-delete-password-hint";/,
  );
  assert.match(
    wizardBlock,
    /<PasswordInput[\s\S]*?aria-required="true"\s+aria-describedby=\{passwordRequirementId\}/,
  );
  assert.match(
    wizardBlock,
    /onChange=\{\(event\) => \{\s*setPassword\(event\.target\.value\);\s*if \(formError\) \{\s*setFormError\(""\);\s*\}\s*\}\}/,
  );
  assert.match(
    wizardBlock,
    /\{!hasPassword && !formError \? \(\s*<p\s+id="keel-account-delete-password-hint"\s+className="account-wizard-requirement"\s+role="status"\s+aria-live="polite"\s+aria-atomic="true"\s*>\s*<WizardIcon tone="info" \/>\s*<span>\{t\.account\.passwordHint\}<\/span>\s*<\/p>\s*\) : null\}/,
  );
  assert.match(
    wizardBlock,
    /\{formError \? \(\s*<p\s+id="keel-account-delete-password-error"\s+className="account-wizard-error"\s+role="alert"\s*>\s*<WizardIcon tone="alert" \/>\s*<span>\s*\{formError\} \{t\.account\.retryHint\}\s*<\/span>\s*<\/p>\s*\) : null\}/,
  );
  assert.match(
    wizardBlock,
    /disabled=\{!password\.trim\(\) \|\| retrying\}\s+aria-describedby=\{\s*!password\.trim\(\) \|\| retrying\s*\?\s*passwordRequirementId\s*:\s*undefined\s*\}\s+onClick=\{handlePasswordNext\}/,
  );
  assert.match(
    wizardBlock,
    /onClick=\{\(\) => setFormStep\("scope"\)\}\s*>\s*\{t\.account\.previous\}/,
  );
  // Page 3: summary + scope consequences + checkbox + hint + Next/Back.
  assert.match(
    deletion,
    /const wizardConsequences = wantServer\s*\?\s*t\.account\.consequenceServer\s*:\s*t\.account\.consequences;/,
  );
  assert.match(
    wizardBlock,
    /\{wizardConsequences\.map\(\(line\) => \(\s*<li key=\{line\}>\{line\}<\/li>\s*\)\)\}\s*<li>\{t\.account\.consequenceSubscription\}<\/li>/,
  );
  assert.match(wizardBlock, /<ul className="account-wizard-consequences">/);
  assert.match(
    wizardBlock,
    /<input\s+type="checkbox"\s+aria-required="true"\s+aria-describedby=\{reviewRequirementId\}\s+checked=\{understood\}\s+onChange=\{\(event\) => setUnderstood\(event\.target\.checked\)\}/,
  );
  assert.match(
    deletion,
    /const reviewRequirementId = understood\s*\?\s*undefined\s*:\s*"keel-account-delete-review-requirement";/,
  );
  assert.match(
    wizardBlock,
    /\{!understood \? \(\s*<p\s+id="keel-account-delete-review-requirement"\s+className="account-wizard-requirement"\s+role="status"\s+aria-live="polite"\s+aria-atomic="true"\s*>\s*<WizardIcon tone="info" \/>\s*<span>\{t\.account\.needAgree\}<\/span>\s*<\/p>\s*\) : null\}/,
  );
  assert.match(
    wizardBlock,
    /ref=\{deleteButtonRef\}\s+className="account-wizard-primary"\s+type="button"\s+disabled=\{reviewNextDisabled\}\s+aria-describedby=\{\s*reviewNextDisabled \? reviewRequirementId : undefined\s*\}\s+onClick=\{handleReviewNext\}/,
  );
  assert.match(deletion, /const reviewNextDisabled = !understood \|\| retrying;/);
  assert.match(
    wizardBlock,
    /onClick=\{\(\) => setFormStep\("password"\)\}\s*>\s*\{t\.account\.previous\}/,
  );
  // Page 4: title / summary / body / danger button all read submittedServer snapshot.
  assert.match(
    deletion,
    /const wizardTitle =\s*wizardStep === 4\s*\?\s*submittedServer\s*\?\s*t\.account\.confirmTitle\s*:\s*t\.account\.confirmTitleLocal\s*:\s*wizardStep === 1\s*\?\s*t\.account\.stepScope\s*:\s*wizardStep === 2\s*\?\s*t\.account\.stepVerify\s*:\s*t\.account\.stepReview;/,
  );
  assert.match(
    wizardBlock,
    /\{submittedServer\s*\?\s*t\.account\.choiceServer\s*:\s*t\.account\.choiceLocal\}/,
  );
  assert.match(wizardBlock, /\{t\.account\.confirmBody\(submittedServer\)\}/);
  assert.match(
    wizardBlock,
    /className="account-wizard-danger"\s+type="button"\s+disabled=\{retrying\}\s+onClick=\{\(\) => void submit\(\)\}\s*>\s*\{submittedServer\s*\?\s*t\.account\.deleteEverywhere\s*:\s*t\.account\.deleteLocal\}/,
  );
  assert.match(
    wizardBlock,
    /<button\s+className="account-wizard-secondary"\s+type="button"\s+onClick=\{closeConfirm\}\s*>\s*\{t\.account\.previous\}/,
  );
  // deleteButtonRef belongs to page 3 only (focus return from the prompt); the
  // danger button is never auto-focused through it.
  assert.equal(
    (wizardBlock.match(/ref=\{deleteButtonRef\}/g) ?? []).length,
    1,
  );
  // Back model: prompt -> page 4 -> progress/error/done -> page 3 -> page 2 -> page 1 -> parent.
  assert.match(
    deletion,
    /if \(cancelPromptOpen\) \{\s*closeCancelPrompt\(\);\s*return true;\s*\}\s*if \(confirming\) \{\s*closeConfirm\(\);\s*return true;\s*\}\s*if \(phase === "progress" \|\| phase === "error" \|\| phase === "done"\) \{\s*return true;\s*\}\s*if \(formStep === "review"\) \{\s*setFormStep\("password"\);\s*return true;\s*\}\s*if \(formStep === "password"\) \{\s*setFormStep\("scope"\);\s*return true;\s*\}\s*return false;/,
  );
  assert.match(
    deletion,
    /\}, \[backRef, confirming, cancelPromptOpen, formStep, phase\]\);/,
  );
  // Failure in submit/retrySubmit returns to page 2 (password) with a cleared password.
  assert.equal(
    (
      deletion.match(
        /setPhase\("form"\);\s*setFormStep\("password"\);\s*setPassword\(""\);/g,
      ) ?? []
    ).length,
    3,
  );
  // Existing error pages for network/rate-limit/internal remain unchanged.
  assert.equal(
    (
      deletion.match(
        /code === "NETWORK" \|\| code === "RATE_LIMITED" \|\| code === "INTERNAL"/g,
      ) ?? []
    ).length,
    2,
  );
});

test("root gate has priority, recovery, back/overlay blocking and reset clearing", () => {
  // Root priority: deletion gate first; onboarding only when no deletion.
  assert.match(
    app,
    /\{deleteGateBlocking \? \(\s*<AccountDeletionGate[\s\S]*?\) : vault === "uninitialized" \? \(\s*<Onboarding[\s\S]*?\) : sessionInvalidated && sessionInvalidation \? \(\s*<SessionEndedScreen[\s\S]*?\) : locked \? \(\s*<LockScreen[\s\S]*?\) : termsStale[\s\S]*?<AppTabs/,
  );
  assert.match(app, /<AccountDeletionGate[\s\S]*?initialGate=\{deleteGate\}[\s\S]*?onCompleted=\{resetAfterErase\}[\s\S]*?onIdle=\{\(\) => setDeleteGate\(\{ kind: "idle" \}\)\}/);
  // Recovery reads run on foreground, lock and 4409 invalidation.
  assert.ok(
    (app.match(/readAccountDeleteGate\(core\)/g) ?? []).length >= 4,
    "boot + foreground + lock + invalidation reads",
  );
  assert.match(app, /platform\.subscribeAppState\(\(state\) => \{\s*const next = state === "active";\s*if \(next && !lastActive\) \{\s*check\(\);/);
  assert.match(app, /document\.addEventListener\("visibilitychange", onVisibility\)/);
  assert.match(app, /if \(boot !== "ready" \|\| !locked \|\| deleteGateStateBlocking\)/);
  assert.match(app, /if \(boot !== "ready" \|\| !sessionInvalidated \|\| deleteGateStateBlocking\)/);
  assert.match(app, /beginDeletionProbe\(\)/);
  assert.match(app, /const deleteGateBlocking = deleteGateStateBlocking \|\| deletionProbePending;/);
  // Onboarding whitelist stays limited to no deletion session.
  assert.match(
    app,
    /if \(vault === "uninitialized" && sessionInvalidated && !deleteGateBlocking\) \{\s*clearSessionInvalidation\(\);/,
  );
  // Gate blocks back, edge swipe, network gate/outbox and root overlays.
  assert.match(app, /if \(!deleteGateBlocking\) \{\s*return undefined;\s*\}\s*return platform\.subscribeBackButton\(\(\) => true\);/);
  assert.match(app, /const edgeSwipeGlobalBlocked =[\s\S]*?sessionInvalidated \|\|[\s\S]*?deleteGateBlocking \|\|/);
  assert.match(app, /!sessionInvalidated &&\s*!deleteGateBlocking &&\s*isNetworkGateHomeVisible/);
  assert.match(app, /!sessionInvalidated &&\s*!deleteGateBlocking &&\s*isNetworkGateUnlocked/);
  assert.match(app, /const scanActive = scanVisible && !sessionInvalidated && !deleteGateBlocking;/);
  assert.match(app, /!deleteGateBlocking &&\s*!locked &&\s*vault === "unlocked" &&\s*!scanActive/);
  assert.match(app, /scanToast !== null && !sessionInvalidated && !deleteGateBlocking/);
  assert.match(app, /strongOpen && !sessionInvalidated && !deleteGateBlocking/);
  // Shared reset clears the gate and keeps all earlier reset steps.
  const resetMatch = app.match(/function resetAfterErase\(\) \{([\s\S]*?)\n  \}/);
  assert.ok(resetMatch);
  const resetBody = resetMatch[1];
  assert.match(resetBody, /onboardingCreatedRef\.current = false;/);
  assert.match(resetBody, /setDeleteGate\(\{ kind: "idle" \}\);/);
  assert.match(resetBody, /syncCursor\.clear\(\);/);
  assert.match(resetBody, /discardOutbox\(\);/);
  assert.match(resetBody, /resetPromptForUninitialized\(\);/);
  assert.match(resetBody, /setTermsDeleteOpen\(false\);/);
  assert.match(resetBody, /void core\.termsStatus\(\)\.then\(setTermsRecord\)\.catch\(\(\) => undefined\);/);
  assert.match(resetBody, /networkPermission\.reset\(\);/);
  assert.match(resetBody, /setNetworkFailed\(false\);/);
  assert.match(resetBody, /clearSessionView\(\);/);
  assert.match(resetBody, /clearSessionInvalidation\(\);/);
  assert.match(resetBody, /dispatch\(\{ type: "status", state: "uninitialized" \}\);/);
  assert.match(resetBody, /setBioInvalid\(false\);/);
  // UI deletes must not touch message-expiry settings/boundary.
  assert.ok(!resetBody.includes("messageExpiry"));
  assert.ok(!deletion.includes("messageExpiry"));
  // Existing terms deletion page wiring is preserved.
  assert.match(app, /termsStale && termsRecord && termsDeleteOpen \? \(\s*<AccountDeletionPage[\s\S]*?backRef=\{termsDeleteBackRef\}[\s\S]*?onBack=\{\(\) => setTermsDeleteOpen\(false\)\}[\s\S]*?onDone=\{resetAfterErase\}/);
  assert.match(app, /onAccountDeleted=\{resetAfterErase\}/);
  // Duress reset callback never clears the deletion gate or shell marker by
  // itself; shell owns duress wipe + marker preservation.
  const duressStart = app.indexOf("onResetToOnboarding={() => {");
  assert.ok(duressStart > 0);
  const duressBlock = app.slice(duressStart, app.indexOf("onLockRetried", duressStart));
  assert.ok(!duressBlock.includes("setDeleteGate"));
});

test("duress reset to onboarding clears cross-vault UI state and refreshes terms", () => {
  const duressStart = app.indexOf("onResetToOnboarding={() => {");
  assert.ok(duressStart > 0);
  const duressBlock = app.slice(
    duressStart,
    app.indexOf("onLockRetried", duressStart),
  );
  for (const [label, pattern] of [
    ["onboarding marker", /onboardingCreatedRef\.current = false;/],
    ["pending push target", /clearPendingPushTarget\(\);/],
    ["permission setup", /permissionSetup\.setupCancel\(\);/],
    ["permission guide", /clearPermissionGuideState\(\);/],
    ["sync cursor", /syncCursor\.clear\(\);/],
    ["voice played", /clearVoicePlayed\(\);/],
    ["outbox discard", /discardOutbox\(\);/],
    ["prompt reset", /resetPromptForUninitialized\(\);/],
    ["terms delete page", /setTermsDeleteOpen\(false\);/],
    [
      "terms refresh",
      /void core\.termsStatus\(\)\.then\(setTermsRecord\)\.catch\(\(\) => undefined\);/,
    ],
    ["network permission", /networkPermission\.reset\(\);/],
    ["network failure", /setNetworkFailed\(false\);/],
    ["session view", /clearSessionView\(\);/],
    ["session invalidation", /clearSessionInvalidation\(\);/],
    ["status dispatch", /dispatch\(\{ type: "status", state: "uninitialized" \}\);/],
    ["biometric invalid", /setBioInvalid\(false\);/],
  ] as const) {
    assert.match(duressBlock, pattern, `duress reset must clear ${label}`);
  }
  assert.match(
    duressBlock,
    /syncCursor\.clear\(\);\s*clearVoicePlayed\(\);\s*discardOutbox\(\);[\s\S]*?void core\.termsStatus\(\)\.then\(setTermsRecord\)\.catch\(\(\) => undefined\);\s*networkPermission\.reset\(\);\s*setNetworkFailed\(false\);\s*clearSessionView\(\);/,
  );
  assert.ok(!duressBlock.includes("setDeleteGate"));
});

test("root recovery gate is full-screen, fail-closed and retries correctly", () => {
  const gateStart = deletion.indexOf("export function AccountDeletionGate");
  assert.ok(gateStart > 0);
  const gate = deletion.slice(gateStart);
  assert.match(gate, /useSystemBarsSurface\("lock"\)/);
  assert.match(gate, /if \(view\.kind === "checking"\)/);
  assert.match(
    gate,
    /if \(view\.retrySubmit\) \{\s*void retryGateSubmit\(\);\s*\} else \{\s*void retryGateStatus\(\);\s*\}/,
  );
  const retryGateStatusStart = gate.indexOf("async function retryGateStatus()");
  const retryGateSubmitStart = gate.indexOf("async function retryGateSubmit()");
  assert.ok(
    retryGateStatusStart > 0 && retryGateSubmitStart > retryGateStatusStart,
  );
  const retryGateStatusSource = gate.slice(
    retryGateStatusStart,
    retryGateSubmitStart,
  );
  assert.match(retryGateStatusSource, /core\.accountDeleteStatus\(\)/);
  assert.ok(!retryGateStatusSource.includes("receiptAlreadyAcceptedRef"));
  const gateRetrySubmitStart = gate.indexOf("async function retryGateSubmit()");
  const gateForegroundStart = gate.indexOf(
    "useAppForeground(platform, () => {",
    gateRetrySubmitStart,
  );
  assert.ok(
    gateRetrySubmitStart > 0 && gateForegroundStart > gateRetrySubmitStart,
  );
  assert.ok(
    gate
      .slice(gateRetrySubmitStart, gateForegroundStart)
      .includes("receiptAlreadyAcceptedRef.current = false;"),
  );
  assert.match(
    gate,
    /const outcome = accountDeleteStatusOutcome\(\s*status,\s*receiptAlreadyAcceptedRef\.current,\s*\);/,
  );
  assert.match(
    gate,
    /outcome\.kind === "completed" \|\|\s*outcome\.kind === "receipt-completed"[\s\S]*?clearVoicePlayed\(\);[\s\S]*?onCompleted\(\);/,
  );
  assert.match(gate, /onCompleted\(\)/);
  // failed/unconfirmed re-read status first, then require password resubmit;
  // legacy still never erases without a server-confirmed done.
  assert.match(gate, /retrySubmit: true/);
  assert.match(gate, /accountDeleteWithUnlock\(core, recoveryPassword\)/);
  const gateSubmitSource = gate.slice(
    gateRetrySubmitStart,
    gateForegroundStart,
  );
  const gateSubmitStatusAt = gateSubmitSource.indexOf(
    "core.accountDeleteStatus()",
  );
  const gateSubmitResubmitAt = gateSubmitSource.indexOf(
    "accountDeleteWithUnlock",
  );
  assert.ok(
    gateSubmitStatusAt >= 0 && gateSubmitResubmitAt > gateSubmitStatusAt,
    "gate recovery must read status before resubmitting",
  );
  assert.match(
    gateSubmitSource,
    /const outcome = accountDeleteStatusOutcome\(status, false\);/,
  );
  const recoveryHelperStart = deletion.indexOf(
    "async function accountDeleteWithUnlock(",
  );
  const recoveryHelperEnd = deletion.indexOf(
    "export function AccountDeletionGate",
    recoveryHelperStart,
  );
  assert.ok(
    recoveryHelperStart > 0 && recoveryHelperEnd > recoveryHelperStart,
  );
  const recoveryHelper = deletion.slice(
    recoveryHelperStart,
    recoveryHelperEnd,
  );
  assert.match(
    recoveryHelper,
    /if \(errorCode\(failure\) !== "VAULT_LOCKED"\) \{\s*throw failure;\s*\}/,
  );
  const recoveryUnlockAt = recoveryHelper.indexOf(
    "await core.accountDeleteUnlock(password);",
  );
  const recoveryNetworkAt = recoveryHelper.indexOf(
    "await core.networkEnable?.();",
  );
  const recoveryRetryAt = recoveryHelper.lastIndexOf(
    "return await core.accountDelete({ password, deleteServer: true });",
  );
  assert.ok(
    recoveryUnlockAt >= 0 &&
      recoveryNetworkAt > recoveryUnlockAt &&
      recoveryRetryAt > recoveryNetworkAt,
    "recovery must unlock, open the network gate, then retry accountDelete",
  );
  assert.equal(
    (recoveryHelper.match(/core\.networkEnable\?\.\(\)/g) ?? []).length,
    1,
  );
  assert.ok(!recoveryHelper.includes("vaultUnlock"));
  assert.ok(!deletion.includes("core.vaultUnlock"));
  assert.ok(!recoveryHelper.includes("shell's normal unlock path"));
  assert.match(gate, /keel-account-delete-recovery-password/);
  assert.match(gate, /t\.account\.passwordLabel/);
  assert.match(deletion, /t\.account\.deleteErrorRetrying/);
  assert.ok(!gate.includes("localErase"));
  assert.ok(!gate.includes("localStage"));
  assert.ok(!gate.includes("sawServerPhase"));
  assert.ok(!gate.includes("local-erase"));
  // Only an initial failed read without a known session may release on none.
  assert.ok(
    (gate.match(
      /if \(outcome\.kind === "active"\) \{\s*receiptAlreadyAcceptedRef\.current = false;/g,
    ) ?? []).length >= 1,
  );
  assert.ok(
    (gate.match(
      /if \(outcome\.kind === "failed"\) \{\s*receiptAlreadyAcceptedRef\.current = false;/g,
    ) ?? []).length >= 1,
  );
  assert.match(gate, /if \(current\?\.kind === "error" && !current\.hadStatus\) \{\s*onIdle\(\);/);
  assert.match(gate, /Never treat a missing marker after a known deletion session as done/);
  assert.match(gate, /useAccountDeleteStatusPoll/);
  assert.match(gate, /useAppForeground/);
  assert.match(gate, /retryGateStatus\(\)/);
  assert.match(gate, /retryGateSubmit\(\)/);
  assert.ok(!gate.includes("onBack"));
  assert.ok(!gate.includes("subscribeBackButton"));
  assert.ok(!gate.includes("purchaseMembershipPlan"));
  assert.ok(!gate.includes("restoreMembershipPurchases"));
  // Shared progress/error views keep the subscription reminder and no close.
  assert.match(deletion, /function DeletionProgressView/);
  assert.match(deletion, /function DeletionErrorView/);
  assert.match(deletion, /className="account-gate"/);
  assert.match(deletion, /role="alert"/);
});

test("gate and submit recovery are status-first across every status outcome", () => {
  const gateStart = deletion.indexOf("export function AccountDeletionGate");
  assert.ok(gateStart > 0);
  const gate = deletion.slice(gateStart);
  const gateSubmitStart = gate.indexOf("async function retryGateSubmit()");
  const gateForegroundStart = gate.indexOf(
    "useAppForeground(platform, () => {",
    gateSubmitStart,
  );
  assert.ok(
    gateSubmitStart > 0 && gateForegroundStart > gateSubmitStart,
  );
  const gateSubmit = gate.slice(gateSubmitStart, gateForegroundStart);

  const gateStatusAt = gateSubmit.indexOf(
    "const next = await core.accountDeleteStatus();",
  );
  const gateInvalidAt = gateSubmit.indexOf(
    "if (!isValidAccountDeleteStatus(next))",
  );
  const gateOutcomeAt = gateSubmit.indexOf(
    "const outcome = accountDeleteStatusOutcome(status, false);",
  );
  const gateFailedAt = gateSubmit.indexOf('if (outcome.kind === "failed")');
  const gateResubmitAt = gateSubmit.indexOf("accountDeleteWithUnlock(", gateFailedAt);
  assert.ok(gateStatusAt >= 0 && gateStatusAt < gateInvalidAt);
  assert.ok(gateInvalidAt < gateOutcomeAt);
  assert.ok(gateFailedAt > gateOutcomeAt);
  assert.ok(gateResubmitAt > gateFailedAt);
  assert.equal(
    (gateSubmit.match(/accountDeleteWithUnlock\(/g) ?? []).length,
    1,
    "accountDelete is only reachable from the failed/unconfirmed branch",
  );
  assert.match(
    gateSubmit,
    /if \(!isValidAccountDeleteStatus\(next\)\) \{[\s\S]*?reason: "internal"[\s\S]*?retrySubmit: current\?\.kind === "error" \? current\.retrySubmit : true/,
  );
  assert.match(
    gateSubmit.slice(gateStatusAt, gateOutcomeAt),
    /catch \(failure\) \{[\s\S]*?accountDeleteGateFromFailure\(failure\)[\s\S]*?retrySubmit: current\?\.kind === "error" \? current\.retrySubmit : true/,
  );
  assert.doesNotMatch(
    gateSubmit.slice(gateStatusAt, gateOutcomeAt),
    /accountDeleteWithUnlock/,
  );
  assert.match(
    gateSubmit,
    /if \(outcome\.kind === "active"\) \{[\s\S]*?setView\(\{ kind: "active", status: outcome\.status \}\);/,
  );
  assert.match(
    gateSubmit,
    /if \(\s*outcome\.kind === "completed" \|\|\s*outcome\.kind === "receipt-completed"\s*\) \{[\s\S]*?clearVoicePlayed\(\);\s*onCompleted\(\);/,
  );
  assert.match(
    gateSubmit,
    /if \(outcome\.kind === "none"\) \{[\s\S]*?applyGateStatus\(status\);/,
  );
  assert.match(
    gateSubmit,
    /if \(outcome\.kind === "failed"\) \{[\s\S]*?const receipt = await accountDeleteWithUnlock\(core, recoveryPassword\);[\s\S]*?active[\s\S]*?phase: "pending"/,
  );
  assert.match(gateSubmit, /setSubmitError\(t\.account\.deleteErrorBody\);/);
  assert.ok(!gateSubmit.includes("accountDeleteStatusErrorText("));
  assert.ok(!gateSubmit.includes("accountDeleteFailureReason"));

  const pageRetryStart = deletion.indexOf("async function retryFromError()");
  const pageRetryEnd = deletion.indexOf(
    "useAppForeground(platform, () => {",
    pageRetryStart,
  );
  assert.ok(pageRetryStart > 0 && pageRetryEnd > pageRetryStart);
  const pageRetry = deletion.slice(pageRetryStart, pageRetryEnd);
  const statusModeAt = pageRetry.indexOf(
    'if (deleteError.retryMode === "status")',
  );
  const pageStatusAt = pageRetry.indexOf(
    "const status = await core.accountDeleteStatus();",
  );
  const pageInvalidAt = pageRetry.indexOf(
    "if (!isValidAccountDeleteStatus(status))",
  );
  const pageOutcomeAt = pageRetry.indexOf(
    "const outcome = accountDeleteStatusOutcome(status, false);",
  );
  const pageFailedAt = pageRetry.indexOf('if (outcome.kind === "failed")');
  const pageRetrySubmitAt = pageRetry.indexOf("await retrySubmit()", pageFailedAt);
  assert.ok(statusModeAt >= 0 && statusModeAt < pageStatusAt);
  assert.ok(pageStatusAt < pageInvalidAt && pageInvalidAt < pageOutcomeAt);
  assert.ok(pageFailedAt > pageOutcomeAt && pageRetrySubmitAt > pageFailedAt);
  assert.equal(
    (pageRetry.match(/retrySubmit\(\)/g) ?? []).length,
    1,
    "retrySubmit is only reachable from the failed/unconfirmed branch",
  );
  assert.ok(!pageRetry.includes("core.accountDelete("));
  assert.match(
    pageRetry,
    /if \(!isValidAccountDeleteStatus\(status\)\) \{[\s\S]*?reason: "internal", retryMode: "status"/,
  );
  assert.match(
    pageRetry,
    /if \(outcome\.kind === "active"\) \{[\s\S]*?setPhase\("progress"\);\s*setPollReady\(true\);/,
  );
  assert.match(
    pageRetry,
    /if \(outcome\.kind === "completed" \|\| outcome\.kind === "receipt-completed"\) \{[\s\S]*?clearVoicePlayed\(\);\s*setPhase\("done"\);\s*onDone\(\);/,
  );
  assert.match(
    pageRetry,
    /if \(outcome\.kind === "failed"\) \{\s*await retrySubmit\(\);\s*return;\s*\}/,
  );
  assert.match(
    pageRetry,
    /setDeleteError\(\{ reason: "generic", retryMode: "status" \}\);/,
  );
  const pageCatch = pageRetry.slice(pageRetry.indexOf("} catch (failure) {"));
  assert.match(pageCatch, /classifyAccountDeleteStatusFailure\(failure\)/);
  assert.match(pageCatch, /reason: classification\.reason, retryMode: "status"/);
  assert.ok(!pageCatch.includes("retrySubmit()"));
  assert.ok(!pageCatch.includes("core.accountDelete("));

  // Submit/status-unknown failures keep neutral recovery copy; only a real
  // status read failure maps to the offline/timeout wording.
  const pageSubmit = deletion.slice(
    deletion.indexOf("async function submit()"),
    deletion.indexOf("async function retrySubmit()"),
  );
  const pageRetrySubmit = deletion.slice(
    deletion.indexOf("async function retrySubmit()"),
    pageRetryStart,
  );
  assert.match(
    pageSubmit,
    /setDeleteError\(\{ reason: "generic", retryMode: "submit" \}\);/,
  );
  assert.match(
    pageRetrySubmit,
    /setDeleteError\(\{ reason: "generic", retryMode: "submit" \}\);/,
  );
  assert.ok(!pageSubmit.includes("accountDeleteFailureReason"));
  assert.ok(!pageRetrySubmit.includes("accountDeleteFailureReason"));
});

test("the account page is mounted from the settings account card", () => {
  assert.match(sections, /export const SETTINGS_SECTIONS/);
  assert.match(sections, /page: "security"/);
  assert.match(settings, /SETTINGS_SECTIONS\.map/);
  assert.match(settings, /openSettingsPage\(entry\.page\)/);
  assert.match(settings, /showPage\("account"\)/);
  assert.match(settings, /<AccountPage/);
  assert.ok(!sections.includes("accountEntry"));
  assert.doesNotMatch(sections, /page:\s*"account"/);
  assert.ok(!settings.includes('openSettingsPage("account")'));
  assert.ok(!settings.includes("accountEntry"));
  assert.ok(!settings.includes("onAccountShareBack"));
  assert.ok(!settings.includes("accountFromShareRef"));
  assert.match(account, /export function AccountPage/);
  assert.match(account, /backRef\.current = \(\) => \{/);
  assert.match(account, /backFromDeletion\(\)/);
  assert.match(account, /<AccountDeletionPage/);
});

test("account deletion copy is symmetric, complete and has no 7-day reminder", () => {
  const en = STRINGS.en.account;
  const zh = STRINGS["zh-Hans"].account;
  assert.deepEqual(Object.keys(en).sort(), Object.keys(zh).sort());
  for (const key of Object.keys(en) as Array<keyof typeof en>) {
    const a = en[key];
    const b = zh[key];
    assert.equal(typeof a, typeof b, `${key} parity`);
    if (typeof a === "function") {
      const aText =
        key === "stepProgress"
          ? (a as (current: number, total: number) => string)(2, 4)
          : (a as (arg: string | boolean) => string)("App Store");
      const bText =
        key === "stepProgress"
          ? (b as (current: number, total: number) => string)(2, 4)
          : (b as (arg: string | boolean) => string)("App Store");
      assert.ok(aText.length > 0, `${key} en`);
      assert.ok(bText.length > 0, `${key} zh`);
    } else {
      assert.ok(String(a).length > 0, `${key} en non-empty`);
      assert.ok(String(b).length > 0, `${key} zh non-empty`);
    }
  }
  for (const key of [
    "consequenceSubscription",
    "subWarningTitle",
    "subWarningNote",
    "subManage",
    "subManageFailed",
    "subStoreGuide",
    "subAfterDelete",
    "cancelSubPromptTitle",
    "cancelSubPromptBody",
    "cancelSubPromptIos",
    "cancelSubPromptAndroid",
    "cancelSubPromptStillAvailable",
    "cancelSubPromptNow",
    "cancelSubPromptLater",
    "cancelSubPromptOpening",
    "cancelSubPromptOpenFailed",
    "cancelSubPromptRetry",
    "cancelSubPromptUnavailable",
    "cancelSubPromptOffline",
    "understandLocal",
    "understandServer",
    "confirmDeleteAnyway",
    "progressServerTitle",
    "progressServerBody",
    "progressLocalTitle",
    "progressLocalOnlyTitle",
    "progressLocalOnlyBody",
    "progressSubscriptionNote",
    "deleteErrorTitle",
    "deleteErrorBody",
    "deleteErrorOffline",
    "deleteErrorTimeout",
    "deleteErrorRetry",
    "deleteErrorRetrying",
    "doneLocal",
  ] as const) {
    assert.ok((en[key] as string).length > 0, `${key} en`);
    assert.ok((zh[key] as string).length > 0, `${key} zh`);
  }
  assert.match(en.subWarningBody("Google Play"), /Google Play/);
  assert.match(zh.subWarningBody("App Store"), /App Store/);
  assert.match(en.confirmBody(false), /local data/i);
  assert.match(en.confirmBody(false), /server account and membership stay/i);
  assert.match(en.confirmBody(true), /server account/i);
  assert.match(en.confirmBody(true), /permanently deleted|can’t be restored|cannot be restored/i);
  assert.match(zh.confirmBody(false), /本机数据/);
  assert.match(zh.confirmBody(false), /服务端账号与会员保留/);
  assert.match(zh.confirmBody(true), /服务端账号/);
  assert.match(zh.confirmBody(true), /无法恢复/);
  // Bug 4: concise copy; the subscription prompt no longer embeds long paths.
  assert.ok(en.consequenceSubscription.length < 140);
  assert.ok(zh.consequenceSubscription.length < 60);
  assert.ok(en.choiceLocalNote.length < 90);
  assert.ok(zh.choiceLocalNote.length < 40);
  assert.ok(en.choiceServerNote.length < 110);
  assert.ok(zh.choiceServerNote.length < 45);
  assert.ok(en.cancelSubPromptTitle.length < 60);
  assert.ok(zh.cancelSubPromptTitle.length < 30);
  assert.ok(en.cancelSubPromptBody.length < 170);
  assert.ok(zh.cancelSubPromptBody.length < 70);
  assert.equal(en.cancelSubPromptNow, "Manage subscription");
  assert.equal(zh.cancelSubPromptNow, "管理订阅");
  assert.equal(en.cancelSubPromptLater, "Not now");
  assert.equal(zh.cancelSubPromptLater, "不去");
  assert.doesNotMatch(en.cancelSubPromptBody, /Settings →|App Store →/);
  assert.doesNotMatch(zh.cancelSubPromptBody, /设置 →|App Store →/);
  assert.equal(en.deleteLocal, "Delete local data");
  assert.equal(zh.deleteLocal, "删除本机数据");
  assert.equal(en.deleteEverywhere, "Delete account");
  assert.equal(zh.deleteEverywhere, "删除账号");
  assert.ok(en.progressSubscriptionNote.length < 80);
  assert.ok(zh.progressSubscriptionNote.length < 40);
  // Local-only progress copy is distinct and never claims server confirmation.
  assert.match(en.progressLocalOnlyTitle, /Deleting from this device only/);
  assert.match(zh.progressLocalOnlyTitle, /正在仅删除本机数据/);
  assert.match(en.progressLocalOnlyBody, /doesn’t touch server data/);
  assert.match(en.progressLocalOnlyBody, /server account and membership stay/);
  assert.match(en.progressLocalOnlyBody, /auto-renewal isn’t cancelled/);
  assert.match(zh.progressLocalOnlyBody, /仅在本机删除/);
  assert.match(zh.progressLocalOnlyBody, /不涉及服务器数据/);
  assert.match(zh.progressLocalOnlyBody, /服务端账号与会员保留/);
  assert.match(zh.progressLocalOnlyBody, /删除不会取消自动续订/);
  assert.doesNotMatch(en.progressLocalOnlyBody, /server has confirmed/i);
  assert.doesNotMatch(zh.progressLocalOnlyBody, /服务器已确认/);
  assert.doesNotMatch(en.progressLocalOnlyBody, /Erasing keys, wallet, messages/);
  assert.match(en.deleteErrorTitle, /Deletion hasn’t finished/);
  assert.match(en.deleteErrorBody, /Try again to check the deletion status/);
  assert.match(zh.deleteErrorTitle, /删除尚未完成/);
  assert.match(zh.deleteErrorBody, /重新检查删除状态/);
  // Status failures with an erase receipt must not claim local data remains.
  assert.match(en.deleteErrorOffline, /Couldn’t confirm the deletion status/);
  assert.match(en.deleteErrorTimeout, /checking the deletion status/i);
  assert.match(zh.deleteErrorOffline, /无法确认删除状态/);
  assert.match(zh.deleteErrorTimeout, /检查删除状态超时/);
  assert.doesNotMatch(en.deleteErrorOffline, /hasn’t been erased/i);
  assert.doesNotMatch(en.deleteErrorTimeout, /hasn’t been erased/i);
  assert.doesNotMatch(en.deleteErrorOffline, /Server deletion isn’t confirmed yet/i);
  assert.doesNotMatch(zh.deleteErrorOffline, /尚未擦除/);
  assert.doesNotMatch(zh.deleteErrorTimeout, /尚未擦除/);
  assert.doesNotMatch(zh.deleteErrorOffline, /服务器数据尚未确认删除/);
  assert.ok(!i18nSource.includes("progressLocalBody"));
  assert.ok(!i18nSource.includes("progressServerDoneStep"));
  assert.ok(!i18nSource.includes("localEraseError"));
  assert.ok(!i18nSource.includes("localEraseRetry"));
  assert.match(en.offlineServerChoiceNote, /reconnect/i);
  assert.match(zh.offlineServerChoiceNote, /联网/);
  // Wizard redesign copy: per-page titles, progress, buttons, short hints and
  // server consequences stay symmetric and concise; single-page keys are gone.
  assert.equal(en.stepScope, "Choose what to delete");
  assert.equal(zh.stepScope, "选择删除范围");
  assert.equal(en.stepVerify, "Enter password");
  assert.equal(zh.stepVerify, "输入密码");
  assert.equal(en.stepReview, "Review before deleting");
  assert.equal(zh.stepReview, "确认删除后果");
  assert.equal(en.stepProgress(2, 4), "Step 2 of 4");
  assert.equal(zh.stepProgress(2, 4), "步骤 2 / 4");
  assert.equal(en.next, "Next");
  assert.equal(zh.next, "下一步");
  assert.equal(en.previous, "Back");
  assert.equal(zh.previous, "上一步");
  assert.equal(en.required, "Required");
  assert.equal(zh.required, "必填");
  assert.equal(en.passwordHint, "Enter your password to continue.");
  assert.equal(zh.passwordHint, "输入密码后可继续。");
  assert.equal(en.needAgree, "Check “I understand” to continue.");
  assert.equal(zh.needAgree, "勾选「我明白」后可继续。");
  assert.equal(en.confirmTitle, "Delete this account?");
  assert.equal(zh.confirmTitle, "确认删除账号？");
  assert.equal(en.confirmTitleLocal, "Delete local data?");
  assert.equal(zh.confirmTitleLocal, "确认删除本机数据？");
  assert.deepEqual(en.consequenceServer, [
    "The server account, membership and subscription binding will be deleted.",
    "Keys, wallet, chats and local data on this device will also be deleted and can’t be restored.",
  ]);
  assert.deepEqual(zh.consequenceServer, [
    "服务端账号、会员与订阅绑定将被删除。",
    "本机密钥、钱包、聊天与本地数据也将被删除，且不可恢复。",
  ]);
  for (const key of [
    "stepScope",
    "stepVerify",
    "stepReview",
    "next",
    "previous",
    "required",
    "passwordHint",
    "needAgree",
    "confirmTitleLocal",
  ] as const) {
    assert.ok(String(en[key]).length > 0, `${key} en non-empty`);
    assert.ok(String(zh[key]).length > 0, `${key} zh non-empty`);
  }
  for (const key of [
    "stepDelete",
    "flowLocal",
    "flowServer",
    "needBoth",
    "needPassword",
    "ready",
  ]) {
    assert.ok(!(key in en), `${key} removed from en`);
    assert.ok(!(key in zh), `${key} removed from zh`);
  }
  assert.ok(en.stepProgress(4, 4).length < 20);
  assert.ok(zh.stepProgress(4, 4).length < 16);
  assert.ok(en.consequenceServer.every((line) => line.length < 120));
  assert.ok(zh.consequenceServer.every((line) => line.length < 40));
  // Q3 logout copy in both locales.
  assert.match(
    STRINGS.en.settings.logoutConfirmBody,
    /Your account, membership and subscription aren’t affected\./,
  );
  assert.match(
    STRINGS["zh-Hans"].settings.logoutConfirmBody,
    /账号、会员与订阅不受影响。/,
  );
  // Q3 legal copy in both locales (structure stays validated elsewhere).
  assert.match(i18nSource, /Deleting your account doesn’t cancel an auto-renewing App Store or Google Play subscription/);
  assert.match(i18nSource, /删除账号不会取消 App Store 或 Google Play 的自动续订订阅/);
  assert.match(i18nSource, /Our purchase ledger is deleted with your server-side account\./);
  assert.match(i18nSource, /我们侧的交易账本随服务端账号删除。/);
  // No deferred 7-day reminder anywhere in the deletion copy.
  assert.doesNotMatch(JSON.stringify(en), /7\s*day/i);
  assert.doesNotMatch(JSON.stringify(zh), /7\s*天/);
  // Q3 membership copy remains synchronized in both locales (v3.4 wording:
  // Keel accounts are named explicitly and no "cancel then resubscribe" advice).
  const men = MEMBERSHIP_STRINGS.en;
  const mzh = MEMBERSHIP_STRINGS["zh-Hans"];
  assert.match(men.restoreNone, /another Keel account/);
  assert.match(men.restoreNone, /original Keel account/);
  assert.match(mzh.restoreNone, /另一个 Keel 账号/);
  assert.match(mzh.restoreNone, /原 Keel 账号/);
  assert.match(men.errorConflict, /another Keel account/);
  assert.match(men.errorConflict, /original Keel account/);
  assert.match(men.errorConflict, /contact support/);
  assert.match(mzh.errorConflict, /另一个 Keel 账号/);
  assert.match(mzh.errorConflict, /原 Keel 账号/);
  assert.match(mzh.errorConflict, /联系支持/);
  assert.doesNotMatch(men.restoreNone, /cancel the current subscription/i);
  assert.doesNotMatch(men.errorConflict, /cancel this subscription in the App Store first/i);
  assert.match(men.addressBindingNote, /deleting your server account/i);
  assert.match(mzh.addressBindingNote, /删除服务端账号/);
});

test("deletion CSS uses semantic tokens, reduced motion and mobile touch targets", () => {
  const start = styles.indexOf(".account-sub-card {");
  const gateAt = styles.indexOf(".account-gate {");
  assert.ok(start > 0 && gateAt > start);
  const added = styles.slice(start, gateAt);
  assert.doesNotMatch(added, /#[0-9a-f]{3,8}\b|rgba?\(/i);
  assert.match(added, /var\(--warning\)/);
  assert.match(added, /var\(--danger-border\)/);
  assert.match(added, /var\(--text\)/);
  assert.match(styles, /@keyframes account-spin/);
  assert.match(styles, /\.account-spinner \{[\s\S]*?animation: account-spin/);
  assert.match(
    styles,
    /@media \(prefers-reduced-motion: reduce\) \{\s*\.account-spinner \{\s*animation: none;/,
  );
  assert.match(added, /min-height: 44px;/);
  assert.match(
    styles,
    /html\.keel-platform-android \.account-manage,[\s\S]*?min-height: 48px;/,
  );
  assert.match(styles, /\.account-gate \{[\s\S]*?flex: 1;[\s\S]*?min-height: 0;/);
  // Dialog a11y attributes and focus management: only the subscription prompt
  // remains a dialog; page 4 is a regular wizard step focused on its H2.
  assert.match(deletion, /role="dialog"/);
  assert.match(deletion, /aria-modal="true"/);
  assert.match(deletion, /aria-labelledby="keel-account-delete-cancel-sub-title"/);
  assert.ok(!deletion.includes("keel-account-delete-confirm-title"));
  assert.match(
    deletion,
    /useDialogFocus\(cancelPromptOpen, promptDialogRef, \(\) => closeCancelPrompt\(\)\)/,
  );
  assert.match(deletion, /deleteButtonRef\.current\?\.focus\(\)/);
  // Bug 4: the two scope choices are large cards with a prominent radio mark.
  assert.match(styles, /\.account-radio \{[\s\S]*?min-height: 68px;/);
  assert.match(
    styles,
    /\.account-radio input\[type="radio"\] \{[\s\S]*?width: 26px;[\s\S]*?height: 26px;/,
  );
  assert.match(styles, /\.account-radio\.selected \{[\s\S]*?border-color: var\(--accent\);/);
  assert.match(styles, /\.account-required \{[\s\S]*?font-size: 12px;/);
  assert.match(
    styles,
    /\.account-understand \{[\s\S]*?min-height: 48px;[\s\S]*?border: 1\.5px solid var\(--line-strong\);[\s\S]*?border-radius: 14px;/,
  );
  assert.match(
    styles,
    /\.account-understand\.checked \{[\s\S]*?border-color: var\(--accent\);[\s\S]*?background: var\(--accent-dim\);/,
  );
  assert.match(
    styles,
    /\.account-understand input\[type="checkbox"\] \{[\s\S]*?width: 20px;[\s\S]*?height: 20px;/,
  );
  // Wizard redesign: one in-flow shell, progress bars, page title, scope card,
  // short hints, error banner and 52/50px full-width buttons use semantic tokens.
  const wizardStart = styles.indexOf(".account-wizard {");
  const progressStart = styles.indexOf(".account-progress {", wizardStart);
  assert.ok(wizardStart > 0 && progressStart > wizardStart);
  const wizardCss = styles.slice(wizardStart, progressStart);
  assert.doesNotMatch(wizardCss, /#[0-9a-f]{3,8}\b|rgba?\(/i);
  assert.match(
    styles,
    /\.account-wizard \{\s*display: flex;\s*flex-direction: column;\s*gap: 18px;\s*min-width: 0;\s*\}/,
  );
  assert.match(
    styles,
    /\.account-wizard-progress-text \{[\s\S]*?color: var\(--text-muted\);[\s\S]*?font-size: 13px;[\s\S]*?font-weight: 600;/,
  );
  assert.match(
    styles,
    /\.account-wizard-progress-bars li \{\s*flex: 1;\s*height: 4px;[\s\S]*?background: var\(--line-strong\);/,
  );
  assert.match(
    styles,
    /\.account-wizard-progress-bars li\.on \{\s*background: var\(--accent-ink\);\s*\}/,
  );
  assert.match(
    styles,
    /\.account-wizard-page \{[\s\S]*?gap: 18px;[\s\S]*?min-width: 0;/,
  );
  assert.match(
    styles,
    /\.account-wizard-title \{[\s\S]*?font-size: 26px;[\s\S]*?font-weight: 700;[\s\S]*?text-wrap: balance;/,
  );
  assert.match(
    styles,
    /\.account-wizard-note,\s*\.account-wizard-requirement \{[\s\S]*?font-size: 14px;[\s\S]*?color: var\(--text-muted\);/,
  );
  assert.match(
    styles,
    /\.account-wizard-icon \{[\s\S]*?width: 16px;[\s\S]*?height: 16px;/,
  );
  assert.match(
    styles,
    /\.account-wizard-error \{[\s\S]*?border: 1px solid var\(--danger-border\);[\s\S]*?background: var\(--danger-bg-soft\);[\s\S]*?color: var\(--danger-ink\);/,
  );
  assert.match(
    styles,
    /\.account-wizard \.password-input > input \{[\s\S]*?min-height: 52px;[\s\S]*?border-radius: 14px;[\s\S]*?font-size: 17px;/,
  );
  assert.match(
    styles,
    /\.account-wizard-scope \{[\s\S]*?border: 1px solid var\(--line-strong\);[\s\S]*?border-radius: 12px;/,
  );
  assert.match(
    styles,
    /\.account-wizard-consequences \{[\s\S]*?font-size: 16px;[\s\S]*?line-height: 1\.5;/,
  );
  assert.match(
    styles,
    /\.account-wizard-actions \{[\s\S]*?gap: 12px;[\s\S]*?margin-top: 6px;/,
  );
  assert.match(
    styles,
    /\.account-wizard-primary \{[\s\S]*?min-height: 52px;[\s\S]*?background: var\(--accent\);[\s\S]*?color: var\(--on-accent\);[\s\S]*?font-size: 16px;[\s\S]*?font-weight: 600;/,
  );
  assert.match(
    styles,
    /\.account-wizard-danger \{[\s\S]*?min-height: 52px;[\s\S]*?background: var\(--danger\);[\s\S]*?color: var\(--on-danger\);[\s\S]*?font-size: 16px;[\s\S]*?font-weight: 600;/,
  );
  assert.match(
    styles,
    /\.account-wizard-secondary \{[\s\S]*?min-height: 50px;[\s\S]*?border: 1px solid var\(--text-faint\);[\s\S]*?font-size: 15\.5px;[\s\S]*?font-weight: 500;/,
  );
  assert.match(
    styles,
    /\.account-wizard-primary:disabled,\s*\.account-wizard-danger:disabled \{\s*opacity: 0\.78;\s*cursor: default;\s*\}/,
  );
  assert.match(
    styles,
    /\.account-wizard-primary:focus-visible,\s*\.account-wizard-danger:focus-visible,\s*\.account-wizard-secondary:focus-visible \{\s*outline: 2px solid var\(--focus-ring\);\s*outline-offset: 2px;\s*\}/,
  );
  assert.match(
    styles,
    /@media \(prefers-reduced-motion: reduce\) \{\s*\.account-spinner \{\s*animation: none;\s*\}\s*\.account-wizard-primary,\s*\.account-wizard-danger,\s*\.account-wizard-secondary \{\s*transition: none;\s*\}\s*\}/,
  );
  assert.match(styles, /--on-danger: #0b1220;/);
  assert.match(styles, /--on-danger: #FFFFFF;/);
  // Old single-page and confirm-sheet rules are removed.
  for (const oldRule of [
    ".account-flow {",
    ".account-flow-step {",
    ".account-step-heading {",
    ".account-step-num {",
    ".account-password-hint {",
    ".account-flow-note {",
    ".account-requirement {",
    ".account-requirement.ready {",
    ".account-requirement-icon {",
    ".account-confirm-scope {",
    ".account-confirm-warn {",
    ".primary.account-confirm-danger {",
  ]) {
    assert.ok(!styles.includes(oldRule), `old CSS removed: ${oldRule}`);
  }
});
