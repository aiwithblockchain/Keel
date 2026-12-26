import assert from "node:assert/strict";
import test from "node:test";

import {
  isPossibleSpamPreview,
  SPAM_FILTER_VECTORS,
} from "@keel/contracts";

import {
  DEMO_PEERS,
  demoAccept,
  demoBlock,
  demoRequests,
  resetDemoData,
} from "../src/demo/demoStore.ts";
import { createDevCoreClient } from "../src/devCoreClient.ts";
import { STRINGS } from "../src/i18n.ts";

const WORDS =
  "abandon ability able about above absent absorb abstract absurd abuse access accident".split(
    " ",
  );

function errorCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error
    ? String((error as { code?: unknown }).code)
    : undefined;
}

async function unlockedClient() {
  const core = createDevCoreClient();
  await core.vaultImport({ words: WORDS, password: "devpass123" });
  return core;
}

test("dev core auto-decrypt defaults on and hides plaintext when switched off", async () => {
  const core = await unlockedClient();
  try {
    assert.equal((await core.settingsGet()).autoDecryptMessages, true);

    const requestsOn = (await core.requestList()).requests;
    assert.ok(requestsOn.length >= 2);
    assert.ok(requestsOn.every((row) => typeof row.filtered === "boolean"));
    const spamOn = requestsOn.find((row) =>
      isPossibleSpamPreview(row.preview ?? ""),
    );
    const cleanOn = requestsOn.find(
      (row) => !isPossibleSpamPreview(row.preview ?? ""),
    );
    assert.ok(spamOn && cleanOn);
    assert.equal(spamOn.filtered, true);
    assert.equal(cleanOn.filtered, false);
    assert.ok(spamOn.previewMessageId);
    assert.equal(typeof spamOn.preview, "string");

    const conversations = (await core.conversationList()).conversations;
    assert.ok(conversations.length > 0);
    const address = conversations[0].address;
    const messagesOn = (await core.messageList({ address, limit: 50 })).messages;
    assert.ok(messagesOn.length > 0);
    const plain = messagesOn.find(
      (row) =>
        (row.kind === undefined || row.kind === "text") &&
        typeof row.text === "string",
    );
    assert.ok(plain, "seed conversation carries a text message");
    assert.equal("sealed" in plain, false);

    const blocked = (await core.blockList({ localOnly: true })).blocks[0];
    assert.ok(blocked);

    const updated = await core.settingsUpdate({
      patch: { autoDecryptMessages: false },
    });
    assert.equal(updated.autoDecryptMessages, false);
    assert.equal((await core.settingsGet()).autoDecryptMessages, false);

    const requestsOff = (await core.requestList()).requests;
    assert.ok(requestsOff.every((row) => !("preview" in row)));
    assert.ok(requestsOff.every((row) => typeof row.filtered === "boolean"));
    assert.ok(requestsOff.every((row) => typeof row.previewMessageId === "string"));
    const spamOff = requestsOff.find((row) => row.peer === spamOn.peer);
    const cleanOff = requestsOff.find((row) => row.peer === cleanOn.peer);
    assert.equal(spamOff?.filtered, true);
    assert.equal(cleanOff?.filtered, false);

    const messagesOff = (await core.messageList({ address, limit: 50 })).messages;
    assert.equal(messagesOff.length, messagesOn.length);
    for (const row of messagesOff) {
      assert.equal(row.sealed, true);
      assert.equal("text" in row, false);
      assert.equal("attachments" in row, false);
    }
  } finally {
    core.dispose();
  }
});

test("dev core messageReveal serves accepted text, request previews and maps errors", async () => {
  const core = await unlockedClient();
  try {
    const requests = (await core.requestList()).requests;
    const requestRow = requests.find((row) => typeof row.preview === "string");
    assert.ok(requestRow);
    assert.ok(requestRow.previewMessageId);
    const revealedRequest = await core.messageReveal({
      address: requestRow.peer,
      messageId: requestRow.previewMessageId!,
    });
    assert.equal(revealedRequest.kind, "text");
    assert.equal(revealedRequest.text, requestRow.preview);
    assert.notEqual(
      requestRow.id,
      requestRow.previewMessageId,
      "request id and preview row id are distinct",
    );
    await assert.rejects(
      core.messageReveal({ address: requestRow.peer, messageId: requestRow.id }),
      (error) => errorCode(error) === "NOT_FOUND",
    );

    const conversations = (await core.conversationList()).conversations;
    const address = conversations[0].address;
    const before = (await core.messageList({ address, limit: 50 })).messages;
    const textRow = before.find(
      (row) =>
        (row.kind === undefined || row.kind === "text") &&
        typeof row.text === "string",
    );
    assert.ok(textRow?.text);
    const expected = textRow.text;

    await core.settingsUpdate({ patch: { autoDecryptMessages: false } });
    const sealed = (await core.messageList({ address, limit: 50 })).messages;
    const sealedRow = sealed.find((row) => row.id === textRow.id);
    assert.equal(sealedRow?.sealed, true);
    assert.equal("text" in sealedRow!, false);

    const revealed = await core.messageReveal({
      address,
      messageId: textRow.id,
    });
    assert.equal(revealed.id, textRow.id);
    assert.equal(revealed.kind, "text");
    assert.equal(revealed.text, expected);

    await assert.rejects(
      core.messageReveal({ address, messageId: "no-such-message" }),
      (error) => errorCode(error) === "NOT_FOUND",
    );
    await assert.rejects(
      core.messageReveal({ address: requestRow.peer, messageId: "wrong-id" }),
      (error) => errorCode(error) === "NOT_FOUND",
    );
    const blocked = (await core.blockList({ localOnly: true })).blocks[0];
    await assert.rejects(
      core.messageReveal({ address: blocked.address, messageId: "m1" }),
      (error) => errorCode(error) === "NOT_FOUND",
    );
    await assert.rejects(
      core.messageReveal({ address, messageId: "" }),
      (error) => errorCode(error) === "INVALID_INPUT",
    );
  } finally {
    core.dispose();
  }
});

