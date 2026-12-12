import assert from "node:assert/strict";
import test from "node:test";

import { createBackRouter } from "../src/backRouter.ts";

test("the most recently mounted handler sees the press first", () => {
  const fallbackCalls: boolean[] = [];
  const router = createBackRouter((canGoBack) => fallbackCalls.push(canGoBack));
  const calls: string[] = [];

  // The tab root mounts first; a chat page on top subscribes later.
  router.subscribe(() => {
    calls.push("root");
    return false;
  });
  router.subscribe(() => {
    calls.push("page");
    return true;
  });

  router.dispatch(false);

  assert.deepEqual(calls, ["page"]);
  assert.deepEqual(fallbackCalls, []);
});

test("the newest consumer short-circuits older handlers", () => {
  const router = createBackRouter(() => assert.fail("fallback must not run"));
  const calls: string[] = [];

  router.subscribe(() => {
    calls.push("first");
    return true;
  });
  router.subscribe(() => {
    calls.push("second");
    return true;
  });

  router.dispatch(true);

  assert.deepEqual(calls, ["second"]);
});

test("declining handlers fall through to the next newest", () => {
  const router = createBackRouter(() => undefined);
  const calls: string[] = [];

  router.subscribe(() => {
    calls.push("root");
    return true;
  });
  router.subscribe(() => {
    calls.push("dialog");
    return false;
  });

  assert.equal(router.tryDispatch(), true);
  assert.deepEqual(calls, ["dialog", "root"]);
});

test("the fallback keeps canGoBack when nobody consumes", () => {
  const fallbackCalls: boolean[] = [];
  const router = createBackRouter((canGoBack) => fallbackCalls.push(canGoBack));
  router.subscribe(() => false);

  router.dispatch(true);
  router.dispatch(false);

  assert.deepEqual(fallbackCalls, [true, false]);
});

test("unsubscribed handlers are ignored", () => {
  const router = createBackRouter(() => undefined);
  let calls = 0;
  const unsubscribe = router.subscribe(() => {
    calls += 1;
    return true;
  });

  unsubscribe();
  assert.equal(router.size, 0);
  router.dispatch(false);
  assert.equal(calls, 0);
});

test("tryDispatch runs handlers and reports consumption without the fallback", () => {
  const fallbackCalls: boolean[] = [];
  const router = createBackRouter((canGoBack) => fallbackCalls.push(canGoBack));
  const calls: string[] = [];

  router.subscribe(() => {
    calls.push("first");
    return false;
  });
  router.subscribe(() => {
    calls.push("second");
    return true;
  });

  assert.equal(router.tryDispatch(), true);
  assert.deepEqual(calls, ["second"]);
  assert.deepEqual(fallbackCalls, []);
});

test("tryDispatch returns false when nobody consumes and skips the fallback", () => {
  const fallbackCalls: boolean[] = [];
  const router = createBackRouter((canGoBack) => fallbackCalls.push(canGoBack));
  router.subscribe(() => false);

  assert.equal(router.tryDispatch(), false);
  assert.deepEqual(fallbackCalls, []);
});

test("dispatch runs the fallback at most once per press", () => {
  let fallbackCalls = 0;
  const router = createBackRouter(() => {
    fallbackCalls += 1;
  });
  router.subscribe(() => false);
  router.subscribe(() => false);

  router.dispatch(true);

  assert.equal(fallbackCalls, 1);
});
