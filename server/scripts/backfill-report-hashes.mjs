#!/usr/bin/env node
// 历史一次性脚本（2026-12-15）：reports.reporter_hash = HMAC-SHA256(REPORT_HASH_SECRET, reporter_address)。
// 仅用于 0013 加列后、0015 删列前的过渡窗口（keel-staging 已执行完毕，keel 无历史行）。
// 0015（DROP COLUMN reporter_address）应用后再运行会因列不存在而报错，属预期；
// 在此期间不要把它重新排进任何例行流程。
//
// 用法（在 server/ 目录，需与目标环境同一 secret、需外网）：
//   REPORT_HASH_SECRET=<32B base64url> node scripts/backfill-report-hashes.mjs --db keel-staging
//   REPORT_HASH_SECRET=<...> node scripts/backfill-report-hashes.mjs --db keel
// 可选 --local 对本地 wrangler D1 执行。
//
// 只回填 reporter_hash IS NULL 的行；不打印地址与哈希，只打印计数。
import { execFileSync } from "node:child_process";
import { createHmac } from "node:crypto";

const args = process.argv.slice(2);
const dbIndex = args.indexOf("--db");
const db = dbIndex >= 0 ? args[dbIndex + 1] : undefined;
if (db !== "keel" && db !== "keel-staging") {
  console.error("usage: --db keel|keel-staging [--local]");
  process.exit(2);
}
const local = args.includes("--local");

const rawSecret = process.env.REPORT_HASH_SECRET;
if (rawSecret === undefined || rawSecret.trim() === "") {
  console.error("REPORT_HASH_SECRET is not set");
  process.exit(2);
}
const secret = Buffer.from(rawSecret.trim(), "base64url");
if (secret.length !== 32) {
  console.error("REPORT_HASH_SECRET must be 32 bytes (base64url)");
  process.exit(2);
}

const sql = (command, target = db) =>
  execFileSync(
    "npx",
    [
      "wrangler",
      "d1",
      "execute",
      target,
      ...(local ? ["--local"] : ["--remote"]),
      "--json",
      "--command",
      command,
    ],
    { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] },
  );

const rows = JSON.parse(
  sql(
    "SELECT DISTINCT reporter_address FROM reports WHERE reporter_hash IS NULL",
  ),
);
const addresses = (rows[0]?.results ?? [])
  .map((row) => row.reporter_address)
  .filter((address) => typeof address === "string");

if (addresses.length === 0) {
  console.log(`${db}: nothing to backfill`);
  process.exit(0);
}
// 规范地址为小写 bech32m；非法形状直接停手，不拼进 SQL。
for (const address of addresses) {
  if (!/^[a-z0-9]{40,80}$/.test(address)) {
    console.error(`${db}: unexpected reporter_address shape, aborting`);
    process.exit(1);
  }
}

const hmacHex = (address) =>
  createHmac("sha256", secret).update(address, "utf8").digest("hex");

let updated = 0;
for (let index = 0; index < addresses.length; index += 50) {
  const batch = addresses.slice(index, index + 50);
  const statements = batch
    .map(
      (address) =>
        `UPDATE reports SET reporter_hash='${hmacHex(address)}' ` +
        `WHERE reporter_address='${address}' AND reporter_hash IS NULL;`,
    )
    .join("\n");
  sql(statements);
  updated += batch.length;
  console.log(`${db}: backfilled ${updated}/${addresses.length}`);
}

const check = JSON.parse(
  sql(
    "SELECT COUNT(*) AS remaining FROM reports WHERE reporter_hash IS NULL",
  ),
);
const remaining = check[0]?.results?.[0]?.remaining ?? -1;
console.log(`${db}: done, remaining_null=${remaining}`);
process.exit(remaining === 0 ? 0 : 1);
