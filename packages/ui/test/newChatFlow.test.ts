import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { STRINGS } from "../src/i18n.ts";
import {
  blockedCopyKey,
  canUseLocalBlockList,
  classifySendFailure,
  classifySendResponse,
  localBlockListOwned,
  normalizePeerAddress,
  readOwnBlockedLocal,
  resolveBlockedCopy,
} from "../src/newChatFlow.ts";

const newChatSource = readFileSync(
  new URL("../src/NewChatScreen.tsx", import.meta.url),
  "utf8",
);

test("only BLOCKED takes the dedicated failure branch", () => {
  assert.equal(classifySendFailure({ code: "BLOCKED" }), "blocked");
  assert.equal(classifySendFailure({ code: "NETWORK" }), "generic");
  assert.equal(classifySendFailure({ code: "INVALID_INPUT" }), "generic");
  assert.equal(classifySendFailure({ code: "MEMBERSHIP_REQUIRED" }), "generic");
  assert.equal(classifySendFailure(null), "generic");
  assert.equal(classifySendFailure({}), "generic");
});

test("send responses keep the persisted probe only for non-blocked failed/expired", () => {
  assert.equal(
    classifySendResponse({ status: "failed", failureKind: "blocked" }),
    "blocked",
  );
  assert.equal(classifySendResponse({ status: "failed" }), "persisted");
  assert.equal(
    classifySendResponse({ status: "failed", failureKind: "network" }),
    "persisted",
  );
  assert.equal(classifySendResponse({ status: "expired" }), "persisted");
  assert.equal(classifySendResponse({ status: "sent" }), "ok");
  assert.equal(classifySendResponse({ status: "delivered" }), "ok");
  assert.equal(classifySendResponse({ status: "sending" }), "ok");
});

test("blocked copy follows the local own-block fact and falls back generically", () => {
  for (const locale of ["en", "zh-Hans"] as const) {
    const copy = STRINGS[locale].newChat;
    assert.equal(blockedCopyKey(true), "blockedOwn");
    assert.equal(blockedCopyKey(false), "blocked");
    assert.equal(blockedCopyKey(null), "blocked");
    assert.equal(blockedCopyKey(undefined), "blocked");
    assert.equal(resolveBlockedCopy({ ownBlocked: true, copy }), copy.blockedOwn);
    assert.equal(resolveBlockedCopy({ ownBlocked: false, copy }), copy.blocked);
    assert.equal(resolveBlockedCopy({ ownBlocked: null, copy }), copy.blocked);
    assert.equal(resolveBlockedCopy({ copy }), copy.blocked);
  }
});

test("local block list reads only the canonical peer and treats failure as unknown", async () => {
  const peer = "kl1PeerAbc";
  assert.equal(normalizePeerAddress("  KL1PEERABC  "), "kl1peerabc");
  assert.equal(
    localBlockListOwned([{ address: "kl1peerabc" }], "KL1PEERABC"),
    true,
  );
  assert.equal(localBlockListOwned([{ address: "kl1other" }], peer), false);
  assert.equal(localBlockListOwned([], peer), false);
  assert.equal(localBlockListOwned([{ address: "" }], ""), false);

  const calls: unknown[] = [];
  const core = {
    async blockList(request?: { localOnly?: boolean }) {
      calls.push(request);
      return { blocks: [{ address: "kl1peerabc", blockedAt: 1 }] };
    },
  };
  assert.equal(canUseLocalBlockList(core), true);
  assert.equal(
    canUseLocalBlockList({ blockList: undefined }),
    false,
  );
  assert.equal(
    await readOwnBlockedLocal({ core, canonicalPeer: peer }),
    true,
  );
  assert.deepEqual(calls, [{ localOnly: true }]);
  assert.equal(
    await readOwnBlockedLocal({ core, canonicalPeer: "kl1other" }),
    false,
  );

  const failing = {
    async blockList() {
      throw { code: "NETWORK" };
    },
  };
  assert.equal(
    await readOwnBlockedLocal({ core: failing, canonicalPeer: peer }),
    null,
  );
  assert.equal(
    await readOwnBlockedLocal({
      core: {} as { blockList: typeof failing.blockList },
      canonicalPeer: peer,
    }),
    null,
  );
});

test("Step 1 lookup describes only lookup errors; it has no BLOCKED branch", () => {
  const describeStart = newChatSource.indexOf("function describeLookup(");
  const goNextStart = newChatSource.indexOf("async function goNext()");
  assert.ok(describeStart > 0 && goNextStart > describeStart);
  const describe = newChatSource.slice(describeStart, goNextStart);
  assert.match(describe, /case "INVALID_INPUT":/);
  assert.match(describe, /case "NETWORK":/);
  assert.doesNotMatch(describe, /BLOCKED|blocked/);
});
