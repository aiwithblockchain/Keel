import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { createBackRouter } from "../src/backRouter.ts";
import {
  EXPORT_CLIPBOARD_CLEAR_MS,
  EXPORT_CLIPBOARD_RETRY_DELAYS_MS,
  clearMarkedClipboard,
  commitExportCopyMark,
  copySecretText,
  createExportClipboardCleanupManager,
  createExportCopyAttemptGuard,
  isTrustedClipboardMark,
  markCopiedClipboard,
  mnemonicClipboardText,
  UNTRUSTED_CLIPBOARD_MARK,
  type ClipboardMarkClient,
} from "../src/exportSecret.ts";
import { STRINGS } from "../src/i18n.ts";

// Synthetic words; never a real recovery phrase.
const WORDS = [
  "alpha",
  "bravo",
  "charlie",
  "delta",
  "echo",
  "foxtrot",
  "golf",
  "hotel",
  "india",
  "juliet",
  "kilo",
  "lima",
];

// Source assertions pin the exit wiring that no unit test can reach through
// JSX: every way out ends the export reason; explicit exits clear the marked
// clipboard immediately while sensitive exits defer cleanup to the manager.
const PAGE = readFileSync(
  new URL("../src/ExportSecretPage.tsx", import.meta.url),
  "utf8",
);
const STYLES = readFileSync(
  new URL("../src/styles.css", import.meta.url),
  "utf8",
);
const APP = readFileSync(
  new URL("../src/KeelApp.tsx", import.meta.url),
  "utf8",
);
const EXPORT_SOURCE = readFileSync(
  new URL("../src/exportSecret.ts", import.meta.url),
  "utf8",
);

// Clearly synthetic placeholders; never a real recovery phrase.
const SYNTHETIC_24 = Array.from(
  { length: 24 },
  (_, index) => `word${String.fromCharCode(97 + index).repeat(4)}`,
);

function cssRule(selector: string): string {
  const start = STYLES.indexOf(`${selector} {`);
  assert.ok(start >= 0, `missing CSS rule ${selector}`);
  const open = STYLES.indexOf("{", start);
  let depth = 0;
  for (let index = open; index < STYLES.length; index += 1) {
    if (STYLES[index] === "{") depth += 1;
    if (STYLES[index] === "}") {
      depth -= 1;
      if (depth === 0) {
        return STYLES.slice(open + 1, index);
      }
    }
  }
  throw new Error(`unterminated CSS rule ${selector}`);
}

function sourceBetween(startMarker: string, endMarker: string): string {
  const start = PAGE.indexOf(startMarker);
  assert.ok(start >= 0, `missing source marker: ${startMarker}`);
  const end = PAGE.indexOf(endMarker, start);
  assert.ok(end > start, `missing source end marker: ${endMarker}`);
  return PAGE.slice(start, end);
}

test("finish and unmount both end the export reason without clearing clipboard on unmount", () => {
  const endings = PAGE.match(/vaultSecretPreviewEnd\?\.\(\)/g) ?? [];
  assert.ok(endings.length >= 2, "finish and unmount must both call end");
  const cleanup = sourceBetween(
    "// Any unmount that does not go through",
    "// Backgrounding or locking",
  );
  assert.match(cleanup, /if \(!endedRef\.current\)/);
  assert.match(cleanup, /vaultSecretPreviewEnd/);
  assert.doesNotMatch(cleanup, /clearMarkedClipboard|clearNow/);
});

test("results landing after exit cannot reopen the flow", () => {
  const guards = PAGE.match(/if \(endedRef\.current\)/g) ?? [];
  assert.ok(
    guards.length >= 2,
    "begin and export awaits each check the exit flag",
  );
  const copy = sourceBetween("async function copySecret()", "const revealed =");
  assert.match(copy, /ended: endedRef\.current,/);
  assert.match(copy, /explicitExit: explicitExitRef\.current,/);
  assert.match(copy, /isCurrent: exportCopyAttempts\.isCurrent\(attempt\),/);
});

test("mnemonic clipboard text joins words without indices", () => {
  const text = mnemonicClipboardText(WORDS);
  assert.equal(text, WORDS.join(" "));
  assert.ok(!/\d/.test(text), "grid indices must not reach the clipboard");
});

test("the copy mark is taken when the shell provides it", async () => {
  let calls = 0;
  const mark = await markCopiedClipboard({
    clipboardMark: async () => {
      calls += 1;
      return "42";
    },
  });
  assert.equal(mark, "42");
  assert.equal(calls, 1);
});

test("an absent or failed mark yields nothing to clear", async () => {
  assert.equal(await markCopiedClipboard({}), null);
  assert.equal(
    await markCopiedClipboard({
      clipboardMark: async () => {
        throw new Error("unavailable");
      },
    }),
    null,
  );
});

test("an untrusted marker is never used for a later comparison", async () => {
  assert.equal(
    await markCopiedClipboard({
      clipboardMark: async () => UNTRUSTED_CLIPBOARD_MARK,
    }),
    null,
  );
  assert.equal(
    await markCopiedClipboard({ clipboardMark: async () => "" }),
    null,
  );
});

test("clearing passes a trusted mark through and reports the result", async () => {
  const seen: string[] = [];
  const cleared = await clearMarkedClipboard(
    {
      clipboardClearIfUnchanged: async (mark) => {
        seen.push(mark);
        return true;
      },
    },
    "42",
  );
  assert.equal(cleared, true);
  assert.deepEqual(seen, ["42"]);

  const kept = await clearMarkedClipboard(
    { clipboardClearIfUnchanged: async () => false },
    "42",
  );
  assert.equal(kept, false);
});

test("no clear call happens without a trusted mark", async () => {
  let calls = 0;
  const client = {
    clipboardClearIfUnchanged: async () => {
      calls += 1;
      return true;
    },
  };
  for (const mark of [
    null,
    undefined,
    UNTRUSTED_CLIPBOARD_MARK,
    "",
  ] as const) {
    assert.equal(await clearMarkedClipboard(client, mark), false);
  }
  assert.equal(calls, 0);
});

test("a refused clear is silent, never an error", async () => {
  assert.equal(
    await clearMarkedClipboard(
      {
        clipboardClearIfUnchanged: async () => {
          throw new Error("refused");
        },
      },
      "42",
    ),
    false,
  );
  assert.equal(await clearMarkedClipboard({}, "42"), false);
});

