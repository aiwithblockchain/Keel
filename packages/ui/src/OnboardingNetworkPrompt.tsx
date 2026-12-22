import { useEffect, useRef } from "react";

import { useDialogFocus } from "./dialogFocus.ts";
import type { Strings } from "./i18n.ts";
import { usePlatform } from "./PlatformProvider.tsx";

export function OnboardingNetworkPrompt({
  t,
  onContinue,
  onLater,
}: {
  t: Strings;
  onContinue: () => void;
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
