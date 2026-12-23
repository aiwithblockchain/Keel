import assert from "node:assert/strict";
import test from "node:test";

import { createAndroidCoreClient } from "./core.ts";
import {
  createAndroidPlatform,
  type AppStateEvents,
} from "./platform.ts";

const flush = async () => {
  await Promise.resolve();
  await Promise.resolve();
};

async function captureWarnings<T>(
  body: (warnings: string[]) => Promise<T>,
): Promise<T> {
  const originalWarn = console.warn;
  const warnings: string[] = [];
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(" "));
  };
  try {
    return await body(warnings);
  } finally {
    console.warn = originalWarn;
  }
}

async function withTauriEvents<T>(
  handler: (cmd: string, args: Record<string, unknown>) => unknown,
  body: () => Promise<T>,
): Promise<T> {
  const globals = globalThis as unknown as { window?: unknown };
  const hadWindow = Object.prototype.hasOwnProperty.call(globalThis, "window");
  const previous = globals.window;
  let callbackId = 0;
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      __TAURI_INTERNALS__: {
        invoke: async (cmd: string, args: Record<string, unknown>) =>
          handler(cmd, args),
        transformCallback: () => ++callbackId,
      },
      __TAURI_EVENT_PLUGIN_INTERNALS__: {
        unregisterListener() {},
      },
    },
  });
  try {
    return await body();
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

test("whenUiEventsReady reports AppState listen failure and waits for a successful retry", async () => {
  await captureWarnings(async (warnings) => {
    let attempts = 0;
    const registered: string[] = [];
    const events: AppStateEvents = {
      listen<T>(event: string, _handler: (event: { payload: T }) => void) {
        attempts += 1;
        if (attempts <= 2) {
          return Promise.reject(new Error("synthetic bridge failure"));
        }
        registered.push(event);
        return Promise.resolve(() => undefined);
      },
    };
    const platform = createAndroidPlatform(events);
    const client = createAndroidCoreClient();

    const firstOutcome = client.whenUiEventsReady().then(
      () => "ready",
      () => "failed",
    );
    assert.equal(await firstOutcome, "failed");
    assert.equal(attempts, 2);
    assert.equal(platform.getAppState(), "background");
    assert.ok(
      warnings.some((line) =>
        line.includes("1 UI event listener(s) failed to register"),
      ),
      "the AppState failure is counted and warned",
    );
    assert.ok(
      warnings.some((line) => line.includes("keel:app-active")),
      "the platform warning names the event only",
    );
    assert.equal(
      warnings.some((line) => line.includes("synthetic bridge failure")),
      false,
      "warning output carries no error detail",
    );

    const secondOutcome = client.whenUiEventsReady().then(
      () => "ready",
      () => "failed",
    );
    assert.equal(await secondOutcome, "ready");
    assert.equal(attempts, 4, "the second wait triggers the retry");
    assert.deepEqual([...registered].sort(), [
      "keel:app-active",
      "keel:app-background",
    ]);
  });
});

test("whenUiEventsReady counts a UI event listen failure and rejects", async () => {
  await captureWarnings(async (warnings) => {
    createAndroidPlatform({
      listen: async () => () => undefined,
    });
    await withTauriEvents(
      (cmd) => {
        if (cmd === "plugin:event|unlisten") {
          return Promise.resolve();
        }
        assert.equal(cmd, "plugin:event|listen");
        return Promise.reject(new Error("event bridge down"));
      },
      async () => {
        const client = createAndroidCoreClient();
        const stop = client.subscribeSessionUpdated(() => undefined);
        await flush();
        const outcome = await client.whenUiEventsReady().then(
          () => "ready",
          () => "failed",
        );
        assert.equal(outcome, "failed");
        assert.ok(
          warnings.some((line) =>
            line.includes("1 UI event listener(s) failed to register"),
          ),
        );
        assert.ok(
          warnings.some((line) => line.includes("session-updated")),
        );
        assert.equal(
          warnings.some((line) => line.includes("event bridge down")),
          false,
        );
        stop();
        await flush();
      },
    );
  });
});

test("whenUiEventsReady times out fail-closed and late registration only helps the next wait", async (t) => {
  await captureWarnings(async (warnings) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    try {
      createAndroidPlatform({
        listen: async () => () => undefined,
      });
      let releaseListen: ((eventId: number) => void) | null = null;
      await withTauriEvents(
        (cmd) => {
          if (cmd === "plugin:event|unlisten") {
            return Promise.resolve();
          }
          assert.equal(cmd, "plugin:event|listen");
          return new Promise<number>((resolve) => {
            releaseListen = resolve;
          });
        },
        async () => {
          const client = createAndroidCoreClient();
          const stop = client.subscribeSessionUpdated(() => undefined);
          const firstOutcome = client.whenUiEventsReady().then(
            () => "ready",
            () => "failed",
          );
          await flush();
          t.mock.timers.tick(900);
          assert.equal(
            await firstOutcome,
            "failed",
            "a timeout must not resolve as ready",
          );
          assert.ok(
            warnings.some((line) => line.includes("within 900ms")),
            "the timeout warning marks possible lost init replay",
          );

          assert.ok(releaseListen);
          releaseListen!(1);
          await flush();
          // A listener that finishes late cannot revive the timed-out wait;
          // the next wait observes the now-settled listener and resolves.
          assert.equal(
            await client.whenUiEventsReady().then(
              () => "ready",
              () => "failed",
            ),
            "ready",
          );
          stop();
          await flush();
        },
      );
    } finally {
      t.mock.timers.reset();
    }
  });
});

