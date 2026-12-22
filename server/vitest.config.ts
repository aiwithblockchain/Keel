/**
 * Vitest + Workers 插件配置。
 *
 * 使用 `@cloudflare/vitest-plugin`（`@cloudflare/vitest-pool-workers` 的官方更名版，
 * 2026-12 起旧包只保留迁移提示）。`cloudflareTest()` 读取 wrangler 配置
 * （D1 / DO 绑定）并通过 miniflare 运行测试。
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

/** 契约向量目录（仓库根 docs/contract/vectors，由 S0a 产出）。 */
const VECTORS_DIR = fileURLToPath(
  new URL("../docs/contract/vectors/", import.meta.url).href,
);

/** 测试用 refresh 后继加密 key（32B base64url；与 .dev.vars 的 REFRESH_SEAL_KEY 同格式）。 */
const TEST_REFRESH_SEAL_KEY = Buffer.from(new Uint8Array(32).fill(0x5a))
  .toString("base64url");

/** 测试用媒体签名 key（32B base64url：字节 0..31；固定向量见 test/media-sign.test.ts）。 */
const TEST_MEDIA_SIGNING_KEY = Buffer.from(
  new Uint8Array(Array.from({ length: 32 }, (_, index) => index)),
).toString("base64url");

/** 测试用举报人地址哈希 key（32B base64url：字节 0x33）。 */
const TEST_REPORT_HASH_SECRET = Buffer.from(
  new Uint8Array(32).fill(0x33),
).toString("base64url");

/** 读取向量文件：文件名 → 已解析 JSON。目录不存在/为空时返回 {}。 */
function readContractVectors(): Record<string, unknown> {
  if (!existsSync(VECTORS_DIR)) return {};
  const vectors: Record<string, unknown> = {};
  for (const name of readdirSync(VECTORS_DIR)) {
    if (!name.endsWith(".json")) continue;
    vectors[name] = JSON.parse(readFileSync(join(VECTORS_DIR, name), "utf8"));
  }
  return vectors;
}

export default defineConfig({
  plugins: [
    cloudflareTest(async () => ({
      // 从 wrangler.jsonc 读取 D1（DB）、Durable Object（MAILBOX）与 R2（MEDIA）绑定；
      // 插件把 `r2_buckets` 映射为 miniflare 本地 bucket，无需额外声明。
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        // 测试期注入的只读数据：向量以 JSON 字符串传入 workerd（无 fs 访问）。
        bindings: {
          CONTRACT_VECTORS: JSON.stringify(readContractVectors()),
          CONTRACT_VECTORS_DIR: VECTORS_DIR,
          // 迁移列表由测试 setup 用 applyD1Migrations 应用（workerd 内无 fs）。
          TEST_MIGRATIONS: await readD1Migrations("./migrations"),
          REFRESH_SEAL_KEY: TEST_REFRESH_SEAL_KEY,
          MEDIA_URL_SIGNING_KEY: TEST_MEDIA_SIGNING_KEY,
          REPORT_HASH_SECRET: TEST_REPORT_HASH_SECRET,
          // 显式绑定优先于 wrangler vars 与本地 .dev.vars（插件把 .dev.vars 当 secret
          // 注入并覆盖同名 vars），保证测试不随本地联调配置漂移。
          MEDIA_MEMBERSHIP_ENFORCED: "true",
          MEDIA_MEMBERSHIP_PLATFORMS: "ios",
          DEV_MESSAGE_TTL_SECONDS: "604800",
          DEV_REQUEST_TTL_SECONDS: "604800",
          // 本地 .dev.vars 若放开 WS_IP_RATE_LIMIT（双设备联调），不得影响测试。
          WS_IP_RATE_LIMIT: "10",
          // 测试默认关闭受理后的 waitUntil 立即推进，保证既有 pending/幂等用例确定性；
          // 需要覆盖立即推进的用例直接调用 handler 并注入 ctx。
          ACCOUNT_DELETE_EAGER_KICK: "false",
        },
      },
    })),
  ],
});