test("dev core mirrors kernel strictness for undecodable, expired and preview-only rows", async () => {
  const core = await unlockedClient();
  try {
    const conversations = (await core.conversationList()).conversations;
    const bob = conversations.find((row) => row.peerNickname === "Bob");
    assert.ok(bob);
    const onMessages = (await core.messageList({ address: bob.address, limit: 50 }))
      .messages;
    const undecodable = onMessages.find(
      (row) => row.id === "dev-bob-undecodable",
    );
    assert.ok(undecodable);
    assert.equal(undecodable.undecodable, true);
    assert.equal("sealed" in undecodable, false);
    assert.ok(onMessages.some((row) => row.id === "dev-bob-expired"));
    assert.ok(onMessages.some((row) => row.id === "dev-bob-1"));

    await assert.rejects(
      core.messageReveal({
        address: bob.address,
        messageId: "dev-bob-undecodable",
      }),
      (error) => errorCode(error) === "NOT_FOUND",
    );
    await assert.rejects(
      core.messageReveal({
        address: bob.address,
        messageId: "dev-bob-expired",
      }),
      (error) => errorCode(error) === "NOT_FOUND",
    );
    const revealed = await core.messageReveal({
      address: bob.address,
      messageId: "dev-bob-1",
    });
    assert.equal(revealed.text, "Sent the address.");

    await core.settingsUpdate({ patch: { autoDecryptMessages: false } });
    const offMessages = (
      await core.messageList({ address: bob.address, limit: 50 })
    ).messages;
    const offUndecodable = offMessages.find(
      (row) => row.id === "dev-bob-undecodable",
    );
    assert.ok(offUndecodable);
    assert.equal("sealed" in offUndecodable, false);
    assert.equal(offUndecodable.undecodable, true);
    const offNormal = offMessages.find((row) => row.id === "dev-bob-1");
    assert.equal(offNormal?.sealed, true);
    assert.equal("text" in offNormal!, false);
  } finally {
    core.dispose();
  }
});

test("dev core messageReveal reveals every pending request fixture preview and fails closed", async () => {
  const core = await unlockedClient();
  try {
    const requests = (await core.requestList()).requests;
    const unknown = requests.find((row) => row.id === "dev-req-unknown");
    const spam = requests.find((row) => row.id === "dev-req-spam");
    assert.ok(unknown);
    assert.ok(spam);
    const unknownPreviewId = unknown.previewMessageId;
    const spamPreviewId = spam.previewMessageId;
    const unknownPreview = unknown.preview;
    const spamPreview = spam.preview;
    assert.ok(unknownPreviewId);
    assert.ok(spamPreviewId);
    assert.ok(unknownPreview);
    assert.ok(spamPreview);
    for (const [peer, messageId, text] of [
      [unknown.peer, unknownPreviewId, unknownPreview],
      [spam.peer, spamPreviewId, spamPreview],
    ] as const) {
      const revealed = await core.messageReveal({ address: peer, messageId });
      assert.deepEqual(revealed, { id: messageId, kind: "text", text });
    }

    // The request id is not the preview row id; mismatched ids never reveal.
    await assert.rejects(
      core.messageReveal({ address: spam.peer, messageId: spam.id }),
      (error) => errorCode(error) === "NOT_FOUND",
    );
    await assert.rejects(
      core.messageReveal({
        address: spam.peer,
        messageId: unknownPreviewId,
      }),
      (error) => errorCode(error) === "NOT_FOUND",
    );

    // Blocking the peer hides its pending request preview.
    const blockAdd = core.blockAdd;
    assert.ok(blockAdd);
    await blockAdd({ address: spam.peer });
    await assert.rejects(
      core.messageReveal({
        address: spam.peer,
        messageId: spamPreviewId,
      }),
      (error) => errorCode(error) === "NOT_FOUND",
    );

    // Rejecting the request also fails closed.
    await core.requestReject({ peer: unknown.peer });
    await assert.rejects(
      core.messageReveal({
        address: unknown.peer,
        messageId: unknownPreviewId,
      }),
      (error) => errorCode(error) === "NOT_FOUND",
    );
  } finally {
    core.dispose();
  }
});

