import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { createAndroidCoreClient } from "./core.ts";
import {
  NOT_IMPLEMENTED_OPTIONAL_MEMBERS,
  REQUIRED_CORE_MEMBERS,
  assertCoreMembers,
} from "./coreContract.ts";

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

// Parity with client/ios/src/coreCapabilities.test.ts: the real adapter is
// checked, not just a synthetic object, so a shell-side list that drifts from
// the shipped client goes red here as well as at construction.
test("every required member is callable on the real client", () => {
  const client = createAndroidCoreClient();
  for (const name of REQUIRED_CORE_MEMBERS) {
    assert.equal(
      typeof client[name],
      "function",
      `${name} must be implemented`,
    );
  }
});

test("the assertion fails closed on the real client when a member is missing", () => {
  const client = createAndroidCoreClient();
  const broken = {
    ...client,
    networkProbe: undefined,
  } as unknown as typeof client;
  assert.throws(() => assertCoreMembers(broken), /networkProbe/);
});

test("not-implemented members are absent from the real client", () => {
  assertAbsent(
    createAndroidCoreClient(),
    NOT_IMPLEMENTED_OPTIONAL_MEMBERS.map((entry) => entry.name),
  );
});

test("absence check flags a member the client actually implements", () => {
  // Negative control: a real capability cannot be parked in the
  // not-implemented list to dodge the callable check.
  const implemented = { ...createAndroidCoreClient() };
  assert.throws(() => assertAbsent(implemented, ["networkProbe"]), /networkProbe/);
});

test("messagePeerGet forwards the request to message_peer_get", async () => {
  const globals = globalThis as unknown as { window?: unknown };
  const previousDescriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
  const calls: Array<{ cmd: string; args: Record<string, unknown> }> = [];
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      __TAURI_INTERNALS__: {
        invoke: async (cmd: string, args: Record<string, unknown>) => {
          calls.push({ cmd, args });
          return { address: "peer", relation: "accepted" };
        },
      },
    },
  });
  try {
    const client = createAndroidCoreClient();
    const request = { messageId: "QkJCQkJCQkJCQkJCQkJCQg" };
    assert.deepEqual(await client.messagePeerGet(request), {
      address: "peer",
      relation: "accepted",
    });
    assert.deepEqual(calls, [{ cmd: "message_peer_get", args: { request } }]);
  } finally {
    if (previousDescriptor) {
      Object.defineProperty(globalThis, "window", previousDescriptor);
    } else {
      delete globals.window;
    }
  }
});

test("messageReveal forwards { address, messageId } to message_reveal", async () => {
  const globals = globalThis as unknown as { window?: unknown };
  const previousDescriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
  const calls: Array<{ cmd: string; args: Record<string, unknown> }> = [];
  const response = {
    id: "QkJCQkJCQkJCQkJCQkJCQg",
    kind: "text",
    text: "synthetic reveal body",
  };
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      __TAURI_INTERNALS__: {
        invoke: async (cmd: string, args: Record<string, unknown>) => {
          calls.push({ cmd, args });
          if (cmd === "message_reveal") {
            return response;
          }
          return null;
        },
      },
    },
  });
  try {
    const client = createAndroidCoreClient();
    const request = {
      address: "kl1syntheticpeer",
      messageId: "QkJCQkJCQkJCQkJCQkJCQg",
    };
    assert.deepEqual(await client.messageReveal(request), response);
    assert.deepEqual(calls, [{ cmd: "message_reveal", args: { request } }]);
  } finally {
    if (previousDescriptor) {
      Object.defineProperty(globalThis, "window", previousDescriptor);
    } else {
      delete globals.window;
    }
  }
});

test("blockList forwards omitted, null, empty, false and true request shapes", async () => {
  const globals = globalThis as unknown as { window?: unknown };
  const previousDescriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
  const calls: Array<{ cmd: string; args: Record<string, unknown> }> = [];
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      __TAURI_INTERNALS__: {
        invoke: async (cmd: string, args: Record<string, unknown>) => {
          calls.push({ cmd, args });
          return { blocks: [] };
        },
      },
    },
  });
  try {
    const client = createAndroidCoreClient();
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
      assert.deepEqual(calls.at(-1), {
        cmd: "block_list",
        args: { request: expected },
      });
    }
    assert.equal(calls.length, cases.length);
  } finally {
    if (previousDescriptor) {
      Object.defineProperty(globalThis, "window", previousDescriptor);
    } else {
      delete globals.window;
    }
  }
});

