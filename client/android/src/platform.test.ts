import assert from "node:assert/strict";
import test from "node:test";

import {
  createAndroidPlatform,
  parsePermissionTuple,
  permissionFallback,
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

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
};

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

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

test("AppState listen failure rejects readiness and retries on the next wait", async () => {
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
    const firstReady = whenAppStateReady();
    const firstOutcome = firstReady.then(
      () => "resolved",
      () => "rejected",
    );
    await flush();
    await flush();
    assert.equal(attempts, 2);
    assert.equal(
      await firstOutcome,
      "rejected",
      "a failed registration must not report readiness",
    );
    assert.ok(
      warnings.some((line) => line.includes("keel:app-active")),
      "failed listen reports the event name only",
    );
    assert.equal(
      warnings.some((line) => line.includes("listen unavailable")),
      false,
      "the underlying error detail is not logged",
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

test("subscribeAppState retries a failed registration and resumes delivery", async () => {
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
          return Promise.reject(new Error("transient failure"));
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
    assert.equal(platform.getAppState(), "background");

    const seen: string[] = [];
    const unsubscribe = platform.subscribeAppState((state) => seen.push(state));
    assert.equal(
      attempts,
      4,
      "subscribing after a failed registration retries the listen calls",
    );
    await flush();
    await whenAppStateReady();
    assert.equal(registered.length, 2);
    const active = registered.find(
      (entry) => entry.event === "keel:app-active",
    );
    assert.ok(active);
    active.handler({ payload: null });
    assert.equal(platform.getAppState(), "active");
    assert.deepEqual(seen, ["active"]);
    assert.equal(
      warnings.some((line) => line.includes("transient failure")),
      false,
    );
    unsubscribe();
    assert.equal(registered.length, 0);
  } finally {
    console.warn = originalWarn;
  }
});

test("detached or superseded listen failures do not reject readiness", async () => {
  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(" "));
  };
  try {
    const pending: Array<Deferred<Unlisten>> = [];
    let attempts = 0;
    const events: AppStateEvents = {
      listen<T>() {
        attempts += 1;
        const request = deferred<Unlisten>();
        pending.push(request);
        return request.promise;
      },
    };
    const platform = createAndroidPlatform(events);
    const oldReady = whenAppStateReady();
    const oldOutcome = oldReady.then(
      () => "resolved",
      () => "rejected",
    );
    const unsubscribe = platform.subscribeAppState(() => undefined);
    unsubscribe();
    assert.equal(await oldOutcome, "resolved", "detach is not a failure");

    const freshReady = whenAppStateReady();
    const freshOutcome = freshReady.then(
      () => "resolved",
      () => "rejected",
    );
    assert.equal(attempts, 4, "the next wait re-attaches a fresh generation");
    pending[0].reject(new Error("stale generation"));
    pending[1].reject(new Error("stale generation"));
    await flush();
    await flush();
    assert.deepEqual(warnings, [], "stale failures do not warn");
    let freshSettled = false;
    void freshOutcome.then(() => {
      freshSettled = true;
    });
    await flush();
    assert.equal(
      freshSettled,
      false,
      "stale failures cannot settle the new readiness promise",
    );

    pending[2].resolve(() => undefined);
    pending[3].resolve(() => undefined);
    await flush();
    assert.equal(await freshOutcome, "resolved");
    assert.equal(platform.getAppState(), "background");
  } finally {
    console.warn = originalWarn;
  }
});

test("repeated keel:app-background notifications are idempotent", async () => {
  const fake = createFakeEvents();
  const platform = createAndroidPlatform(fake.events);
  const seen: string[] = [];
  const unsubscribe = platform.subscribeAppState((state) => seen.push(state));
  fake.resolveAll();
  await flush();

  fake.emit("keel:app-active", null);
  fake.emit("keel:app-background", null);
  fake.emit("keel:app-background", null);
  fake.emit("keel:app-background", null);
  assert.equal(platform.getAppState(), "background");
  assert.deepEqual(seen, [
    "active",
    "background",
    "background",
    "background",
  ]);
  assert.equal(
    fake.listenCalls.length,
    2,
    "duplicate background signals never re-register listeners",
  );
  assert.equal(fake.registered.length, 2);
  assert.equal(fake.unlistened.length, 0);
  unsubscribe();
});

