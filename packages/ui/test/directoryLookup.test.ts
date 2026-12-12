import assert from "node:assert/strict";
import test from "node:test";

import { createDevCoreClient } from "../src/devCoreClient.ts";

const ALICE = "kl1qdev0alice9x7k2m4p8s6v3n5t0w7r1y4u";
const ERIN = "kl1qdev0erin9t2v4x6z8b1d3f5h7j9k2m4n6p";

function codeOf(failure: unknown): string {
  return (failure as { code?: string } | null)?.code ?? "";
}

test("a pasted uppercase address is normalized before lookup", async () => {
  const core = createDevCoreClient();
  const lookup = await core.directoryLookup({ address: ALICE.toUpperCase() });
  assert.equal(lookup.exists, true);
  assert.equal(lookup.address, ALICE);
});

test("the directory-only peer resolves in display case", async () => {
  const core = createDevCoreClient();
  const lookup = await core.directoryLookup({ address: ERIN.toUpperCase() });
  assert.equal(lookup.exists, true);
  assert.equal(lookup.address, ERIN);
});

test("surrounding whitespace is trimmed", async () => {
  const core = createDevCoreClient();
  const lookup = await core.directoryLookup({ address: `  ${ALICE}  ` });
  assert.equal(lookup.exists, true);
});

test("mixed-case input is rejected as invalid", async () => {
  const core = createDevCoreClient();
  await assert.rejects(core.directoryLookup({ address: "Kl1qdev0alice9x7k2m4p8s6v3n5t0w7r1y4u" }), (failure) => {
    assert.equal(codeOf(failure), "INVALID_INPUT");
    return true;
  });
});

test("a well-formed unknown address reports no match", async () => {
  const core = createDevCoreClient();
  const lookup = await core.directoryLookup({
    address: "kl1qdev0nobody9x7k2m4p8s6v3n5t0w7r1y4u",
  });
  assert.equal(lookup.exists, false);
  assert.deepEqual(lookup.suites, []);
});
