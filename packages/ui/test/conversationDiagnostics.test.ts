import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  conversationDiagnosticLine,
  conversationVisibility,
  logConversationDiagnostic,
} from "../src/conversationDiagnostics.ts";

const chatsScreen = readFileSync(
  new URL("../src/ChatsScreen.tsx", import.meta.url),
  "utf8",
);
const diagnosticsSource = readFileSync(
  new URL("../src/conversationDiagnostics.ts", import.meta.url),
  "utf8",
);

test("diagnostic lines contain only counts, time and visibility", () => {
  const line = conversationDiagnosticLine(
    "run_once_done",
    {
      rawCount: 5,
      dedupedCount: 4,
      shownCount: 4,
      visibility: "visible",
    },
    1700000000123,
  );
  assert.equal(
    line,
    "[keel] chats diag event=run_once_done at=1700000000123 rawCount=5 dedupedCount=4 shownCount=4 visibility=visible",
  );
  assert.equal(line.includes("kl1"), false);
});

test("diagnostic lines sanitize invalid event, visibility and timestamp", () => {
  const line = conversationDiagnosticLine(
    "kl1secret" as never,
    {
      rowCount: 3,
      uniqueKeyCount: 2,
      visibility: "kl1peer-title",
    },
    Number.NaN,
  );
  assert.equal(
    line,
    "[keel] chats diag event=unknown at=0 rowCount=3 uniqueKeyCount=2 visibility=prerender",
  );
  assert.equal(line.includes("kl1"), false);
});

test("visibility accepts only visible/hidden and defaults safely", () => {
  assert.equal(conversationVisibility("visible"), "visible");
  assert.equal(conversationVisibility("hidden"), "hidden");
  assert.equal(conversationVisibility("prerender"), "prerender");
  assert.equal(conversationVisibility("kl1peer"), "prerender");
  // Node has no document; browser callers read document.visibilityState.
  assert.equal(conversationVisibility(undefined), "prerender");
  assert.match(
    diagnosticsSource,
    /typeof document === "undefined"\s*\? undefined\s*: document\.visibilityState/,
  );
});

test("diagnostic logging emits one redacted line and swallows sink failures", () => {
  const originalLog = console.log;
  const lines: string[] = [];
  console.log = (...args: unknown[]) => {
    lines.push(args.join(" "));
  };
  try {
    logConversationDiagnostic("render", {
      rowCount: 3,
      uniqueKeyCount: 2,
      visibility: "hidden",
    });
  } finally {
    console.log = originalLog;
  }
  assert.equal(lines.length, 1);
  assert.match(
    lines[0] ?? "",
    /^\[keel\] chats diag event=render at=\d+ rowCount=3 uniqueKeyCount=2 visibility=hidden$/,
  );
  assert.equal(lines[0]?.includes("kl1"), false);

  console.log = () => {
    throw new Error("sink failed");
  };
  try {
    assert.doesNotThrow(() =>
      logConversationDiagnostic("unmount", { visibility: "visible" }),
    );
  } finally {
    console.log = originalLog;
  }
});

test("ChatsScreen wires mount, unmount, runOnce and render diagnostics", () => {
  assert.match(
    chatsScreen,
    /import \{\s*conversationVisibility,\s*logConversationDiagnostic,\s*\} from "\.\/conversationDiagnostics\.ts";/,
  );
  assert.match(
    chatsScreen,
    /logConversationDiagnostic\("mount", \{\s*rowCount: diagnosticCountsRef\.current\.rows,\s*uniqueKeyCount: diagnosticCountsRef\.current\.uniqueKeys,\s*visibility: conversationVisibility\(\),\s*\}\);/,
  );
  assert.match(
    chatsScreen,
    /logConversationDiagnostic\("unmount", \{\s*rowCount: diagnosticCountsRef\.current\.rows,\s*uniqueKeyCount: diagnosticCountsRef\.current\.uniqueKeys,\s*visibility: conversationVisibility\(\),\s*\}\);/,
  );
  assert.match(
    chatsScreen,
    /const uniqueKeyCount = conversationCanonicalKeyCount\(conversations\);\s*diagnosticCountsRef\.current = \{\s*rows: conversations\.length,\s*uniqueKeys: uniqueKeyCount,\s*\};\s*logConversationDiagnostic\("render", \{\s*rowCount: conversations\.length,\s*uniqueKeyCount,\s*visibility: conversationVisibility\(\),\s*\}\);/,
  );

  const runOnceStart = chatsScreen.indexOf("const runOnce = useCallback");
  const runOnceEnd = chatsScreen.indexOf(
    "const refreshList = useCallback",
    runOnceStart,
  );
  assert.ok(runOnceStart > 0 && runOnceEnd > runOnceStart);
  const runOnce = chatsScreen.slice(runOnceStart, runOnceEnd);
  assert.match(
    runOnce,
    /logConversationDiagnostic\("run_once_start", \{\s*visibility: conversationVisibility\(\),\s*\}\);/,
  );
  assert.match(
    runOnce,
    /logConversationDiagnostic\("run_once_done", \{\s*rawCount: rawRows\.length,\s*dedupedCount: kernelRows\.length,\s*shownCount: shown\.length,\s*visibility: conversationVisibility\(\),\s*\}\);/,
  );
  assert.match(
    runOnce,
    /logConversationDiagnostic\("run_once_error", \{\s*rowCount: diagnosticCountsRef\.current\.rows,\s*uniqueKeyCount: diagnosticCountsRef\.current\.uniqueKeys,\s*visibility: conversationVisibility\(\),\s*\}\);/,
  );

  const calls =
    chatsScreen.match(/logConversationDiagnostic\([\s\S]*?\}\);/g) ?? [];
  assert.ok(calls.length >= 5, "all diagnostic events are wired");
  for (const call of calls) {
    assert.doesNotMatch(
      call,
      /\b(address|title|text|seed|phrase|token)\b/i,
      "diagnostic calls carry counts only",
    );
  }
});
