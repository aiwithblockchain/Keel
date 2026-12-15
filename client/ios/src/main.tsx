// Product entry: the shared @keel/ui experience wired to the Tauri core.
// The dev adapter is no longer used on iOS; `vite.config.ts` keeps a backstop
// that refuses to bundle @keel/ui/dev.

import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { CoreProvider, KeelApp, MediaProvider, PlatformProvider } from "@keel/ui";

import { createIosCoreClient } from "./core";
import { createIosMedia } from "./media";
import { createIosPlatform } from "./platform";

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
