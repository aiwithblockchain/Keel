// Frontend build for Tauri. A debug build stays in Vite's development mode and
// opts into the dev adapter explicitly; a release build runs in production
// mode and is rejected by the gate in vite.config.ts until the native core is
// wired.
import { spawnSync } from "node:child_process";

const development =
  process.argv.includes("--development") || process.env.TAURI_ENV_DEBUG === "true";
const mode = development ? "development" : "production";
const env = { ...process.env, ...(development ? { VITE_KEEL_DEV_ADAPTER: "1" } : {}) };
const result = spawnSync(
  "npx",
  ["--no-install", "vite", "build", "--mode", mode],
  { stdio: "inherit", env },
);

process.exit(result.status ?? 1);
