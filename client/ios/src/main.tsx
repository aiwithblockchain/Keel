// Product entry: the shared @keel/ui experience driven by the dev adapters.
// Phase 1 verifies the UI shell only; the keel-session bridge replaces these
// adapters when the native core is wired.

import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { CoreProvider, KeelApp, PlatformProvider } from "@keel/ui";
import { createDevAdapter, createDevCoreClient } from "@keel/ui/dev";

const container = document.getElementById("app");
if (!container) {
  throw new Error("missing #app");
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
