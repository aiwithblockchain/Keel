import { useState } from "react";

import type { Strings } from "../i18n.ts";
import { resetDemoData } from "./demoStore.ts";

/**
 * About › Demo mode. Restart goes through the ordinary local-erase flow owned
 * by SettingsScreen (the terms record survives an erase); Reset only clears
 * the `keel-demo:` store and reseeds it.
 */
export function DemoModePage({
  t,
  onRestart,
}: {
  t: Strings;
  onRestart: () => void;
}) {
  const [notice, setNotice] = useState("");

  return (
    <div className="demo-page">
      <p className="demo-page-text">{t.demo.explain}</p>
      <button className="secondary" type="button" onClick={onRestart}>
        {t.demo.restart}
      </button>
      <p className="hint">{t.demo.restartHint}</p>
      <button
        className="secondary"
        type="button"
        onClick={() => {
          resetDemoData();
          setNotice(t.demo.resetDone);
        }}
      >
        {t.demo.reset}
      </button>
      {notice ? (
        <p className="hint" role="status">
          {notice}
        </p>
      ) : null}
    </div>
  );
}
