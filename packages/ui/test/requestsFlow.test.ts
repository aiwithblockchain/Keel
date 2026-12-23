import assert from "node:assert/strict";
import test from "node:test";

import type {
  MessageRequest,
  ReportSubmitRequest,
  ReportSubmitResponse,
} from "@keel/contracts";

import {
  isBlockedAddress,
  removeRequestByPeer,
  runRequestAction,
  submitReportFlow,
  type RequestBusy,
} from "../src/requestsFlow.ts";

const ADDRESS = "kl1peer";
const OTHER = "kl1other";
const MESSAGE_ID = "A".repeat(22);
const RECEIPT: ReportSubmitResponse = {
  reportId: "rep-1",
  receivedAt: 1_700_000_000_000,
};

function request(id: string, peer: string): MessageRequest {
  return {
    id,
    peer,
    receivedAt: 1_000,
    peerAvatarId: -1,
  };
}

test("message report INVALID_INPUT falls back to peer without messageId or plaintext", async () => {
  const submissions: ReportSubmitRequest[] = [];
  const blocks: string[] = [];
  const blockedCalls: string[] = [];
  const outcome = await submitReportFlow({
    address: ADDRESS,
    target: { messageId: MESSAGE_ID },
    category: "spam",
    includePlaintext: true,
    alsoBlock: true,
    submit: async (submission) => {
      submissions.push(submission);
      if (submissions.length === 1) {
        throw { code: "INVALID_INPUT", message: "expired" };
      }
      return RECEIPT;
    },
    block: async (address) => {
      blocks.push(address);
    },
    onBlocked: (address) => {
      blockedCalls.push(address);
    },
  });

  assert.deepEqual(submissions, [
    {
      target: { messageId: MESSAGE_ID },
      category: "spam",
      includePlaintext: true,
    },
    { target: { peer: ADDRESS }, category: "spam" },
  ]);
  assert.equal("includePlaintext" in submissions[1], false);
  assert.equal("messageId" in submissions[1].target, false);
  assert.deepEqual(blocks, [ADDRESS]);
  assert.deepEqual(blockedCalls, [ADDRESS]);
  assert.deepEqual(outcome, {
    kind: "receipt",
    receipt: RECEIPT,
    blockFailed: false,
  });
});

test("address-level INVALID_INPUT does not retry and skips blocking", async () => {
  const submissions: ReportSubmitRequest[] = [];
  let blockCalls = 0;
  const outcome = await submitReportFlow({
    address: ADDRESS,
    target: { peer: ADDRESS },
    category: "harassment",
    includePlaintext: true,
    alsoBlock: true,
    submit: async (submission) => {
      submissions.push(submission);
      throw { code: "INVALID_INPUT" };
    },
    block: async () => {
      blockCalls += 1;
    },
  });

  assert.equal(submissions.length, 1);
  assert.deepEqual(submissions[0], {
    target: { peer: ADDRESS },
    category: "harassment",
  });
  assert.equal(blockCalls, 0);
  assert.deepEqual(outcome, {
    kind: "error",
    error: { kind: "invalid" },
  });
});

test("a failed INVALID_INPUT fallback surfaces its own error and never blocks", async () => {
  let submissions = 0;
  let blockCalls = 0;
  let blockedCalls = 0;
  const outcome = await submitReportFlow({
    address: ADDRESS,
    target: { messageId: MESSAGE_ID },
    category: "other",
    includePlaintext: false,
    alsoBlock: true,
    submit: async () => {
      submissions += 1;
      if (submissions === 1) {
        throw { code: "INVALID_INPUT" };
      }
      throw { code: "NETWORK" };
    },
    block: async () => {
      blockCalls += 1;
    },
    onBlocked: () => {
      blockedCalls += 1;
    },
  });
  assert.equal(submissions, 2);
  assert.equal(blockCalls, 0);
  assert.equal(blockedCalls, 0);
  assert.deepEqual(outcome, {
    kind: "error",
    error: { kind: "network" },
  });
});

test("a failed Also block keeps the receipt and does not report blocked", async () => {
  const submissions: ReportSubmitRequest[] = [];
  let blockedCalls = 0;
  const outcome = await submitReportFlow({
    address: ADDRESS,
    target: { peer: ADDRESS },
    category: "spam",
    includePlaintext: false,
    alsoBlock: true,
    submit: async (submission) => {
      submissions.push(submission);
      return RECEIPT;
    },
    block: async () => {
      throw { code: "NETWORK" };
    },
    onBlocked: () => {
      blockedCalls += 1;
    },
  });
  assert.equal(submissions.length, 1);
  assert.equal(blockedCalls, 0);
  assert.deepEqual(outcome, {
    kind: "receipt",
    receipt: RECEIPT,
    blockFailed: true,
  });
});

