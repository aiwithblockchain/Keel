import assert from "node:assert/strict";
import test from "node:test";

import {
  createAndroidPlatform,
  whenAppStateReady,
  type AppStateEvents,
} from "./platform.ts";

type Handler = (event: { payload: unknown }) => void;
type Unlisten = () => void;

function createFakeEvents() {
  const listenCalls: string[] = [];
  const unlistened: string[] = [];
  const registered: Array<{ event: string; handler: Handler }> = [];
  const pending: Array<() => void> = [];
  const events: AppStateEvents = {
    listen<T>(event: string, handler: (event: { payload: T }) => void) {
      listenCalls.push(event);
      return new Promise<Unlisten>((resolve) => {
        pending.push(() => {
          const entry = { event, handler: handler as Handler };
          registered.push(entry);
          resolve(() => {
            unlistened.push(event);
            const index = registered.indexOf(entry);
            if (index >= 0) {
              registered.splice(index, 1);
            }
          });
        });
      });
    },
  };
  const resolveAll = () => {
    const due = pending.splice(0);
    for (const resolve of due) {
      resolve();
    }
  };
  const emit = (event: string, payload: unknown = null) => {
    for (const entry of [...registered]) {
      if (entry.event === event) {
        entry.handler({ payload });
      }
    }
  };
  return { events, listenCalls, unlistened, registered, resolveAll, emit };
}

const flush = async () => {
  await Promise.resolve();
  await Promise.resolve();
};

test("createAndroidPlatform builds without the Vite demo define and starts background", () => {
  // `node --test` never injects `__KEEL_DEMO__`; constructing the adapter must
  // still succeed and report the production default.
  const platform = createAndroidPlatform();
  assert.equal(platform.demoMode, false);
  assert.equal(platform.getAppState(), "background");
});

test("AppState changes only through the two authoritative events", async () => {
  const fake = createFakeEvents();
  const platform = createAndroidPlatform(fake.events);
  assert.equal(platform.getAppState(), "background");
  const seen: string[] = [];
  const unsubscribe = platform.subscribeAppState((state) => seen.push(state));
  assert.deepEqual(
    [...fake.listenCalls].sort(),
    ["keel:app-active", "keel:app-background"],
  );
  await flush();
  fake.resolveAll();
  await flush();

  fake.emit("keel:app-active", null);
  assert.equal(platform.getAppState(), "active");
  fake.emit("keel:app-background", null);
  assert.equal(platform.getAppState(), "background");
  fake.emit("keel:app-active", null);
  assert.equal(platform.getAppState(), "active");
  assert.deepEqual(seen, ["active", "background", "active"]);

  unsubscribe();
  assert.deepEqual([...fake.unlistened].sort(), [
    "keel:app-active",
    "keel:app-background",
  ]);
});

test("document visibility never upgrades AppState", async () => {
  const hadDocument = Object.prototype.hasOwnProperty.call(globalThis, "document");
  const globals = globalThis as unknown as { document?: unknown };
  const previous = globals.document;
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: {
      visibilityState: "visible",
      addEventListener() {},
      removeEventListener() {},
    },
  });
  try {
    const fake = createFakeEvents();
    const platform = createAndroidPlatform(fake.events);
    const seen: string[] = [];
    const unsubscribe = platform.subscribeAppState((state) => seen.push(state));
    await flush();
    fake.resolveAll();
    await flush();
    assert.equal(platform.getAppState(), "background");
    assert.deepEqual(seen, []);
    // Even a visibilitychange event has no authority.
    fake.emit("visibilitychange", null);
    assert.equal(platform.getAppState(), "background");
    unsubscribe();
  } finally {
    if (hadDocument) {
      Object.defineProperty(globalThis, "document", {
        configurable: true,
        value: previous,
      });
    } else {
      delete globals.document;
    }
  }
});

test("stale listen resolutions are unlistened and ignored across generations", async () => {
  const fake = createFakeEvents();
  const platform = createAndroidPlatform(fake.events);
  const seen: string[] = [];
  const first = platform.subscribeAppState((state) => seen.push(state));
  const second = platform.subscribeAppState((state) => seen.push(state));
  // Unsubscribe everyone before the async listen calls settle.
  first();
  second();
  fake.resolveAll();
  await flush();
  assert.equal(fake.unlistened.length, 2);
  assert.equal(fake.registered.length, 0);
  fake.emit("keel:app-active", null);
  assert.equal(platform.getAppState(), "background");
  assert.deepEqual(seen, []);

  // A fresh subscription attaches a new generation and works normally.
  const third = platform.subscribeAppState((state) => seen.push(state));
  fake.resolveAll();
  await flush();
  assert.equal(fake.registered.length, 2);
  fake.emit("keel:app-active", null);
  assert.equal(platform.getAppState(), "active");
  assert.deepEqual(seen, ["active"]);
  third();
  assert.equal(fake.registered.length, 0);
});

test("AppState listeners start at creation and readiness waits for delayed registration", async () => {
  const fake = createFakeEvents();
  const platform = createAndroidPlatform(fake.events);
  assert.deepEqual([...fake.listenCalls].sort(), [
    "keel:app-active",
    "keel:app-background",
  ]);
  let ready = false;
  const waiting = whenAppStateReady().then(() => {
    ready = true;
  });
  await flush();
  assert.equal(ready, false, "readiness waits until both listens settle");

  // An event arriving before the async listen registration is lost, so the
  // shell's post-readiness replay is what recovers the authoritative state.
  fake.emit("keel:app-active", null);
  assert.equal(platform.getAppState(), "background");
  fake.resolveAll();
  await waiting;
  assert.equal(ready, true);
  fake.emit("keel:app-active", null);
  assert.equal(platform.getAppState(), "active");
});

test("AppState listen failure settles readiness and retries on the next wait", async () => {
  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(" "));
  };
  try {
    const registered: Array<{ event: string; handler: Handler }> = [];
    let attempts = 0;
    const events: AppStateEvents = {
      listen<T>(event: string, handler: (event: { payload: T }) => void) {
        attempts += 1;
        if (attempts <= 2) {
          return Promise.reject(new Error("listen unavailable"));
        }
        const entry = { event, handler: handler as Handler };
        registered.push(entry);
        return Promise.resolve(() => {
          const index = registered.indexOf(entry);
          if (index >= 0) {
            registered.splice(index, 1);
          }
        });
      },
    };
    const platform = createAndroidPlatform(events);
    await flush();
    await flush();
    assert.equal(attempts, 2);
    assert.ok(
      warnings.some((line) => line.includes("keel:app-active")),
      "failed listen reports the event name only",
    );
    assert.equal(platform.getAppState(), "background");

    await whenAppStateReady();
    assert.equal(attempts, 4);
    assert.equal(registered.length, 2);
    const active = registered.find(
      (entry) => entry.event === "keel:app-active",
    );
    assert.ok(active, "active listener registered after retry");
    active.handler({ payload: null });
    assert.equal(platform.getAppState(), "active");
  } finally {
    console.warn = originalWarn;
  }
});