test("blockList passes through non-empty blocks without trimming fields", async () => {
  const globals = globalThis as unknown as { window?: unknown };
  const previousDescriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
  const syntheticPeer = "synthetic-peer-0001";
  const mockResponse = {
    blocks: [{ address: syntheticPeer, blockedAt: 1_700_000_000_123 }],
  };
  const calls: Array<{ cmd: string; args: Record<string, unknown> }> = [];
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      __TAURI_INTERNALS__: {
        invoke: async (cmd: string, args: Record<string, unknown>) => {
          calls.push({ cmd, args });
          return mockResponse;
        },
      },
    },
  });
  try {
    const client = createAndroidCoreClient();
    const response = await client.blockList({ localOnly: true });
    assert.equal(response.blocks.length, 1);
    assert.equal(response.blocks[0].address, mockResponse.blocks[0].address);
    assert.equal(response.blocks[0].address.length, syntheticPeer.length);
    assert.ok(response.blocks[0].address.startsWith("synthetic-"));
    assert.ok(response.blocks[0].address.endsWith("-0001"));
    assert.equal(response.blocks[0].blockedAt, 1_700_000_000_123);
    assert.deepEqual(Object.keys(response.blocks[0]).sort(), [
      "address",
      "blockedAt",
    ]);
    assert.deepEqual(calls.at(-1), {
      cmd: "block_list",
      args: { request: { localOnly: true } },
    });
  } finally {
    if (previousDescriptor) {
      Object.defineProperty(globalThis, "window", previousDescriptor);
    } else {
      delete globals.window;
    }
  }
});

test("the Android shell asserts every optional member it implements", () => {
  // The list is the shell's actual support, not the contract's optionals.
  assert.deepEqual([...REQUIRED_CORE_MEMBERS], [
    "vaultEnableBiometric",
    "vaultDisableBiometric",
    "vaultUnlockBiometric",
    "vaultSecretPreviewBegin",
    "vaultSecretPreviewEnd",
    "clipboardMark",
    "clipboardClearIfUnchanged",
    "addressValidate",
    "whenUiEventsReady",
    "networkEnable",
    "networkProbe",
    "openExternal",
    "pushStatus",
    "pushSetEnabled",
    "blockAdd",
    "relationsSync",
    "membershipStatus",
    "membershipAppAccountToken",
    "membershipSubmitAppstore",
    "messagePeerGet",
  ]);

  const complete = Object.fromEntries(
    REQUIRED_CORE_MEMBERS.map((name) => [name, () => undefined]),
  );
  assert.doesNotThrow(() => assertCoreMembers(complete));

  for (const name of REQUIRED_CORE_MEMBERS) {
    const missing: Record<string, unknown> = { ...complete };
    delete missing[name];
    assert.throws(() => assertCoreMembers(missing), new RegExp(name));
    assert.throws(
      () => assertCoreMembers({ ...complete, [name]: "not a function" }),
      new RegExp(name),
    );
  }

  const source = readFileSync(
    new URL("./core.ts", import.meta.url),
    "utf8",
  );
  // The shell's type inherits the shared contract and the factory fails closed
  // before returning a half-implemented client.
  assert.match(source, /extends VaultCoreClient/);
  assert.match(source, /assertCoreMembers\(client\);/);
  assert.match(source, /return client;/);
});

/**
 * Removes comments so doc examples cannot be mistaken for declarations. The
 * `[^:]` guard keeps `https://` inside strings intact; interface bodies carry
 * no strings.
 */
function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/.*$/gm, "$1");
}

/** Declaration modifiers that may sit between a member boundary and its name. */
const MEMBER_MODIFIERS = [
  "readonly",
  "public",
  "private",
  "protected",
  "static",
  "async",
] as const;

/**
 * Returns the top-level member names of an interface that are optional, in
 * either method (`name?(`, `name?<T>(`) or property (`name?:`) form. Scans by
 * brace depth instead of line regexes, so multi-line signatures, generics with
 * defaults, and nested object parameter types cannot hide a member or pass for
 * one.
 */