test("a rejected readiness is caught by the KeelApp watchdog without blocking boot", async () => {
  await captureWarnings(async () => {
    createAndroidPlatform({
      listen: () => Promise.reject(new Error("bridge unavailable")),
    });
    const client = createAndroidCoreClient();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const outerTimer = new Promise<"outer-timer">((resolve) => {
      timer = setTimeout(() => resolve("outer-timer"), 1_000);
    });
    try {
      // Mirrors KeelApp.waitForUiEvents: ready.catch(() => undefined) competes
      // with an independent outer timer, so a failed bridge cannot hang boot.
      const outcome = await Promise.race([
        client.whenUiEventsReady().catch(() => "boot-continued"),
        outerTimer,
      ]);
      assert.equal(outcome, "boot-continued");
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  });
});

test("late AppState attach after readiness timeout requests an authoritative replay", async (t) => {
  await captureWarnings(async () => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    try {
      let replays = 0;
      const releases: Array<() => void> = [];
      const platform = createAndroidPlatform({
        listen<T>(_event: string, _handler: (event: { payload: T }) => void) {
          return new Promise<() => void>((resolve) => {
            releases.push(() => resolve(() => undefined));
          });
        },
        requestReplay: () => {
          replays += 1;
          return Promise.resolve();
        },
      });
      const client = createAndroidCoreClient();
      const firstOutcome = client.whenUiEventsReady().then(
        () => "ready",
        () => "failed",
      );
      await flush();
      t.mock.timers.tick(900);
      assert.equal(await firstOutcome, "failed");
      assert.equal(replays, 0, "no replay while listeners are still attaching");
      assert.equal(releases.length, 2);
      for (const release of releases) {
        release();
      }
      await flush();
      await flush();
      assert.equal(
        replays,
        1,
        "late listener registration requests the kernel replay",
      );
      assert.equal(platform.getAppState(), "background");
    } finally {
      t.mock.timers.reset();
    }
  });
});

test("accountDeleteStatus invokes the command with no request payload", async () => {
  const calls: { cmd: string; args: Record<string, unknown> | undefined }[] = [];
  await withTauriEvents(
    (cmd, args) => {
      calls.push({ cmd, args });
      return { phase: "none" };
    },
    async () => {
      const client = createAndroidCoreClient();
      const response = await client.accountDeleteStatus();
      assert.deepEqual(response, { phase: "none" });
    },
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cmd, "account_delete_status");
  assert.ok(
    calls[0].args === undefined || Object.keys(calls[0].args).length === 0,
  );
});

test("accountDeleteUnlock invokes the command with the password payload", async () => {
  const calls: { cmd: string; args: Record<string, unknown> | undefined }[] = [];
  const status = {
    state: "unlocked",
    biometric: "available",
    strongBiometric: true,
    hasPattern: false,
    duressEnabled: true,
    biometricEnabled: false,
  };
  await withTauriEvents(
    (cmd, args) => {
      calls.push({ cmd, args });
      return status;
    },
    async () => {
      const client = createAndroidCoreClient();
      const response = await client.accountDeleteUnlock("synthetic-pass");
      assert.deepEqual(response, status);
    },
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cmd, "account_delete_unlock");
  assert.deepEqual(calls[0].args, { password: "synthetic-pass" });
});
