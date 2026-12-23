import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  IOS_CLIENT_CAPABILITIES,
  IOS_NOT_IMPLEMENTED,
  assertClientCapabilities,
  createIosCoreClient,
} from "./core.ts";

// Shared UI silently skips an optional capability that a shell does not
// implement (the networkProbe gap), so the shell advertises its supported set
// and fails closed when the adapter object drifts from it.
test("every advertised capability is a callable member", () => {
  const client = createIosCoreClient();
  for (const name of IOS_CLIENT_CAPABILITIES) {
    assert.equal(
      typeof client[name],
      "function",
      `${name} must be implemented`,
    );
  }
});

test("capability assertion fails closed on a missing member", () => {
  const client = createIosCoreClient();
  const broken = {
    ...client,
    networkProbe: undefined,
  } as unknown as typeof client;
  assert.throws(() => assertClientCapabilities(broken), /networkProbe/);
});

function assertAbsent(client: object, names: readonly string[]): void {
  const record = client as Record<string, unknown>;
  for (const name of names) {
    assert.equal(
      typeof record[name],
      "undefined",
      `${name} is listed as not implemented but the client provides it`,
    );
  }
}

test("not-implemented members are absent from the adapter", () => {
  assertAbsent(createIosCoreClient(), IOS_NOT_IMPLEMENTED);
});

test("absence check flags a member the client actually implements", () => {
  // Negative control: the same helper must reject an implemented member, so a
  // real capability cannot be parked in IOS_NOT_IMPLEMENTED to dodge checks.
  const implemented = { ...createIosCoreClient() } as object;
  assert.throws(() => assertAbsent(implemented, ["networkProbe"]), /networkProbe/);
});

/**
 * Removes comments so doc examples cannot be mistaken for declarations. The
 * `[^:]` guard keeps `https://` inside strings intact; the interface body
 * itself contains no strings.
 */
function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/.*$/gm, "$1");
}

/**
 * Reads the shared `VaultCoreClient` interface and returns its optional member
 * names (method `name?(...)` or property `name?:` form). Scans by brace depth
 * instead of line regexes, so multi-line signatures, generics and nested
 * parameter types cannot hide a member.
 */
function optionalVaultMembers(source: string): string[] {
  const cleaned = stripComments(source);
  const declaration = cleaned.indexOf("interface VaultCoreClient");
  assert.notEqual(declaration, -1, "VaultCoreClient interface not found");
  const open = cleaned.indexOf("{", declaration);
  assert.notEqual(open, -1, "VaultCoreClient body not found");

  let depth = 0;
  let close = -1;
  for (let index = open; index < cleaned.length; index += 1) {
    if (cleaned[index] === "{") {
      depth += 1;
    } else if (cleaned[index] === "}") {
      depth -= 1;
      if (depth === 0) {
        close = index;
        break;
      }
    }
  }
  assert.notEqual(close, -1, "VaultCoreClient body is unbalanced");
  const body = cleaned.slice(open + 1, close);

  const names = new Set<string>();
  let memberDepth = 0;
  let parenDepth = 0;
  for (let index = 0; index < body.length; index += 1) {
    const char = body[index];
    if (char === "{") {
      memberDepth += 1;
      continue;
    }
    if (char === "}") {
      if (memberDepth > 0) memberDepth -= 1;
      continue;
    }
    if (char === "(") {
      parenDepth += 1;
      continue;
    }
    if (char === ")") {
      if (parenDepth > 0) parenDepth -= 1;
      continue;
    }
    // Member markers live at the interface level only; a `?` inside a
    // parameter list (`relationsSync?(cursor?: string)`) is an optional
    // parameter, not an optional member.
    if (memberDepth !== 0 || parenDepth !== 0 || char !== "?") {
      continue;
    }
    const match = /([A-Za-z_$][\w$]*)\s*$/.exec(body.slice(0, index));
    if (!match) {
      continue;
    }
    let next = index + 1;
    while (next < body.length && /\s/.test(body[next])) {
      next += 1;
    }
    // Optional method `name?<T>(` / `name?(` or optional property `name?:`.
    if (next < body.length && "(<:".includes(body[next])) {
      names.add(match[1]);
    }
  }
  return [...names];
}

test("scanner reads only member-level optional markers", () => {
  // A synthetic interface pins the parsing rule: optional parameters and
  // optional fields of parameter object types are not optional members.
  const source = `export interface VaultCoreClient extends CoreClient {
  relationsSync?(cursor?: string, page?: { cursor?: string }): Promise<void>;
  networkProbe?(): Promise<void>;
  blockAdd?(request: { cursor?: string }): Promise<void>;
  relationLimit?: number;
  required(request: { cursor?: string }): Promise<void>;
}`;
  assert.deepEqual(optionalVaultMembers(source).sort(), [
    "blockAdd",
    "networkProbe",
    "relationLimit",
    "relationsSync",
  ]);
});

