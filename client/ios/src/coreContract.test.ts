import assert from "node:assert/strict";
import test from "node:test";

import { createIosCoreClient } from "./core.ts";

type Invocation = { command: string; args?: Record<string, unknown> };
type InvokeHandler = (
  command: string,
  args?: Record<string, unknown>,
) => Promise<unknown> | unknown;

function installCoreMock(handler: InvokeHandler): {
  calls: Invocation[];
  restore: () => void;
} {
  const calls: Invocation[] = [];
  const globals = globalThis as unknown as { window?: unknown };
  const previousDescriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      __TAURI_INTERNALS__: {
        invoke: async (command: string, args?: Record<string, unknown>) => {
          calls.push({ command, args });
          if (command === "plugin:event|listen") {
            return 1;
          }
          return handler(command, args);
        },
        transformCallback: () => 1,
        unregisterCallback: () => undefined,
        convertFileSrc: (path: string) => path,
      },
      __TAURI_EVENT_PLUGIN_INTERNALS__: {
        unregisterListener() {},
      },
    },
  });
  return {
    calls,
    restore() {
      if (previousDescriptor) {
        Object.defineProperty(globalThis, "window", previousDescriptor);
      } else {
        delete globals.window;
      }
    },
  };
}

async function disposeClient(client: ReturnType<typeof createIosCoreClient>) {
  client.dispose();
  await Promise.resolve();
}

test("blockList forwards omitted, empty, false and true request shapes", async () => {
  const mock = installCoreMock(async () => ({ blocks: [] }));
  try {
    const client = createIosCoreClient();
    try {
      const blockList = client.blockList as (
        request?: unknown,
      ) => Promise<unknown>;
      const cases: Array<[unknown, Record<string, unknown>]> = [
        [undefined, {}],
        [null, {}],
        [{}, {}],
        [{ localOnly: false }, { localOnly: false }],
        [{ localOnly: true }, { localOnly: true }],
      ];
      for (const [request, expected] of cases) {
        assert.deepEqual(await blockList(request), { blocks: [] });
        assert.deepEqual(mock.calls.at(-1), {
          command: "block_list",
          args: { request: expected },
        });
      }
      assert.equal(
        mock.calls.filter((call) => call.command === "block_list").length,
        cases.length,
      );
    } finally {
      await disposeClient(client);
    }
  } finally {
    mock.restore();
  }
});

test("block commands keep the v14 response shapes unchanged", async () => {
  const mock = installCoreMock(async (command) => {
    if (command === "block_list") {
      return {
        blocks: [{ address: "kl1syntheticpeer", blockedAt: 1_700_000_000_123 }],
      };
    }
    if (command === "block_add") {
      return { address: "kl1syntheticpeer", blockedAt: 1_700_000_000_222 };
    }
    if (command === "block_remove") {
      return { unblockedAt: 1_700_000_000_456 };
    }
    return null;
  });
  try {
    const client = createIosCoreClient();
    try {
      const list = await client.blockList({ localOnly: true });
      assert.deepEqual(list, {
        blocks: [{ address: "kl1syntheticpeer", blockedAt: 1_700_000_000_123 }],
      });
      assert.equal("cooldownUntil" in list.blocks[0]!, false);

      const added = await client.blockAdd({ address: "kl1syntheticpeer" });
      assert.deepEqual(added, {
        address: "kl1syntheticpeer",
        blockedAt: 1_700_000_000_222,
      });
      assert.equal("cooldownUntil" in added, false);

      const removed = await client.blockRemove({ address: "kl1syntheticpeer" });
      assert.deepEqual(removed, { unblockedAt: 1_700_000_000_456 });
      assert.equal("cooldownUntil" in removed, false);
      assert.deepEqual(mock.calls.at(-1), {
        command: "block_remove",
        args: { request: { address: "kl1syntheticpeer" } },
      });
    } finally {
      await disposeClient(client);
    }
  } finally {
    mock.restore();
  }
});

test("BLOCKED errors from block and message commands pass through unchanged", async () => {
  const blocked = { code: "BLOCKED" };
  const mock = installCoreMock(async (command) => {
    if (
      [
        "block_list",
        "block_add",
        "block_remove",
        "message_send",
        "message_retry",
      ].includes(command)
    ) {
      throw blocked;
    }
    return null;
  });
  try {
    const client = createIosCoreClient();
    try {
      const calls: Array<() => Promise<unknown>> = [
        () => client.blockList({ localOnly: true }),
        () => client.blockAdd({ address: "kl1syntheticpeer" }),
        () => client.blockRemove({ address: "kl1syntheticpeer" }),
        () =>
          client.messageSend({
            to: "kl1syntheticpeer",
            clientId: "client-1",
            kind: "text",
            text: "hello",
          }),
        () => client.messageRetry({ id: "message-1" }),
      ];
      for (const call of calls) {
        await assert.rejects(call, (error: unknown) => {
          assert.deepEqual(error, blocked);
          return true;
        });
      }
    } finally {
      await disposeClient(client);
    }
  } finally {
    mock.restore();
  }
});

test("messageList preserves persisted failureKind from the shell", async () => {
  const response = {
    messages: [
      {
        id: "message-1",
        address: "kl1syntheticpeer",
        direction: "out",
        status: "failed",
        kind: "text",
        sentAt: 1_700_000_000_000,
        failureKind: "blocked",
      },
    ],
    hasMore: false,
  };
  const mock = installCoreMock(async (command) => {
    if (command === "message_list") {
      return response;
    }
    return null;
  });
  try {
    const client = createIosCoreClient();
    try {
      const listed = await client.messageList({
        address: "kl1syntheticpeer",
        limit: 10,
      });
      assert.deepEqual(listed, response);
      assert.equal(listed.messages[0]?.failureKind, "blocked");
      assert.deepEqual(mock.calls.at(-1), {
        command: "message_list",
        args: {
          request: { address: "kl1syntheticpeer", limit: 10 },
        },
      });
    } finally {
      await disposeClient(client);
    }
  } finally {
    mock.restore();
  }
});

test("messageReveal forwards { address, messageId } to message_reveal", async () => {
  const response = {
    id: "QkJCQkJCQkJCQkJCQkJCQg",
    kind: "text",
    text: "synthetic reveal body",
  };
  const mock = installCoreMock(async (command) => {
    if (command === "message_reveal") {
      return response;
    }
    return null;
  });
  try {
    const client = createIosCoreClient();
    try {
      const request = {
        address: "kl1syntheticpeer",
        messageId: "QkJCQkJCQkJCQkJCQkJCQg",
      };
      assert.deepEqual(await client.messageReveal(request), response);
      assert.deepEqual(mock.calls.at(-1), {
        command: "message_reveal",
        args: { request },
      });
    } finally {
      await disposeClient(client);
    }
  } finally {
    mock.restore();
  }
});
