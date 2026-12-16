import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  clearMarkedClipboard,
  copySecretText,
  markCopiedClipboard,
  mnemonicClipboardText,
  UNTRUSTED_CLIPBOARD_MARK,
} from "../src/exportSecret.ts";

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
// JSX: every way out ends the export reason and drops the clipboard marker.
const PAGE = readFileSync(
  new URL("../src/ExportSecretPage.tsx", import.meta.url),
  "utf8",
);

test("finish and unmount both end the export reason", () => {
  const endings = PAGE.match(/vaultSecretPreviewEnd\?\.\(\)/g) ?? [];
  assert.ok(endings.length >= 2, "finish and unmount must both call end");
  const cleanup = PAGE.slice(
    PAGE.indexOf("Any unmount that does not go through"),
  );
  assert.match(cleanup, /if \(!endedRef\.current\)/);
  assert.match(cleanup, /vaultSecretPreviewEnd/);
  assert.match(cleanup, /clearMarkedClipboard/);
});

test("results landing after exit cannot reopen the flow", () => {
  const guards = PAGE.match(/if \(endedRef\.current\)/g) ?? [];
  assert.ok(
    guards.length >= 3,
    "begin, export and copy awaits each check the exit flag",
  );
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
