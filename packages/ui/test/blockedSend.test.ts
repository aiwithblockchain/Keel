import assert from "node:assert/strict";
import test from "node:test";

import type { Message } from "@keel/contracts";

import {
  blockedFailedAttemptKeys,
  blockedSendNotice,
  blockedSendNoticeText,
  clearBlockedSuppression,
  compareBlockedAttempts,
  isBlockedFailedRow,
  isBlockedOutboxItem,
  messageAttemptKeys,
  outboxAttemptKeys,
  retryResultText,
} from "../src/blockedSend.ts";
import type { OutboxItem, RetryResult } from "../src/sendQueue.ts";

function row(overrides: Partial<Message> = {}): Message {
  return {
    id: "row-1",
    address: "kl1peer",
    direction: "out",
    status: "failed",
    sentAt: 100,
    ...overrides,
  };
}

function item(overrides: Partial<OutboxItem> = {}): OutboxItem {
  return {
    id: "item-1",
    to: "kl1peer",
    kind: "text",
    text: "hi",
    clientId: "client-1",
    attachmentId: null,
    uploadId: null,
    messageId: null,
    rowId: null,
    mediaId: null,
    source: null,
    previewPath: null,
    createdAt: 100,
    sentAt: null,
    state: "failed",
    stage: null,
    progress: null,
    errorCode: "BLOCKED",
    taskId: null,
    attempts: 1,
    seq: 1,
    ...overrides,
  };
}

const copy = {
  blockedSend: "blocked",
  blockedSendOwn: "blocked-own",
  sendFailed: "failed-generic",
};

test("blockedSendNotice returns null without any blocked signal", () => {
  assert.equal(
    blockedSendNotice({
      messages: [
        row({ status: "sent", failureKind: undefined }),
        row({ id: "in", direction: "in" }),
      ],
      outboxItems: [],
    }),
    null,
  );
});

test("row and outbox predicates only match blocked failures", () => {
  assert.equal(
    isBlockedFailedRow({
      direction: "out",
      status: "failed",
      failureKind: "blocked",
    }),
    true,
  );
  assert.equal(
    isBlockedFailedRow({ direction: "in", status: "failed", failureKind: "blocked" }),
    false,
  );
  assert.equal(
    isBlockedFailedRow({ direction: "out", status: "failed", failureKind: "network" }),
    false,
  );
  assert.equal(
    isBlockedFailedRow({ direction: "out", status: "sent", failureKind: "blocked" }),
    false,
  );
  assert.equal(isBlockedOutboxItem({ state: "failed", errorCode: "BLOCKED" }), true);
  assert.equal(isBlockedOutboxItem({ state: "waiting", errorCode: "BLOCKED" }), false);
  assert.equal(isBlockedOutboxItem({ state: "failed", errorCode: "NETWORK" }), false);
});

test("a persisted blocked row derives generic or own copy by local fact", () => {
  const messages = [row({ failureKind: "blocked", localSeq: 3 })];
  assert.deepEqual(
    blockedSendNotice({ messages, outboxItems: [], ownBlocked: false }),
    { kind: "blockedSend", source: "row" },
  );
  assert.deepEqual(
    blockedSendNotice({ messages, outboxItems: [], ownBlocked: true }),
    { kind: "blockedSendOwn", source: "row" },
  );
  assert.deepEqual(
    blockedSendNotice({ messages, outboxItems: [], ownBlocked: null }),
    { kind: "blockedSend", source: "row" },
  );
  assert.deepEqual(
    blockedSendNotice({ messages, outboxItems: [], ownBlocked: undefined }),
    { kind: "blockedSend", source: "row" },
  );
});

test("an outbox blocked failure derives and a latest success clears it", () => {
  assert.deepEqual(
    blockedSendNotice({ messages: [], outboxItems: [item()], ownBlocked: false }),
    { kind: "blockedSend", source: "outbox" },
  );
  assert.equal(
    blockedSendNotice({
      messages: [row({ failureKind: "blocked" })],
      outboxItems: [item({ id: "newer", state: "sent", errorCode: null, createdAt: 200 })],
    }),
    null,
  );
  assert.equal(
    blockedSendNotice({
      messages: [
        row({ id: "old", failureKind: "blocked", sentAt: 100 }),
        row({ id: "new", status: "sent", sentAt: 200 }),
      ],
      outboxItems: [],
    }),
    null,
  );
});