test("AppState listeners request an authoritative replay only after both attach", async () => {
  const fake = createFakeEvents();
  let replays = 0;
  const platform = createAndroidPlatform({
    listen: fake.events.listen,
    requestReplay: () => {
      replays += 1;
      fake.emit("keel:app-active", null);
      return Promise.resolve();
    },
  });
  const seen: string[] = [];
  const unsubscribe = platform.subscribeAppState((state) => seen.push(state));
  await flush();
  assert.equal(replays, 0, "no replay before registration settles");
  fake.resolveAll();
  await flush();
  assert.equal(replays, 1, "attach completion triggers the kernel replay");
  assert.equal(platform.getAppState(), "active");
  assert.deepEqual(seen, ["active"]);
  fake.emit("keel:app-active", null);
  assert.equal(replays, 1, "later events do not re-request replay");
  unsubscribe();
});

test("AppState replay is not requested after a failed registration", async () => {
  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(" "));
  };
  try {
    let attempts = 0;
    let replays = 0;
    const events: AppStateEvents = {
      listen<T>() {
        attempts += 1;
        if (attempts <= 2) {
          return Promise.reject(new Error("listen unavailable"));
        }
        return Promise.resolve(() => undefined);
      },
      requestReplay: () => {
        replays += 1;
        return Promise.resolve();
      },
    };
    createAndroidPlatform(events);
    await flush();
    await flush();
    assert.equal(replays, 0);
    await whenAppStateReady();
    await flush();
    assert.equal(replays, 1, "retry success requests the replay");
  } finally {
    console.warn = originalWarn;
  }
});

function withFakeWindow<T>(value: unknown, run: () => T): T {
  const globals = globalThis as unknown as { window?: unknown };
  const hadWindow = Object.prototype.hasOwnProperty.call(globalThis, "window");
  const previous = globals.window;
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value,
  });
  try {
    return run();
  } finally {
    if (hadWindow) {
      Object.defineProperty(globalThis, "window", {
        configurable: true,
        value: previous,
      });
    } else {
      delete globals.window;
    }
  }
}

test("setSystemBars forwards changes and skips repeated identical tones", () => {
  const platform = createAndroidPlatform(createFakeEvents().events);
  const calls: boolean[] = [];
  let returned: unknown = "unset";
  withFakeWindow(
    {
      keelSystemBars: {
        setDark: (dark: boolean) => {
          calls.push(dark);
        },
      },
    },
    () => {
      returned = platform.setSystemBars?.({ dark: true });
      assert.equal(platform.setSystemBars?.({ dark: true }), undefined);
      assert.equal(platform.setSystemBars?.({ dark: false }), undefined);
      assert.equal(platform.setSystemBars?.({ dark: false }), undefined);
      assert.equal(platform.setSystemBars?.({ dark: true }), undefined);
    },
  );
  assert.equal(returned, undefined, "setSystemBars is synchronous and returns void");
  assert.deepEqual(calls, [true, false, true]);
});

test("setSystemBars is a silent no-op without a usable bridge", () => {
  const platform = createAndroidPlatform(createFakeEvents().events);
  withFakeWindow(undefined, () => {
    assert.doesNotThrow(() => platform.setSystemBars?.({ dark: true }));
    assert.equal(platform.setSystemBars?.({ dark: true }), undefined);
  });
  withFakeWindow({}, () => {
    assert.doesNotThrow(() => platform.setSystemBars?.({ dark: false }));
  });
  withFakeWindow({ keelSystemBars: { setDark: "not-a-function" } }, () => {
    assert.doesNotThrow(() => platform.setSystemBars?.({ dark: true }));
  });
});

test("setSystemBars swallows bridge errors and retries the tone later", () => {
  const platform = createAndroidPlatform(createFakeEvents().events);
  const calls: boolean[] = [];
  withFakeWindow(
    {
      keelSystemBars: {
        setDark: (dark: boolean) => {
          calls.push(dark);
          throw new Error("bridge failure");
        },
      },
    },
    () => {
      let returned: unknown = "unset";
      assert.doesNotThrow(() => {
        returned = platform.setSystemBars?.({ dark: true });
      });
      assert.equal(returned, undefined);
    },
  );
  assert.equal(calls.length, 1, "the throwing call reached the bridge and threw");
  // A failed call does not commit the dedupe state; a later call can sync.
  withFakeWindow(
    {
      keelSystemBars: {
        setDark: (dark: boolean) => {
          calls.push(dark);
        },
      },
    },
    () => {
      platform.setSystemBars?.({ dark: true });
    },
  );
  assert.deepEqual(calls, [true, true]);
});

test("presentPasteMenu forwards the caret anchor to the native bridge", () => {
  const platform = createAndroidPlatform(createFakeEvents().events);
  const calls: number[][] = [];
  withFakeWindow(
    {
      keelPasteMenu: {
        present: (...values: number[]) => {
          calls.push(values);
        },
      },
    },
    () => {
      platform.presentPasteMenu?.({
        x: 16,
        y: 120,
        width: 2,
        height: 23.2,
        sourceX: 100,
        sourceY: 132,
      });
    },
  );
  assert.deepEqual(calls, [[16, 120, 2, 23.2, 100, 132]]);
});

