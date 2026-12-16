import { useEffect, useState } from "react";

import type { Strings } from "./i18n.ts";
import { usePlatform } from "./PlatformProvider.tsx";
import { scanLayout } from "./scan.ts";

/**
 * E3 scan overlay: a page-level layer over the New chat tab. The native camera
 * preview sits under this WebView, so the layer never paints a background —
 * only the dimmed rim, frame, hint and controls. Structure only for now: the
 * permission states, torch capability and result handling land in the next
 * steps, so the torch button renders disabled-inert until then.
 */
export function ScanOverlay({
  t,
  onClose,
  onManual,
}: {
  t: Strings;
  onClose: () => void;
  onManual: () => void;
}) {
  const platform = usePlatform();
  const [viewport, setViewport] = useState(() => ({
    width: window.innerWidth,
    height: window.innerHeight,
  }));

  useEffect(() => {
    const measure = () => {
      setViewport({ width: window.innerWidth, height: window.innerHeight });
    };
    window.addEventListener("resize", measure);
    const unsubscribe = platform.subscribeSafeAreaInsets(measure);
    return () => {
      window.removeEventListener("resize", measure);
      unsubscribe();
    };
  }, [platform]);

  const layout = scanLayout(viewport, platform.getSafeAreaInsets());

  return (
    <div
      className="scan-screen"
      role="dialog"
      aria-modal="true"
      aria-label={t.scan.title}
    >
      <header className="scan-top">
        <button
          className="icon-btn scan-close"
          type="button"
          aria-label={t.close}
          onClick={onClose}
        >
          ✕
        </button>
        <h1>{t.scan.title}</h1>
      </header>

      <div className="scan-stage">
        <div
          className="scan-frame"
          aria-hidden="true"
          style={{ width: layout.frame, height: layout.frame }}
        >
          <span className="scan-corner scan-corner-tl" />
          <span className="scan-corner scan-corner-tr" />
          <span className="scan-corner scan-corner-bl" />
          <span className="scan-corner scan-corner-br" />
        </div>

        {layout.showHint ? <p className="scan-hint">{t.scan.hint}</p> : null}

        {/* Torch stays visible but disabled until the next step wires
            capability and state; a dead tap reads better than a vanishing
            button. `aria-pressed` returns with the toggle in that step: on a
            disabled button it would announce a switch that cannot move. */}
        <button
          className="scan-torch"
          type="button"
          aria-label={t.scan.torchOn}
          disabled
        >
          <svg
            aria-hidden="true"
            width="24"
            height="24"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="M9 3h6v3l-1.5 2v2h-3V8L9 6V3z" />
            <rect x="9.5" y="12" width="5" height="9" rx="1" />
          </svg>
        </button>
      </div>

      <button className="scan-manual" type="button" onClick={onManual}>
        {t.scan.manual}
      </button>
    </div>
  );
}
