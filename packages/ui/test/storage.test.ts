import assert from "node:assert/strict";
import test from "node:test";

import type { CacheStatsResponse } from "@keel/contracts";

import {
  clearOutcome,
  formatBytes,
  formatTotal,
  nextFocusIndex,
  storageRows,
} from "../src/storage.ts";
import { STRINGS } from "../src/i18n.ts";

test("sizes format in 1024-based units", () => {
  assert.equal(formatBytes(0), "0 B");
  assert.equal(formatBytes(-5), "0 B");
  assert.equal(formatBytes(Number.NaN), "0 B");
  assert.equal(formatBytes(512), "512 B");
  assert.equal(formatBytes(1023), "1023 B");
  assert.equal(formatBytes(1024), "1 KB");
  assert.equal(formatBytes(1536), "1.5 KB");
  assert.equal(formatBytes(10 * 1024), "10 KB");
  assert.equal(formatBytes(1_310_720), "1.3 MB");
  assert.equal(formatBytes(8_388_608), "8 MB");
  assert.equal(formatBytes(1.5 * 1024 * 1024 * 1024), "1.5 GB");
});

test("imprecise totals carry the localized about prefix", () => {
  const approx = (size: string) => `about ${size}`;
  assert.equal(formatTotal(1024, true, approx), "1 KB");
  assert.equal(formatTotal(1024, false, approx), "about 1 KB");
});

function stats(
  categories: { id: CacheStatsResponse["categories"][number]["id"]; bytes: number }[],
  precise = true,
): CacheStatsResponse {
  return {
    totalBytes: categories.reduce((sum, row) => sum + row.bytes, 0),
    categories,
    userData: { databaseBytes: 2048, draftBytes: 512 },
    precise,
    measuredAt: 1_000,
  };
}

test("cache rows keep the design order and hide a zero other row", () => {
  const rows = storageRows(
    stats([
      { id: "viewCache", bytes: 4096 },
      { id: "thumbnails", bytes: 0 },
      { id: "logs", bytes: 0 },
      { id: "orphanTemp", bytes: 1024 },
    ]),
  );
  assert.deepEqual(
    rows.map((row) => row.id),
    ["viewCache", "thumbnails", "logs", "orphanTemp"],
  );
  assert.equal(rows[0]?.muted, false);
  // Always-zero categories are muted, and `other` stays hidden while zero.
  assert.equal(rows[1]?.muted, true);
  assert.equal(rows[2]?.muted, true);
  assert.equal(rows[3]?.muted, false);

  const withOther = storageRows(
    stats([
      { id: "viewCache", bytes: 1 },
      { id: "other", bytes: 2 },
    ]),
  );
  assert.deepEqual(
    withOther.map((row) => row.id),
    ["viewCache", "thumbnails", "logs", "orphanTemp", "other"],
  );
});

test("clear responses classify as freed, partial or failed", () => {
  assert.deepEqual(
    clearOutcome({
      freedBytes: 4096,
      skippedActive: 2,
      results: [
        { id: "viewCache", freedBytes: 4096, fileCount: 1, ok: true },
        { id: "orphanTemp", freedBytes: 0, fileCount: 0, ok: true },
      ],
    }),
    { kind: "freed", bytes: 4096, skippedActive: 2 },
  );
  assert.deepEqual(
    clearOutcome({
      freedBytes: 1024,
      skippedActive: 0,
      results: [
        { id: "viewCache", freedBytes: 1024, fileCount: 1, ok: true },
        { id: "orphanTemp", freedBytes: 0, fileCount: 0, ok: false },
      ],
    }),
    { kind: "partial", bytes: 1024, skippedActive: 0 },
  );
  assert.deepEqual(
    clearOutcome({
      freedBytes: 0,
      skippedActive: 0,
      results: [
        { id: "viewCache", freedBytes: 0, fileCount: 0, ok: false },
      ],
    }),
    { kind: "failed" },
  );
});

test("the dialog tab trap wraps in both directions", () => {
  // Forward: last → first; outside focus (-1) → first.
  assert.equal(nextFocusIndex(1, false, 2), 0);
  assert.equal(nextFocusIndex(-1, false, 2), 0);
  assert.equal(nextFocusIndex(0, false, 3), 1);
  // Backward: first → last; outside focus (-1) → last.
  assert.equal(nextFocusIndex(0, true, 2), 1);
  assert.equal(nextFocusIndex(-1, true, 2), 1);
  assert.equal(nextFocusIndex(2, true, 3), 1);
  assert.equal(nextFocusIndex(0, false, 0), -1);
});

test("storage copy matches the design wording", () => {
  assert.equal(STRINGS.en.settings.storage.title, "Storage & data");
  assert.equal(STRINGS["zh-Hans"].settings.storage.title, "存储与数据");
  assert.equal(STRINGS.en.settings.storage.freed("1 MB"), "Freed 1 MB");
  assert.equal(STRINGS["zh-Hans"].settings.storage.freed("1 MB"), "已释放 1 MB");
  assert.equal(
    STRINGS["zh-Hans"].settings.storage.skipped(3),
    "有 3 个文件正在使用，未清理",
  );
  assert.equal(
    STRINGS["zh-Hans"].settings.storage.approx("1 KB"),
    "约 1 KB",
  );
  assert.equal(
    STRINGS.en.settings.storage.cacheNote,
    "Only rebuildable files. Messages, media and keys stay.",
  );
  assert.equal(
    STRINGS["zh-Hans"].settings.storage.cacheNote,
    "只包含可再生成的文件。消息、媒体和密钥不受影响。",
  );
});