test("transient BLOCKED wins immediately; non-blocked transient suppresses derived alerts", () => {
  const messages = [row({ failureKind: "blocked", localSeq: 5 })];
  assert.deepEqual(
    blockedSendNotice({
      messages,
      outboxItems: [],
      transientError: "BLOCKED",
      ownBlocked: true,
    }),
    { kind: "blockedSendOwn", source: "transient" },
  );
  assert.deepEqual(
    blockedSendNotice({
      messages,
      outboxItems: [],
      transientError: "BLOCKED",
      ownBlocked: false,
    }),
    { kind: "blockedSend", source: "transient" },
  );
  // A newer non-blocked action error pauses the old derived blocked alert.
  assert.equal(
    blockedSendNotice({
      messages,
      outboxItems: [],
      transientError: "NETWORK",
      ownBlocked: false,
    }),
    null,
  );
  // Clearing the transient recomputes from the latest outbound attempt.
  assert.deepEqual(
    blockedSendNotice({
      messages,
      outboxItems: [],
      transientError: null,
      ownBlocked: false,
    }),
    { kind: "blockedSend", source: "row" },
  );
});

test("a merged attempt takes its newer side state", () => {
  // Same send via clientId: an in-progress retry outbox item is newer than
  // the old failed row, so the alert clears while the retry is live.
  assert.equal(
    blockedSendNotice({
      messages: [row({ id: "row-1", clientId: "client-1", failureKind: "blocked", sentAt: 100 })],
      outboxItems: [
        item({
          id: "item-1",
          clientId: "client-1",
          state: "waiting",
          errorCode: null,
          createdAt: 100,
          seq: 2,
        }),
      ],
    }),
    null,
  );
  // Same attempt with a failed outbox item: latest side is the outbox.
  assert.deepEqual(
    blockedSendNotice({
      messages: [row({ id: "row-1", clientId: "client-1", failureKind: "blocked", sentAt: 100 })],
      outboxItems: [item({ id: "item-1", clientId: "client-1", createdAt: 200 })],
    }),
    { kind: "blockedSend", source: "outbox" },
  );
  // Matching also works through rowId/messageId/mediaId and case-insensitive
  // peer addresses.
  for (const outbox of [
    item({ id: "i", rowId: "row-1", clientId: "other", to: "KL1PEER", createdAt: 200 }),
    item({ id: "i", messageId: "row-1", clientId: "other", createdAt: 200 }),
    item({
      id: "i",
      clientId: "other",
      mediaId: "media-9",
      kind: "image",
      createdAt: 200,
    }),
  ]) {
    const mediaRow = row({
      id: "row-1",
      failureKind: "blocked",
      attachments: [
        {
          attachmentId: "a",
          kind: "image",
          mime: "image/jpeg",
          plaintextSize: 1,
          mediaId: "media-9",
        },
      ],
    });
    assert.deepEqual(
      blockedSendNotice({ messages: [mediaRow], outboxItems: [outbox] }),
      { kind: "blockedSend", source: "outbox" },
    );
  }
});

test("ordering uses timestamp, source rank, source-local order and id", () => {
  // Same timestamp: outbox wins over a persisted row, even with a huge localSeq.
  assert.deepEqual(
    blockedSendNotice({
      messages: [
        row({ id: "row-a", clientId: "c-row", failureKind: "blocked", sentAt: 100, localSeq: 999 }),
      ],
      outboxItems: [
        item({ id: "item-a", clientId: "c-item", createdAt: 100, seq: 0 }),
      ],
    }),
    { kind: "blockedSend", source: "outbox" },
  );
  // Outbox seq orders within outbox only; persisted localSeq never beats a
  // newer timestamp, and outbox seq never beats a newer persisted sentAt.
  assert.deepEqual(
    blockedSendNotice({
      messages: [
        row({ id: "row-a", clientId: "c-row", failureKind: "blocked", sentAt: 101, localSeq: 1 }),
      ],
      outboxItems: [
        item({ id: "item-a", clientId: "c-item", createdAt: 100, seq: 999 }),
      ],
    }),
    { kind: "blockedSend", source: "row" },
  );
  // Same outbox timestamp: higher seq wins.
  assert.deepEqual(
    blockedSendNotice({
      messages: [],
      outboxItems: [
        item({ id: "item-old", clientId: "c-old", createdAt: 100, seq: 5 }),
        item({
          id: "item-new",
          clientId: "c-new",
          createdAt: 100,
          seq: 2,
          state: "sent",
          errorCode: null,
        }),
      ],
    }),
    { kind: "blockedSend", source: "outbox" },
  );
  // Same timestamp/rank/order: lexical id larger is newer.
  assert.equal(
    blockedSendNotice({
      messages: [
        row({ id: "row-z", clientId: "c-z", status: "sent", sentAt: 100, localSeq: 0 }),
        row({ id: "row-a", clientId: "c-a", failureKind: "blocked", sentAt: 100, localSeq: 0 }),
      ],
      outboxItems: [],
    }),
    null,
  );
  // Old rows without localSeq still sort by timestamp and tie-break at -1.
  assert.deepEqual(
    blockedSendNotice({
      messages: [row({ id: "old", failureKind: "blocked", sentAt: 100 })],
      outboxItems: [
        item({
          id: "newer",
          clientId: "c-new",
          state: "sent",
          errorCode: null,
          createdAt: 100,
          seq: 0,
        }),
      ],
    }),
    null,
  );
});

