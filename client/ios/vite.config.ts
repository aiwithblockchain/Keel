import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

import pkg from "./package.json";

const host = process.env.TAURI_DEV_HOST;

export default defineConfig(({ command, mode }) => {
  // The shell only knows the dev adapter until the native core is wired, so any
  // bundle outside development mode would ship a fake core (and its test hooks).
  // Fail the build instead of shipping it; only the dev server, the explicit
  // development builds, and the VITE_KEEL_DEV_ADAPTER=1 escape hatch pass.
  // `vite preview` loads with command "serve" and does not bundle, so it is not
  // gated.
  if (
    command === "build" &&
    mode !== "development" &&
    process.env.VITE_KEEL_DEV_ADAPTER !== "1"
  ) {
    throw new Error(
      "Refusing to build the Keel iOS shell outside development mode: " +
        "@keel/ui/dev would be bundled. Use `npm run dev` or " +
        "`npm run tauri:ios:debug`, or `npm run build:release-dev` for a " +
        "local-only dev bundle.",
    );
  }

  return {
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
      target: "es2021",
    },
  };
});
