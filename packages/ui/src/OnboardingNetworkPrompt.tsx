import { useEffect, useRef } from "react";

import { useDialogFocus } from "./dialogFocus.ts";
import type { Strings } from "./i18n.ts";
import type { OnboardingNetworkPromptVisibleState } from "./onboardingNetworkPrompt.ts";
import { usePlatform } from "./PlatformProvider.tsx";

export function OnboardingNetworkPrompt({
  state,
  t,
  onContinue,
  onRetry,
  onLater,
}: {
  state: OnboardingNetworkPromptVisibleState;
  t: Strings;
  onContinue: () => void;
  onRetry: () => void;
  onLater: () => void;
}) {
  const platform = usePlatform();
  const ios = platform.kind === "ios";
  const dialogRef = useRef<HTMLDivElement | null>(null);
  useDialogFocus(ios, dialogRef, onLater);
  const onLaterRef = useRef(onLater);
  useEffect(() => {
    onLaterRef.current = onLater;
  }, [onLater]);
  useEffect(
    () =>
      !ios
        ? undefined
        : platform.subscribeBackButton(() => {
            onLaterRef.current();
            return true;
          }),
    [platform, ios],
  );
  if (!ios) {
    return null;
  }

  if (state === "intro") {
    return (
      <div
        className="sheet-wrap show network-modal"
        role="dialog"
        aria-modal="true"
      >
        <div
          className="sheet network-dialog is-ios"
          ref={dialogRef}
          aria-labelledby="onboarding-network-title"
        >
          <div className="sheet-head">
            <h2 id="onboarding-network-title">
              {t.network.onboarding.title}
            </h2>
          </div>
          <p className="hint">{t.network.onboarding.body}</p>
          <div className="divider" />
          <div className="network-dialog-actions">
            <button className="primary" type="button" onClick={onContinue}>
              {t.network.onboarding.continue}
            </button>
            <button className="secondary" type="button" onClick={onLater}>
              {t.network.later}
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (state === "probing") {
    return (
      <div
        className="sheet-wrap show network-modal"
        role="dialog"
        aria-modal="true"
        aria-busy="true"
      >
        <div
          className="sheet network-dialog is-ios"
          ref={dialogRef}
          aria-labelledby="onboarding-network-title"
        >
          <div className="sheet-head">
            <h2 id="onboarding-network-title">
              {t.network.onboarding.title}
            </h2>
          </div>
          <p className="hint" role="status" aria-live="polite">
            {t.network.onboarding.checking}
          </p>
          <div className="divider" />
          <div className="network-dialog-actions">
            <button className="secondary" type="button" onClick={onLater}>
              {t.network.later}
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div
      className="sheet-wrap show network-modal"
      role="dialog"
      aria-modal="true"
    >
      <div
        className="sheet network-dialog is-ios"
        ref={dialogRef}
        aria-labelledby="onboarding-network-title"
      >
        <div className="sheet-head">
          <h2 id="onboarding-network-title">
            {t.network.unreachable.title}
          </h2>
        </div>
        <p className="hint">{t.network.unreachable.body}</p>
        {ios ? (
          <p className="hint">{t.network.unreachable.iosFirstUse}</p>
        ) : null}
        {ios ? (
          <p className="hint network-dialog-path">
            {t.network.unreachable.iosPath}
          </p>
        ) : null}
        <div className="divider" />
        <div className="network-dialog-actions">
          <button
            className="primary"
            type="button"
            onClick={() => {
              void Promise.resolve(platform.openAppSettings("network")).catch(
                () => undefined,
              );
            }}
          >
            {t.network.openSettings}
          </button>
          <button className="secondary" type="button" onClick={onRetry}>
            {t.network.retry}
          </button>
          <button className="secondary" type="button" onClick={onLater}>
            {t.network.later}
          </button>
        </div>
      </div>
    </div>
  );
}
