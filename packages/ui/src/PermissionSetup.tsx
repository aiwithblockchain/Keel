import { useEffect, useRef, useSyncExternalStore } from "react";

import type { PlatformKind } from "@keel/contracts";

import { useDialogFocus } from "./dialogFocus.ts";
import type { Strings } from "./i18n.ts";
import type { PermissionSetupController } from "./permissionSetup.ts";
import { usePlatform } from "./PlatformProvider.tsx";

/**
 * Full-screen onboarding permission setup layer: probe progress and the
 * network guide. It never renders a custom permission list or notify sheet.
 */
export function PermissionSetup({
  setup,
  t,
  platformKind,
}: {
  setup: PermissionSetupController;
  t: Strings;
  platformKind: PlatformKind;
}) {
  const platform = usePlatform();
  const view = useSyncExternalStore(
    setup.subscribe,
    setup.getView,
    setup.getView,
  );
  const networkDialogRef = useRef<HTMLDivElement | null>(null);
  const networkOpen = view.stage === "networkGuide";

  useDialogFocus(networkOpen, networkDialogRef, () => {
    if (!view.busy && !view.rechecking) {
      void setup.networkLater();
    }
  }, "button.primary");

  useEffect(() => {
    if (!view.active) {
      return undefined;
    }
    return platform.subscribeBackButton(() => setup.back());
  }, [platform, setup, view.active]);

  if (!view.active) {
    return null;
  }

  if (view.stage === "probe1" || view.stage === "probe2") {
    const first = view.stage === "probe1";
    return (
      <div className="permission-setup-layer permission-setup-probe">
        <div
          className="permission-setup-progress"
          role="status"
          aria-live="polite"
        >
          <span className="permission-setup-spinner" aria-hidden="true" />
          <h1>
            {first
              ? t.permissionSetup.checkingNetwork
              : t.permissionSetup.checkingNetworkAgain}
          </h1>
          <p className="permission-setup-hint">
            {t.permissionSetup.checkingNetworkHint}
          </p>
        </div>
      </div>
    );
  }

  if (view.stage === "networkGuide") {
    const ios = platformKind === "ios";
    const path = ios
      ? t.permissionSetup.iosPath
      : t.permissionSetup.androidPath;
    const busy = view.busy || view.rechecking;
    return (
      <div
        className={`sheet-wrap show${ios ? " network-modal" : ""} permission-setup-network-wrap`}
        role="dialog"
        aria-modal="true"
        aria-labelledby="permission-setup-network-title"
      >
        <div
          ref={networkDialogRef}
          className={`sheet network-dialog${ios ? " is-ios" : ""} permission-setup-network-dialog`}
          aria-busy={busy || undefined}
        >
          <div className="sheet-head">
            <h2 id="permission-setup-network-title">
              {t.permissionSetup.networkTitle}
            </h2>
          </div>
          <p className="hint">{t.permissionSetup.networkBody}</p>
          <p className="hint network-dialog-path">{path}</p>
          {view.error === "settings" ? (
            <p className="lock-error" role="alert">
              {t.settings.actionFailed}
            </p>
          ) : null}
          {view.error === "probe" ? (
            <p className="hint" role="status">
              {t.permissionSetup.stillOffline}
            </p>
          ) : null}
          <div className="divider" />
          <div className="network-dialog-actions">
            <button
              className="primary"
              type="button"
              disabled={busy}
              aria-busy={busy || undefined}
              onClick={() => void setup.networkOpenSettings()}
            >
              {t.permissionSetup.openSettings}
            </button>
            <button
              className="secondary"
              type="button"
              disabled={busy}
              onClick={() => void setup.networkRetry()}
            >
              {t.permissionSetup.retry}
            </button>
            <button
              className="secondary"
              type="button"
              disabled={busy}
              onClick={() => void setup.networkLater()}
            >
              {t.permissionSetup.later}
            </button>
          </div>
        </div>
      </div>
    );
  }

  return null;
}
