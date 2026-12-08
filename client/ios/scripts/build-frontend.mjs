// Frontend build for Tauri. Both development and production bundles now use the
// real Tauri IPC client; the dev core is no longer part of any iOS bundle. The
// output is cleared first so a failed build cannot leave a stale bundle in
// dist/ for a direct xcodebuild to pick up.
import { spawnSync } from "node:child_process";
import { rmSync } from "node:fs";

rmSync("dist", { recursive: true, force: true });

const development = process.argv.includes("--development");
const mode = development ? "development" : "production";
const env = { ...process.env };
// A stale escape hatch must not leak into a production build.
delete env.VITE_KEEL_DEV_ADAPTER;
const result = spawnSync(
  "npx",
  ["--no-install", "vite", "build", "--mode", mode],
  { stdio: "inherit", env },
);

process.exit(result.status ?? 1);