test("explicit suppression is attempt-scoped for rows and outbox items", () => {
  const blockedRow = row({
    id: "row-old",
    clientId: "client-1",
    failureKind: "blocked",
    sentAt: 100,
    localSeq: 1,
  });
  const oldOutbox = item({
    id: "item-1",
    clientId: "client-1",
    rowId: "row-old",
    createdAt: 100,
    seq: 1,
    attempts: 1,
  });
  const suppressed = blockedFailedAttemptKeys({
    messages: [blockedRow],
    outboxItems: [oldOutbox],
  });
  const rowToken = messageAttemptKeys(blockedRow);
  const oldOutboxToken = outboxAttemptKeys(oldOutbox);
  assert.equal(rowToken.length, 1);
  assert.equal(oldOutboxToken.length, 1);
  assert.match(rowToken[0], /^row-attempt\|row-old\|/);
  assert.match(oldOutboxToken[0], /^outbox-attempt\|item-1\|/);
  assert.ok(suppressed.has(rowToken[0]));
  assert.ok(suppressed.has(oldOutboxToken[0]));
  // Attempt tokens change when the row state or the outbox attempt changes.
  assert.notDeepEqual(
    messageAttemptKeys({ ...blockedRow, sentAt: 101 }),
    rowToken,
  );
  assert.notDeepEqual(
    messageAttemptKeys({ ...blockedRow, status: "sent", failureKind: undefined }),
    rowToken,
  );
  assert.notDeepEqual(
    outboxAttemptKeys({ ...oldOutbox, createdAt: 300, seq: 2, attempts: 2 }),
    oldOutboxToken,
  );
  // A persisted-row replay keeps createdAt/seq but still increments attempts.
  assert.notDeepEqual(
    outboxAttemptKeys({ ...oldOutbox, attempts: 2 }),
    oldOutboxToken,
  );

  // Same old attempt on both sides: ownBlocked is now false after a local
  // unblock, but every representation was snapshotted, so the alert is hidden.
  assert.equal(
    blockedSendNotice({
      messages: [blockedRow],
      outboxItems: [oldOutbox],
      ownBlocked: false,
      suppressedBlockedKeys: suppressed,
    }),
    null,
  );
  // Without suppression, the same row is the blocked-sender case.
  assert.deepEqual(
    blockedSendNotice({
      messages: [blockedRow],
      outboxItems: [],
      ownBlocked: false,
    }),
    { kind: "blockedSend", source: "row" },
  );

  // Retrying the same outbox item/clientId updates createdAt/seq/attempts; the
  // newer blocked failure must not be swallowed by the old snapshot.
  const retriedOutbox = item({
    id: "item-1",
    clientId: "client-1",
    rowId: "row-old",
    createdAt: 300,
    seq: 2,
    attempts: 2,
  });
  assert.deepEqual(
    blockedSendNotice({
      messages: [blockedRow],
      outboxItems: [retriedOutbox],
      ownBlocked: false,
      suppressedBlockedKeys: suppressed,
    }),
    { kind: "blockedSend", source: "outbox" },
  );
  // Even a snapshot containing only the old persisted row cannot hide a newer
  // outbox attempt in the same merged group.
  assert.deepEqual(
    blockedSendNotice({
      messages: [blockedRow],
      outboxItems: [retriedOutbox],
      ownBlocked: false,
      suppressedBlockedKeys: new Set(rowToken),
    }),
    { kind: "blockedSend", source: "outbox" },
  );
  // Replaying the persisted row (retryPersisted) keeps createdAt/seq but bumps
  // attempts; that new failed attempt is not swallowed either.
  assert.deepEqual(
    blockedSendNotice({
      messages: [blockedRow],
      outboxItems: [item({ ...oldOutbox, attempts: 2 })],
      ownBlocked: false,
      suppressedBlockedKeys: suppressed,
    }),
    { kind: "blockedSend", source: "outbox" },
  );

  // A later, distinct blocked attempt still derives.
  assert.deepEqual(
    blockedSendNotice({
      messages: [blockedRow],
      outboxItems: [item({ id: "item-new", clientId: "client-2", createdAt: 400 })],
      suppressedBlockedKeys: suppressed,
    }),
    { kind: "blockedSend", source: "outbox" },
  );
  // A new transient BLOCKED error is never hidden by old suppression.
  assert.deepEqual(
    blockedSendNotice({
      messages: [blockedRow],
      outboxItems: [],
      transientError: "BLOCKED",
      suppressedBlockedKeys: suppressed,
    }),
    { kind: "blockedSend", source: "transient" },
  );
  // Key helpers include only blocked attempts and carry media identity.
  const keys = blockedFailedAttemptKeys({
    messages: [
      blockedRow,
      row({
        id: "row-media",
        failureKind: "blocked",
        attachments: [
          {
            attachmentId: "a",
            kind: "image",
            mime: "image/jpeg",
            plaintextSize: 1,
            mediaId: "media-9",
          },
        ],
      }),
      row({ id: "row-sent", status: "sent" }),
    ],
    outboxItems: [
      item({ id: "i-media", mediaId: "media-8", state: "sent", errorCode: null }),
    ],
  });
  assert.equal(keys.size, 2);
  assert.ok([...keys].every((key) => key.startsWith("row-attempt|")));
  assert.ok([...keys].some((key) => key.includes("media=media-9")));
  assert.equal([...keys].some((key) => key.includes("i-media")), false);
});

