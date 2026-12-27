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

test("deletion page keeps copy minimal and shows the subscription prompt only on delete click", () => {
  assert.match(deletion, /t\.account\.consequenceSubscription/);
  // The persistent subscription card and manage entry are gone from the form.
  assert.ok(!deletion.includes("accountDeletionHasSubscriptionRisk"));
  assert.ok(!deletion.includes("subManage"));
  assert.ok(!deletion.includes("subWarningBody"));
  assert.ok(!deletion.includes("subAfterDelete"));
  assert.ok(!deletion.includes("account-manage"));
  const formStart = deletion.indexOf('        <ul className="account-consequences">');
  const formEnd = deletion.indexOf("{confirming ? (");
  assert.ok(formStart > 0 && formEnd > formStart);
  const formBlock = deletion.slice(formStart, formEnd);
  assert.ok(!formBlock.includes("account-sub-card"));
  assert.ok(!formBlock.includes("account-manage"));
  assert.ok(!formBlock.includes("cancelPromptOpen"));
  // Two large selectable radio cards with visible selected state.
  assert.match(
    formBlock,
    /className=\{`account-radio\$\{!wantServer \? " selected" : ""\}`\}/,
  );
  assert.match(
    formBlock,
    /className=\{`account-radio\$\{wantServer \? " selected" : ""\}`\}/,
  );
  assert.match(formBlock, /type="radio"/);
  assert.match(formBlock, /t\.account\.choiceLocalNote/);
  assert.match(formBlock, /t\.account\.choiceServerNote/);
  // Scope switch only changes state; it never opens the prompt.
  assert.match(
    deletion,
    /function handleScopeChange\(server: boolean\) \{\s*setWantServer\(server\);\s*\}/,
  );
  // The prompt opens only when the actual delete button is clicked with the
  // server scope selected; local scope goes straight to final confirmation.
  assert.match(
    deletion,
    /function handleDeleteClick\(\) \{\s*if \(!password\.trim\(\) \|\| !understood \|\| phase !== "form"\) \{\s*return;\s*\}\s*if \(wantServer\) \{\s*setCancelPromptError\(""\);\s*setCancelPromptOpen\(true\);\s*return;\s*\}\s*openConfirm\(\);\s*\}/,
  );
  assert.match(
    deletion,
    /onClick=\{handleDeleteClick\}[\s\S]*?wantServer \? t\.account\.deleteEverywhere : t\.account\.deleteLocal/,
  );
  assert.match(
    deletion,
    /if \(event\.key === "Enter" && password\.trim\(\) && understood\) \{\s*handleDeleteClick\(\);/,
  );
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
  // Confirmation sheet keeps the safety gate but drops the old subscription
  // warning and fixed cancel note; it has no manage-subscription secondary action.
  const confirmStart = deletion.indexOf("{confirming ? (");
  const promptStart = deletion.indexOf("{cancelPromptOpen ? (");
  assert.ok(confirmStart > 0 && promptStart > confirmStart);
  const confirmBlock = deletion.slice(confirmStart, promptStart);
  assert.match(confirmBlock, /t\.account\.confirmTitle/);
  assert.match(confirmBlock, /t\.account\.confirmBody\(submittedServer\)/);
  assert.match(confirmBlock, /t\.account\.confirm\b/);
  assert.ok(!confirmBlock.includes("confirmDeleteAnyway"));
  assert.ok(!confirmBlock.includes("subAfterDelete"));
  assert.ok(!confirmBlock.includes("subManage"));
  assert.ok(!confirmBlock.includes("account-confirm-warn"));
  assert.match(confirmBlock, /submittedServer\s*\?\s*t\.account\.deleteEverywhere\s*:\s*t\.account\.deleteLocal/);
  // Vera P2-1/P2-2: backdrop click closes without deleting; confirm action is danger-styled.
  assert.match(
    confirmBlock,
    /onClick=\{\(event\) => \{\s*if \(event\.target === event\.currentTarget\) \{\s*closeConfirm\(\);\s*\}\s*\}\}/,
  );
  assert.match(confirmBlock, /className="primary account-confirm-danger"/);
  assert.match(
    styles,
    /\.primary\.account-confirm-danger \{[\s\S]*?background: var\(--danger\);[\s\S]*?color: var\(--on-danger\);/,
  );
  assert.match(styles, /--on-danger: #0b1220;/);
  assert.match(styles, /--on-danger: #FFFFFF;/);
  assert.match(deletion, /t\.account\.understandServer/);
  assert.match(deletion, /t\.account\.understandLocal/);
  assert.match(deletion, /t\.account\.offlineServerChoiceNote/);
});

test("deletion form presents a numbered flow, explicit requirements and live disabled reasons", () => {
  const formStart = deletion.indexOf('        <ul className="account-consequences">');
  const formEnd = deletion.indexOf("{confirming ? (");
  assert.ok(formStart > 0 && formEnd > formStart);
  const form = deletion.slice(formStart, formEnd);

  // The form is wrapped in one block container so it never inherits the host
  // .account-page flex gap (18px) between the list, offline note and steps.
  assert.match(
    deletion,
    /return \(\s*<>\s*<div className="account-flow">\s*<ul className="account-consequences">/,
  );
  assert.match(
    deletion,
    /<\/section>\s*<\/div>\s*\{confirming \? \(/,
  );

  // Three numbered steps keep the existing consequences first and add only a
  // spacing class to the offline note.
  assert.match(
    form,
    /className="hint account-offline-note" role="status">\s*\{t\.account\.offlineNote\}/,
  );
  assert.match(
    form,
    /<h2\s+id="keel-account-delete-step-scope"\s+className="account-step-heading"\s*>\s*<span className="account-step-num">1<\/span>\{" "\}\s*\{t\.account\.stepScope\}\s*<\/h2>/,
  );
  assert.match(
    form,
    /<h2\s+id="keel-account-delete-step-verify"\s+className="account-step-heading"\s*>\s*<span className="account-step-num">2<\/span>\{" "\}\s*\{t\.account\.stepVerify\}\s*<\/h2>/,
  );
  assert.match(
    form,
    /<h2\s+id="keel-account-delete-step-delete"\s+className="account-step-heading"\s*>\s*<span className="account-step-num">3<\/span>\{" "\}\s*\{t\.account\.stepDelete\}\s*<\/h2>/,
  );
  assert.equal(
    (form.match(/className="account-flow-step"/g) ?? []).length,
    3,
  );
  assert.match(
    form,
    /<fieldset className="account-choice">\s*<legend className="sr-only">\{t\.account\.choiceLegend\}<\/legend>/,
  );

  // Step 2: required badge + password hint wired to the input.
  assert.match(
    form,
    /<div className="account-field-label">\s*<label htmlFor="keel-account-delete-password">\s*\{t\.account\.passwordLabel\}\s*<\/label>\s*<span className="account-required">\{t\.account\.required\}<\/span>\s*<\/div>/,
  );
  assert.match(
    form,
    /<PasswordInput[\s\S]*?id="keel-account-delete-password"[\s\S]*?aria-required="true"[\s\S]*?aria-describedby="keel-account-delete-password-hint"[\s\S]*?onKeyDown=\{/,
  );
  assert.match(
    form,
    /<p\s+id="keel-account-delete-password-hint"\s+className="hint account-password-hint"\s*>\s*\{t\.account\.passwordHint\}\s*<\/p>/,
  );

  // Step 2: acknowledgment stays a native controlled checkbox, now exposed as
  // a full-row card with a checked modifier.
  assert.ok(
    form.includes('className={`account-understand${understood ? " checked" : ""}`}'),
  );
  assert.match(
    form,
    /<label className=\{`account-understand\$\{understood \? " checked" : ""\}`\}>\s*<input\s+type="checkbox"\s+aria-required="true"\s+checked=\{understood\}\s+onChange=\{\(event\) => setUnderstood\(event\.target\.checked\)\}\s*\/>\s*<span>\s*\{wantServer\s*\?\s*t\.account\.understandServer\s*:\s*t\.account\.understandLocal\}\s*<\/span>\s*<\/label>/,
  );

  // Step 3: scope-dependent flow note previews the existing branches.
  assert.match(
    form,
    /<p className="account-flow-note">\s*\{wantServer \? t\.account\.flowServer : t\.account\.flowLocal\}\s*<\/p>/,
  );

  // Requirement text is derived only from password + acknowledgment, never
  // from the selected scope.
  const derivedStart = deletion.indexOf(
    "  const hasPassword = password.trim().length > 0;",
  );
  const derivedEnd = deletion.indexOf("  return (", derivedStart);
  assert.ok(derivedStart > 0 && derivedEnd > derivedStart);
  const derived = deletion.slice(derivedStart, derivedEnd);
  assert.match(
    derived,
    /const hasPassword = password\.trim\(\)\.length > 0;\s*const canDelete = hasPassword && understood;\s*const requirementText = canDelete\s*\?\s*t\.account\.ready\s*:\s*hasPassword\s*\?\s*t\.account\.needAgree\s*:\s*understood\s*\?\s*t\.account\.needPassword\s*:\s*t\.account\.needBoth;/,
  );
  assert.ok(!derived.includes("wantServer"));
  assert.match(form, /<RequirementIcon ready=\{canDelete\} \/>/);
  assert.match(deletion, /function RequirementIcon\(\{ ready \}: \{ ready: boolean \}\)/);
  assert.match(
    deletion,
    /className="account-requirement-icon"[\s\S]*?aria-hidden="true"[\s\S]*?focusable="false"/,
  );
  assert.match(
    form,
    /<p\s+id="keel-account-delete-status"\s+className=\{`account-requirement\$\{canDelete \? " ready" : ""\}`\}\s+role="status"\s+aria-live="polite"\s+aria-atomic="true"\s*>\s*<RequirementIcon ready=\{canDelete\} \/>\s*<span>\{requirementText\}<\/span>\s*<\/p>/,
  );

  // Disabled gate expression is unchanged; aria-describedby only explains the
  // unmet requirement and is removed once the button is ready.
  assert.match(
    form,
    /disabled=\{!password\.trim\(\) \|\| !understood \|\| retrying\}\s+aria-describedby=\{\s*canDelete \? undefined : "keel-account-delete-status"\s*\}\s+onClick=\{handleDeleteClick\}/,
  );
  assert.match(
    deletion,
    /disabled=\{!password\.trim\(\) \|\| !understood \|\| retrying\}\s+aria-describedby=\{\s*canDelete \? undefined : "keel-account-delete-status"\s*\}\s+onClick=\{handleDeleteClick\}/,
    "the native disabled gate stays the only interaction guard",
  );
  assert.ok(!form.includes("aria-disabled"));
  // Error stays above the requirement status and actions inside step 3.
  const errorAt = form.indexOf("formError ? (");
  const statusAt = form.indexOf('id="keel-account-delete-status"');
  const actionsAt = form.indexOf('className="settings-actions page-actions"');
  assert.ok(errorAt > 0 && statusAt > errorAt && actionsAt > statusAt);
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
  assert.match(settings, /setPage\("account"\)/);
  assert.match(settings, /<AccountPage/);
  assert.ok(!sections.includes("accountEntry"));
  assert.doesNotMatch(sections, /page:\s*"account"/);
  assert.ok(!settings.includes('openSettingsPage("account")'));
  assert.match(settings, /accountEntry\?:/);
  assert.match(settings, /onAccountShareBack\?:/);
  assert.match(settings, /if \(!accountEntry\) \{\s*return;/);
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
      assert.ok(
        (a as (arg: string | boolean) => string)("App Store").length > 0,
        `${key} en`,
      );
      assert.ok(
        (b as (arg: string | boolean) => string)("App Store").length > 0,
        `${key} zh`,
      );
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
  // Flow redesign copy: step titles, required badge, password hint, dynamic
  // flow preview and the four requirement states stay symmetric and concise.
  assert.equal(en.stepScope, "Choose what to delete");
  assert.equal(zh.stepScope, "选择删除范围");
  assert.equal(en.stepVerify, "Enter password and confirm");
  assert.equal(zh.stepVerify, "输入密码并确认");
  assert.equal(en.stepDelete, "Confirm and delete");
  assert.equal(zh.stepDelete, "最终确认并删除");
  assert.equal(en.required, "Required");
  assert.equal(zh.required, "必填");
  assert.equal(
    en.passwordHint,
    "Enter your password to enable the delete button below.",
  );
  assert.equal(zh.passwordHint, "需要输入密码，下方的删除按钮才会启用。");
  assert.match(en.flowLocal, /final confirmation/i);
  assert.match(en.flowLocal, /can’t go back/i);
  assert.match(zh.flowLocal, /最终确认/);
  assert.match(zh.flowLocal, /不可返回/);
  assert.match(en.flowServer, /choose “Not now”/);
  assert.match(en.flowServer, /starts deleting your account/i);
  assert.match(zh.flowServer, /选择「不去」/);
  assert.match(zh.flowServer, /立即开始删除账号/);
  assert.doesNotMatch(en.flowServer, /\btick\b/i);
  assert.equal(
    en.needBoth,
    "Still needed: enter your password and check “I understand”.",
  );
  assert.equal(zh.needBoth, "还需完成：输入密码并勾选「我明白」。");
  assert.equal(en.needPassword, "Still needed: enter your password.");
  assert.equal(zh.needPassword, "还需完成：输入密码。");
  assert.equal(en.needAgree, "Still needed: check “I understand”.");
  assert.equal(zh.needAgree, "还需完成：勾选「我明白」。");
  assert.equal(en.ready, "Ready. Tap the button below to continue.");
  assert.equal(zh.ready, "条件已满足，点击下方按钮继续。");
  for (const key of [
    "stepScope",
    "stepVerify",
    "stepDelete",
    "required",
    "passwordHint",
    "flowLocal",
    "flowServer",
    "needBoth",
    "needPassword",
    "needAgree",
    "ready",
  ] as const) {
    assert.ok(String(en[key]).length > 0, `${key} en non-empty`);
    assert.ok(String(zh[key]).length > 0, `${key} zh non-empty`);
  }
  assert.ok(en.flowLocal.length < 150);
  assert.ok(zh.flowLocal.length < 60);
  assert.ok(en.flowServer.length < 210);
  assert.ok(zh.flowServer.length < 80);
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
  // Q3 membership copy remains synchronized in both locales.
  const men = MEMBERSHIP_STRINGS.en;
  const mzh = MEMBERSHIP_STRINGS["zh-Hans"];
  assert.match(men.restoreNone, /original account was deleted/);
  assert.match(mzh.restoreNone, /原账号已删除/);
  assert.match(men.errorConflict, /original account was deleted/);
  assert.match(mzh.errorConflict, /原账号已删除/);
  assert.match(men.addressBindingNote, /deleting your server account/i);
  assert.match(mzh.addressBindingNote, /删除服务端账号/);
});

test("deletion CSS uses semantic tokens, reduced motion and mobile touch targets", () => {
  const start = styles.indexOf(".account-sub-card {");
  const gateAt = styles.indexOf(".account-gate {");
  assert.ok(start > 0 && gateAt > start);
  const added = styles.slice(start, gateAt);
  assert.doesNotMatch(added, /#[0-9a-f]{3,8}\b|rgba?\(/i);
  assert.match(added, /var\(--warn\)/);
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
  // Dialog a11y attributes and focus management.
  assert.match(deletion, /role="dialog"/);
  assert.match(deletion, /aria-modal="true"/);
  assert.match(deletion, /aria-labelledby="keel-account-delete-confirm-title"/);
  assert.match(deletion, /aria-labelledby="keel-account-delete-cancel-sub-title"/);
  assert.match(deletion, /useDialogFocus\(confirming, dialogRef, closeConfirm, "\.account-confirm-cancel"\)/);
  assert.match(deletion, /deleteButtonRef\.current\?\.focus\(\)/);
  // Bug 4: the two scope choices are large cards with a prominent radio mark.
  assert.match(styles, /\.account-radio \{[\s\S]*?min-height: 68px;/);
  assert.match(
    styles,
    /\.account-radio input\[type="radio"\] \{[\s\S]*?width: 26px;[\s\S]*?height: 26px;/,
  );
  assert.match(styles, /\.account-radio\.selected \{[\s\S]*?border-color: var\(--accent\);/);
  // Flow redesign: numbered steps, required badge, checkbox card and live
  // requirement bar use semantic tokens and meet touch-target minimums.
  const flowStart = styles.indexOf(".account-flow-step {");
  const shellStart = styles.indexOf(".account-progress {", flowStart);
  assert.ok(flowStart > 0 && shellStart > flowStart);
  const flowCss = styles.slice(flowStart, shellStart);
  assert.doesNotMatch(flowCss, /#[0-9a-f]{3,8}\b|rgba?\(/i);
  assert.match(
    styles,
    /\.account-flow \{\s*display: block;\s*min-width: 0;\s*\}/,
  );
  assert.match(
    styles,
    /\.account-flow-step \{[\s\S]*?gap: 12px;[\s\S]*?margin-top: 20px;/,
  );
  assert.match(
    styles,
    /\.account-step-num \{[\s\S]*?width: 24px;[\s\S]*?height: 24px;[\s\S]*?background: var\(--accent-dim\);[\s\S]*?color: var\(--accent-ink\);/,
  );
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
  assert.match(
    styles,
    /\.account-requirement \{[\s\S]*?border: 1px solid var\(--line\);[\s\S]*?color: var\(--text\);/,
  );
  assert.match(
    styles,
    /\.account-requirement\.ready \{[\s\S]*?border-color: var\(--accent-border\);[\s\S]*?background: var\(--accent-dim\);[\s\S]*?color: var\(--accent-ink\);/,
  );
});