test("presentPasteMenu skips malformed anchors and unusable bridges", () => {
  const platform = createAndroidPlatform(createFakeEvents().events);
  const calls: number[][] = [];
  withFakeWindow(
    {
      keelPasteMenu: {
        present: (...values: number[]) => {
          calls.push(values);
        },
      },
    },
    () => {
      platform.presentPasteMenu?.({
        x: Number.NaN,
        y: 120,
        width: 2,
        height: 23,
        sourceX: 10,
        sourceY: 10,
      });
      platform.presentPasteMenu?.({
        x: 16,
        y: Number.POSITIVE_INFINITY,
        width: 2,
        height: 23,
        sourceX: 10,
        sourceY: 10,
      });
    },
  );
  assert.deepEqual(calls, []);
  withFakeWindow(undefined, () => {
    assert.doesNotThrow(() =>
      platform.presentPasteMenu?.({
        x: 16,
        y: 120,
        width: 2,
        height: 23,
        sourceX: 10,
        sourceY: 10,
      }),
    );
  });
  withFakeWindow({ keelPasteMenu: { present: "not-a-function" } }, () => {
    assert.doesNotThrow(() =>
      platform.presentPasteMenu?.({
        x: 16,
        y: 120,
        width: 2,
        height: 23,
        sourceX: 10,
        sourceY: 10,
      }),
    );
  });
  withFakeWindow(
    {
      keelPasteMenu: {
        present: () => {
          throw new Error("bridge unavailable");
        },
      },
    },
    () => {
      assert.doesNotThrow(() =>
        platform.presentPasteMenu?.({
          x: 16,
          y: 120,
          width: 2,
          height: 23,
          sourceX: 10,
          sourceY: 10,
        }),
      );
    },
  );
});

async function withTauriInvoke<T>(
  handler: (cmd: string, args: Record<string, unknown>) => unknown,
  body: () => Promise<T>,
): Promise<T> {
  const globals = globalThis as unknown as { window?: unknown };
  const previousDescriptor = Object.getOwnPropertyDescriptor(
    globalThis,
    "window",
  );
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      __TAURI_INTERNALS__: {
        invoke: async (cmd: string, args: Record<string, unknown>) =>
          handler(cmd, args),
      },
    },
  });
  try {
    return await body();
  } finally {
    if (previousDescriptor) {
      Object.defineProperty(globalThis, "window", previousDescriptor);
    } else {
      delete globals.window;
    }
  }
}

test("parsePermissionTuple rebuilds permission states and fails closed on malformed tuples", () => {
  assert.deepEqual(
    parsePermissionTuple("microphone", ["microphone", "notDetermined", true, true]),
    {
      kind: "microphone",
      status: "notDetermined",
      supported: true,
      canRequest: true,
    },
  );
  assert.deepEqual(
    parsePermissionTuple("camera", ["camera", "denied", true, false]),
    {
      kind: "camera",
      status: "denied",
      supported: true,
      canRequest: false,
    },
  );
  assert.deepEqual(
    parsePermissionTuple("notifications", ["notifications", "busy", true, true]),
    {
      kind: "notifications",
      status: "unknown",
      supported: true,
      canRequest: true,
    },
  );
  assert.deepEqual(
    parsePermissionTuple("photos", ["photos", "unknown", false, false]),
    {
      kind: "photos",
      status: "unknown",
      supported: false,
      canRequest: false,
    },
  );
  for (const malformed of [
    null,
    undefined,
    "microphone",
    [],
    ["microphone"],
    ["microphone", "granted", "yes", false],
    ["microphone", 1, true, false],
    ["microphone", "granted", true, false, "extra"],
    ["camera", "granted", true, true],
  ]) {
    assert.deepEqual(
      parsePermissionTuple("microphone", malformed),
      permissionFallback("microphone"),
    );
  }
});

