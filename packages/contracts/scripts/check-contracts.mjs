import { execFileSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  AUTO_LOCK_MINUTES_OPTIONS,
  AVATAR_POOL_SIZE,
  BIO_INVALIDATED_CODES,
  CACHE_CATEGORIES,
  CACHE_CLEANUP_INTERVALS,
  COMMANDS,
  CONTRACT_VERSION,
  DEFAULT_AUTO_DECRYPT_MESSAGES,
  ERROR_CODES,
  REPORT_CATEGORIES,
  SPAM_FILTER_TABLE,
  SPAM_FILTER_VECTORS,
  TERMS_VERSION,
  UI_EVENTS,
  WS_CLOSE_CODES,
  WS_PROTOCOL_VERSION,
  isPossibleSpamPreview,
} from "../src/index.ts";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

const rust = JSON.parse(
  execFileSync(
    "cargo",
    [
      "run",
      "--quiet",
      "--package",
      "keel-contracts",
      "--example",
      "contract_dump",
    ],
    { cwd: repoRoot, encoding: "utf8" },
  ),
);

const checks = [
  ["contractVersion", rust.contractVersion, CONTRACT_VERSION],
  ["commands", rust.commands, Object.values(COMMANDS)],
  ["events", rust.events, Object.values(UI_EVENTS)],
  ["autoLockMinutes", rust.autoLockMinutes, [...AUTO_LOCK_MINUTES_OPTIONS]],
  ["defaultAutoDecryptMessages", rust.defaultAutoDecryptMessages, DEFAULT_AUTO_DECRYPT_MESSAGES],
  ["spamFilterTable", rust.spamFilterTable, SPAM_FILTER_TABLE],
  ["spamFilterVectors", rust.spamFilterVectors, [...SPAM_FILTER_VECTORS]],
  ["termsVersion", rust.termsVersion, TERMS_VERSION],
  ["cacheCategories", rust.cacheCategories, [...CACHE_CATEGORIES]],
  [
    "cacheCleanupIntervals",
    rust.cacheCleanupIntervals,
    [...CACHE_CLEANUP_INTERVALS],
  ],
  ["reportCategories", rust.reportCategories, [...REPORT_CATEGORIES]],
  ["errorCodes", rust.errorCodes, [...ERROR_CODES]],
  ["bioInvalidatedCodes", rust.bioInvalidatedCodes, [...BIO_INVALIDATED_CODES]],
  ["wsProtocolVersion", rust.wsProtocolVersion, WS_PROTOCOL_VERSION],
  ["wsCloseCodes", rust.wsCloseCodes, [...WS_CLOSE_CODES]],
  ["avatarPoolSize", rust.avatarPoolSize, AVATAR_POOL_SIZE],
];

function canonicalize(value) {
  if (Array.isArray(value)) {
    return value.map(canonicalize);
  }
  if (value !== null && typeof value === "object") {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      out[key] = canonicalize(value[key]);
    }
    return out;
  }
  return value;
}

function normalize(value) {
  if (Array.isArray(value)) {
    const items = value.map(canonicalize);
    items.sort((a, b) => {
      const left = JSON.stringify(a);
      const right = JSON.stringify(b);
      return left < right ? -1 : left > right ? 1 : 0;
    });
    return JSON.stringify(items);
  }
  return JSON.stringify(canonicalize(value));
}

let failed = false;
for (const [label, rustValue, tsValue] of checks) {
  const rustText = normalize(rustValue);
  const tsText = normalize(tsValue);
  if (rustText !== tsText) {
    failed = true;
    console.error(`contract mismatch: ${label}`);
    console.error(`  rust: ${rustText}`);
    console.error(`  ts:   ${tsText}`);
  }
}

// 冻结计数：增删命令/事件/错误码属于契约变更，必须同时改这里的期望值并走评审。
const expectedVersion = 16;
const expectedCounts = [
  ["commands", rust.commands.length, Object.keys(COMMANDS).length, 67],
  ["events", rust.events.length, Object.keys(UI_EVENTS).length, 14],
  ["errorCodes", rust.errorCodes.length, ERROR_CODES.length, 24],
  ["wsCloseCodes", rust.wsCloseCodes.length, WS_CLOSE_CODES.length, 10],
];

// Shared spam-filter cases must also match the TypeScript matcher itself.
for (const vector of SPAM_FILTER_VECTORS) {
  const actual = isPossibleSpamPreview(vector.preview);
  if (actual !== vector.filtered) {
    failed = true;
    console.error(
      `spam filter vector mismatch: ${JSON.stringify(vector.preview)} expected ${vector.filtered} got ${actual}`,
    );
  }
}

for (const [label, rustCount, tsCount, expected] of expectedCounts) {
  if (rustCount !== expected || tsCount !== expected) {
    failed = true;
    console.error(`contract count mismatch: ${label} (expected ${expected})`);
    console.error(`  rust: ${rustCount}`);
    console.error(`  ts:   ${tsCount}`);
  }
}

if (
  rust.contractVersion !== expectedVersion ||
  CONTRACT_VERSION !== expectedVersion
) {
  failed = true;
  console.error(`contract version mismatch: expected ${expectedVersion}`);
  console.error(`  rust: ${rust.contractVersion}`);
  console.error(`  ts:   ${CONTRACT_VERSION}`);
}

if (failed) {
  process.exit(1);
}

console.log(
  `contracts match: version ${CONTRACT_VERSION}, ${Object.keys(COMMANDS).length} commands, ${Object.keys(UI_EVENTS).length} events, ${ERROR_CODES.length} error codes, ws v${WS_PROTOCOL_VERSION}/${WS_CLOSE_CODES.length} close codes`,
);