function createFakeClock(start = 1_000) {
  let now = start;
  let nextId = 1;
  const timers = new Map<number, { at: number; callback: () => void }>();
  return {
    now: () => now,
    setTimeout(callback: () => void, delayMs: number) {
      const id = nextId;
      nextId += 1;
      timers.set(id, { at: now + delayMs, callback });
      return id;
    },
    clearTimeout(handle: unknown) {
      timers.delete(handle as number);
    },
    advance(ms: number) {
      const target = now + ms;
      while (true) {
        let next: { id: number; at: number; callback: () => void } | null =
          null;
        for (const [id, timer] of timers) {
          if (
            timer.at <= target &&
            (next === null || timer.at < next.at)
          ) {
            next = { id, at: timer.at, callback: timer.callback };
          }
        }
        if (next === null) {
          break;
        }
        timers.delete(next.id);
        now = next.at;
        next.callback();
      }
      now = target;
    },
    timerCount: () => timers.size,
  };
}

const FAKE_CLIENT: ClipboardMarkClient = {};

function managerWithFakeClock(
  clock: ReturnType<typeof createFakeClock>,
) {
  const cleared: string[] = [];
  const manager = createExportClipboardCleanupManager({
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    clear: async (_client, mark) => {
      cleared.push(mark);
      return true;
    },
  });
  return { manager, cleared };
}

test("suspended clipboard cleanup stays pending and does not clear immediately", async () => {
  const clock = createFakeClock();
  const { manager, cleared } = managerWithFakeClock(clock);
  manager.noteCopied(FAKE_CLIENT, "mark-1", clock.now());
  assert.equal(manager.hasPending(), true);
  manager.suspend();
  assert.equal(clock.timerCount(), 0);
  assert.deepEqual(cleared, []);
  clock.advance(EXPORT_CLIPBOARD_CLEAR_MS + 5_000);
  assert.deepEqual(cleared, []);
  assert.equal(manager.hasPending(), true);
  manager.resume();
  assert.deepEqual(cleared, ["mark-1"]);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(manager.hasPending(), false);
});

test("an active copy clears at the 60s wall-clock deadline", async () => {
  const clock = createFakeClock(50_000);
  const { manager, cleared } = managerWithFakeClock(clock);
  manager.noteCopied(FAKE_CLIENT, "mark-active", clock.now());
  clock.advance(EXPORT_CLIPBOARD_CLEAR_MS - 1);
  assert.deepEqual(cleared, []);
  clock.advance(1);
  assert.deepEqual(cleared, ["mark-active"]);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(manager.hasPending(), false);
});

test("resume before the deadline re-arms the remaining wait", async () => {
  const clock = createFakeClock(10_000);
  const { manager, cleared } = managerWithFakeClock(clock);
  manager.noteCopied(FAKE_CLIENT, "mark-2", clock.now());
  manager.suspend();
  clock.advance(20_000);
  manager.resume();
  assert.deepEqual(cleared, []);
  clock.advance(EXPORT_CLIPBOARD_CLEAR_MS - 20_000 - 1);
  assert.deepEqual(cleared, []);
  clock.advance(1);
  assert.deepEqual(cleared, ["mark-2"]);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(manager.hasPending(), false);
});

test("a second copy replaces the mark/deadline and cancels the old timer", async () => {
  const clock = createFakeClock(0);
  const { manager, cleared } = managerWithFakeClock(clock);
  manager.noteCopied(FAKE_CLIENT, "first", clock.now());
  clock.advance(30_000);
  manager.noteCopied(FAKE_CLIENT, "second", clock.now());
  clock.advance(30_000);
  assert.deepEqual(cleared, []);
  clock.advance(29_999);
  assert.deepEqual(cleared, []);
  clock.advance(1);
  assert.deepEqual(cleared, ["second"]);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(manager.hasPending(), false);
});

test("null or untrusted marks never schedule a clear and replace old pending state", () => {
  const clock = createFakeClock(0);
  const { manager, cleared } = managerWithFakeClock(clock);
  for (const mark of [null, undefined, "", UNTRUSTED_CLIPBOARD_MARK]) {
    manager.noteCopied(FAKE_CLIENT, mark, clock.now());
    assert.equal(manager.hasPending(), false);
    assert.equal(clock.timerCount(), 0);
  }
  assert.equal(isTrustedClipboardMark("42"), true);
  assert.equal(isTrustedClipboardMark(""), false);
  assert.equal(isTrustedClipboardMark(UNTRUSTED_CLIPBOARD_MARK), false);
  manager.noteCopied(FAKE_CLIENT, "first", clock.now());
  assert.equal(manager.hasPending(), true);
  manager.noteCopied(FAKE_CLIENT, UNTRUSTED_CLIPBOARD_MARK, clock.now());
  assert.equal(manager.hasPending(), false);
  assert.equal(clock.timerCount(), 0);
  clock.advance(EXPORT_CLIPBOARD_CLEAR_MS);
  assert.deepEqual(cleared, []);
});

test("explicit clearNow is immediate and fire-and-forget", async () => {
  const clock = createFakeClock(0);
  const seen: string[] = [];
  let release!: (value: boolean) => void;
  const manager = createExportClipboardCleanupManager({
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    clear: (_client, mark) => {
      seen.push(mark);
      return new Promise<boolean>((resolve) => {
        release = resolve;
      });
    },
  });
  manager.noteCopied(FAKE_CLIENT, "explicit-mark", clock.now());
  assert.equal(manager.clearNow(FAKE_CLIENT), true);
  assert.deepEqual(seen, ["explicit-mark"]);
  assert.equal(manager.hasPending(), true, "pending stays until the clear proves true");
  assert.equal(clock.timerCount(), 0);
  release(true);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(manager.hasPending(), false);
  clock.advance(EXPORT_CLIPBOARD_CLEAR_MS);
  assert.deepEqual(seen, ["explicit-mark"]);
});

test("explicit clearNow uses the marked CAS clear immediately", async () => {
  const clock = createFakeClock(0);
  const cleared: string[] = [];
  const client: ClipboardMarkClient = {
    clipboardClearIfUnchanged: async (mark) => {
      cleared.push(mark);
      return true;
    },
  };
  const manager = createExportClipboardCleanupManager({
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
  });
  manager.noteCopied(client, "back-mark", clock.now());
  assert.equal(manager.clearNow(client), true);
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(cleared, ["back-mark"]);
  assert.equal(manager.hasPending(), false);
});