// Runtime second line of defence: re-derive the shared optional surface from
// its source. The compile-time `AssertNever` guard in core.ts already stops
// the build on an unclassified member; this test also catches a list that was
// edited around the guard (e.g. a merge that dropped the type check).
test("shared optional members are classified as implemented or not", () => {
  const source = readFileSync(
    new URL("../../../packages/ui/src/types.ts", import.meta.url),
    "utf8",
  );
  const optional = optionalVaultMembers(source);
  const implemented = new Set<string>(IOS_CLIENT_CAPABILITIES);
  const notImplemented = new Set<string>(IOS_NOT_IMPLEMENTED);

  const missing = optional.filter(
    (name) => !implemented.has(name) && !notImplemented.has(name),
  );
  assert.deepEqual(
    missing,
    [],
    `unclassified optional VaultCoreClient members: ${missing.join(", ")}`,
  );

  const overlap = [...implemented].filter((name) => notImplemented.has(name));
  assert.deepEqual(overlap, [], `members in both lists: ${overlap.join(", ")}`);

  const stale = [...implemented, ...notImplemented].filter(
    (name) => !optional.includes(name),
  );
  assert.deepEqual(
    stale,
    [],
    `stale capability entries (no longer optional in @keel/ui): ${stale.join(", ")}`,
  );
});

test("accountDeleteStatus is a required no-arg member invoking account_delete_status", async () => {
  const source = readFileSync(new URL("./core.ts", import.meta.url), "utf8");
  assert.match(
    source,
    /accountDeleteStatus\(\): Promise<AccountDeleteStatusResponse>;/,
    "IosCoreClient must declare accountDeleteStatus as required with no parameters",
  );
  assert.equal(
    (IOS_NOT_IMPLEMENTED as readonly string[]).includes("accountDeleteStatus"),
    false,
  );

  const calls: Array<{ command: string; args?: Record<string, unknown> }> = [];
  const previous = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = {
    __TAURI_INTERNALS__: {
      invoke: async (command: string, args?: Record<string, unknown>) => {
        calls.push({ command, args });
        if (command === "plugin:event|listen") {
          return 1;
        }
        if (command === "account_delete_status") {
          return { phase: "none" };
        }
        return null;
      },
      transformCallback: () => 1,
      unregisterCallback: () => undefined,
      convertFileSrc: (path: string) => path,
    },
    __TAURI_EVENT_PLUGIN_INTERNALS__: {
      unregisterListener() {},
    },
  };
  try {
    const client = createIosCoreClient();
    try {
      const response = await client.accountDeleteStatus();
      assert.deepEqual(response, { phase: "none" });
      const statusCalls = calls.filter(
        (call) => call.command === "account_delete_status",
      );
      assert.equal(statusCalls.length, 1);
      assert.ok(
        statusCalls[0]?.args === undefined ||
          Object.keys(statusCalls[0].args).length === 0,
        "accountDeleteStatus must send no request payload",
      );
      await client.whenUiEventsReady();
      await Promise.resolve();
    } finally {
      client.dispose();
      await Promise.resolve();
    }
  } finally {
    if (previous === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = previous;
    }
  }
});

