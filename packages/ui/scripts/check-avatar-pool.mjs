#!/usr/bin/env node
/**
 * Release gate for the avatar pool. The layout constants are read from
 * `src/avatar.ts` and pinned here first (144 / 96), so a drift between the
 * TypeScript value and the gate fails instead of two sources disagreeing.
 * Ids are then pinned by manifest order, not by counting files: the emoji
 * manifest, sorted by id, must be exactly 001–096 → 0–95; scenery sorted by
 * id must be exactly s001–s048 → 96–143. No skips and no reordering, and every
 * file for ids 0–143 must exist. Reports each miss by name and exits non-zero.
 * Run by `check:avatars` in packages/ui/package.json and CI.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const AVATAR_TS = join(ROOT, "src", "avatar.ts");
const EMOJI_DIR = join(ROOT, "assets", "avatars", "emoji");
const SCENERY_DIR = join(ROOT, "assets", "avatars", "scenery");

const problems = [];

function readTsConstant(name) {
  if (!existsSync(AVATAR_TS)) {
    problems.push(`missing ${AVATAR_TS}`);
    return null;
  }
  const match = new RegExp(`export const ${name} = (\\d+);`).exec(
    readFileSync(AVATAR_TS, "utf8"),
  );
  if (!match) {
    problems.push(`avatar.ts: ${name} must be a plain integer literal`);
    return null;
  }
  return Number(match[1]);
}

const POOL_SIZE = readTsConstant("AVATAR_POOL_SIZE");
const SCENERY_START = readTsConstant("AVATAR_SCENERY_START_ID");
if (POOL_SIZE !== 144) {
  problems.push(`avatar.ts: AVATAR_POOL_SIZE is ${POOL_SIZE}, expected 144`);
}
if (SCENERY_START !== 96) {
  problems.push(
    `avatar.ts: AVATAR_SCENERY_START_ID is ${SCENERY_START}, expected 96`,
  );
}

function readManifest(dir, label) {
  const path = join(dir, "manifest.json");
  if (!existsSync(path)) {
    problems.push(`${label}: missing ${path}`);
    return [];
  }
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    problems.push(`${label}: cannot parse ${path}: ${error.message}`);
    return [];
  }
}

function numericSuffix(id, pattern) {
  const match = pattern.exec(String(id));
  return match ? Number(match[1]) : null;
}

function pinBlock(entries, dir, label, pattern, expectedCount, startId) {
  const sorted = [...entries].sort((a, b) => {
    const left = numericSuffix(a.id, pattern) ?? Number.MAX_SAFE_INTEGER;
    const right = numericSuffix(b.id, pattern) ?? Number.MAX_SAFE_INTEGER;
    return left - right;
  });
  if (sorted.length !== expectedCount) {
    const extras = sorted.slice(expectedCount).map((entry) => entry.id);
    problems.push(
      `${label}: ${sorted.length} entries, expected exactly ${expectedCount}` +
        (extras.length > 0 ? `; extra: ${extras.join(", ")}` : ""),
    );
  }
  for (let index = 0; index < expectedCount; index += 1) {
    const entry = sorted[index];
    const avatarId = startId + index;
    if (!entry) {
      problems.push(`${label}: avatar id ${avatarId} has no entry`);
      continue;
    }
    const suffix = numericSuffix(entry.id, pattern);
    if (suffix !== index + 1) {
      problems.push(
        `${label}: avatar id ${avatarId} maps to ${entry.id}, expected #${index + 1}`,
      );
    }
    if (!existsSync(join(dir, entry.file))) {
      problems.push(`${label}: id ${entry.id} -> missing ${join(dir, entry.file)}`);
    }
  }
}

if (POOL_SIZE !== null && SCENERY_START !== null) {
  pinBlock(
    readManifest(EMOJI_DIR, "emoji"),
    EMOJI_DIR,
    "emoji",
    /^(\d{3})$/,
    SCENERY_START,
    0,
  );
  pinBlock(
    readManifest(SCENERY_DIR, "scenery"),
    SCENERY_DIR,
    "scenery",
    /^s(\d{3})$/,
    POOL_SIZE - SCENERY_START,
    SCENERY_START,
  );
}

if (problems.length > 0) {
  console.error(`avatar pool incomplete (${problems.length} issue(s)):`);
  for (const problem of problems) {
    console.error(`  - ${problem}`);
  }
  process.exit(1);
}
console.log(
  `avatar pool complete: AVATAR_POOL_SIZE=${POOL_SIZE}, AVATAR_SCENERY_START_ID=${SCENERY_START}; emoji 001–096 → 0–95, scenery s001–s048 → 96–143`,
);
