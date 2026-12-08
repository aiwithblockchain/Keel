import { useState } from "react";

import type { VaultLockReason } from "@keel/contracts";

import type { Strings } from "./i18n.ts";
import type { VaultCoreClient } from "./types.ts";

/**
 * TEMP: placeholder home for the onboarding/unlock wave. Delete this whole
 * screen when Chats (CH-00) lands; it holds no navigation and no persisted
 * state.
 */
export function HomeScreen({
  core,
  t,
  onOpenSettings,
  onLocked,
}: {
  core: VaultCoreClient;
  t: Strings;
  onOpenSettings: () => void;
  onLocked: (reason: VaultLockReason, failed: boolean) => void;
}) {
  const [busy, setBusy] = useState(false);

  function lockNow() {
    if (busy) {
      return;
    }
    setBusy(true);
    const attempt = () => core.vaultLock("manual");
    attempt()
      // One retry, then a dedicated failure screen. Never fall back to the
      // password page: the vault may still be unlocked in memory.
      .catch(() => attempt())
      .then(() => onLocked("manual", false))
      .catch(() => onLocked("manual", true))
      .finally(() => setBusy(false));
  }

  return (
    <div className="page">
      <div className="content home-placeholder">
        <h1 className="ob-title">{t.home.unlocked}</h1>
        <button
          className={`secondary${busy ? " disabled" : ""}`}
          type="button"
          disabled={busy}
          onClick={lockNow}
        >
          {t.home.lockNow}
        </button>
        <button className="ghost" type="button" onClick={onOpenSettings}>
          {t.home.settings}
        </button>
      </div>
    </div>
  );
}