test("accountDeleteUnlock is a required password member invoking account_delete_unlock", async () => {
  const source = readFileSync(new URL("./core.ts", import.meta.url), "utf8");
  assert.match(
    source,
    /accountDeleteUnlock\(password: string\): Promise<VaultStatus>;/,
    "IosCoreClient must declare accountDeleteUnlock as required with a password parameter",
  );
  assert.doesNotMatch(
    source,
    /accountDeleteUnlock\?\(/,
    "accountDeleteUnlock must not be optional",
  );
  assert.equal(
    (IOS_NOT_IMPLEMENTED as readonly string[]).includes("accountDeleteUnlock"),
    false,
  );

  const status = {
    state: "unlocked",
    biometric: "none",
    strongBiometric: false,
    hasPattern: false,
    duressEnabled: true,
  };
  const calls: Array<{ command: string; args?: Record<string, unknown> }> = [];
  const previous = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = {
    __TAURI_INTERNALS__: {
      invoke: async (command: string, args?: Record<string, unknown>) => {
        calls.push({ command, args });
        if (command === "plugin:event|listen") {
          return 1;
        }
        if (command === "account_delete_unlock") {
          return status;
        }
        return null;
      },
      transformCallback: () => 1,
      unregisterCallback: () => undefined,
      convertFileSrc: (path: string) => path,
    },
    __TAURI_EVENT_PLUGIN_INTERNALS__: {
      unregisterListener() {},
    },
  };
  try {
    const client = createIosCoreClient();
    try {
      const response = await client.accountDeleteUnlock("eight8888");
      assert.deepEqual(response, status);
      const unlockCalls = calls.filter(
        (call) => call.command === "account_delete_unlock",
      );
      assert.equal(unlockCalls.length, 1);
      assert.deepEqual(
        unlockCalls[0]?.args,
        { password: "eight8888" },
        "accountDeleteUnlock must send the password under { password }",
      );
      await client.whenUiEventsReady();
      await Promise.resolve();
    } finally {
      client.dispose();
      await Promise.resolve();
    }
  } finally {
    if (previous === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = previous;
    }
  }
});

type TauriEventCallback = (event: unknown) => void;

function installTauriEventMock() {
  const calls: Array<{ command: string; args?: Record<string, unknown> }> = [];
  const callbacks = new Map<number, TauriEventCallback>();
  const listeners = new Map<
    number,
    { event: string; handler: TauriEventCallback }
  >();
  let nextCallbackId = 1;
  let nextListenerId = 1;
  const previous = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = {
    __TAURI_INTERNALS__: {
      invoke: async (command: string, args?: Record<string, unknown>) => {
        calls.push({ command, args });
        if (command === "plugin:event|listen") {
          const listenerId = nextListenerId++;
          const event = String(args?.event ?? "");
          const handler = callbacks.get(Number(args?.handler ?? 0));
          if (handler) {
            listeners.set(listenerId, { event, handler });
          }
          return listenerId;
        }
        if (command === "message_peer_get") {
          return { address: "kl1peer", relation: "accepted" };
        }
        return null;
      },
      transformCallback: (callback: TauriEventCallback) => {
        const id = nextCallbackId++;
        callbacks.set(id, callback);
        return id;
      },
      unregisterCallback: () => undefined,
      convertFileSrc: (path: string) => path,
    },
    __TAURI_EVENT_PLUGIN_INTERNALS__: {
      unregisterListener: (_event: string, listenerId: number) => {
        listeners.delete(listenerId);
      },
    },
  };
  return {
    calls,
    emit(event: string, payload: unknown) {
      for (const [id, listener] of listeners) {
        if (listener.event === event) {
          listener.handler({ event, id, payload });
        }
      }
    },
    restore() {
      if (previous === undefined) {
        delete (globalThis as { window?: unknown }).window;
      } else {
        (globalThis as { window?: unknown }).window = previous;
      }
    },
  };
}

test("push-wake eager bridge merges buffered payloads and replays to late subscribers", async () => {
  const mock = installTauriEventMock();
  try {
    const client = createIosCoreClient();
    try {
      await client.whenUiEventsReady();
      mock.emit("push-wake", { messageId: "QkJCQkJCQkJCQkJCQkJCQg" });
      mock.emit("push-wake", { messageId: "not-a-valid-mid" });
      mock.emit("push-wake", { messageId: "AAAAAAAAAAAAAAAAAAAAAA" });

      const first: unknown[] = [];
      const second: unknown[] = [];
      const offFirst = client.subscribeUiEvent("push-wake", (payload) => {
        first.push(payload);
      });
      const offSecond = client.subscribeUiEvent("push-wake", (payload) => {
        second.push(payload);
      });
      await Promise.resolve();
      assert.deepEqual(first, [{ messageId: "AAAAAAAAAAAAAAAAAAAAAA" }]);
      assert.deepEqual(second, [{ messageId: "AAAAAAAAAAAAAAAAAAAAAA" }]);

      const late: unknown[] = [];
      client.subscribeUiEvent("push-wake", (payload) => {
        late.push(payload);
      });
      await Promise.resolve();
      assert.deepEqual(late, [], "a flushed wake is not replayed to later subscribers");

      mock.emit("push-wake", {});
      assert.deepEqual(first, [
        { messageId: "AAAAAAAAAAAAAAAAAAAAAA" },
        {},
      ]);
      assert.deepEqual(second, [
        { messageId: "AAAAAAAAAAAAAAAAAAAAAA" },
        {},
      ]);
      assert.deepEqual(late, [{}]);
      offFirst();
      offSecond();
    } finally {
      client.dispose();
      await Promise.resolve();
    }
  } finally {
    mock.restore();
  }
});

test("push-wake eager bridge replays an empty payload when no valid mid is present", async () => {
  const mock = installTauriEventMock();
  try {
    const client = createIosCoreClient();
    try {
      await client.whenUiEventsReady();
      mock.emit("push-wake", { messageId: "invalid" });
      const received: unknown[] = [];
      client.subscribeUiEvent("push-wake", (payload) => {
        received.push(payload);
      });
      await Promise.resolve();
      assert.deepEqual(received, [{}]);
    } finally {
      client.dispose();
      await Promise.resolve();
    }
  } finally {
    mock.restore();
  }
});

test("messagePeerGet forwards the request to message_peer_get", async () => {
  assert.ok(
    (IOS_CLIENT_CAPABILITIES as readonly string[]).includes("messagePeerGet"),
    "iOS capability list must declare messagePeerGet",
  );
  const mock = installTauriEventMock();
  try {
    const client = createIosCoreClient();
    try {
      await client.whenUiEventsReady();
      const request = { messageId: "QkJCQkJCQkJCQkJCQkJCQg" };
      const response = await client.messagePeerGet(request);
      assert.deepEqual(response, { address: "kl1peer", relation: "accepted" });
      const call = mock.calls.find(
        (entry) => entry.command === "message_peer_get",
      );
      assert.deepEqual(call?.args, { request });
    } finally {
      client.dispose();
      await Promise.resolve();
    }
  } finally {
    mock.restore();
  }
});
