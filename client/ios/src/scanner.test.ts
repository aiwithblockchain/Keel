import assert from "node:assert/strict";
import test from "node:test";

import {
  createScanner,
  decodeScanCapabilities,
  type ScannerRuntime,
} from "./scanner.ts";

const flush = (): Promise<void> =>
  new Promise((resolve) => {
    setImmediate(resolve);
  });

type FakeHandler = (event: { payload: unknown }) => void;

interface FakeRuntime {
  runtime: ScannerRuntime;
  invokes: { command: string; args?: Record<string, unknown> }[];
  handlers: Map<string, FakeHandler[]>;
  released: string[];
  emit(event: string, payload: unknown): void;
}

function fakeRuntime(
  onInvoke: (
    command: string,
    args?: Record<string, unknown>,
  ) => Promise<unknown> = async () => true,
): FakeRuntime {
  const invokes: FakeRuntime["invokes"] = [];
  // Real Tauri keeps one listener per call, so the fake must too.
  const handlers = new Map<string, FakeHandler[]>();
  const released: string[] = [];
  return {
    invokes,
    handlers,
    released,
    emit(event, payload) {
      for (const handler of handlers.get(event) ?? []) {
        handler({ payload });
      }
    },
    runtime: {
      async invoke<T>(command: string, args?: Record<string, unknown>) {
        invokes.push({ command, args });
        return (await onInvoke(command, args)) as T;
      },
      async listen<T>(
        event: string,
        handler: (event: { payload: T }) => void,
      ) {
        const entry = handler as unknown as FakeHandler;
        handlers.set(event, [...(handlers.get(event) ?? []), entry]);
        return () => {
          released.push(event);
          handlers.set(
            event,
            (handlers.get(event) ?? []).filter((each) => each !== entry),
          );
        };
      },
    },
  };
}

test("scan capabilities keep the shell's (supported, torch) order", () => {
  const caps = decodeScanCapabilities([true, false]);
  assert.equal(caps.supported, true);
  assert.equal(caps.torch, false);

  const flipped = decodeScanCapabilities([false, true]);
  assert.equal(flipped.supported, false);
  assert.equal(flipped.torch, true);

  assert.deepEqual(decodeScanCapabilities([true, true]), {
    supported: true,
    torch: true,
  });
  assert.deepEqual(decodeScanCapabilities(null), {
    supported: false,
    torch: false,
  });
  assert.deepEqual(decodeScanCapabilities(undefined), {
    supported: false,
    torch: false,
  });
});

test("a failed capability read is not cached and the next call retries", async () => {
  let attempts = 0;
  const fake = fakeRuntime(async () => {
    attempts += 1;
    if (attempts === 1) {
      throw new Error("ipc down");
    }
    return [true, true];
  });
  const scanner = createScanner(fake.runtime);

  assert.equal(await scanner.scanSupported(), false);
  // The failure is not remembered: the second call really re-reads.
  assert.equal(await scanner.scanSupported(), true);
  assert.equal(attempts, 2);
  // A successful answer is cached for the rest of the process.
  assert.equal(await scanner.scanTorchCapable(), true);
  assert.equal(attempts, 2);
});

test("scanStart never rejects and answers only a literal true", async () => {
  const failing = createScanner(
    fakeRuntime(async () => {
      throw new Error("ipc down");
    }).runtime,
  );
  assert.equal(await failing.scanStart(), false);

  const truthy = createScanner(fakeRuntime(async () => "yes").runtime);
  assert.equal(await truthy.scanStart(), false);

  const accepted = createScanner(fakeRuntime(async () => true).runtime);
  assert.equal(await accepted.scanStart(), true);
});

test("stop and torch calls swallow IPC failures", async () => {
  const fake = fakeRuntime(async () => {
    throw new Error("ipc down");
  });
  const scanner = createScanner(fake.runtime);
  await assert.doesNotReject(scanner.scanStop());
  assert.equal(await scanner.scanSetTorch(true), false);
  // The torch argument keeps its contract shape.
  const torch = fake.invokes.find((call) => call.command === "scan_torch");
  assert.deepEqual(torch?.args, { on: true });
});

test("cancelling before the listener resolves releases it at once", async () => {
  let resolveListen: ((unlisten: () => void) => void) | null = null;
  let released = 0;
  let delivered = 0;
  const runtime: ScannerRuntime = {
    async invoke<T>() {
      return true as T;
    },
    listen() {
      return new Promise<() => void>((resolve) => {
        resolveListen = resolve;
      });
    },
  };
  const scanner = createScanner(runtime);
  const cancel = scanner.subscribeScanResult(() => {
    delivered += 1;
  });
  cancel();
  resolveListen!(() => {
    released += 1;
  });
  await flush();
  assert.equal(released, 1);
  assert.equal(delivered, 0);
});

test("scan payloads pass through untouched", async () => {
  const fake = fakeRuntime();
  const scanner = createScanner(fake.runtime);
  const results: unknown[] = [];
  const errors: unknown[] = [];
  scanner.subscribeScanResult((payload) => results.push(payload));
  scanner.subscribeScanError((payload) => errors.push(payload));

  const result = { texts: ["kl1abc", "WIFI:guest"] };
  const error = { kind: "start_failed" as const };
  fake.emit("scan-result", result);
  fake.emit("scan-error", error);

  assert.deepEqual(results, [result]);
  assert.deepEqual(errors, [error]);
});

test("two subscriptions to one event cancel independently", async () => {
  const fake = fakeRuntime();
  const scanner = createScanner(fake.runtime);
  const seenA: unknown[] = [];
  const seenB: unknown[] = [];
  const cancelA = scanner.subscribeScanResult((payload) => seenA.push(payload));
  const cancelB = scanner.subscribeScanResult((payload) => seenB.push(payload));
  await flush();

  cancelA();
  fake.emit("scan-result", { texts: ["one"] });
  assert.deepEqual(seenA, []);
  assert.deepEqual(seenB, [{ texts: ["one"] }]);

  cancelB();
  fake.emit("scan-result", { texts: ["two"] });
  assert.deepEqual(seenB, [{ texts: ["one"] }]);
});

test("a rejected listen leaves the cancel harmless", async () => {
  const runtime: ScannerRuntime = {
    async invoke<T>() {
      return true as T;
    },
    listen() {
      return Promise.reject(new Error("listen down"));
    },
  };
  const scanner = createScanner(runtime);
  const delivered: unknown[] = [];
  const cancel = scanner.subscribeScanResult((payload) =>
    delivered.push(payload),
  );
  assert.doesNotThrow(() => cancel());
  // The scanner's catch consumes the rejection; an unhandled one would fail
  // this test run before the flush elapses.
  await flush();
  assert.deepEqual(delivered, []);
});