test("persisted row retries rely on the action-time suppression clear", () => {
  const blockedRow = row({
    id: "row-1",
    clientId: "client-1",
    failureKind: "blocked",
    sentAt: 100,
    localSeq: 1,
  });
  const suppressed = blockedFailedAttemptKeys({
    messages: [blockedRow],
    outboxItems: [],
  });
  // The row still fails BLOCKED after Retry with identical contract fields; the
  // old snapshot alone matches it, which is why callers must clear on action.
  assert.equal(
    blockedSendNotice({
      messages: [blockedRow],
      outboxItems: [],
      ownBlocked: false,
      suppressedBlockedKeys: suppressed,
    }),
    null,
  );
  const afterRetryAction = clearBlockedSuppression();
  assert.equal(afterRetryAction.size, 0);
  assert.deepEqual(
    blockedSendNotice({
      messages: [blockedRow],
      outboxItems: [],
      ownBlocked: false,
      suppressedBlockedKeys: afterRetryAction,
    }),
    { kind: "blockedSend", source: "row" },
  );
  // Neither clearing nor an old snapshot can hide a new transient BLOCKED.
  assert.deepEqual(
    blockedSendNotice({
      messages: [blockedRow],
      outboxItems: [],
      transientError: "BLOCKED",
      ownBlocked: false,
      suppressedBlockedKeys: suppressed,
    }),
    { kind: "blockedSend", source: "transient" },
  );
});

test("compareBlockedAttempts orders timestamp, rank, order, id descending", () => {
  const base = { timestamp: 100, sourceRank: 0 as const, order: 1, id: "b" };
  assert.ok(compareBlockedAttempts(base, { ...base, timestamp: 99 }) > 0);
  assert.ok(
    compareBlockedAttempts(
      { ...base, sourceRank: 1 },
      { ...base, sourceRank: 0, order: 999 },
    ) > 0,
  );
  assert.ok(compareBlockedAttempts({ ...base, order: 2 }, base) > 0);
  assert.ok(compareBlockedAttempts({ ...base, id: "z" }, base) > 0);
  assert.equal(compareBlockedAttempts(base, { ...base }), 0);
});

test("copy helpers resolve direction and RetryResult mapping", () => {
  assert.equal(blockedSendNoticeText(null, copy), null);
  assert.equal(
    blockedSendNoticeText({ kind: "blockedSend", source: "row" }, copy),
    copy.blockedSend,
  );
  assert.equal(
    blockedSendNoticeText({ kind: "blockedSendOwn", source: "row" }, copy),
    copy.blockedSendOwn,
  );

  const cases: Array<[RetryResult, boolean | null, string | null]> = [
    [{ ok: true, errorCode: null, waiting: false }, false, null],
    [{ ok: true, errorCode: null, waiting: true }, false, null],
    [{ ok: false, errorCode: "BLOCKED", waiting: false }, false, copy.blockedSend],
    [{ ok: false, errorCode: "BLOCKED", waiting: false }, true, copy.blockedSendOwn],
    [{ ok: false, errorCode: "BLOCKED", waiting: false }, null, copy.blockedSend],
    [{ ok: false, errorCode: "NETWORK", waiting: false }, false, copy.sendFailed],
    [{ ok: false, errorCode: "SEND_FAILED", waiting: false }, true, copy.sendFailed],
    [{ ok: false, errorCode: "INTERNAL", waiting: false }, true, copy.sendFailed],
  ];
  for (const [result, ownBlocked, expected] of cases) {
    assert.equal(retryResultText(result, ownBlocked, copy), expected);
  }
});
