import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  NOT_IMPLEMENTED_OPTIONAL_MEMBERS,
  REQUIRED_CORE_MEMBERS,
  assertCoreMembers,
} from "./coreContract.ts";

test("the Android shell asserts every optional member it implements", () => {
  // The list is the shell's actual support, not the contract's optionals.
  assert.deepEqual([...REQUIRED_CORE_MEMBERS], [
    "vaultEnableBiometric",
    "vaultDisableBiometric",
    "vaultUnlockBiometric",
    "whenUiEventsReady",
    "networkEnable",
    "networkProbe",
    "blockAdd",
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

test("every contract-optional member is explicitly classified", () => {
  const types = readFileSync(
    new URL("../../../packages/ui/src/types.ts", import.meta.url),
    "utf8",
  );
  const start = types.indexOf("export interface VaultCoreClient");
  assert.ok(start >= 0, "VaultCoreClient exists");
  const end = types.indexOf("\n}", start);
  assert.ok(end > start, "VaultCoreClient body is bounded");
  const optional = [
    ...types.slice(start, end).matchAll(/^ {2}(\w+)\?\(/gm),
  ].map((match) => match[1]);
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
});
