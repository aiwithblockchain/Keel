// Product entry: the shared @keel/ui experience with the Android shell bridge.
// The verification harness lives in main.tsx and is served only at
// /harness.html in development builds.

import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { CoreProvider, KeelApp, PlatformProvider } from "@keel/ui";

import { createAndroidCoreClient } from "./core";
import { createAndroidPlatform } from "./platform";

const container = document.getElementById("app");
if (!container) {
  throw new Error("missing #app");
}

createRoot(container).render(
  <StrictMode>
    <PlatformProvider adapter={createAndroidPlatform()}>
      <CoreProvider client={createAndroidCoreClient()}>
        <KeelApp appVersion={__APP_VERSION__} locale={navigator.language} />
      </CoreProvider>
    </PlatformProvider>
  </StrictMode>,
);
