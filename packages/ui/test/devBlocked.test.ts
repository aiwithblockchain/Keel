import assert from "node:assert/strict";
import { afterEach } from "node:test";
import test from "node:test";

import { createDevCoreClient } from "../src/devCoreClient.ts";
import { createDevMediaAdapter } from "../src/devMediaAdapter.ts";

const WORDS =
  "abandon ability able about above absent absorb abstract absurd abuse access accident".split(
    " ",
  );
const globalWindow = globalThis as unknown as {
  window?: Record<string, unknown>;
};

function installWindow(
  flags: Record<string, unknown> = {},
): Record<string, unknown> {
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

async function unlockedClient() {
  const core = createDevCoreClient();
  await core.vaultImport({ words: WORDS, password: "devpass123" });
  return core;
}

test("dev blockList supports localOnly and blockRemove has no cooldown", async () => {
  const core = await unlockedClient();
  try {
    const initial = await core.blockList({ localOnly: true });
    assert.ok(initial.blocks.length > 0);
    const target = initial.blocks[0].address;
    assert.ok(
      (await core.directoryLookup({ address: target })).exists,
      "a blocked address is still a known account for NewChat",
    );
    const added = await core.blockAdd!({ address: "kl1qdev0extra8m2p4r6t8v1x3z5b7d9f2h4j6k" });
    assert.ok(
      (await core.blockList({ localOnly: true })).blocks.some(
        (row) => row.address === added.address,
      ),
    );
    const removed = await core.blockRemove({ address: target });
    assert.equal(typeof removed.unblockedAt, "number");
    assert.equal("cooldownUntil" in removed, false);
    assert.equal(
      (await core.blockList({ localOnly: true })).blocks.some(
        (row) => row.address === target,
      ),
      false,
    );
  } finally {
    core.dispose();
  }
});

test("localOnly/network blockList test flags fail with NETWORK", async () => {
  installWindow({ __keelTestLocalBlockListFail: true });
  const core = await unlockedClient();
  try {
    await assert.rejects(
      core.blockList({ localOnly: true }),
      (failure) => (failure as { code?: string }).code === "NETWORK",
    );
    assert.ok((await core.blockList()).blocks.length > 0);
    (globalWindow.window as Record<string, unknown>).__keelTestBlockListFail =
      true;
    delete (globalWindow.window as Record<string, unknown>)
      .__keelTestLocalBlockListFail;
    await assert.rejects(
      core.blockList(),
      (failure) => (failure as { code?: string }).code === "NETWORK",
    );
  } finally {
    core.dispose();
  }
});

test("a blocked send fails with BLOCKED, keeps a failed row, and succeeds after unblock", async () => {
  installWindow();
  const core = await unlockedClient();
  try {
    const blockedAddress = (await core.blockList({ localOnly: true })).blocks[0]
      .address;
    await assert.rejects(
      core.messageSend({
        to: blockedAddress,
        clientId: "blocked-client-1",
        kind: "text",
        text: "hello?",
      }),
      (failure) => (failure as { code?: string }).code === "BLOCKED",
    );
    const page = await core.messageList({ address: blockedAddress, limit: 10 });
    const failed = page.messages.find(
      (message) => message.clientId === "blocked-client-1",
    );
    assert.ok(failed);
    assert.equal(failed.status, "failed");
    assert.equal(failed.failureKind, "blocked");

    await assert.rejects(
      core.messageRetry({ id: failed.id }),
      (failure) => (failure as { code?: string }).code === "BLOCKED",
    );
    await core.blockRemove({ address: blockedAddress });
    const retried = await core.messageRetry({ id: failed.id });
    assert.equal(retried.status, "sent");
    const after = await core.messageList({ address: blockedAddress, limit: 10 });
    assert.equal(
      after.messages.find((message) => message.id === failed.id)?.failureKind,
      undefined,
    );
  } finally {
    core.dispose();
  }
});

test("local account erase clears blocked rows and blocked test flags", async () => {
  const win = installWindow({
    __keelTestBlockedSend: true,
    __keelTestBlockListFail: true,
    __keelTestLocalBlockListFail: true,
  });
  const core = await unlockedClient();
  try {
    await assert.rejects(
      core.blockList({ localOnly: true }),
      (failure) => (failure as { code?: string }).code === "NETWORK",
    );
    await assert.rejects(
      core.blockList(),
      (failure) => (failure as { code?: string }).code === "NETWORK",
    );
    await core.accountDelete({ password: "devpass123", deleteServer: false });
    assert.deepEqual(await core.blockList({ localOnly: true }), { blocks: [] });
    assert.deepEqual(await core.blockList(), { blocks: [] });
    assert.equal("__keelTestBlockedSend" in win, false);
  } finally {
    core.dispose();
  }
});

test("the blocked-send test flag blocks and recovers for a normal peer", async () => {
  const win = installWindow({ __keelTestBlockedSend: true });
  const core = await unlockedClient();
  try {
    const peer = "kl1qdev0flagpeer8m2p4r6t8v1x3z5b7d9f2h4j6k";
    await assert.rejects(
      core.messageSend({
        to: peer,
        clientId: "flag-client-1",
        kind: "text",
        text: "blocked by flag",
      }),
      (failure) => (failure as { code?: string }).code === "BLOCKED",
    );
    const failed = (
      await core.messageList({ address: peer, limit: 10 })
    ).messages.find((message) => message.clientId === "flag-client-1");
    assert.ok(failed);
    assert.equal(failed.failureKind, "blocked");
    delete win.__keelTestBlockedSend;
    const retried = await core.messageRetry({ id: failed.id });
    assert.equal(retried.status, "sent");
  } finally {
    core.dispose();
  }
});

test("dev media adapter calls onUploaded before send and caches uploadId", async () => {
  installWindow();
  const adapter = createDevMediaAdapter();
  try {
    const events: string[] = [];
    const main = {
      path: "dev-media/test.jpg",
      sizeBytes: 100,
      mime: "image/jpeg",
      kind: "image" as const,
    };
    const options = {
      to: "kl1peer",
      clientId: "client-1",
      ids: { messageId: "m1", attachmentId: "a1", uploadId: "upload-cache-1" },
      main,
      onUploaded(info: { uploadId: string; mediaId: string }) {
        events.push(`uploaded:${info.uploadId}/${info.mediaId}`);
      },
    };
    const first = await adapter.sendMedia(options);
    assert.deepEqual(events, [`uploaded:upload-cache-1/${first.mediaId}`]);
    const second = await adapter.sendMedia({
      ...options,
      ids: { ...options.ids, messageId: "m2" },
    });
    assert.equal(second.mediaId, first.mediaId);
    assert.equal(events.length, 2);
    assert.equal(events[1], events[0]);
  } finally {
    adapter.dispose();
  }
});

test("dev media adapter surfaces BLOCKED after onUploaded with ids", async () => {
  const win = installWindow();
  const adapter = createDevMediaAdapter();
  try {
    const main = {
      path: "dev-media/blocked.jpg",
      sizeBytes: 10,
      mime: "image/jpeg",
      kind: "image" as const,
    };
    const uploaded: Array<{ uploadId: string; mediaId: string }> = [];
    const options = {
      to: "kl1peer",
      clientId: "client-2",
      ids: { messageId: "m3", attachmentId: "a2", uploadId: "upload-blocked" },
      main,
      onUploaded(info: { uploadId: string; mediaId: string }) {
        uploaded.push(info);
      },
    };
    const first = await adapter.sendMedia(options);
    win.__keelTestMediaBlocked = true;
    await assert.rejects(adapter.sendMedia(options), (failure) => {
      const value = failure as {
        code?: string;
        uploadId?: string;
        mediaId?: string;
      };
      return (
        value.code === "BLOCKED" &&
        value.uploadId === first.uploadId &&
        value.mediaId === first.mediaId
      );
    });
    assert.equal(uploaded.length, 2);
    assert.deepEqual(uploaded[0], {
      uploadId: first.uploadId,
      mediaId: first.mediaId,
    });
  } finally {
    adapter.dispose();
  }
});
