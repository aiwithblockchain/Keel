// Dev-only Vite entry. Platform shells import @keel/ui instead.

import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { KeelApp } from "./KeelApp.tsx";
import { CoreProvider } from "./CoreProvider.tsx";
import { PlatformProvider } from "./PlatformProvider.tsx";
import { createDevAdapter } from "./devAdapter.ts";
import { createDevCoreClient } from "./devCoreClient.ts";
import "./styles.css";

const container = document.getElementById("root");
if (!container) {
  throw new Error("missing #root");
}

const platform = createDevAdapter("macos");
const core = createDevCoreClient();

if (import.meta.hot) {
  import.meta.hot.dispose(() => core.dispose());
}

createRoot(container).render(
  <StrictMode>
    <PlatformProvider adapter={platform}>
      <CoreProvider client={core}>
        <KeelApp appVersion="dev" />
      </CoreProvider>
    </PlatformProvider>
  </StrictMode>,
);
