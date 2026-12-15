import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

import pkg from "./package.json";

const host = process.env.TAURI_DEV_HOST;
// Demo build switch (only "1" turns it on, matching iOS; anything else off).
// `demoMode` is an adapter property read at runtime, so a production build
// simply carries false everywhere — it cannot be turned on after the build.
const demo = process.env.KEEL_DEMO === "1";

const TAURI_PROPERTIES = fileURLToPath(
  new URL("./src-tauri/gen/android/app/tauri.properties", import.meta.url),
);
const TAURI_CONF = fileURLToPath(
  new URL("./src-tauri/tauri.conf.json", import.meta.url),
);

/** Tauri's derived versionCode: major×1_000_000 + minor×1_000 + patch. */
function derivedBuild(version: string): string | undefined {
  const match = version.match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!match) return undefined;
  return String(
    Number(match[1]) * 1_000_000 + Number(match[2]) * 1_000 + Number(match[3]),
  );
}

/**
 * The Android build number shown in About. `tauri.properties` carries the
 * versionCode the packaged APK was last prepared with, but the Tauri CLI may
 * rewrite it after the frontend bundle is built, so it can lag one build
 * behind. It is trusted only when its versionName matches `tauri.conf.json`
 * (the authority); otherwise the number is derived from the config version so
 * a version bump is never displayed with the previous build. Undefined when
 * neither source is usable.
 */
function readAppBuild(): string | undefined {
  let properties: string | undefined;
  try {
    properties = readFileSync(TAURI_PROPERTIES, "utf8");
  } catch {
    properties = undefined;
  }
  let confVersion: string | undefined;
  try {
    const conf = JSON.parse(readFileSync(TAURI_CONF, "utf8")) as { version?: unknown };
    if (typeof conf.version === "string") confVersion = conf.version;
  } catch {
    confVersion = undefined;
  }
  if (confVersion === undefined) return undefined;

  const versionName = properties?.match(/^tauri\.android\.versionName=(.+)$/m)?.[1]?.trim();
  const versionCode = properties?.match(/^tauri\.android\.versionCode=(\d+)\s*$/m)?.[1];
  if (versionName !== undefined && versionCode !== undefined) {
    if (versionName === confVersion) return versionCode;
    console.warn(
      `[keel] tauri.properties versionName ${versionName} != tauri.conf.json ${confVersion}; deriving the build from the config`,
    );
  }
  return derivedBuild(confVersion);
}

const appBuild = readAppBuild();

export default defineConfig({
  clearScreen: false,
  plugins: [react()],
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version),
    __APP_BUILD__: appBuild === undefined ? "undefined" : JSON.stringify(appBuild),
    __KEEL_DEMO__: JSON.stringify(demo),
  },
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host ? { protocol: "ws", host, port: 1421 } : undefined,
    watch: {
      ignored: ["**/src-tauri/**"],
    },
  },
  build: {
    // es2021 需 85；interactive-widget 需 108，守卫取 108；改一个必须改另一个。
    // 与 client/android/index.html 的守卫阈值 108 同步。
    target: "es2021",
    // React + scheduler are a large, rarely changing slice of the bundle.
    // A vendor chunk keeps the app chunk below Vite's 500 kB warning limit
    // without raising the threshold.
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes("node_modules/react") || id.includes("node_modules/scheduler")) {
            return "react-vendor";
          }
          return undefined;
        },
      },
    },
  },
});
