import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

import pkg from "./package.json";

const host = process.env.TAURI_DEV_HOST;

export default defineConfig({
  clearScreen: false,
  plugins: [react()],
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version),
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
  },
});
