import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";

import { AVATAR_POOL_SIZE, AVATAR_SCENERY_START_ID } from "../src/avatar.ts";
import { emojiIdOf, sceneryIdOf } from "../src/avatarManifest.ts";

/**
 * `avatarAssets.ts` uses `import.meta.glob`, which does not exist under the
 * node test runner, so coverage is checked against the manifests by reading
 * the folders directly. The pool is the fixed constant; the manifests only say
 * which ids have artwork, and every one of 0–143 must have a file on disk.
 */
interface ManifestEntry {
  id: string;
  file: string;
}

const EMOJI_DIR = new URL("../assets/avatars/emoji/", import.meta.url);
const SCENERY_DIR = new URL("../assets/avatars/scenery/", import.meta.url);

function readManifest(dir: URL): ManifestEntry[] {
  return JSON.parse(
    readFileSync(new URL("manifest.json", dir), "utf8"),
  ) as ManifestEntry[];
}

function blockIds(
  dir: URL,
  idOf: (manifestId: string) => number | null,
  label: string,
): number[] {
  // Ids are pinned by manifest order, so read the block sorted by file name.
  const entries = readManifest(dir).sort((a, b) => a.file.localeCompare(b.file));
  const ids = entries.map((entry) => {
    assert.ok(
      existsSync(new URL(entry.file, dir)),
      `${label}: missing file for id ${entry.id}`,
    );
    const id = idOf(entry.id);
    assert.ok(id !== null, `${label}: unusable manifest id ${entry.id}`);
    return id as number;
  });
  return ids;
}

test("the emoji block covers ids 0..95 with every file on disk", () => {
  assert.equal(
    readManifest(EMOJI_DIR).length,
    AVATAR_SCENERY_START_ID,
    "the emoji manifest must hold exactly 96 entries",
  );
  const ids = blockIds(
    EMOJI_DIR,
    (manifestId) => {
      const match = /^(\d{3})$/.exec(manifestId);
      return match ? Number(match[1]) - 1 : null;
    },
    "emoji",
  );
  const expected = Array.from({ length: AVATAR_SCENERY_START_ID }, (_, id) => id);
  assert.deepEqual(ids, expected);
});

test("the scenery block covers ids 96..143 with every file on disk", () => {
  assert.equal(
    readManifest(SCENERY_DIR).length,
    AVATAR_POOL_SIZE - AVATAR_SCENERY_START_ID,
    "the scenery manifest must hold exactly 48 entries",
  );
  const ids = blockIds(
    SCENERY_DIR,
    (manifestId) => {
      const match = /^s(\d{3})$/.exec(manifestId);
      return match ? AVATAR_SCENERY_START_ID + Number(match[1]) - 1 : null;
    },
    "scenery",
  );
  const expected = Array.from(
    { length: AVATAR_POOL_SIZE - AVATAR_SCENERY_START_ID },
    (_, offset) => AVATAR_SCENERY_START_ID + offset,
  );
  assert.deepEqual(ids, expected);
});

test("manifest ids stay inside their block", () => {
  assert.equal(emojiIdOf("001"), 0);
  assert.equal(emojiIdOf("096"), 95);
  // 097 would collide with scenery s001 if it were accepted.
  assert.equal(emojiIdOf("097"), null);
  assert.equal(emojiIdOf("000"), null);
  assert.equal(sceneryIdOf("s001"), 96);
  assert.equal(sceneryIdOf("s048"), 143);
  assert.equal(sceneryIdOf("s049"), null);
});

test("every avatar id 0..143 is covered exactly once", () => {
  const all = [
    ...blockIds(
      EMOJI_DIR,
      (manifestId) => {
        const match = /^(\d{3})$/.exec(manifestId);
        return match ? Number(match[1]) - 1 : null;
      },
      "emoji",
    ),
    ...blockIds(
      SCENERY_DIR,
      (manifestId) => {
        const match = /^s(\d{3})$/.exec(manifestId);
        return match ? AVATAR_SCENERY_START_ID + Number(match[1]) - 1 : null;
      },
      "scenery",
    ),
  ];
  assert.equal(new Set(all).size, all.length, "avatar ids must not collide");
  for (let id = 0; id < AVATAR_POOL_SIZE; id += 1) {
    assert.ok(all.includes(id), `avatar id ${id} has no manifest entry`);
  }
});
