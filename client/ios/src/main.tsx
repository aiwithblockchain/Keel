// Product entry: the shared @keel/ui experience wired to the Tauri core.
// The dev adapter is no longer used on iOS; `vite.config.ts` keeps a backstop
// that refuses to bundle @keel/ui/dev.

import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { invoke } from "@tauri-apps/api/core";
import { CoreProvider, KeelApp, MediaProvider, PlatformProvider } from "@keel/ui";

import { createIosCoreClient } from "./core";
import { createIosMedia } from "./media";
import { createIosPlatform } from "./platform";

/**
 * Forwards `[keel]` console lines to the shell's device log: WKWebView's
 * console never reaches it, which left the last rate-limit probe without
 * on-device evidence. Only the first argument, and only when it is a string
 * starting with `[keel]`, is sent — other arguments and error objects are
 * dropped rather than stringified, so an address or message body can never be
 * serialized into the log. The shell strips control characters and truncates
 * to 256 bytes. The wrapper stays transparent: it returns what the original
 * returned, never throws, and keeps working when `console` is missing (some
 * hosts replace it).
 */
function forwardKeelConsole(): void {
  const target = globalThis.console as
    | (Console & Record<string, unknown>)
    | undefined;
  if (!target) {
    return;
  }
  for (const level of ["log", "info", "warn", "error"] as const) {
    const original = target[level];
    if (typeof original !== "function") {
      continue;
    }
    try {
      target[level] = (...args: unknown[]): unknown => {
        const first = args[0];
        if (typeof first === "string" && first.startsWith("[keel]")) {
          try {
            void invoke("shell_log", { line: first }).catch(() => {});
          } catch {
            // Logging must never break the caller.
          }
        }
        return original.apply(target, args);
      };
    } catch {
      // A host that freezes console methods keeps the original behavior.
    }
  }
}

forwardKeelConsole();

const container = document.getElementById("app");
if (!container) {
  throw new Error("missing #app");
}

const core = createIosCoreClient();
const media = createIosMedia();

if (import.meta.hot) {
  import.meta.hot.dispose(() => core.dispose());
}

createRoot(container).render(
  <StrictMode>
    <PlatformProvider adapter={createIosPlatform()}>
      <MediaProvider adapter={media}>
        <CoreProvider client={core}>
          <KeelApp
            appVersion={__APP_VERSION__}
            appBuild={__APP_BUILD__}
            locale={navigator.language}
          />
        </CoreProvider>
      </MediaProvider>
    </PlatformProvider>
  </StrictMode>,
);