function optionalMembers(source: string, interfaceName: string): string[] {
  const cleaned = stripComments(source);
  const declaration = cleaned.indexOf(`interface ${interfaceName}`);
  assert.notEqual(declaration, -1, `${interfaceName} interface not found`);
  const open = cleaned.indexOf("{", declaration);
  assert.notEqual(open, -1, `${interfaceName} body not found`);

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
  assert.notEqual(close, -1, `${interfaceName} body is unbalanced`);
  const body = cleaned.slice(open + 1, close);

  /**
   * Whether `nameStart` is where a member declaration begins. A `?` elsewhere
   * (an optional parameter `x?:`, a conditional type `A extends B ? …`) is not
   * a member, and only member boundaries (`{`, `}`, `;`, `,`) or the body start
   * may precede one. Modifier keywords are skipped first so `readonly foo?:`
   * is still found — a missed member is a silent false pass.
   */
  function isMemberPosition(nameStart: number): boolean {
    let cursor = nameStart;
    for (;;) {
      while (cursor > 0 && /\s/.test(body[cursor - 1])) {
        cursor -= 1;
      }
      const modifier = MEMBER_MODIFIERS.find((word) => {
        const start = cursor - word.length;
        return (
          start >= 0 &&
          body.slice(start, cursor) === word &&
          (start === 0 || !/[\w$]/.test(body[start - 1]))
        );
      });
      if (modifier === undefined) {
        break;
      }
      cursor -= modifier.length;
    }
    return cursor === 0 || "{};,".includes(body[cursor - 1]);
  }

  const names = new Set<string>();
  let memberDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  for (let index = 0; index < body.length; index += 1) {
    const char = body[index];
    if (char === "{") {
      memberDepth += 1;
      continue;
    }
    if (char === "}") {
      memberDepth -= 1;
      continue;
    }
    if (char === "(") {
      parenDepth += 1;
      continue;
    }
    if (char === ")") {
      parenDepth -= 1;
      continue;
    }
    if (char === "[") {
      bracketDepth += 1;
      continue;
    }
    if (char === "]") {
      bracketDepth -= 1;
      continue;
    }
    if (
      memberDepth !== 0 ||
      parenDepth !== 0 ||
      bracketDepth !== 0 ||
      char !== "?"
    ) {
      continue;
    }
    const match = /([A-Za-z_$][\w$]*)\s*$/.exec(body.slice(0, index));
    if (!match || match.index === undefined) {
      continue;
    }
    let next = index + 1;
    while (next < body.length && /\s/.test(body[next])) {
      next += 1;
    }
    if (
      next < body.length &&
      "(<:".includes(body[next]) &&
      isMemberPosition(match.index)
    ) {
      names.add(match[1]);
    }
  }
  return [...names];
}

test("the optional scanner covers every declaration form", () => {
  const fixture = [
    "interface Fixture extends Parent {",
    "  plain(): void;",
    "  optionalMethod?(): void;",
    "  generic?<T = string>(value: T): T;",
    "  multiLine?(",
    "    value: string,",
    "  ): Promise<void>;",
    "  property?: string;",
    "  foo?(x?: string): void;",
    "  readonly readOnlyOptional?: number;",
    "  conditional<T>(value: A extends B ? (string) : number): void;",
    "  nested(value: { inner?: string }): void;",
    "  // commented?(): void;",
    "  /* blockCommented?: string; */",
    "}",
  ].join("\n");
  assert.deepEqual(optionalMembers(fixture, "Fixture").sort(), [
    "foo",
    "generic",
    "multiLine",
    "optionalMethod",
    "property",
    "readOnlyOptional",
  ]);
});

test("every contract-optional member is explicitly classified", () => {
  const types = readFileSync(
    new URL("../../../packages/ui/src/types.ts", import.meta.url),
    "utf8",
  );
  const optional = optionalMembers(types, "VaultCoreClient");
  assert.ok(optional.length > 0, "the contract has optional methods");

  const required: readonly string[] = REQUIRED_CORE_MEMBERS;
  const deferred = new Set(
    NOT_IMPLEMENTED_OPTIONAL_MEMBERS.map((entry) => entry.name),
  );
  for (const name of optional) {
    assert.ok(
      required.includes(name) || deferred.has(name),
      `contract optional ${name} must be in REQUIRED_CORE_MEMBERS or NOT_IMPLEMENTED_OPTIONAL_MEMBERS`,
    );
  }
  // Android implements all contract optionals today.
  assert.deepEqual(NOT_IMPLEMENTED_OPTIONAL_MEMBERS, []);
  assert.deepEqual([...optional].sort(), [...required].sort());

  const stale = [...required, ...deferred].filter(
    (name) => !optional.includes(name),
  );
  assert.deepEqual(
    stale,
    [],
    `stale capability entries (no longer optional in @keel/ui): ${stale.join(", ")}`,
  );

  // CoreClient is the inherited parent surface, so anything optional there is
  // part of the same classification problem. It has none today; if that
  // changes, classify the member and widen the scan in the same change.
  const contracts = readFileSync(
    new URL("../../../packages/contracts/src/core.ts", import.meta.url),
    "utf8",
  );
  assert.deepEqual(
    optionalMembers(contracts, "CoreClient"),
    [],
    "CoreClient must not grow optional members unclassified",
  );
});
