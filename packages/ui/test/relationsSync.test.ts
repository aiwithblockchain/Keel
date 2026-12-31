import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  RELATIONS_SYNC_INTERVAL_MS,
  RELATIONS_SYNC_MAX_PAGES,
  relationsSyncDue,
  runRelationPages,
} from "../src/relationsSync.ts";

test("the throttle counts from the last completion", () => {
  // The first sync must run (nothing completed yet).
  assert.equal(relationsSyncDue({ lastCompletedAtMs: 0, nowMs: 1 }), true);

  const completedAt = 1_000;
  assert.equal(
    relationsSyncDue({
      lastCompletedAtMs: completedAt,
      nowMs: completedAt + RELATIONS_SYNC_INTERVAL_MS - 1,
    }),
    false,
  );
  assert.equal(
    relationsSyncDue({
      lastCompletedAtMs: completedAt,
      nowMs: completedAt + RELATIONS_SYNC_INTERVAL_MS,
    }),
    true,
  );
});

test("the page loop follows next and stops when it is absent", async () => {
  const cursors: Array<string | undefined> = [];
  const result = await runRelationPages(async (cursor) => {
    cursors.push(cursor);
    if (cursor === undefined) {
      return { updated: 1, next: "c1" };
    }
    if (cursor === "c1") {
      return { updated: 2, next: "c2" };
    }
    return { updated: 3 };
  });

  assert.deepEqual(cursors, [undefined, "c1", "c2"]);
  assert.deepEqual(result, { pages: 3, updated: 6 });
});

test("the page loop stops at the five-page cap", async () => {
  let calls = 0;
  const result = await runRelationPages(async () => {
    calls += 1;
    return { updated: 1, next: `c${calls}` };
  });

  assert.equal(calls, RELATIONS_SYNC_MAX_PAGES);
  assert.equal(result.pages, RELATIONS_SYNC_MAX_PAGES);
  assert.equal(result.updated, RELATIONS_SYNC_MAX_PAGES);
  assert.equal(result.lastCursor, `c${RELATIONS_SYNC_MAX_PAGES}`);
});

test("a cancelled sync stops between pages", async () => {
  let calls = 0;
  const result = await runRelationPages(
    async () => {
      calls += 1;
      return { updated: 1, next: `c${calls}` };
    },
    { isCancelled: () => calls >= 2 },
  );

  assert.equal(calls, 2, "no third page is fetched after the cancellation");
  assert.equal(result.pages, 2);
  assert.equal(result.lastCursor, "c2");
});

test("the bootstrap paints the local list before starting the relation pages", () => {
  const source = readFileSync(
    new URL("../src/ChatsScreen.tsx", import.meta.url),
    "utf8",
  );
  const list = source.indexOf("core.conversationList()");
  const sync = source.indexOf("syncRelations().then");
  assert.ok(list >= 0, "the bootstrap reads the list");
  assert.ok(sync >= 0, "the bootstrap starts the relation sync");
  assert.ok(
    list < sync,
    "the relation sync starts only after the local list read succeeds",
  );
  assert.ok(
    !source.includes("await syncRelations()"),
    "the local list must not wait on the relay sync",
  );
  assert.match(
    source,
    /syncRelations\(\)\.then\(\(ran\) => \{[\s\S]{0,220}refreshListRef\.current\(\)/,
    "a finished merge re-reads the local list",
  );
  assert.match(source, /runRelationPages\(/);
  assert.match(source, /relationsSyncDue\(/);
});

test("the local list paints before the server request count and block list", () => {
  const source = readFileSync(
    new URL("../src/ChatsScreen.tsx", import.meta.url),
    "utf8",
  );
  const runOnceStart = source.indexOf("const runOnce = useCallback");
  const runOnceEnd = source.indexOf("const refreshList = useCallback", runOnceStart);
  assert.ok(runOnceStart > 0 && runOnceEnd > runOnceStart);
  const runOnce = source.slice(runOnceStart, runOnceEnd);
  assert.match(runOnce, /const list = await core\.conversationList\(\);/);
  assert.doesNotMatch(runOnce, /Promise\.all\(/);
  assert.doesNotMatch(runOnce, /await core\.requestList\(\)/);
  assert.doesNotMatch(runOnce, /await core\.blockList\(\)/);
  const painted = runOnce.indexOf("setPhase(nextPhase)");
  const requests = runOnce.indexOf(".requestList()");
  const blocks = runOnce.indexOf(".blockList({ localOnly: true })");
  assert.ok(painted >= 0 && requests > painted, "the paint precedes request_list");
  assert.ok(blocks > requests, "block_list stays a non-blocking guard");
  assert.match(runOnce, /metaEpochRef\.current === metaEpoch/);
});