test("cleanup leaves a newer unmatched clipboard value alone", async () => {
  const clock = createFakeClock(0);
  const clipboard = { value: "first" };
  const clears: string[] = [];
  const manager = createExportClipboardCleanupManager({
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    clear: async (_client, mark) => {
      clears.push(mark);
      if (clipboard.value !== mark) {
        return false;
      }
      clipboard.value = "";
      return true;
    },
  });
  manager.noteCopied(FAKE_CLIENT, "first", clock.now());
  clipboard.value = "user-new-copy";
  clock.advance(EXPORT_CLIPBOARD_CLEAR_MS);
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(clears, ["first"]);
  assert.equal(clipboard.value, "user-new-copy");
  assert.equal(manager.hasPending(), true, "a false CAS result keeps a retry pending");

  manager.noteCopied(FAKE_CLIENT, "second", clock.now());
  clipboard.value = "second";
  clock.advance(EXPORT_CLIPBOARD_CLEAR_MS);
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(clears, ["first", "second"]);
  assert.equal(clipboard.value, "");
  assert.equal(manager.hasPending(), false);
});

test("a failed clear keeps pending and retries with the backoff schedule until success", async () => {
  const clock = createFakeClock(0);
  const delays: number[] = [];
  let attempts = 0;
  const manager = createExportClipboardCleanupManager({
    now: clock.now,
    setTimeout(callback, delayMs) {
      delays.push(delayMs);
      return clock.setTimeout(callback, delayMs);
    },
    clearTimeout: clock.clearTimeout,
    clear: async () => {
      attempts += 1;
      return attempts >= 3;
    },
  });
  manager.noteCopied(FAKE_CLIENT, "retry-mark", clock.now());
  delays.length = 0;
  clock.advance(EXPORT_CLIPBOARD_CLEAR_MS);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(attempts, 1);
  assert.equal(manager.hasPending(), true);
  assert.equal(clock.timerCount(), 1);
  assert.deepEqual(delays, [EXPORT_CLIPBOARD_RETRY_DELAYS_MS[0]]);

  clock.advance(EXPORT_CLIPBOARD_RETRY_DELAYS_MS[0] - 1);
  await Promise.resolve();
  assert.equal(attempts, 1);
  clock.advance(1);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(attempts, 2);
  assert.equal(manager.hasPending(), true);
  assert.equal(clock.timerCount(), 1);
  assert.deepEqual(delays, [
    EXPORT_CLIPBOARD_RETRY_DELAYS_MS[0],
    EXPORT_CLIPBOARD_RETRY_DELAYS_MS[1],
  ]);

  clock.advance(EXPORT_CLIPBOARD_RETRY_DELAYS_MS[1]);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(attempts, 3);
  assert.equal(manager.hasPending(), false);
  assert.equal(clock.timerCount(), 0);
});

test("a rejected clear retries with backoff and clears once the shell recovers", async () => {
  const clock = createFakeClock(0);
  let attempts = 0;
  const manager = createExportClipboardCleanupManager({
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    clear: async () => {
      attempts += 1;
      if (attempts === 1) {
        throw new Error("refused");
      }
      return true;
    },
  });
  manager.noteCopied(FAKE_CLIENT, "reject-mark", clock.now());
  clock.advance(EXPORT_CLIPBOARD_CLEAR_MS);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(attempts, 1);
  assert.equal(manager.hasPending(), true);
  assert.equal(clock.timerCount(), 1);
  clock.advance(EXPORT_CLIPBOARD_RETRY_DELAYS_MS[0]);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(attempts, 2);
  assert.equal(manager.hasPending(), false);
  assert.equal(clock.timerCount(), 0);
});

test("a failed explicit clearNow retains pending and retries later", async () => {
  const clock = createFakeClock(0);
  let attempts = 0;
  const manager = createExportClipboardCleanupManager({
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    clear: async () => {
      attempts += 1;
      return attempts >= 2;
    },
  });
  manager.noteCopied(FAKE_CLIENT, "now-mark", clock.now());
  assert.equal(manager.clearNow(FAKE_CLIENT), true);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(attempts, 1);
  assert.equal(manager.hasPending(), true);
  assert.equal(clock.timerCount(), 1);
  clock.advance(EXPORT_CLIPBOARD_RETRY_DELAYS_MS[0]);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(attempts, 2);
  assert.equal(manager.hasPending(), false);
  assert.equal(clock.timerCount(), 0);
});

test("suspending during retry backoff pauses retries until resume", async () => {
  const clock = createFakeClock(0);
  let attempts = 0;
  const manager = createExportClipboardCleanupManager({
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    clear: async () => {
      attempts += 1;
      return attempts >= 2;
    },
  });
  manager.noteCopied(FAKE_CLIENT, "pause-mark", clock.now());
  clock.advance(EXPORT_CLIPBOARD_CLEAR_MS);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(attempts, 1);
  assert.equal(manager.hasPending(), true);
  assert.equal(clock.timerCount(), 1);

  manager.suspend();
  assert.equal(clock.timerCount(), 0);
  clock.advance(EXPORT_CLIPBOARD_RETRY_DELAYS_MS[0] + 10_000);
  await Promise.resolve();
  assert.equal(attempts, 1);
  assert.equal(manager.hasPending(), true);
  manager.resume();
  assert.equal(attempts, 2);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(manager.hasPending(), false);
});

test("a new copy supersedes an in-flight failed clear without scheduling stale retries", async () => {
  const clock = createFakeClock(0);
  const resolvers: Array<(value: boolean) => void> = [];
  const calls: string[] = [];
  const manager = createExportClipboardCleanupManager({
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    clear: (_client, mark) => {
      calls.push(mark);
      return new Promise<boolean>((resolve) => {
        resolvers.push(resolve);
      });
    },
  });
  manager.noteCopied(FAKE_CLIENT, "old", clock.now());
  assert.equal(manager.clearNow(FAKE_CLIENT), true);
  assert.deepEqual(calls, ["old"]);
  manager.noteCopied(FAKE_CLIENT, "new", 1_000);
  const oldResolve = resolvers.shift();
  assert.ok(oldResolve);
  oldResolve(false);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(manager.hasPending(), true);
  assert.equal(clock.timerCount(), 1, "only the new copy deadline timer remains");

  clock.advance(EXPORT_CLIPBOARD_CLEAR_MS + 1_000);
  assert.deepEqual(calls, ["old", "new"]);
  const newResolve = resolvers.shift();
  assert.ok(newResolve);
  newResolve(true);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(manager.hasPending(), false);
  assert.equal(clock.timerCount(), 0);
});

