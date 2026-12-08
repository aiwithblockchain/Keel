import { useEffect, useState } from "react";

import type { CommandError, VaultStatus } from "@keel/contracts";

import type { Strings } from "./i18n.ts";
import type { VaultCoreClient } from "./types.ts";

/**
 * Minimal Settings surface for B1. The full account/notification/membership
 * information architecture is a later work item; this file only adds the
 * Settings root and the Security & Privacy page that hosts biometrics.
 */
export function SettingsScreen({
  core,
  t,
  status,
  onStatus,
  onBack,
}: {
  core: VaultCoreClient;
  t: Strings;
  status: VaultStatus | null;
  onStatus: (status: VaultStatus) => void;
  onBack: () => void;
}) {
  const [page, setPage] = useState<"root" | "security">("root");
  const [current, setCurrent] = useState<VaultStatus | null>(status);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [askingPassword, setAskingPassword] = useState(false);
  const [password, setPassword] = useState("");

  useEffect(() => {
    setCurrent(status);
  }, [status]);

  useEffect(() => {
    let active = true;
    core
      .vaultStatus()
      .then((next) => {
        if (active) {
          setCurrent(next);
          onStatus(next);
        }
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [core, onStatus]);

  const commandsAvailable =
    typeof core.vaultEnableBiometric === "function" &&
    typeof core.vaultDisableBiometric === "function";
  const available =
    commandsAvailable &&
    current?.biometric === "available" &&
    current.strongBiometric;
  const enabled = current?.biometricEnabled === true;
  const blockedByDuress = current?.duressEnabled === true;
  const canToggle = available && !blockedByDuress && !busy;

  function label(): string {
    if (!commandsAvailable || !available) {
      return t.settings.biometricsUnavailable;
    }
    return enabled ? t.settings.biometricsEnabled : t.settings.biometricsDisabled;
  }

  function describe(failure: CommandError): string {
    switch (failure?.code) {
      case "AUTH_FAILED":
        return t.settings.wrongPassword;
      case "BIOMETRIC_LOCKOUT":
        return t.lock.biometricLockout(
          Math.ceil((failure.retryAfterMs ?? 30_000) / 1000),
        );
      default:
        return t.settings.actionFailed;
    }
  }

  async function submit() {
    if (busy || !password) {
      return;
    }
    const command = enabled
      ? core.vaultDisableBiometric
      : core.vaultEnableBiometric;
    if (!command) {
      setError(t.settings.actionFailed);
      return;
    }
    setBusy(true);
    setError("");
    try {
      const next = await command.call(core, { password });
      setCurrent(next);
      onStatus(next);
      setAskingPassword(false);
    } catch (failure) {
      setError(describe(failure as CommandError));
    } finally {
      setPassword("");
      setBusy(false);
    }
  }

  return (
    <div className="page">
      <div className="content settings">
        <div className="settings-head">
          {page === "security" ? (
            <button
              className="icon-btn"
              type="button"
              aria-label={t.back}
              onClick={() => {
                setPage("root");
                setAskingPassword(false);
                setPassword("");
                setError("");
              }}
            >
              ←
            </button>
          ) : null}
          <h1>{page === "root" ? t.settings.title : t.settings.security}</h1>
        </div>

        {page === "root" ? (
          <>
            <button
              className="settings-row"
              type="button"
              onClick={() => setPage("security")}
            >
              <span>{t.settings.security}</span>
              <span className="settings-value">›</span>
            </button>
            <button className="ghost settings-back" type="button" onClick={onBack}>
              {t.back}
            </button>
          </>
        ) : (
          <>
            <p className="hint">{t.settings.securityLede}</p>
            <div className="settings-row">
              <span>{t.settings.biometrics}</span>
              <span className="settings-value">{label()}</span>
            </div>
            {canToggle ? (
              <button
                className={`secondary${busy ? " disabled" : ""}`}
                type="button"
                disabled={busy}
                onClick={() => {
                  setError("");
                  setAskingPassword(true);
                }}
              >
                {enabled ? t.settings.disable : t.settings.enable}
              </button>
            ) : null}
            {askingPassword ? (
              <div className="settings-password">
                <p className="hint">{t.settings.passwordPrompt}</p>
                <div className="field">
                  <label htmlFor="keel-bio-password">
                    {t.settings.passwordLabel}
                  </label>
                  <input
                    id="keel-bio-password"
                    type="password"
                    value={password}
                    placeholder={t.settings.passwordPlaceholder}
                    autoComplete="current-password"
                    onChange={(event) => setPassword(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") {
                        void submit();
                      }
                    }}
                  />
                </div>
                <div className="settings-actions">
                  <button
                    className={`primary${busy ? " disabled" : ""}`}
                    type="button"
                    disabled={busy || !password}
                    onClick={() => void submit()}
                  >
                    {t.settings.save}
                  </button>
                  <button
                    className="ghost"
                    type="button"
                    disabled={busy}
                    onClick={() => {
                      setAskingPassword(false);
                      setPassword("");
                      setError("");
                    }}
                  >
                    {t.settings.cancel}
                  </button>
                </div>
              </div>
            ) : null}
            {error ? <p className="lock-error">{error}</p> : null}
            <p className="hint">{t.settings.biometricsHint}</p>
          </>
        )}
      </div>
    </div>
  );
}
