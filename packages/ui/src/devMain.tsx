// Dev-only Vite entry. Platform shells import @keel/ui instead.

import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { KeelApp } from "./KeelApp.tsx";
import { CoreProvider } from "./CoreProvider.tsx";
import { MediaProvider } from "./MediaProvider.tsx";
import { PlatformProvider } from "./PlatformProvider.tsx";
import { createDevAdapter } from "./devAdapter.ts";
import { createDevCoreClient } from "./devCoreClient.ts";
import { createDevMediaAdapter } from "./devMediaAdapter.ts";
import "./styles.css";

const container = document.getElementById("root");
if (!container) {
  throw new Error("missing #root");
}

const platform = createDevAdapter("macos");
const core = createDevCoreClient();
const media = createDevMediaAdapter({
  sendMessage: (request) => core.messageSend(request),
});

if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    core.dispose();
    media.dispose();
  });
}

createRoot(container).render(
  <StrictMode>
    <PlatformProvider adapter={platform}>
      <MediaProvider adapter={media}>
        <CoreProvider client={core}>
          <KeelApp appVersion="dev" />
        </CoreProvider>
      </MediaProvider>
    </PlatformProvider>
  </StrictMode>,
);