test("failed clear retries stop after the bounded backoff schedule", async () => {
  const clock = createFakeClock(0);
  let attempts = 0;
  const manager = createExportClipboardCleanupManager({
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    clear: async () => {
      attempts += 1;
      return false;
    },
  });
  manager.noteCopied(FAKE_CLIENT, "never-cleared", clock.now());
  clock.advance(EXPORT_CLIPBOARD_CLEAR_MS);
  for (const delay of EXPORT_CLIPBOARD_RETRY_DELAYS_MS) {
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(manager.hasPending(), true);
    clock.advance(delay);
  }
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(attempts, 1 + EXPORT_CLIPBOARD_RETRY_DELAYS_MS.length);
  assert.equal(manager.hasPending(), false);
  assert.equal(clock.timerCount(), 0);
});

test("an older copy attempt completing after a newer one cannot replace the newer mark", async () => {
  const clock = createFakeClock(0);
  const { manager, cleared } = managerWithFakeClock(clock);
  const guard = createExportCopyAttemptGuard();
  const older = guard.begin();
  const newer = guard.begin();
  const newerOutcome = commitExportCopyMark({
    client: FAKE_CLIENT,
    cleanup: manager,
    mark: "mark-newer",
    copiedAt: clock.now(),
    ended: false,
    explicitExit: false,
    isCurrent: guard.isCurrent(newer),
  });
  const olderOutcome = commitExportCopyMark({
    client: FAKE_CLIENT,
    cleanup: manager,
    mark: "mark-older",
    copiedAt: clock.now() - 1_000,
    ended: false,
    explicitExit: false,
    isCurrent: guard.isCurrent(older),
  });
  assert.equal(newerOutcome, "noted");
  assert.equal(olderOutcome, "stale");
  assert.equal(manager.hasPending(), true);
  clock.advance(EXPORT_CLIPBOARD_CLEAR_MS);
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(cleared, ["mark-newer"]);
  assert.equal(manager.hasPending(), false);
});

test("an explicit exit commits a late copy marker through the immediate CAS clear", async () => {
  const cleared: string[] = [];
  const client: ClipboardMarkClient = {
    clipboardClearIfUnchanged: async (mark) => {
      cleared.push(mark);
      return true;
    },
  };
  const clock = createFakeClock(0);
  const { manager, cleared: timed } = managerWithFakeClock(clock);
  const guard = createExportCopyAttemptGuard();
  const attempt = guard.begin();
  const outcome = commitExportCopyMark({
    client,
    cleanup: manager,
    mark: "late-mark",
    copiedAt: clock.now(),
    ended: true,
    explicitExit: true,
    isCurrent: guard.isCurrent(attempt),
  });
  assert.equal(outcome, "cleared");
  assert.equal(manager.hasPending(), false);
  await Promise.resolve();
  assert.deepEqual(cleared, ["late-mark"]);
  clock.advance(EXPORT_CLIPBOARD_CLEAR_MS);
  await Promise.resolve();
  assert.deepEqual(timed, []);
});

test("a stale copy completion cannot clear the current marker after exit", async () => {
  const cleared: string[] = [];
  const client: ClipboardMarkClient = {
    clipboardClearIfUnchanged: async (mark) => {
      cleared.push(mark);
      return true;
    },
  };
  const clock = createFakeClock(0);
  const { manager } = managerWithFakeClock(clock);
  const guard = createExportCopyAttemptGuard();
  const older = guard.begin();
  guard.begin();
  const outcome = commitExportCopyMark({
    client,
    cleanup: manager,
    mark: "stale-late-mark",
    copiedAt: clock.now(),
    ended: true,
    explicitExit: true,
    isCurrent: guard.isCurrent(older),
  });
  assert.equal(outcome, "stale");
  await Promise.resolve();
  assert.deepEqual(cleared, []);
  assert.equal(manager.hasPending(), false);
});

test("a sensitive exit keeps a late copy marker in the manager", async () => {
  const clock = createFakeClock(0);
  const { manager, cleared } = managerWithFakeClock(clock);
  const guard = createExportCopyAttemptGuard();
  const attempt = guard.begin();
  const outcome = commitExportCopyMark({
    client: FAKE_CLIENT,
    cleanup: manager,
    mark: "sensitive-late-mark",
    copiedAt: clock.now(),
    ended: true,
    explicitExit: false,
    isCurrent: guard.isCurrent(attempt),
  });
  assert.equal(outcome, "noted");
  assert.equal(manager.hasPending(), true);
  clock.advance(EXPORT_CLIPBOARD_CLEAR_MS);
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(cleared, ["sensitive-late-mark"]);
  assert.equal(manager.hasPending(), false);
});

test("copy falls back to the legacy path when the write rejects", async () => {
  let legacyText = "";
  const outcome = await copySecretText("secret", {
    writeText: async () => {
      throw new Error("refused");
    },
    legacyCopy: (text) => {
      legacyText = text;
      return true;
    },
  });
  assert.equal(outcome, "copied");
  assert.equal(legacyText, "secret");
});

test("copy reports failure when both paths fail", async () => {
  const outcome = await copySecretText("secret", {
    writeText: async () => {
      throw new Error("refused");
    },
    legacyCopy: () => false,
  });
  assert.equal(outcome, "failed");
});

test("a stuck clipboard write times out into the legacy path", async () => {
  let legacyText = "";
  const outcome = await copySecretText("secret", {
    writeText: () => new Promise<void>(() => undefined),
    legacyCopy: (text) => {
      legacyText = text;
      return true;
    },
    writeTimeoutMs: 5,
  });
  assert.equal(outcome, "copied");
  assert.equal(legacyText, "secret");
});

