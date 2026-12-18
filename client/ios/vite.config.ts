import { fileURLToPath } from "node:url";

import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

import pkg from "./package.json";

import { readAppBuild } from "./src/appBuild.ts";

const host = process.env.TAURI_DEV_HOST;

// Demo-package switch: build-time only (KEEL_DEMO=1). Unset compiles to the
// literal false, so a normal bundle can never open demo behaviour.
const demo = process.env.KEEL_DEMO === "1";

// StoreKit product ids: final ASC ids by default, same env override names as
// the Rust shell (`client/ios/src-tauri/src/purchases.rs`).
const envProductId = (name: string): string | undefined => {
  const value = process.env[name]?.trim();
  return value && value.length > 0 ? value : undefined;
};
const quarterlyProductId =
  envProductId("KEEL_MEMBERSHIP_QUARTERLY_PRODUCT_ID") ??
  "keel.membership.quarterly";
const annualProductId =
  envProductId("KEEL_MEMBERSHIP_ANNUAL_PRODUCT_ID") ??
  envProductId("KEEL_MEMBERSHIP_PRODUCT_ID") ??
  "keel.membership.annual";

/**
 * CFBundleVersion read from the iOS Info.plist at bundle time. The archive
 * wrapper injects the timestamp build number just before `tauri ios build`,
 * so the value here is the one App Store Connect will see. A missing or
 * unparsable plist yields undefined: About falls back to the plain version
 * rather than showing a made-up build.
 */
const appBuild = readAppBuild(
  fileURLToPath(
    new URL(
      "./src-tauri/gen/apple/keel-ios_iOS/Info.plist",
      import.meta.url,
    ),
  ),
);

// The iOS shell now talks to the Rust core over Tauri IPC. The in-memory dev
// core (@keel/ui/dev) must never be bundled again: the entry no longer imports
// it, and this plugin keeps a regression from reaching a production bundle.
function forbidDevCore(): Plugin {
  return {
    name: "keel-forbid-dev-core",
    enforce: "pre",
    resolveId(id) {
      if (id === "@keel/ui/dev" || id.startsWith("@keel/ui/dev/")) {
        this.error(
          "Refusing to bundle the Keel dev core (@keel/ui/dev) into the iOS " +
            "shell; use the Tauri IPC client in src/core.ts.",
        );
      }
      return null;
    },
    generateBundle(_options, bundle) {
      for (const [fileName, output] of Object.entries(bundle)) {
        if (output.type !== "chunk") {
          continue;
        }
        if (
          output.code.includes("keel:dev-event") ||
          output.code.includes("kl1qdev0alice")
        ) {
          this.error(
            `Refusing to emit ${fileName}: it contains the in-memory dev core.`,
          );
        }
      }
    },
  };
}

export default defineConfig({
  clearScreen: false,
  plugins: [react(), forbidDevCore()],
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version),
    __APP_BUILD__: appBuild ? JSON.stringify(appBuild) : "undefined",
    // Unset KEEL_DEMO leaves the literal false: no demo branch survives.
    __KEEL_DEMO__: demo ? "true" : "false",
    __MEMBERSHIP_QUARTERLY_PRODUCT_ID__: JSON.stringify(quarterlyProductId),
    __MEMBERSHIP_ANNUAL_PRODUCT_ID__: JSON.stringify(annualProductId),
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
    target: "es2021",
    // Keep React + scheduler in a separate vendor chunk so the app chunk stays
    // below Vite's 500 kB warning limit without raising the threshold.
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
