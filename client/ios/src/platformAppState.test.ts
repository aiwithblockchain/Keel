import assert from "node:assert/strict";
import test from "node:test";

import { createIosPlatform, type AppStateEvents } from "./platform.ts";

interface FakeSubscription {
  event: string;
  handler: (event: { payload: unknown }) => void;
  resolved: boolean;
  resolve: (unlisten: () => void) => void;
  reject: (error: Error) => void;
}

interface FakeQuery {
  command: string;
  resolved: boolean;
  resolve: (value: string) => void;
  reject: (error: Error) => void;
}

function createFakeEvents() {
  const subscriptions: FakeSubscription[] = [];
  const queries: FakeQuery[] = [];
  let unlistened = 0;
  const runtime: AppStateEvents = {
    listen<T>(event: string, handler: (event: { payload: T }) => void) {
      return new Promise<() => void>((resolve, reject) => {
        subscriptions.push({
          event,
          handler: handler as (event: { payload: unknown }) => void,
          resolved: false,
          resolve,
          reject,
        });
      });
    },
    invoke<T>(command: string) {
      return new Promise<T>((resolve, reject) => {
        queries.push({
          command,
          resolved: false,
          resolve: resolve as unknown as (value: string) => void,
          reject,
        });
      });
    },
  };
  const flush = async (): Promise<void> => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  };
  const resolveListeners = (): void => {
    for (const subscription of subscriptions) {
      if (subscription.resolved) {
        continue;
      }
      subscription.resolved = true;
      subscription.resolve(() => {
        unlistened += 1;
      });
    }
  };
  const resolveQuery = (value: string): void => {
    const query = queries.find((candidate) => !candidate.resolved);
    assert.ok(query, "expected a pending app_state_get query");
    query.resolved = true;
    query.resolve(value);
  };
  const rejectQuery = (): void => {
    const query = queries.find((candidate) => !candidate.resolved);
    assert.ok(query, "expected a pending app_state_get query");
    query.resolved = true;
    query.reject(new Error("query failed"));
  };
  const deliver = (event: string, payload: unknown = null): void => {
    for (const subscription of subscriptions) {
      if (subscription.event === event) {
        subscription.handler({ payload });
      }
    }
  };
  return {
    runtime,
    subscriptions,
    queries,
    flush,
    resolveListeners,
    resolveQuery,
    rejectQuery,
    deliver,
    unlistened: () => unlistened,
    queryCommands: () => queries.map((query) => query.command),
  };
}

test("iOS AppState starts fail-closed background and changes only on the two native events", async () => {
  const fakeDocument = {
    visibilityState: "visible",
    visibilityListeners: 0,
    addEventListener() {
      this.visibilityListeners += 1;
    },
    removeEventListener() {
      // no-op: the adapter must never register a visibilitychange listener
    },
  };
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: fakeDocument,
  });
  try {
    const fake = createFakeEvents();
    const platform = createIosPlatform(fake.runtime);
    assert.equal(platform.getAppState(), "background");

    const seen: string[] = [];
    const stop = platform.subscribeAppState((state) => seen.push(state));
    await fake.flush();
    assert.deepEqual(
      fake.subscriptions.map((subscription) => subscription.event),
      ["keel:app-active", "keel:app-background"],
    );
    assert.equal(
      fakeDocument.visibilityListeners,
      0,
      "visibilitychange is not an AppState authority",
    );
    assert.equal(platform.getAppState(), "background");
    assert.equal(seen.length, 0, "subscribe does not notify before an event");

    fake.resolveListeners();
    await fake.flush();
    assert.deepEqual(fake.queryCommands(), ["app_state_get"]);
    // The replay query is pending, so state remains fail-closed background.
    assert.equal(platform.getAppState(), "background");
    assert.equal(seen.length, 0);
    fake.resolveQuery("background");
    await fake.flush();
    assert.equal(platform.getAppState(), "background");
    assert.equal(seen.length, 0);

    fake.deliver("keel:app-active");
    assert.equal(platform.getAppState(), "active");
    fake.deliver("keel:app-background");
    assert.equal(platform.getAppState(), "background");
    assert.deepEqual(seen, ["active", "background"]);
    assert.equal(fake.unlistened(), 0, "listeners stay attached while subscribed");
    stop();
    assert.equal(fake.unlistened(), 2);
  } finally {
    delete (globalThis as { document?: unknown }).document;
  }
});

test("cold start recovers an early didBecomeActive through the replay query", async () => {
  const fake = createFakeEvents();
  const platform = createIosPlatform(fake.runtime);
  const seen: string[] = [];
  // A native didBecomeActive before listeners attached is lost (Tauri events
  // are not cached); the shell holds the authoritative state and replays it.
  const stop = platform.subscribeAppState((state) => seen.push(state));
  assert.equal(platform.getAppState(), "background");
  await fake.flush();
  fake.resolveListeners();
  await fake.flush();
  assert.deepEqual(fake.queryCommands(), ["app_state_get"]);
  fake.resolveQuery("active");
  await fake.flush();
  assert.equal(platform.getAppState(), "active");
  assert.deepEqual(seen, ["active"]);

  // Future events still drive transitions normally.
  fake.deliver("keel:app-background");
  assert.equal(platform.getAppState(), "background");
  assert.deepEqual(seen, ["active", "background"]);
  stop();
});