test("export revealed copy lands in both locales and retires leaveNotice", () => {
  const en = STRINGS.en.exportSecret;
  const zh = STRINGS["zh-Hans"].exportSecret;
  assert.deepEqual(Object.keys(en).sort(), Object.keys(zh).sort());
  assert.ok(!("leaveNotice" in en));
  assert.ok(!("leaveNotice" in zh));
  assert.equal(en.warningRisk, "Anyone with this can control your identity and wallet.");
  assert.equal(zh.warningRisk, "任何人拿到这些内容，都能控制你的身份和钱包。");
  assert.equal(en.autoHideIn(60), "Hides in 60s");
  assert.equal(zh.autoHideIn(60), "60 秒后自动隐藏");
  assert.equal(en.autoHideIn(8), "Hides in 8s");
  assert.equal(zh.autoHideIn(8), "8 秒后自动隐藏");
  assert.equal(
    en.autoHideImmediate,
    "Going back, leaving, locking, or switching apps clears this page immediately",
  );
  assert.equal(zh.autoHideImmediate, "返回、离开、锁屏或切到后台会立即清除本页内容");
  assert.equal(
    en.copyHintMnemonic,
    "Copies words only, without numbers. Don’t paste into chats, email, or notes.",
  );
  assert.equal(
    zh.copyHintMnemonic,
    "仅复制单词，不含编号；不要粘贴到聊天、邮件或笔记。",
  );
  assert.equal(en.noPasteHint, "Don’t paste into chats, email, or notes.");
  assert.equal(zh.noPasteHint, "不要粘贴到聊天、邮件或笔记。");
  assert.equal(en.done, "Done & clear");
  assert.equal(zh.done, "完成并清除");
  assert.equal(en.backAndClear, "Back and clear");
  assert.equal(zh.backAndClear, "返回并清除");
  assert.equal(en.wordLabel(3, "sample"), "Word 3: sample");
  assert.equal(zh.wordLabel(3, "sample"), "第 3 个词：sample");
  for (const text of [
    en.copiedWarning,
    en.copyHintMnemonic,
    en.noPasteHint,
    zh.copiedWarning,
    zh.copyHintMnemonic,
    zh.noPasteHint,
  ]) {
    assert.doesNotMatch(text, /自动清除|auto-clear|cleared automatically/i);
  }
});