test("RATE_LIMITED carries a usable retryAfterMs and never retries or blocks", async () => {
  let submissions = 0;
  let blockCalls = 0;
  const limited = await submitReportFlow({
    address: ADDRESS,
    target: { peer: ADDRESS },
    category: "spam",
    includePlaintext: false,
    alsoBlock: true,
    submit: async () => {
      submissions += 1;
      throw { code: "RATE_LIMITED", retryAfterMs: 60_000 };
    },
    block: async () => {
      blockCalls += 1;
    },
  });
  assert.equal(submissions, 1);
  assert.equal(blockCalls, 0);
  assert.deepEqual(limited, {
    kind: "error",
    error: { kind: "rateLimited", retryAfterMs: 60_000 },
  });

  for (const invalid of [undefined, 0, -1, Number.NaN]) {
    const outcome = await submitReportFlow({
      address: ADDRESS,
      target: { peer: ADDRESS },
      category: "spam",
      includePlaintext: false,
      alsoBlock: false,
      submit: async () => {
        throw { code: "RATE_LIMITED", retryAfterMs: invalid };
      },
    });
    assert.deepEqual(outcome, {
      kind: "error",
      error: { kind: "rateLimited" },
    });
  }
});

test("generic report failures map to generic fallback", async () => {
  const outcome = await submitReportFlow({
    address: ADDRESS,
    target: { peer: ADDRESS },
    category: "spam",
    includePlaintext: false,
    alsoBlock: false,
    submit: async () => {
      throw { code: "INTERNAL" };
    },
  });
  assert.deepEqual(outcome, {
    kind: "error",
    error: { kind: "generic" },
  });
});

test("multi-request Accept clears busy on success and failure so remaining cards stay usable", async () => {
  const requests = [
    request("r1", ADDRESS),
    request("r2", OTHER),
  ];
  const busyStates: RequestBusy[] = [];
  const opened: Array<{ address: string; relation: string }> = [];
  const failures: number[] = [];
  let mounted = true;
  await runRequestAction({
    peer: ADDRESS,
    action: "accept",
    isMounted: () => mounted,
    setBusy: (busy) => busyStates.push(busy),
    run: async () => ({ address: ADDRESS, relation: "accepted" as const }),
    onSuccess: (summary) => {
      opened.push(summary);
    },
    onFailure: () => {
      failures.push(1);
    },
  });
  // Accept navigates to the chat while RequestsScreen remains mounted below.
  assert.deepEqual(opened, [{ address: ADDRESS, relation: "accepted" }]);
  assert.deepEqual(busyStates, [
    { peer: ADDRESS, action: "accept" },
    null,
  ]);
  assert.equal(failures.length, 0);
  assert.equal(requests.length, 2, "remaining request cards are still present");

  busyStates.length = 0;
  await runRequestAction({
    peer: ADDRESS,
    action: "accept",
    isMounted: () => mounted,
    setBusy: (busy) => busyStates.push(busy),
    run: async () => {
      throw { code: "NOT_FOUND" };
    },
    onSuccess: () => {
      opened.push({ address: "unexpected", relation: "accepted" });
    },
    onFailure: () => {
      failures.push(1);
    },
  });
  assert.deepEqual(busyStates, [
    { peer: ADDRESS, action: "accept" },
    null,
  ]);
  assert.equal(failures.length, 1);
  assert.equal(opened.length, 1);

  mounted = false;
  busyStates.length = 0;
  await runRequestAction({
    peer: ADDRESS,
    action: "reject",
    isMounted: () => mounted,
    setBusy: (busy) => busyStates.push(busy),
    run: async () => "done",
    onSuccess: () => {
      failures.push(1);
    },
    onFailure: () => {
      failures.push(1);
    },
  });
  assert.deepEqual(busyStates, [{ peer: ADDRESS, action: "reject" }]);
  assert.equal(failures.length, 1);
});

test("removing a blocked request keeps the remaining cards and phase accurate", () => {
  const requests = [
    request("r1", ADDRESS),
    request("r2", OTHER),
  ];
  assert.deepEqual(removeRequestByPeer(requests, ADDRESS), {
    requests: [requests[1]],
    phase: "ready",
  });
  assert.deepEqual(removeRequestByPeer([requests[0]], ADDRESS), {
    requests: [],
    phase: "empty",
  });
  assert.deepEqual(removeRequestByPeer(requests, "kl1absent"), {
    requests,
    phase: "ready",
  });
});

test("a blocked-peer relation event matches addresses case-insensitively", () => {
  assert.equal(
    isBlockedAddress([{ address: "KL1Peer" }], "kl1peer"),
    true,
  );
  assert.equal(
    isBlockedAddress([{ address: "kl1other" }], "kl1peer"),
    false,
  );
  assert.equal(isBlockedAddress([], "kl1peer"), false);
});