test("permission bridge forwards microphone/camera kinds and notification fallback", async () => {
  const calls: Array<{ cmd: string; args: Record<string, unknown> }> = [];
  await withTauriInvoke(
    (cmd, args) => {
      calls.push({ cmd, args });
      if (cmd === "permission_get" && args.kind === "microphone") {
        return ["microphone", "notDetermined", true, true];
      }
      if (cmd === "permission_get" && args.kind === "photos") {
        return ["photos", "unknown", false, false];
      }
      if (cmd === "permission_get" && args.kind === "notifications") {
        return ["notifications", "granted", true, false];
      }
      if (cmd === "permission_request" && args.kind === "microphone") {
        return ["microphone", "granted", true, false];
      }
      if (cmd === "permission_request" && args.kind === "camera") {
        return ["camera", "denied", true, false];
      }
      if (cmd === "permission_request" && args.kind === "notifications") {
        return ["notifications", "denied", true, false];
      }
      if (cmd === "open_app_settings") {
        return args.target === "notifications";
      }
      throw new Error("unexpected command");
    },
    async () => {
      const platform = createAndroidPlatform(createFakeEvents().events);
      assert.deepEqual(await platform.getPermission("microphone"), {
        kind: "microphone",
        status: "notDetermined",
        supported: true,
        canRequest: true,
      });
      assert.deepEqual(await platform.getPermission("photos"), {
        kind: "photos",
        status: "unknown",
        supported: false,
        canRequest: false,
      });
      assert.equal(await platform.getNotificationPermission(), "granted");
      assert.deepEqual(await platform.requestPermission("microphone"), {
        kind: "microphone",
        status: "granted",
        supported: true,
        canRequest: false,
      });
      assert.deepEqual(await platform.requestPermission("camera"), {
        kind: "camera",
        status: "denied",
        supported: true,
        canRequest: false,
      });
      assert.equal(await platform.requestNotificationPermission(), "denied");
      assert.equal(await platform.openAppSettings("notifications"), true);
      assert.equal(await platform.openAppSettings("app"), false);
    },
  );
  assert.deepEqual(
    calls.map(({ cmd, args }) => [cmd, args]),
    [
      ["permission_get", { kind: "microphone" }],
      ["permission_get", { kind: "photos" }],
      ["permission_get", { kind: "notifications" }],
      ["permission_request", { kind: "microphone" }],
      ["permission_request", { kind: "camera" }],
      ["permission_request", { kind: "notifications" }],
      ["open_app_settings", { target: "notifications" }],
      ["open_app_settings", { target: "app" }],
    ],
  );
});

test("permission bridge failures and malformed answers fail closed", async () => {
  let mode: "throw" | "malformed" = "throw";
  await withTauriInvoke(
    (cmd) => {
      if (mode === "throw") {
        throw new Error("bridge unavailable");
      }
      return cmd === "open_app_settings" ? "not-a-boolean" : ["microphone", "granted"];
    },
    async () => {
      const platform = createAndroidPlatform(createFakeEvents().events);
      assert.deepEqual(
        await platform.getPermission("microphone"),
        permissionFallback("microphone"),
      );
      assert.deepEqual(
        await platform.requestPermission("microphone"),
        permissionFallback("microphone"),
      );
      assert.equal(await platform.getNotificationPermission(), "undetermined");
      assert.equal(await platform.requestNotificationPermission(), "undetermined");
      assert.equal(await platform.openAppSettings("notifications"), false);

      mode = "malformed";
      assert.deepEqual(
        await platform.getPermission("microphone"),
        permissionFallback("microphone"),
      );
      assert.deepEqual(
        await platform.requestPermission("microphone"),
        permissionFallback("microphone"),
      );
    },
  );
});

test("saveImageToGallery forwards the PNG payload and fails closed", async () => {
  const calls: Array<{ cmd: string; args: Record<string, unknown> }> = [];
  await withTauriInvoke(
    (cmd, args) => {
      calls.push({ cmd, args });
      if (args.pngBase64 === "throw") {
        throw new Error("bridge unavailable");
      }
      if (args.pngBase64 === "malformed") {
        return "saved";
      }
      return args.pngBase64 === "iVBORw0KGgo=";
    },
    async () => {
      const platform = createAndroidPlatform(createFakeEvents().events);
      assert.equal(
        await platform.saveImageToGallery?.("iVBORw0KGgo=", "keel-qr.png"),
        true,
      );
      assert.equal(
        await platform.saveImageToGallery?.("AAAA", "keel-qr.png"),
        false,
      );
      assert.equal(
        await platform.saveImageToGallery?.("throw", "keel-qr.png"),
        false,
      );
      assert.equal(
        await platform.saveImageToGallery?.("malformed", "keel-qr.png"),
        false,
      );
    },
  );
  assert.deepEqual(
    calls.map(({ cmd, args }) => [cmd, args]),
    [
      ["save_image", { pngBase64: "iVBORw0KGgo=", fileName: "keel-qr.png" }],
      ["save_image", { pngBase64: "AAAA", fileName: "keel-qr.png" }],
      ["save_image", { pngBase64: "throw", fileName: "keel-qr.png" }],
      ["save_image", { pngBase64: "malformed", fileName: "keel-qr.png" }],
    ],
  );
});