test("dev core messageReveal rejects a pending request row without a preview", async () => {
  const holder = globalThis as unknown as { window?: unknown };
  const previousWindow = holder.window;
  const target = new EventTarget() as EventTarget & {
    __keelTestMissingRequestPreview?: boolean;
  };
  target.__keelTestMissingRequestPreview = true;
  holder.window = target;
  const core = createDevCoreClient();
  try {
    await core.vaultImport({ words: WORDS, password: "devpass123" });
    const row = (await core.requestList()).requests.find(
      (request) => request.id === "dev-req-nopreview",
    );
    assert.ok(row?.previewMessageId);
    assert.equal(row.preview, null);
    await assert.rejects(
      core.messageReveal({
        address: row.peer,
        messageId: row.previewMessageId,
      }),
      (error) => errorCode(error) === "NOT_FOUND",
    );
  } finally {
    core.dispose();
    if (previousWindow === undefined) {
      delete holder.window;
    } else {
      holder.window = previousWindow;
    }
  }
});

test("dev core messageReveal serves demo request previews through the demo adapter", async () => {
  resetDemoData();
  const previews = {
    carol: STRINGS.en.demo.requestPreview,
    dave: STRINGS.en.demo.spamPreview,
  };
  const rows = demoRequests(previews);
  const carol = rows.find((row) => row.peer === DEMO_PEERS.carol);
  const dave = rows.find((row) => row.peer === DEMO_PEERS.dave);
  assert.ok(carol?.previewMessageId && dave?.previewMessageId);
  const core = await unlockedClient();
  try {
    const revealedCarol = await core.messageReveal({
      address: carol.peer,
      messageId: carol.previewMessageId,
    });
    assert.deepEqual(revealedCarol, {
      id: carol.previewMessageId,
      kind: "text",
      text: previews.carol,
    });
    const revealedDave = await core.messageReveal({
      address: dave.peer,
      messageId: dave.previewMessageId,
    });
    assert.deepEqual(revealedDave, {
      id: dave.previewMessageId,
      kind: "text",
      text: previews.dave,
    });

    // A mismatched preview row id fails closed.
    await assert.rejects(
      core.messageReveal({
        address: DEMO_PEERS.carol,
        messageId: "unknown-preview-id",
      }),
      (error) => errorCode(error) === "NOT_FOUND",
    );

    // Once accepted/blocked, the demo request is no longer present.
    demoAccept(DEMO_PEERS.carol);
    await assert.rejects(
      core.messageReveal({
        address: carol.peer,
        messageId: carol.previewMessageId,
      }),
      (error) => errorCode(error) === "NOT_FOUND",
    );
    demoBlock(DEMO_PEERS.dave);
    await assert.rejects(
      core.messageReveal({
        address: dave.peer,
        messageId: dave.previewMessageId,
      }),
      (error) => errorCode(error) === "NOT_FOUND",
    );
  } finally {
    core.dispose();
    resetDemoData();
  }
});

test("dev core messageReveal fails closed before unlock", async () => {
  const core = createDevCoreClient();
  try {
    await assert.rejects(
      core.messageReveal({ address: "kl1peer", messageId: "m1" }),
      (error) => errorCode(error) === "VAULT_LOCKED",
    );
  } finally {
    core.dispose();
  }
});

test("demo request fixtures carry filtered and previewMessageId consistently", () => {
  for (const vector of SPAM_FILTER_VECTORS) {
    resetDemoData();
    const rows = demoRequests({
      carol: vector.preview ?? "",
      dave: vector.preview ?? "",
    });
    assert.ok(
      rows.every((row) => row.filtered === vector.filtered),
      `vector ${JSON.stringify(vector)}`,
    );
  }
  resetDemoData();
  for (const locale of ["en", "zh-Hans"] as const) {
    const rows = demoRequests({
      carol: STRINGS[locale].demo.requestPreview,
      dave: STRINGS[locale].demo.spamPreview,
    });
    assert.ok(rows.every((row) => row.previewMessageId === row.id));
    assert.ok(rows.every((row) => typeof row.filtered === "boolean"));
    for (const row of rows) {
      assert.equal(
        row.filtered,
        isPossibleSpamPreview(row.preview ?? ""),
        `${locale} ${row.peer} filtered matches the shared table`,
      );
    }
    assert.equal(
      rows.find((row) => row.peer === DEMO_PEERS.carol)?.filtered,
      false,
    );
    assert.equal(
      rows.find((row) => row.peer === DEMO_PEERS.dave)?.filtered,
      true,
    );
  }
});
