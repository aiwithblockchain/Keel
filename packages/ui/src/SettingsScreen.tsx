import { useEffect, useState } from "react";

import type { CommandError, VaultStatus } from "@keel/contracts";

import type { Strings } from "./i18n.ts";
import type { VaultCoreClient } from "./types.ts";
import {
  validateDuressEnable,
  validatePasswordChange,
  vaultCommandError,
  vaultFormProblemMessage,
} from "./vaultForms.ts";

type SettingsPage = "root" | "security" | "password" | "duress";

/**
 * Minimal Settings surface for B1. The full account/notification/membership
 * information architecture is a later work item; this file only adds the
 * Settings root and the Security & Privacy page that hosts biometrics,
 * password change and the duress password.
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
  const [page, setPage] = useState<SettingsPage>("root");
  const [current, setCurrent] = useState<VaultStatus | null>(status);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [askingPassword, setAskingPassword] = useState(false);
  const [password, setPassword] = useState("");
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [duressPassword, setDuressPassword] = useState("");
  const [duressConfirm, setDuressConfirm] = useState("");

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

  const changeAvailable = typeof core.vaultChangePassword === "function";
  const duressAvailable =
    typeof core.vaultEnableDuress === "function" &&
    typeof core.vaultDisableDuress === "function";
  // The kernel reports duressEnabled as false while locked, so the row is only
  // trustworthy — and only actionable — on an unlocked vault.
  const showDuress = duressAvailable && current?.state === "unlocked";
  const duressEnabled = current?.duressEnabled === true;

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

  function resetForm() {
    setCurrentPassword("");
    setNewPassword("");
    setConfirmPassword("");
    setDuressPassword("");
    setDuressConfirm("");
    setError("");
  }

  function openPassword() {
    resetForm();
    setNotice("");
    setPage("password");
  }

  function openDuress() {
    resetForm();
    setNotice("");
    setPage("duress");
  }

  function backToSecurity() {
    resetForm();
    setPage("security");
  }

  async function submitBiometrics() {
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

  async function submitPasswordChange() {
    if (busy || !core.vaultChangePassword) {
      return;
    }
    const problem = validatePasswordChange({
      currentPassword,
      newPassword,
      confirmPassword,
    });
    if (problem) {
      setError(vaultFormProblemMessage(problem, t));
      return;
    }
    setBusy(true);
    setError("");
    try {
      const next = await core.vaultChangePassword({
        oldPassword: currentPassword,
        newPassword,
      });
      setCurrent(next);
      onStatus(next);
      resetForm();
      setPage("security");
      setNotice(t.settings.saved);
    } catch (failure) {
      setError(vaultCommandError(failure as CommandError, t));
    } finally {
      setBusy(false);
    }
  }

  async function submitDuressEnable() {
    if (busy || !core.vaultEnableDuress) {
      return;
    }
    const problem = validateDuressEnable({
      password: currentPassword,
      duressPassword,
      confirmPassword: duressConfirm,
    });
    if (problem) {
      setError(vaultFormProblemMessage(problem, t));
      return;
    }
    setBusy(true);
    setError("");
    try {
      const next = await core.vaultEnableDuress({
        password: currentPassword,
        duressPassword,
      });
      setCurrent(next);
      onStatus(next);
      resetForm();
      setPage("security");
      setNotice(t.settings.saved);
    } catch (failure) {
      setError(vaultCommandError(failure as CommandError, t));
    } finally {
      setBusy(false);
    }
  }

  async function submitDuressDisable() {
    if (busy || !core.vaultDisableDuress || !currentPassword) {
      return;
    }
    setBusy(true);
    setError("");
    try {
      const next = await core.vaultDisableDuress({ password: currentPassword });
      setCurrent(next);
      onStatus(next);
      resetForm();
      setPage("security");
      setNotice(t.settings.saved);
    } catch (failure) {
      setError(vaultCommandError(failure as CommandError, t));
    } finally {
      setBusy(false);
    }
  }

  function title(): string {
    switch (page) {
      case "root":
        return t.settings.title;
      case "security":
        return t.settings.security;
      case "password":
        return t.settings.changePassword;
      case "duress":
        return t.settings.duressPassword;
    }
  }

  return (
    <div className="page">
      <div className="content settings">
        <div className="settings-head">
          {page !== "root" ? (
            <button
              className="icon-btn"
              type="button"
              aria-label={t.back}
              onClick={() => {
                if (page === "security") {
                  setPage("root");
                  setAskingPassword(false);
                  setPassword("");
                  setError("");
                } else {
                  backToSecurity();
                }
              }}
            >
              ←
            </button>
          ) : null}
          <h1>{title()}</h1>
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
        ) : null}

        {page === "security" ? (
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
                        void submitBiometrics();
                      }
                    }}
                  />
                </div>
                <div className="settings-actions">
                  <button
                    className={`primary${busy ? " disabled" : ""}`}
                    type="button"
                    disabled={busy || !password}
                    onClick={() => void submitBiometrics()}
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
            {changeAvailable ? (
              <button
                className="settings-row"
                type="button"
                onClick={openPassword}
              >
                <span>{t.settings.changePassword}</span>
                <span className="settings-value">›</span>
              </button>
            ) : null}
            {showDuress ? (
              <button className="settings-row" type="button" onClick={openDuress}>
                <span>{t.settings.duressPassword}</span>
                <span className="settings-value">
                  {duressEnabled ? t.settings.duressOn : t.settings.duressOff}
                </span>
              </button>
            ) : null}
            {error ? <p className="lock-error">{error}</p> : null}
            {notice ? <p className="hint">{notice}</p> : null}
            <p className="hint">{t.settings.biometricsHint}</p>
          </>
        ) : null}

        {page === "password" ? (
          <div className="settings-password">
            <div className="field">
              <label htmlFor="keel-current-password">
                {t.settings.currentPasswordLabel}
              </label>
              <input
                id="keel-current-password"
                type="password"
                value={currentPassword}
                placeholder={t.settings.passwordPlaceholder}
                autoComplete="current-password"
                onChange={(event) => setCurrentPassword(event.target.value)}
              />
            </div>
            <div className="field">
              <label htmlFor="keel-new-password">
                {t.settings.newPasswordLabel}
              </label>
              <input
                id="keel-new-password"
                type="password"
                value={newPassword}
                placeholder={t.settings.passwordPlaceholder}
                autoComplete="new-password"
                onChange={(event) => setNewPassword(event.target.value)}
              />
            </div>
            <div className="field">
              <label htmlFor="keel-confirm-password">
                {t.settings.confirmPasswordLabel}
              </label>
              <input
                id="keel-confirm-password"
                type="password"
                value={confirmPassword}
                placeholder={t.settings.passwordPlaceholder}
                autoComplete="new-password"
                onChange={(event) => setConfirmPassword(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    void submitPasswordChange();
                  }
                }}
              />
            </div>
            <div className="settings-actions">
              <button
                className={`primary${busy ? " disabled" : ""}`}
                type="button"
                disabled={
                  busy ||
                  !currentPassword ||
                  !newPassword ||
                  !confirmPassword
                }
                onClick={() => void submitPasswordChange()}
              >
                {t.settings.save}
              </button>
            </div>
            {error ? <p className="lock-error">{error}</p> : null}
          </div>
        ) : null}

        {page === "duress" ? (
          <div className="settings-password">
            {duressEnabled ? (
              <>
                <p className="hint">{t.settings.duressDisableNote}</p>
                <div className="field">
                  <label htmlFor="keel-duress-current-password">
                    {t.settings.currentPasswordLabel}
                  </label>
                  <input
                    id="keel-duress-current-password"
                    type="password"
                    value={currentPassword}
                    placeholder={t.settings.passwordPlaceholder}
                    autoComplete="current-password"
                    onChange={(event) => setCurrentPassword(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") {
                        void submitDuressDisable();
                      }
                    }}
                  />
                </div>
                <div className="settings-actions">
                  <button
                    className={`primary${busy ? " disabled" : ""}`}
                    type="button"
                    disabled={busy || !currentPassword}
                    onClick={() => void submitDuressDisable()}
                  >
                    {t.settings.save}
                  </button>
                </div>
              </>
            ) : (
              <>
                <p className="hint">{t.settings.duressEnableNote}</p>
                <div className="field">
                  <label htmlFor="keel-duress-current-password">
                    {t.settings.currentPasswordLabel}
                  </label>
                  <input
                    id="keel-duress-current-password"
                    type="password"
                    value={currentPassword}
                    placeholder={t.settings.passwordPlaceholder}
                    autoComplete="current-password"
                    onChange={(event) => setCurrentPassword(event.target.value)}
                  />
                </div>
                <div className="field">
                  <label htmlFor="keel-duress-password">
                    {t.settings.duressLabel}
                  </label>
                  <input
                    id="keel-duress-password"
                    type="password"
                    value={duressPassword}
                    placeholder={t.settings.passwordPlaceholder}
                    autoComplete="new-password"
                    onChange={(event) => setDuressPassword(event.target.value)}
                  />
                </div>
                <div className="field">
                  <label htmlFor="keel-duress-confirm">
                    {t.settings.duressConfirmLabel}
                  </label>
                  <input
                    id="keel-duress-confirm"
                    type="password"
                    value={duressConfirm}
                    placeholder={t.settings.passwordPlaceholder}
                    autoComplete="new-password"
                    onChange={(event) => setDuressConfirm(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") {
                        void submitDuressEnable();
                      }
                    }}
                  />
                </div>
                <div className="settings-actions">
                  <button
                    className={`primary${busy ? " disabled" : ""}`}
                    type="button"
                    disabled={
                      busy ||
                      !currentPassword ||
                      !duressPassword ||
                      !duressConfirm
                    }
                    onClick={() => void submitDuressEnable()}
                  >
                    {t.settings.save}
                  </button>
                </div>
              </>
            )}
            {error ? <p className="lock-error">{error}</p> : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}
