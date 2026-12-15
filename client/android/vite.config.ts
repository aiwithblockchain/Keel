import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

import pkg from "./package.json";

const host = process.env.TAURI_DEV_HOST;
// Demo build switch (only "1" turns it on, matching iOS; anything else off).
// `demoMode` is an adapter property read at runtime, so a production build
// simply carries false everywhere — it cannot be turned on after the build.
const demo = process.env.KEEL_DEMO === "1";

export default defineConfig({
  clearScreen: false,
  plugins: [react()],
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version),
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
