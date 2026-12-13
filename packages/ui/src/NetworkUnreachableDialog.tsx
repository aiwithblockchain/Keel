import { useRef } from "react";

import { useDialogFocus } from "./dialogFocus.ts";
import type { Strings } from "./i18n.ts";
import { usePlatform } from "./PlatformProvider.tsx";

/**
 * The single neutral "can't connect" dialog shared by both platforms.
 *
 * It deliberately never claims a permission was denied: the request layer
 * cannot tell a per-app wireless-data block from plain unreachability, so the
 * copy covers both and the buttons lead to the system settings, a real retry,
 * or dismissal. Mounted once by `KeelApp`; screens never open it themselves.
 */
export function NetworkUnreachableDialog({
  t,
  onRetry,
  onLater,
}: {
  t: Strings;
  onRetry: () => void;
  onLater: () => void;
}) {
  const platform = usePlatform();
  const dialogRef = useRef<HTMLDivElement | null>(null);
  useDialogFocus(true, dialogRef, onLater);
  const path =
    platform.kind === "android"
      ? t.network.unreachable.androidPath
      : t.network.unreachable.iosPath;

  return (
    <div className="sheet-wrap show" role="dialog" aria-modal="true">
      <div
        className="sheet network-dialog"
        ref={dialogRef}
        aria-labelledby="network-dialog-title"
      >
        <div className="sheet-head">
          <h2 id="network-dialog-title">{t.network.unreachable.title}</h2>
        </div>
        <p className="hint">{t.network.unreachable.body}</p>
        <p className="hint network-dialog-path">{path}</p>
        <div className="divider" />
        <button
          className="primary"
          type="button"
          onClick={() => void platform.openAppSettings("network")}
        >
          {t.network.openSettings}
        </button>
        <button className="ghost" type="button" onClick={onRetry}>
          {t.network.retry}
        </button>
        <button className="ghost" type="button" onClick={onLater}>
          {t.network.later}
        </button>
      </div>
    </div>
  );
}
