import assert from "node:assert/strict";
import test from "node:test";

import {
  createIosPlatform,
  type AppStateEvents,
} from "./platform.ts";

interface FakeWebkit {
  messageHandlers?: Record<string, { postMessage?: (body: unknown) => void }>;
}

function createFakeAppStateEvents(initial: string = "background") {
  const listeners = new Map<string, (event: { payload: unknown }) => void>();
  const runtime: AppStateEvents = {
    listen<T>(event: string, handler: (event: { payload: T }) => void) {
      listeners.set(
        event,
        handler as (event: { payload: unknown }) => void,
      );
      return Promise.resolve(() => {});
    },
    invoke<T>(command: string) {
      assert.equal(command, "app_state_get");
      return Promise.resolve(initial as T);
    },
  };
  return {
    runtime,
    deliver(event: string) {
      listeners.get(event)?.({ payload: null });
    },
  };
}

test("iOS presentPasteMenu posts the field anchor to the native handler", () => {
  const posted: unknown[] = [];
  const globals = globalThis as { webkit?: FakeWebkit };
  const saved = globals.webkit;
  globals.webkit = {
    messageHandlers: {
      keelPasteMenu: {
        postMessage(body: unknown) {
          posted.push(body);
        },
      },
    },
  };
  try {
    const platform = createIosPlatform();
    const anchor = {
      x: 16,
      y: 160,
      width: 361,
      height: 40,
      sourceX: 120,
      sourceY: 180,
    };
    platform.presentPasteMenu?.(anchor);
    assert.deepEqual(posted, [anchor]);
  } finally {
    globals.webkit = saved;
  }
});

test("iOS presentPasteMenu is a no-op when the handler is absent or throws", () => {
  const globals = globalThis as { webkit?: FakeWebkit };
  const saved = globals.webkit;
  try {
    const platform = createIosPlatform();
    globals.webkit = undefined;
    assert.doesNotThrow(() =>
      platform.presentPasteMenu?.({
        x: 0,
        y: 0,
        width: 100,
        height: 40,
        sourceX: 50,
        sourceY: 20,
      }),
    );

    globals.webkit = {
      messageHandlers: {
        keelPasteMenu: {
          postMessage() {
            throw new Error("bridge unavailable");
          },
        },
      },
    };
    assert.doesNotThrow(() =>
      platform.presentPasteMenu?.({
        x: 0,
        y: 0,
        width: 100,
        height: 40,
        sourceX: 50,
        sourceY: 20,
      }),
    );
  } finally {
    globals.webkit = saved;
  }
});

test("iOS setSystemBars posts { dark } synchronously to the native handler", () => {
  const posted: unknown[] = [];
  const globals = globalThis as { webkit?: FakeWebkit };
  const saved = globals.webkit;
  globals.webkit = {
    messageHandlers: {
      keelSystemBars: {
        postMessage(body: unknown) {
          posted.push(body);
        },
      },
    },
  };
  try {
    const platform = createIosPlatform();
    platform.setSystemBars?.({ dark: true });
    platform.setSystemBars?.({ dark: false });
    assert.deepEqual(posted, [{ dark: true }, { dark: false }]);
  } finally {
    globals.webkit = saved;
  }
});

test("iOS setSystemBars is a synchronous no-op when the handler is absent or throws", () => {
  const globals = globalThis as { webkit?: FakeWebkit };
  const saved = globals.webkit;
  try {
    const platform = createIosPlatform();
    globals.webkit = undefined;
    assert.doesNotThrow(() => platform.setSystemBars?.({ dark: true }));

    globals.webkit = {
      messageHandlers: {
        keelSystemBars: {
          postMessage() {
            throw new Error("bridge unavailable");
          },
        },
      },
    };
    assert.doesNotThrow(() => platform.setSystemBars?.({ dark: false }));
  } finally {
    globals.webkit = saved;
  }
});

test("iOS setSystemBars caches the last style and resends it on app active and later calls", async () => {
  const posted: unknown[] = [];
  const globals = globalThis as { webkit?: FakeWebkit };
  const saved = globals.webkit;
  globals.webkit = undefined;
  try {
    const fake = createFakeAppStateEvents();
    const platform = createIosPlatform(fake.runtime);

    // The native handler is not installed yet: cache the style silently.
    platform.setSystemBars?.({ dark: true });
    globals.webkit = {
      messageHandlers: {
        keelSystemBars: {
          postMessage(body: unknown) {
            posted.push(body);
          },
        },
      },
    };

    // A later call resends even when the computed style is unchanged.
    platform.setSystemBars?.({ dark: true });
    assert.deepEqual(posted, [{ dark: true }]);

    const stop = platform.subscribeAppState(() => {});
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    fake.deliver("keel:app-background");
    platform.setSystemBars?.({ dark: false });
    assert.deepEqual(posted.at(-1), { dark: false });

    const countBeforeActive = posted.length;
    fake.deliver("keel:app-active");
    assert.equal(posted.length, countBeforeActive + 1);
    assert.deepEqual(posted.at(-1), { dark: false });
    stop();
  } finally {
    globals.webkit = saved;
  }
});
