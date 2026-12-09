/**
 * 全局 `Cloudflare.Env` 声明（等价于 `wrangler types` 的产物，手写以保持可评审）。
 *
 * - 运行时（Worker / Durable Object）与 `cloudflare:test` 的 `env` 共用这份类型。
 * - `CONTRACT_VECTORS` 仅测试期由 vitest 注入（JSON 字符串），生产无用。
 */
import type { Env as AppEnv } from "./src/config";

interface TestBindings {
  /** docs/contract/vectors/*.json 的内容（文件名 → JSON 文本），测试期由 vitest 注入。 */
  CONTRACT_VECTORS?: string;
  /** 向量目录的绝对路径，仅用于占位提示。 */
  CONTRACT_VECTORS_DIR?: string;
  /** D1 迁移（测试期由 vitest 注入，setup 里 applyD1Migrations 应用）。 */
  TEST_MIGRATIONS?: import("cloudflare:test").D1Migration[];
}

declare global {
  namespace Cloudflare {
    interface Env extends AppEnv, TestBindings {}
  }
}

export {};
