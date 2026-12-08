// Frontend build for Tauri. Only an explicit --development build may bundle the
// dev adapter; every other mode is rejected by the gate in vite.config.ts until
// the native core is wired. The output is cleared first so a rejected build
// cannot leave a previous dev bundle in dist/ for a direct xcodebuild to pick up.
import { spawnSync } from "node:child_process";
import { rmSync } from "node:fs";

rmSync("dist", { recursive: true, force: true });

const development = process.argv.includes("--development");
const mode = development ? "development" : "production";
const env = { ...process.env };
if (development) {
  env.VITE_KEEL_DEV_ADAPTER = "1";
} else {
  // An exported VITE_KEEL_DEV_ADAPTER must not leak into a release build.
  delete env.VITE_KEEL_DEV_ADAPTER;
}
const result = spawnSync(
  "npx",
  ["--no-install", "vite", "build", "--mode", mode],
  { stdio: "inherit", env },
);

process.exit(result.status ?? 1);
