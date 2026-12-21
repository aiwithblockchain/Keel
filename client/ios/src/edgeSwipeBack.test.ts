import assert from "node:assert/strict";
import test from "node:test";

import {
  setEdgeSwipeBackEnabled,
  type EdgeSwipeBackRuntime,
} from "./edgeSwipeBack.ts";

function fakeRuntime(
  onInvoke: (
    command: string,
    args?: Record<string, unknown>,
  ) => Promise<unknown> = async () => undefined,
): {
  runtime: EdgeSwipeBackRuntime;
  invokes: { command: string; args?: Record<string, unknown> }[];
} {
  const invokes: { command: string; args?: Record<string, unknown> }[] = [];
  return {
    invokes,
    runtime: {
      async invoke<T>(command: string, args?: Record<string, unknown>) {
        invokes.push({ command, args });
        return (await onInvoke(command, args)) as T;
      },
    },
  };
}

test("setEdgeSwipeBackEnabled forwards the boolean to edge_swipe_back_set", async () => {
  const { runtime, invokes } = fakeRuntime();
  await setEdgeSwipeBackEnabled(true, runtime);
  await setEdgeSwipeBackEnabled(false, runtime);
  assert.deepEqual(invokes, [
    { command: "edge_swipe_back_set", args: { enabled: true } },
    { command: "edge_swipe_back_set", args: { enabled: false } },
  ]);
});

test("setEdgeSwipeBackEnabled swallows IPC failures and still resolves", async () => {
  const { runtime, invokes } = fakeRuntime(async () => {
    throw new Error("command not available");
  });
  await assert.doesNotReject(setEdgeSwipeBackEnabled(true, runtime));
  await assert.doesNotReject(setEdgeSwipeBackEnabled(false, runtime));
  assert.equal(invokes.length, 2);
});