test("an event arriving while the replay query is in flight wins over the stale response", async () => {
  const fake = createFakeEvents();
  const platform = createIosPlatform(fake.runtime);
  const seen: string[] = [];
  const stop = platform.subscribeAppState((state) => seen.push(state));
  await fake.flush();
  fake.resolveListeners();
  await fake.flush();
  assert.deepEqual(fake.queryCommands(), ["app_state_get"]);

  // Query started while background was current; active arrives before it
  // resolves, then the stale background response must be ignored.
  fake.deliver("keel:app-active");
  fake.deliver("keel:app-background");
  fake.deliver("keel:app-active");
  fake.resolveQuery("background");
  await fake.flush();
  assert.equal(platform.getAppState(), "active");
  assert.deepEqual(seen, ["active", "background", "active"]);
  stop();
});

test("a replay query resolving after detach or with garbage never changes AppState", async () => {
  const fake = createFakeEvents();
  const platform = createIosPlatform(fake.runtime);
  const seen: string[] = [];
  const stop = platform.subscribeAppState((state) => seen.push(state));
  await fake.flush();
  fake.resolveListeners();
  await fake.flush();
  stop();
  fake.resolveQuery("active");
  await fake.flush();
  assert.equal(platform.getAppState(), "background");
  assert.equal(seen.length, 0);
  assert.equal(fake.unlistened(), 2);

  // A fresh generation ignores malformed answers and retries on next attach.
  const stopSecond = platform.subscribeAppState((state) => seen.push(state));
  assert.equal(fake.subscriptions.length, 4);
  fake.resolveListeners();
  await fake.flush();
  assert.equal(fake.queries.length, 2);
  fake.resolveQuery("garbage");
  await fake.flush();
  assert.equal(platform.getAppState(), "background");
  assert.equal(seen.length, 0);
  stopSecond();
});

test("a failed replay query stays fail-closed background and later events or attach recover", async () => {
  const fake = createFakeEvents();
  const platform = createIosPlatform(fake.runtime);
  const seen: string[] = [];
  const stop = platform.subscribeAppState((state) => seen.push(state));
  await fake.flush();
  fake.resolveListeners();
  await fake.flush();
  fake.rejectQuery();
  await fake.flush();
  assert.equal(platform.getAppState(), "background");
  assert.equal(seen.length, 0);

  // A live event still updates state.
  fake.deliver("keel:app-active");
  assert.equal(platform.getAppState(), "active");
  assert.deepEqual(seen, ["active"]);
  stop();

  // Re-subscribing issues a fresh query that can recover the current state.
  const stopAgain = platform.subscribeAppState((state) => seen.push(state));
  fake.resolveListeners();
  await fake.flush();
  assert.equal(fake.queries.length, 2);
  fake.resolveQuery("background");
  await fake.flush();
  assert.equal(platform.getAppState(), "background");
  assert.deepEqual(seen, ["active", "background"]);
  stopAgain();
});

test("late listener resolution self-unlistens by generation and skips replay queries", async () => {
  const fake = createFakeEvents();
  const platform = createIosPlatform(fake.runtime);
  const seen: string[] = [];
  const stop = platform.subscribeAppState((state) => seen.push(state));
  assert.equal(fake.subscriptions.length, 2);

  // Unsubscribe before the listen promises resolve: the late unlisten funcs
  // must still run, and the stale handlers must not notify or query.
  stop();
  fake.resolveListeners();
  await fake.flush();
  assert.equal(fake.unlistened(), 2);
  assert.equal(fake.queries.length, 0);
  fake.deliver("keel:app-active");
  assert.equal(seen.length, 0);
  assert.equal(platform.getAppState(), "background");

  const stopSecond = platform.subscribeAppState((state) => seen.push(state));
  assert.equal(fake.subscriptions.length, 4);
  stopSecond();
  stopSecond();
  fake.resolveListeners();
  await fake.flush();
  // Only the two new generation listeners were released by `stopSecond`;
  // repeated unsubscribe must not bump the generation again.
  assert.equal(fake.unlistened(), 4);
  assert.equal(fake.queries.length, 0);
});

test("a failed attach stays fail-closed and a later subscribe retries", async () => {
  const fake = createFakeEvents();
  const platform = createIosPlatform(fake.runtime);
  const seen: string[] = [];
  const stopFirst = platform.subscribeAppState((state) => seen.push(state));
  const [activeSubscription] = fake.subscriptions;
  activeSubscription.resolved = true;
  activeSubscription.reject(new Error("listen failed"));
  await fake.flush();
  // Sibling listener resolves after the generation moved: it unlistens itself.
  fake.resolveListeners();
  await fake.flush();
  assert.equal(platform.getAppState(), "background");
  assert.equal(seen.length, 0);
  assert.equal(fake.unlistened(), 1);
  assert.equal(fake.queries.length, 0);
  stopFirst();

  const stop = platform.subscribeAppState((state) => seen.push(state));
  assert.equal(fake.subscriptions.length, 4, "a failed attach is retried");
  fake.resolveListeners();
  await fake.flush();
  assert.equal(fake.queries.length, 1);
  fake.resolveQuery("background");
  await fake.flush();
  fake.deliver("keel:app-active");
  assert.equal(platform.getAppState(), "active");
  assert.deepEqual(seen, ["active"]);
  stop();
});
