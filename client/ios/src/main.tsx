// Product entry: the shared @keel/ui experience driven by the dev adapters.
// Phase 1 verifies the UI shell only; the keel-session bridge replaces these
// adapters when the native core is wired.

import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { CoreProvider, KeelApp, PlatformProvider } from "@keel/ui";
import { createDevAdapter, createDevCoreClient } from "@keel/ui/dev";

// `vite.config.ts` rejects production builds unless the dev adapter was asked
// for explicitly; this guard is the runtime backstop for a bundle that slipped
// past that gate.
const devAdapterEnabled =
  import.meta.env.DEV || import.meta.env.VITE_KEEL_DEV_ADAPTER === "1";

if (devAdapterEnabled) {
  console.warn("Keel iOS: dev adapter enabled — this build is not for production.");
}

const container = document.getElementById("app");
if (!container) {
  throw new Error("missing #app");
}

if (import.meta.env.PROD && !devAdapterEnabled) {
  const message =
    "Keel iOS: the dev adapter is disabled in production builds. " +
    "Set VITE_KEEL_DEV_ADAPTER=1 for an explicit dev build.";
  const notice = document.createElement("pre");
  notice.textContent = message;
  container.append(notice);
  throw new Error(message);
}

const core = createDevCoreClient();

if (import.meta.hot) {
  import.meta.hot.dispose(() => core.dispose());
}

createRoot(container).render(
  <StrictMode>
    <PlatformProvider adapter={createDevAdapter("ios")}>
      <CoreProvider client={core}>
        <KeelApp appVersion={__APP_VERSION__} locale={navigator.language} />
      </CoreProvider>
    </PlatformProvider>
  </StrictMode>,
);