test("finish clears plaintext before preview end and only explicit exits clear clipboard", () => {
  const finish = sourceBetween("const finish = useCallback", "// Any unmount");
  const clearSecret = finish.indexOf("setSecret(null)");
  const clearWords = finish.indexOf("setWords(null)");
  const clearPassword = finish.indexOf('setPassword("")');
  const explicitClear = finish.indexOf(
    "exportClipboardCleanup.clearNow(core)",
  );
  const previewEnd = finish.indexOf("core.vaultSecretPreviewEnd?.()");
  const close = finish.indexOf("onClose()");
  assert.ok(clearSecret >= 0 && clearWords >= 0 && clearPassword >= 0);
  assert.ok(explicitClear >= 0 && previewEnd >= 0 && close >= 0);
  assert.ok(clearSecret < previewEnd && clearWords < previewEnd);
  assert.ok(clearPassword < previewEnd);
  assert.ok(explicitClear > clearPassword && explicitClear < previewEnd);
  assert.ok(previewEnd < close);
  assert.match(
    finish,
    /if \(explicitExit\) \{[\s\S]*?exportClipboardCleanup\.clearNow\(core\);/,
  );
  assert.doesNotMatch(finish, /clearMarkedClipboard\(core, mark\)/);
  assert.match(
    finish,
    /const finishExplicit = useCallback\(\(\) => finish\(true\), \[finish\]\);/,
  );
  assert.match(
    finish,
    /const finishSensitive = useCallback\(\(\) => finish\(false\), \[finish\]\);/,
  );
  assert.doesNotMatch(
    finish,
    /await\s+(?:exportClipboardCleanup\.clearNow|core\.vaultSecretPreviewEnd|onClose)/,
  );
  assert.match(finish, /clearInterval\(countdownTimer\.current\)/);
});

test("background, lock, and hidden visibility all pass through finish", () => {
  const effect = sourceBetween("// Backgrounding or locking", "useDialogFocus(");
  assert.match(effect, /core\.subscribeUiEvent\("app-locked", closeIfSensitive\)/);
  assert.match(
    effect,
    /platform\.subscribeAppState\(\(state\) => \{\s*if \(state !== "active"\) \{\s*closeIfSensitive\(\);/,
  );
  assert.match(
    effect,
    /if \(document\.visibilityState === "hidden"\) \{\s*closeIfSensitive\(\);/,
  );
  assert.match(effect, /if \(stageRef\.current !== "intro"\) \{\s*finishSensitive\(\);/);
  assert.doesNotMatch(effect, /clearNow|clearMarkedClipboard/);
});

test("revealed warning shows both lines once with page-bg top safe area", () => {
  const warning = sourceBetween(
    '<div className="export-warning" role="alert">',
    '<div className="export-head">',
  );
  assert.match(warning, /\{copy\.warningBar\}/);
  assert.match(warning, /\{copy\.warningRisk\}/);
  assert.doesNotMatch(warning, /role="alert"[\s\S]*role="alert"/);
  const screenRule = cssRule(".export-screen.revealed");
  assert.match(screenRule, /padding-top:\s*env\(safe-area-inset-top\)/);
  assert.match(screenRule, /background:\s*var\(--bg\)/);
  const warningRule = cssRule(".export-warning");
  assert.doesNotMatch(warningRule, /env\(safe-area-inset-top\)/);
  assert.match(warningRule, /background:\s*var\(--danger-bg\)/);
  assert.match(warningRule, /border-bottom:\s*1px solid var\(--danger-border\)/);
  assert.match(warningRule, /color:\s*var\(--danger-ink\)/);
  const warningIcon = cssRule(".export-warning-icon");
  assert.match(warningIcon, /width:\s*28px/);
  assert.match(warningIcon, /height:\s*28px/);
  const warningStrong = cssRule(".export-warning-copy strong");
  assert.match(warningStrong, /font-size:\s*13\.5px/);
  assert.match(warningStrong, /font-weight:\s*700/);
  const risk = cssRule(".export-warning-risk");
  assert.match(risk, /font-size:\s*11\.5px/);
  assert.match(risk, /color:\s*var\(--text-body\)/);
});

test("back button is 44px with the clear label", () => {
  assert.match(
    PAGE,
    /className="export-back"[\s\S]*?aria-label=\{copy\.backAndClear\}[\s\S]*?onClick=\{finishExplicit\}/,
  );
  const back = cssRule(".export-back");
  assert.match(back, /width:\s*44px/);
  assert.match(back, /height:\s*44px/);
  assert.match(back, /background:\s*transparent/);
  assert.match(back, /border:\s*0/);
});

test("countdown uses one 60s auto-hide timeout and a separate display interval", () => {
  const submit = sourceBetween("async function submitPassword()", "function showToast");
  assert.match(submit, /const deadline = Date\.now\(\) \+ EXPORT_AUTO_HIDE_MS/);
  assert.match(submit, /countdownDeadline\.current = deadline/);
  assert.match(submit, /setCountdownSeconds\(AUTO_HIDE_SECONDS\)/);
  assert.match(submit, /setAnnouncementSeconds\(AUTO_HIDE_SECONDS\)/);
  assert.match(submit, /countdownTimer\.current = setInterval\(\(\) => \{/);
  assert.match(submit, /Math\.ceil\(\(target - Date\.now\(\)\) \/ 1000\)/);
  assert.match(submit, /setCountdownSeconds\(remaining\)/);
  assert.match(submit, /if \(remaining <= COUNTDOWN_WARN_SECONDS && !countdownWarned\.current\)/);
  assert.match(submit, /setAnnouncementSeconds\(COUNTDOWN_WARN_SECONDS\)/);
  assert.match(submit, /setInterval\(\(\) => \{[\s\S]*?if \(endedRef\.current\) \{\s*return;\s*\}[\s\S]*?\}, 1000\)/);
  const autoHide = submit.match(/setTimeout\(\(\) => \{[\s\S]*?finishSensitive\(\);[\s\S]*?\}, EXPORT_AUTO_HIDE_MS\)/g) ?? [];
  assert.equal(autoHide.length, 1, "only the existing auto-hide timeout closes the page");
  assert.match(PAGE, /const countdownWarn = countdownSeconds <= COUNTDOWN_WARN_SECONDS/);
  assert.match(PAGE, /className=\{`export-timer\$\{countdownWarn \? " critical" : ""\}`\}/);
  assert.match(PAGE, /width: `\$\{countdownPercent\}%`/);
  assert.match(PAGE, /Math\.min\(100, \(countdownSeconds \/ AUTO_HIDE_SECONDS\) \* 100\)/);
  const cleanup = sourceBetween(
    "// Any unmount that does not go through",
    "// Backgrounding or locking",
  );
  assert.match(cleanup, /clearInterval\(countdownTimer\.current\)/);
  assert.match(cleanup, /countdownTimer\.current = null/);
  assert.match(cleanup, /countdownDeadline\.current = null/);
});

test("copy and toast interactions never reset or extend the countdown", () => {
  const copy = sourceBetween("async function copySecret()", "const revealed =");
  assert.match(copy, /const copiedAt = Date\.now\(\);/);
  assert.match(
    copy,
    /commitExportCopyMark\(\{[\s\S]*?cleanup: exportClipboardCleanup,[\s\S]*?mark,[\s\S]*?copiedAt,/,
  );
  assert.match(
    copy,
    /ended: endedRef\.current,\s*explicitExit: explicitExitRef\.current,\s*isCurrent: exportCopyAttempts\.isCurrent\(attempt\),/,
  );
  assert.doesNotMatch(copy, /clearMarkedClipboard|exportClipboardCleanup\.noteCopied/);
  assert.doesNotMatch(copy, /setTimeout|clipboardTimer|markRef/);
  assert.doesNotMatch(copy, /autoHideTimer|countdownTimer|countdownDeadline|setCountdownSeconds|setAnnouncementSeconds/);
  const toast = sourceBetween("function showToast", "async function copySecret");
  assert.doesNotMatch(toast, /autoHideTimer|countdownTimer|countdownDeadline|setCountdownSeconds|setAnnouncementSeconds/);
  assert.equal((PAGE.match(/copySecretText\(/g) ?? []).length, 1, "copy only runs from the explicit click");
  assert.match(PAGE, /onClick=\{\(\) => void copySecret\(\)\}/);
  const submit = sourceBetween("async function submitPassword()", "function showToast");
  assert.doesNotMatch(submit, /copySecretText|await copySecret|navigator\.clipboard/);
});

test("rapid double-tap copy is blocked while a copy is in flight", () => {
  const copy = sourceBetween("async function copySecret()", "const revealed =");
  assert.match(
    copy,
    /if \(!secret \|\| copyInFlightRef\.current\) \{\s*return;\s*\}/,
  );
  assert.match(
    copy,
    /copyInFlightRef\.current = true;\s*setCopying\(true\);\s*const attempt = exportCopyAttempts\.begin\(\);/,
  );
  assert.match(copy, /finally \{\s*copyInFlightRef\.current = false;/);
  assert.match(copy, /exportCopyAttempts\.isCurrent\(attempt\)/);
  const actions = sourceBetween(
    'className="export-actions action-dock"',
    "</div>\n        </>",
  );
  assert.match(
    actions,
    /className="primary export-copy"[\s\S]*?disabled=\{copying\}[\s\S]*?aria-busy=\{copying \|\| undefined\}[\s\S]*?onClick=\{\(\) => void copySecret\(\)\}/,
  );
});

test("explicit Back/Done/Esc clear now while sensitive exits stay manager-owned", () => {
  assert.match(
    PAGE,
    /className="export-back"[\s\S]*?aria-label=\{copy\.backAndClear\}[\s\S]*?onClick=\{finishExplicit\}/,
  );
  assert.match(
    PAGE,
    /className="secondary export-done"[\s\S]*?onClick=\{finishExplicit\}/,
  );
  assert.match(
    PAGE,
    /useDialogFocus\(\s*true,\s*screenRef,\s*finishExplicit,/,
  );
  const autoHide = sourceBetween(
    "autoHideTimer.current = setTimeout",
    "}, EXPORT_AUTO_HIDE_MS)",
  );
  assert.match(autoHide, /finishSensitive\(\)/);
  const cleanup = sourceBetween(
    "// Any unmount that does not go through",
    "// Backgrounding or locking",
  );
  assert.doesNotMatch(cleanup, /clearMarkedClipboard|clearNow/);
  assert.ok(!PAGE.includes("clipboardTimer"));
  assert.ok(!PAGE.includes("markRef"));
});

test("system and iOS edge back consume the export press first and clear explicitly", () => {
  assert.match(
    PAGE,
    /const finishExplicitRef = useRef\(finishExplicit\);\s*finishExplicitRef\.current = finishExplicit;/,
  );
  const back = sourceBetween(
    "// System and iOS edge-swipe back",
    "// Any unmount",
  );
  assert.match(
    back,
    /if \(backStopRef\.current === null\) \{\s*backStopRef\.current = platform\.subscribeBackButton\(\(\) => \{\s*finishExplicitRef\.current\(\);\s*return true;\s*\}\);\s*\}/,
  );
  assert.match(
    back,
    /const stop = backStopRef\.current;\s*backStopRef\.current = null;\s*stop\?\.\(\);/,
  );
  assert.doesNotMatch(back, /finishSensitive|clearMarkedClipboard/);

  // SettingsScreen mounts earlier and is pushed behind this page; its
  // exportOpenRef branch unmounts without clearing. Edge swipe uses the same
  // LIFO back router dispatcher.
  const settings = readFileSync(
    new URL("../src/SettingsScreen.tsx", import.meta.url),
    "utf8",
  );
  assert.match(
    settings,
    /platform\.subscribeBackButton\(\(\) => \{[\s\S]*?if \(exportOpenRef\.current\) \{\s*setExportKind\(null\);\s*return true;\s*\}/,
  );
  assert.match(settings, /\{exportKind \? \(\s*<ExportSecretPage/);
  assert.match(
    APP,
    /createEdgeSwipeBackController\(\{[\s\S]*?onBack: \(\) => \{\s*runtime\.router\?\.tryDispatch\(\);\s*\},/,
  );
  const router = createBackRouter(() => undefined);
  const order: string[] = [];
  const stopSettings = router.subscribe(() => {
    order.push("settings-fallback");
    return true;
  });
  const stopExport = router.subscribe(() => {
    order.push("export-finish-explicit");
    return true;
  });
  assert.equal(router.tryDispatch(), true);
  assert.deepEqual(order, ["export-finish-explicit"]);
  stopExport();
  assert.equal(router.tryDispatch(), true);
  assert.deepEqual(order, ["export-finish-explicit", "settings-fallback"]);
  stopSettings();
});

test("pending export clipboard cleanup is module-owned and resumes with the app", () => {
  assert.match(
    EXPORT_SOURCE,
    /export const exportClipboardCleanup = createExportClipboardCleanupManager\(\);/,
  );
  assert.match(PAGE, /cleanup: exportClipboardCleanup,/);
  assert.match(PAGE, /exportClipboardCleanup\.clearNow\(core\)/);
  assert.doesNotMatch(PAGE, /exportClipboardCleanup\.noteCopied/);
  assert.match(
    APP,
    /if \(appActiveState && pageVisible\) \{\s*exportClipboardCleanup\.resume\(\);\s*\} else \{\s*exportClipboardCleanup\.suspend\(\);\s*\}/,
  );
  assert.match(APP, /\}, \[appActiveState, pageVisible\]\);/);
});

test("clipboard cleanup never logs or announces secret words", () => {
  assert.doesNotMatch(
    EXPORT_SOURCE,
    /console\.|aria-live|role="status"|announce/i,
  );
  const pageLogs = PAGE.match(/console\.[a-z]+\([^)]*\)/g) ?? [];
  assert.deepEqual(pageLogs, [
    'console.warn("[export] secret preview end failed")',
  ]);
  for (const word of WORDS) {
    for (const line of pageLogs) {
      assert.ok(!line.includes(word));
    }
  }
  const copy = sourceBetween("async function copySecret()", "const revealed =");
  assert.doesNotMatch(copy, /console\.|aria-|announce/i);
  assert.doesNotMatch(PAGE, /aria-live[^>]*>\s*\{[^}]*mark/i);
});

test("countdown exposes a timer role and a separate two-shot polite status", () => {
  assert.match(
    PAGE,
    /className="sr"[\s\S]*?role="status"[\s\S]*?aria-live="polite"[\s\S]*?aria-atomic="true"[\s\S]*?announcementSeconds === null[\s\S]*?copy\.autoHideIn\(announcementSeconds\)/,
  );
  assert.match(
    PAGE,
    /className=\{`export-timer\$\{countdownWarn \? " critical" : ""\}`\}[\s\S]*?role="timer"[\s\S]*?aria-live="off"/,
  );
  const announcements = PAGE.match(/setAnnouncementSeconds\([A-Z_]+\)/g) ?? [];
  assert.deepEqual(announcements, [
    "setAnnouncementSeconds(AUTO_HIDE_SECONDS)",
    "setAnnouncementSeconds(COUNTDOWN_WARN_SECONDS)",
  ]);
  const submit = sourceBetween("async function submitPassword()", "function showToast");
  const interval = sourceBetween("countdownTimer.current = setInterval", "if (autoHideTimer.current !== null)");
  assert.match(interval, /if \(remaining <= COUNTDOWN_WARN_SECONDS && !countdownWarned\.current\)[\s\S]*?setAnnouncementSeconds\(COUNTDOWN_WARN_SECONDS\)/);
  assert.doesNotMatch(interval, /setAnnouncementSeconds\(remaining\)/);
  assert.match(submit, /setAnnouncementSeconds\(AUTO_HIDE_SECONDS\)/);
});

test("word grid CSS keeps 12/24 columns responsive without splitting words", () => {
  const wordsRule = cssRule(".export-words");
  assert.match(wordsRule, /grid-template-columns:\s*repeat\(2, minmax\(0, 1fr\)\)/);
  assert.match(wordsRule, /gap:\s*6px/);
  assert.doesNotMatch(STYLES, /\.export-words\.wide/);
  assert.doesNotMatch(PAGE, /words\.length > 12 \? " wide" : ""/);
  assert.match(PAGE, /words\.length > 12 \? " many" : ""/);

  const cardRule = cssRule(".export-words li");
  assert.match(cardRule, /min-height:\s*42px/);
  assert.match(cardRule, /height:\s*auto/);
  assert.doesNotMatch(cardRule, /(?:^|[;\s])height:\s*42px\s*;/);
  assert.match(cardRule, /border-radius:\s*12px/);
  assert.match(cardRule, /border:\s*1px solid var\(--line\)/);
  assert.match(cardRule, /background:\s*var\(--surface\)/);
  assert.match(cardRule, /padding:\s*0 8px/);

  const wordRule = cssRule(".export-word");
  assert.match(wordRule, /font-family:\s*ui-monospace/);
  assert.match(wordRule, /font-size:\s*15px/);
  assert.match(wordRule, /font-weight:\s*600/);
  assert.match(wordRule, /letter-spacing:\s*0\.005em/);
  assert.match(wordRule, /color:\s*var\(--text\)/);
  assert.match(wordRule, /font-variant-numeric:\s*tabular-nums/);
  assert.match(wordRule, /font-feature-settings:\s*"zero" 1/);
  assert.match(wordRule, /overflow-wrap:\s*anywhere/);
  assert.doesNotMatch(wordRule, /text-transform/);
  assert.doesNotMatch(wordRule, /white-space:\s*nowrap/);

  const indexRule = cssRule(".export-index");
  assert.match(indexRule, /font-size:\s*10px/);
  assert.match(indexRule, /text-align:\s*right/);
  assert.match(indexRule, /color:\s*var\(--text-faint\)/);

  const min375 = STYLES.slice(STYLES.indexOf("@media (min-width: 375px)"), STYLES.indexOf("@media (min-width: 390px)"));
  assert.match(min375, /\.export-words\.many \{[\s\S]*?repeat\(3, minmax\(0, 1fr\)\)/);
  assert.match(min375, /\.export-words\.many \.export-word \{[\s\S]*?font-size:\s*14\.5px/);
  const min390 = STYLES.slice(STYLES.indexOf("@media (min-width: 390px)"), STYLES.indexOf("@media (min-width: 600px)"));
  assert.match(min390, /\.export-words \{[\s\S]*?repeat\(3, minmax\(0, 1fr\)\)/);
  assert.match(min390, /\.export-words\.many \.export-word \{[\s\S]*?font-size:\s*14\.5px/);
  const min600 = STYLES.slice(STYLES.indexOf("@media (min-width: 600px)"), STYLES.indexOf("@media (max-width: 359px)"));
  assert.match(min600, /\.export-words\.many \{[\s\S]*?repeat\(4, minmax\(0, 1fr\)\)/);
  assert.match(min600, /\.export-words\.many \.export-word \{[\s\S]*?font-size:\s*15px/);
  const exportStyles = STYLES.slice(
    STYLES.indexOf(".export-words {"),
    STYLES.indexOf("/* E3 scan overlay."),
  );
  assert.equal((exportStyles.match(/repeat\(4, minmax\(0, 1fr\)\)/g) ?? []).length, 1);

  const narrow = STYLES.slice(STYLES.indexOf("@media (max-width: 359px)"), STYLES.indexOf("/* E3 scan overlay."));
  assert.match(narrow, /\.export-body \{[\s\S]*?padding-left:\s*12px;[\s\S]*?padding-right:\s*12px;/);
  assert.match(PAGE, /String\(index \+ 1\)\.padStart\(2, "0"\)/);
  assert.match(PAGE, /aria-label=\{copy\.wordLabel\(index \+ 1, word\)\}/);
  assert.match(PAGE, /className="export-index" aria-hidden="true"/);
});

test("responsive geometry fits 8-letter synthetic words at 320/360/375/390", () => {
  // Mirrors the CSS breakpoints above; 0.6em is a conservative monospace advance.
  for (const width of [320, 360, 375, 390]) {
    for (const count of [12, 24]) {
      const columns = count > 12
        ? width >= 600 ? 4 : width >= 375 ? 3 : 2
        : width >= 390 ? 3 : 2;
      const pagePadding = width < 360 ? 12 : 16;
      const cardWidth = (width - pagePadding * 2 - (columns - 1) * 6) / columns;
      const wordSpace = cardWidth - 2 - 16 - 14 - 5;
      const fontSize = count > 12 && width >= 375 && width < 600 ? 14.5 : 15;
      const eightLetterWord = fontSize * 0.6 * 8 + fontSize * 0.005 * 8;
      assert.ok(
        wordSpace >= eightLetterWord,
        `${count} words at ${width}px: ${wordSpace.toFixed(1)}px < ${eightLetterWord.toFixed(1)}px`,
      );
    }
  }
});

test("actions keep hints in both branches and toast feedback in a reserved slot", () => {
  const actions = sourceBetween('className="export-actions action-dock"', "</div>\n        </>");
  const copyIndex = actions.indexOf("export-copy");
  const doneIndex = actions.indexOf("export-done");
  assert.ok(copyIndex >= 0 && doneIndex > copyIndex, "Copy is the first action");
  assert.match(actions, /className="primary export-copy"[\s\S]*?copy\.copy/);
  assert.match(actions, /className="secondary export-done"[\s\S]*?copy\.done/);
  assert.match(
    actions,
    /kind === "mnemonic" \? \([\s\S]*?copy\.copyHintMnemonic[\s\S]*?\) : \([\s\S]*?copy\.manualCopyHint[\s\S]*?copy\.noPasteHint/,
  );
  assert.match(actions, /className="toast-slot"/);
  assert.match(actions, /className="export-toast failed" role="alert"/);
  assert.match(actions, /className="export-toast"[\s\S]*?role="status"[\s\S]*?aria-live="polite"/);
  const slot = cssRule(".toast-slot");
  assert.match(slot, /height:\s*28px/);
  assert.match(slot, /min-height:\s*28px/);
  assert.match(slot, /position:\s*relative/);
  assert.match(cssRule(".export-toast"), /position:\s*absolute/);
  const copyRule = cssRule(".export-copy");
  assert.match(copyRule, /min-height:\s*48px/);
  assert.match(copyRule, /border-radius:\s*14px/);
  const doneRule = cssRule(".export-done");
  assert.match(doneRule, /min-height:\s*46px/);
  assert.match(doneRule, /border:\s*1px solid var\(--line-strong\)/);
  assert.match(doneRule, /background:\s*transparent/);
  assert.match(copyRule, /background:\s*var\(--accent\)/);
  assert.match(copyRule, /color:\s*var\(--on-accent\)/);
  const actionsRule = cssRule(".export-actions");
  assert.match(actionsRule, /border-top:\s*1px solid var\(--line\)/);
  assert.match(actionsRule, /flex:\s*none/);
  const dockSafeArea = cssRule(".export-screen.revealed .export-actions");
  assert.match(dockSafeArea, /padding-bottom:\s*calc\(12px \+ var\(--keel-safe-bottom, 0px\)\)/);
  assert.doesNotMatch(actionsRule, /env\(safe-area-inset-bottom\)/);
  const hintRule = cssRule(".export-hint");
  assert.match(hintRule, /font-size:\s*10\.5px/);
  assert.match(hintRule, /line-height:\s*1\.5/);
  assert.doesNotMatch(PAGE, /leaveNotice/);
});

test("critical countdown styles use warn tokens without animation", () => {
  const critical = cssRule(".export-timer.critical");
  assert.match(critical, /border-color:\s*var\(--warn\)/);
  assert.match(critical, /background:\s*var\(--warn-dim\)/);
  for (const selector of [
    ".export-timer.critical .export-timer-row svg",
    ".export-timer.critical .export-timer-count",
    ".export-timer.critical .export-timer-fill",
  ]) {
    assert.match(cssRule(selector), /(?:color|background):\s*var\(--warn-ink\)/);
  }
  const timerRule = cssRule(".export-timer");
  assert.doesNotMatch(timerRule, /animation|transition|@keyframes/);
  const fillRule = cssRule(".export-timer-fill");
  assert.doesNotMatch(fillRule, /animation|transition/);
});

test("mnemonic copy stays space-joined for a 24-word synthetic fixture", () => {
  const text = mnemonicClipboardText(SYNTHETIC_24);
  assert.equal(text, SYNTHETIC_24.join(" "));
  assert.ok(!/\d/.test(text));
  assert.equal(SYNTHETIC_24.length, 24);
});
