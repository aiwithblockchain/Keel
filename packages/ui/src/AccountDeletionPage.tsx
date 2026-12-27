import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";

import type {
  AccountDeleteStatusResponse,
  CommandError,
  PlatformAdapter,
} from "@keel/contracts";

import {
  ACCOUNT_DELETE_MAX_TRANSIENT_RETRIES,
  accountDeleteGateFromFailure,
  accountDeleteRetryDelay,
  accountDeleteStatusErrorText,
  accountDeleteStatusOutcome,
  classifyAccountDeleteStatusFailure,
  deletionErrorText,
  isValidAccountDeleteStatus,
  nextAccountDeletePollDelay,
  readOnline,
  type AccountDeleteGate,
  type AccountDeleteStatusFailureClass,
  type AccountDeletionFailureReason,
} from "./accountDeletion.ts";
import { useDialogFocus } from "./dialogFocus.ts";
import type { Strings } from "./i18n.ts";
import { PasswordInput } from "./PasswordInput.tsx";
import { openMembershipManagement } from "./membershipPurchase.ts";
import { usePlatform } from "./PlatformProvider.tsx";
import { useSystemBarsSurface } from "./SystemBarsProvider.tsx";
import type { VaultCoreClient } from "./types.ts";
import { clearVoicePlayed } from "./voicePlayed.ts";

type Phase = "form" | "progress" | "error" | "done";
type FormStep = "scope" | "password" | "review";
type PromptError = "" | "openFailed" | "unavailable" | "offline";

type DeleteError = {
  reason: AccountDeletionFailureReason;
  retryMode: "status" | "submit";
};

function errorCode(failure: unknown): string | undefined {
  return (failure as CommandError | null | undefined)?.code;
}

function useAppForeground(
  platform: PlatformAdapter,
  onForeground: () => void,
) {
  const callbackRef = useRef(onForeground);
  callbackRef.current = onForeground;
  useEffect(() => {
    let active = platform.getAppState() === "active";
    return platform.subscribeAppState((state) => {
      const next = state === "active";
      if (next && !active) {
        callbackRef.current();
      }
      active = next;
    });
  }, [platform]);
}

/**
 * Status polling: immediate read, then 1s → 2s → 4s → 8s (capped). Transient
 * network/429 failures retry up to three times with the same backoff before
 * the page falls back to a manual retry; they never erase or skip confirmation.
 */
function useAccountDeleteStatusPoll({
  core,
  active,
  onStatus,
  onFailure,
}: {
  core: VaultCoreClient;
  active: boolean;
  onStatus: (status: AccountDeleteStatusResponse) => void;
  onFailure: (classification: AccountDeleteStatusFailureClass) => void;
}): () => void {
  const handlersRef = useRef({ onStatus, onFailure });
  handlersRef.current = { onStatus, onFailure };
  const [refreshToken, setRefreshToken] = useState(0);
  const refresh = useCallback(() => {
    setRefreshToken((value) => value + 1);
  }, []);

  useEffect(() => {
    if (!active) {
      return;
    }
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let completedPolls = 0;
    let transientFailures = 0;

    const schedule = (delay: number) => {
      if (cancelled) {
        return;
      }
      timer = setTimeout(() => {
        timer = null;
        void poll();
      }, delay);
    };

    const poll = async () => {
      if (cancelled) {
        return;
      }
      try {
        const status = await core.accountDeleteStatus();
        if (cancelled) {
          return;
        }
        if (!isValidAccountDeleteStatus(status)) {
          handlersRef.current.onFailure({
            kind: "fatal",
            reason: "internal",
          });
          return;
        }
        transientFailures = 0;
        handlersRef.current.onStatus(status);
        if (status.phase === "pending" || status.phase === "running") {
          completedPolls += 1;
          schedule(nextAccountDeletePollDelay(completedPolls));
        }
      } catch (failure) {
        if (cancelled) {
          return;
        }
        const classification = classifyAccountDeleteStatusFailure(failure);
        if (
          classification.kind === "transient" &&
          transientFailures < ACCOUNT_DELETE_MAX_TRANSIENT_RETRIES
        ) {
          transientFailures += 1;
          schedule(accountDeleteRetryDelay(failure, transientFailures));
          return;
        }
        handlersRef.current.onFailure(classification);
      }
    };

    void poll();
    return () => {
      cancelled = true;
      if (timer !== null) {
        clearTimeout(timer);
      }
    };
  }, [active, core, refreshToken]);

  return refresh;
}

/** Fixed subscription reminder for progress and error states (no 7-day copy). */
function DeletionSubscriptionReminder({ t }: { t: Strings }) {
  return (
    <div className="account-sub-card account-sub-reminder">
      <div className="account-sub-head">
        <span className="account-sub-icon" aria-hidden="true">
          !
        </span>
        <h3>{t.account.subWarningTitle}</h3>
      </div>
      <p>{t.account.progressSubscriptionNote}</p>
    </div>
  );
}

function DeletionProgressView({
  t,
  localOnly = false,
}: {
  t: Strings;
  localOnly?: boolean;
}) {
  return (
    <div
      className="account-progress account-progress-screen"
      role="status"
      aria-live="polite"
      aria-atomic="true"
    >
      <div className="progress-content">
        <div className="progress-head">
          <span className="account-spinner" aria-hidden="true" />
          <h2>
            {localOnly
              ? t.account.progressLocalOnlyTitle
              : t.account.progressServerTitle}
          </h2>
        </div>
        <p className="hint">
          {localOnly
            ? t.account.progressLocalOnlyBody
            : t.account.progressServerBody}
        </p>
        {!localOnly ? (
          <div className="account-steps">
            <div className="account-step active">
              <span aria-hidden="true">●</span>
              {t.account.progressServerTitle}
            </div>
            <div className="account-step">
              <span aria-hidden="true" />
              {t.account.progressLocalTitle}
            </div>
          </div>
        ) : null}
        <p className="hint">{t.account.progressNote}</p>
        <DeletionSubscriptionReminder t={t} />
      </div>
    </div>
  );
}

function DeletionErrorView({
  t,
  reason,
  retrying,
  onRetry,
  retryLabel,
  retryDisabled = false,
  children,
}: {
  t: Strings;
  reason: AccountDeletionFailureReason;
  retrying: boolean;
  onRetry: () => void;
  retryLabel?: string;
  retryDisabled?: boolean;
  children?: ReactNode;
}) {
  const titleRef = useRef<HTMLHeadingElement | null>(null);
  useEffect(() => {
    titleRef.current?.focus();
  }, [reason]);
  return (
    <div className="account-progress account-error-state">
      <div className="error-card" role="alert">
        <div className="error-head">
          <span className="error-badge" aria-hidden="true">
            !
          </span>
          <h2 ref={titleRef} tabIndex={-1}>
            {t.account.deleteErrorTitle}
          </h2>
        </div>
        <p>{accountDeleteStatusErrorText(t, reason)}</p>
        {children}
        <div className="settings-actions">
          <button
            className="primary"
            type="button"
            disabled={retrying || retryDisabled}
            onClick={onRetry}
          >
            {retrying
              ? t.account.deleteErrorRetrying
              : retryLabel ?? t.account.deleteErrorRetry}
          </button>
        </div>
      </div>
      <DeletionSubscriptionReminder t={t} />
    </div>
  );
}

function WizardIcon({ tone }: { tone: "info" | "alert" }) {
  return (
    <svg
      className="account-wizard-icon"
      viewBox="0 0 24 24"
      width="16"
      height="16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {tone === "alert" ? (
        <>
          <path d="M12 3.8L2.8 19.2h18.4L12 3.8z" />
          <path d="M12 9.5v4.2" />
          <path d="M12 16.8h.01" />
        </>
      ) : (
        <>
          <circle cx="12" cy="12" r="9" />
          <path d="M12 10.5v5" />
          <path d="M12 7.6h.01" />
        </>
      )}
    </svg>
  );
}

/**
 * Account deletion (two-phase, design §3.1–§3.4). Server deletion persists an
 * Intent/Accepted marker and never erases local data until the status endpoint
 * confirms done; the shell runs the local erase and returns done only after it
 * succeeds. Failures stay on a retryable error screen (with the subscription
 * reminder) and never fall back to local-only deletion.
 */
export function AccountDeletionPage({
  core,
  t,
  backRef,
  onBack,
  onDone,
}: {
  core: VaultCoreClient;
  t: Strings;
  /** Lets the account page close dialogs and block back while deleting. */
  backRef: { current: (() => boolean) | null };
  /** Returns to the account page. */
  onBack: () => void;
  /** The vault was erased; the app resets to onboarding. */
  onDone: () => void;
}) {
  const platform = usePlatform();
  const [phase, setPhase] = useState<Phase>("form");
  const [formStep, setFormStep] = useState<FormStep>("scope");
  const [password, setPassword] = useState("");
  const [understood, setUnderstood] = useState(false);
  const [wantServer, setWantServer] = useState(false);
  const [online, setOnline] = useState(() =>
    readOnline(typeof navigator === "undefined" ? null : navigator),
  );
  const [confirming, setConfirming] = useState(false);
  const [cancelPromptOpen, setCancelPromptOpen] = useState(false);
  const [cancelPromptOpening, setCancelPromptOpening] = useState(false);
  const [cancelPromptError, setCancelPromptError] =
    useState<PromptError>("");
  const [formError, setFormError] = useState("");
  const [submittedServer, setSubmittedServer] = useState(false);
  const [pollReady, setPollReady] = useState(false);
  const [deleteError, setDeleteError] = useState<DeleteError | null>(null);
  const [retrying, setRetrying] = useState(false);

  const promptDialogRef = useRef<HTMLDivElement | null>(null);
  const deleteButtonRef = useRef<HTMLButtonElement | null>(null);
  const titleRef = useRef<HTMLHeadingElement | null>(null);
  const previousStepRef = useRef<number | null>(null);
  const wizardStep = confirming
    ? 4
    : formStep === "scope"
      ? 1
      : formStep === "password"
        ? 2
        : 3;
  // A Confirmed-marker retry through account_delete erases local data and
  // clears both markers while returning an alreadyAccepted receipt; the next
  // status read is legitimately `none` and completes the flow.
  const receiptAlreadyAcceptedRef = useRef(false);

  const promptErrorText = !online
    ? t.account.cancelSubPromptOffline
    : !platform.purchases
      ? t.account.cancelSubPromptUnavailable
      : cancelPromptError === "openFailed"
        ? t.account.cancelSubPromptOpenFailed
        : cancelPromptError === "offline"
          ? t.account.cancelSubPromptOffline
          : cancelPromptError === "unavailable"
            ? t.account.cancelSubPromptUnavailable
            : "";

  function closeConfirm() {
    setConfirming(false);
  }

  function closeCancelPrompt() {
    setCancelPromptOpen(false);
    setCancelPromptOpening(false);
    setCancelPromptError("");
    deleteButtonRef.current?.focus();
  }

  useDialogFocus(cancelPromptOpen, promptDialogRef, () => closeCancelPrompt());

  useEffect(() => {
    if (phase !== "form") {
      return;
    }
    if (previousStepRef.current === wizardStep) {
      return;
    }
    previousStepRef.current = wizardStep;
    let scroller: HTMLElement | null = titleRef.current?.parentElement ?? null;
    while (scroller) {
      const overflowY = getComputedStyle(scroller).overflowY;
      if (overflowY === "auto" || overflowY === "scroll") {
        break;
      }
      scroller = scroller.parentElement;
    }
    if (scroller) {
      scroller.scrollTo({ top: 0 });
    } else {
      titleRef.current?.scrollIntoView({ block: "start" });
    }
    titleRef.current?.focus({ preventScroll: true });
  }, [phase, wizardStep]);

  useEffect(() => {
    function update() {
      setOnline(readOnline(navigator));
    }
    window.addEventListener("online", update);
    window.addEventListener("offline", update);
    return () => {
      window.removeEventListener("online", update);
      window.removeEventListener("offline", update);
    };
  }, []);

  // The system back key closes a dialog first; a deletion in flight or its
  // error screen cannot be left. The wizard steps back one page at a time and
  // page 1 falls through to the account page.
  useEffect(() => {
    backRef.current = () => {
      if (cancelPromptOpen) {
        closeCancelPrompt();
        return true;
      }
      if (confirming) {
        closeConfirm();
        return true;
      }
      if (phase === "progress" || phase === "error" || phase === "done") {
        return true;
      }
      if (formStep === "review") {
        setFormStep("password");
        return true;
      }
      if (formStep === "password") {
        setFormStep("scope");
        return true;
      }
      return false;
    };
    return () => {
      backRef.current = null;
    };
  }, [backRef, confirming, cancelPromptOpen, formStep, phase]);

  function handleScopeChange(server: boolean) {
    if (server === wantServer) {
      return;
    }
    setWantServer(server);
    setUnderstood(false);
  }

  function handleScopeNext() {
    if (!online && wantServer) {
      return;
    }
    setFormStep("password");
  }

  function handlePasswordNext() {
    if (!password.trim() || phase !== "form" || formStep !== "password") {
      return;
    }
    setFormStep("review");
  }

  async function openCancelPromptManagement() {
    if (cancelPromptOpening) {
      return;
    }
    if (!online) {
      setCancelPromptError("offline");
      return;
    }
    if (!platform.purchases) {
      setCancelPromptError("unavailable");
      return;
    }
    setCancelPromptError("");
    setCancelPromptOpening(true);
    try {
      await openMembershipManagement({ purchases: platform.purchases });
      setCancelPromptOpening(false);
      closeCancelPrompt();
    } catch {
      setCancelPromptOpening(false);
      setCancelPromptError("openFailed");
    }
  }

  function openConfirm() {
    if (!password.trim() || !understood || phase !== "form") {
      return;
    }
    setSubmittedServer(wantServer);
    setConfirming(true);
  }

  function handleReviewNext() {
    if (!password.trim() || !understood || phase !== "form") {
      return;
    }
    if (wantServer) {
      setCancelPromptError("");
      setCancelPromptOpen(true);
      return;
    }
    openConfirm();
  }

  function continueAfterCancelPrompt() {
    setCancelPromptOpen(false);
    setCancelPromptOpening(false);
    setCancelPromptError("");
    openConfirm();
  }

  function handleStatus(status: AccountDeleteStatusResponse) {
    if (status.phase === "done") {
      clearVoicePlayed();
      setPhase("done");
      onDone();
      return;
    }
    const outcome = accountDeleteStatusOutcome(
      status,
      receiptAlreadyAcceptedRef.current,
    );
    if (outcome.kind === "active") {
      receiptAlreadyAcceptedRef.current = false;
      setPollReady(true);
      return;
    }
    setPollReady(false);
    if (
      outcome.kind === "completed" ||
      outcome.kind === "receipt-completed"
    ) {
      clearVoicePlayed();
      setPhase("done");
      onDone();
      return;
    }
    if (outcome.kind === "failed") {
      receiptAlreadyAcceptedRef.current = false;
      setDeleteError({ reason: "generic", retryMode: "submit" });
      setPhase("error");
      return;
    }
    // An accepted deletion never becomes `none` while this page is active
    // without a receipt; fail closed instead of treating it as completion.
    setDeleteError({ reason: "generic", retryMode: "status" });
    setPhase("error");
  }

  function handleStatusFailure(
    classification: AccountDeleteStatusFailureClass,
  ) {
    setPollReady(false);
    setDeleteError({ reason: classification.reason, retryMode: "status" });
    setPhase("error");
  }

  const refreshPoll = useAccountDeleteStatusPoll({
    core,
    active: phase === "progress" && submittedServer && pollReady,
    onStatus: handleStatus,
    onFailure: handleStatusFailure,
  });

  async function submit() {
    if (phase !== "form" || !password.trim() || retrying) {
      return;
    }
    const server = submittedServer;
    setConfirming(false);
    setFormError("");
    setDeleteError(null);
    setRetrying(true);
    receiptAlreadyAcceptedRef.current = false;
    if (!server) {
      setPhase("progress");
      try {
        await core.accountDelete({ password, deleteServer: false });
        clearVoicePlayed();
        setRetrying(false);
        setPhase("done");
        onDone();
      } catch (failure) {
        // Close-fail: local-only deletion did not start, back to the form.
        setRetrying(false);
        setPhase("form");
        setFormStep("password");
        setPassword("");
        setFormError(deletionErrorText(failure as CommandError, t));
      }
      return;
    }

    // UI-first: show phase one immediately while the signed request is sent.
    setPhase("progress");
    setPollReady(false);
    try {
      const receipt = await core.accountDelete({
        password,
        deleteServer: true,
      });
      receiptAlreadyAcceptedRef.current = receipt.alreadyAccepted === true;
      setRetrying(false);
      setPollReady(true);
    } catch (failure) {
      setRetrying(false);
      const code = errorCode(failure);
      if (code === "NETWORK" || code === "RATE_LIMITED" || code === "INTERNAL") {
        // The server may already have accepted before the response was lost;
        // keep the neutral recovery copy and re-read status before resubmitting.
        setDeleteError({ reason: "generic", retryMode: "submit" });
        setPhase("error");
        return;
      }
      setPhase("form");
      setFormStep("password");
      setPassword("");
      setFormError(deletionErrorText(failure as CommandError, t));
    }
  }

  async function retrySubmit() {
    if (retrying) {
      return;
    }
    setRetrying(true);
    setFormError("");
    receiptAlreadyAcceptedRef.current = false;
    try {
      const receipt = await core.accountDelete({
        password,
        deleteServer: true,
      });
      receiptAlreadyAcceptedRef.current = receipt.alreadyAccepted === true;
      setRetrying(false);
      setDeleteError(null);
      setPhase("progress");
      setPollReady(true);
    } catch (failure) {
      setRetrying(false);
      const code = errorCode(failure);
      if (code === "NETWORK" || code === "RATE_LIMITED" || code === "INTERNAL") {
        // Status is unknown after a failed resubmit; use neutral recovery copy.
        setDeleteError({ reason: "generic", retryMode: "submit" });
        return;
      }
      setDeleteError(null);
      setPhase("form");
      setFormStep("password");
      setPassword("");
      setFormError(deletionErrorText(failure as CommandError, t));
    }
  }

  async function retryFromError() {
    if (!deleteError || retrying) {
      return;
    }
    if (deleteError.retryMode === "status") {
      setDeleteError(null);
      setPhase("progress");
      setPollReady(true);
      return;
    }
    setRetrying(true);
    setFormError("");
    try {
      const status = await core.accountDeleteStatus();
      setRetrying(false);
      if (!isValidAccountDeleteStatus(status)) {
        setDeleteError({ reason: "internal", retryMode: "status" });
        setPhase("error");
        return;
      }
      const outcome = accountDeleteStatusOutcome(status, false);
      if (outcome.kind === "active") {
        setDeleteError(null);
        setPhase("progress");
        setPollReady(true);
        return;
      }
      if (outcome.kind === "completed" || outcome.kind === "receipt-completed") {
        clearVoicePlayed();
        setPhase("done");
        onDone();
        return;
      }
      if (outcome.kind === "failed") {
        await retrySubmit();
        return;
      }
      // A submit recovery with no server status must fail closed, never
      // resubmit or treat `none` as completion.
      setDeleteError({ reason: "generic", retryMode: "status" });
      setPhase("error");
    } catch (failure) {
      setRetrying(false);
      const classification = classifyAccountDeleteStatusFailure(failure);
      setDeleteError({ reason: classification.reason, retryMode: "status" });
      setPhase("error");
    }
  }

  useAppForeground(platform, () => {
    if (phase === "progress" && submittedServer && pollReady) {
      refreshPoll();
      return;
    }
    if (phase !== "error" || retrying) {
      return;
    }
    void core
      .accountDeleteStatus()
      .then((status) => {
        if (!isValidAccountDeleteStatus(status)) {
          return;
        }
        const outcome = accountDeleteStatusOutcome(
          status,
          receiptAlreadyAcceptedRef.current,
        );
        if (outcome.kind === "active") {
          receiptAlreadyAcceptedRef.current = false;
          setDeleteError(null);
          setPhase("progress");
          setPollReady(true);
        } else if (
          outcome.kind === "completed" ||
          outcome.kind === "receipt-completed"
        ) {
          clearVoicePlayed();
          setPhase("done");
          onDone();
        } else if (
          outcome.kind === "failed" &&
          deleteError?.retryMode === "submit"
        ) {
          setDeleteError({ reason: "generic", retryMode: "submit" });
        }
      })
      .catch(() => undefined);
  });

  if (phase === "progress") {
    return (
      <DeletionProgressView
        t={t}
        localOnly={!submittedServer}
      />
    );
  }

  if (phase === "error" && deleteError) {
    return (
      <DeletionErrorView
        t={t}
        reason={deleteError.reason}
        retrying={retrying}
        onRetry={() => void retryFromError()}
      />
    );
  }

  if (phase === "done") {
    return <div className="account-progress" role="status" aria-live="polite" />;
  }

  const hasPassword = password.trim().length > 0;
  const passwordRequirementId = formError
    ? "keel-account-delete-password-error"
    : hasPassword
      ? undefined
      : "keel-account-delete-password-hint";
  const reviewRequirementId = understood
    ? undefined
    : "keel-account-delete-review-requirement";
  const scopeNextDisabled = !online && wantServer;
  const reviewNextDisabled = !understood || retrying;
  const wizardTitle =
    wizardStep === 4
      ? submittedServer
        ? t.account.confirmTitle
        : t.account.confirmTitleLocal
      : wizardStep === 1
        ? t.account.stepScope
        : wizardStep === 2
          ? t.account.stepVerify
          : t.account.stepReview;
  const wizardConsequences = wantServer
    ? t.account.consequenceServer
    : t.account.consequences;

  return (
    <>
      <div className="account-wizard">
        <div className="account-wizard-progress">
          <span
            id="keel-account-delete-wizard-progress"
            className="account-wizard-progress-text"
          >
            {t.account.stepProgress(wizardStep, 4)}
          </span>
          <ol className="account-wizard-progress-bars" aria-hidden="true">
            {[1, 2, 3, 4].map((step) => (
              <li
                key={step}
                className={step <= wizardStep ? "on" : undefined}
              />
            ))}
          </ol>
        </div>

        <section
          className="account-wizard-page"
          aria-labelledby="keel-account-delete-wizard-title"
        >
          <h2
            id="keel-account-delete-wizard-title"
            ref={titleRef}
            tabIndex={-1}
            className="account-wizard-title"
            aria-describedby="keel-account-delete-wizard-progress"
          >
            {wizardTitle}
          </h2>

          {wizardStep === 1 ? (
            <>
              {!online ? (
                <p
                  id="keel-account-delete-offline-note"
                  className="account-wizard-note"
                  role="status"
                >
                  <WizardIcon tone="info" />
                  <span>{t.account.offlineNote}</span>
                </p>
              ) : null}
              <fieldset className="account-choice">
                <legend className="sr-only">{t.account.choiceLegend}</legend>
                <label
                  className={`account-radio${!wantServer ? " selected" : ""}`}
                >
                  <input
                    type="radio"
                    name="keel-account-delete-scope"
                    checked={!wantServer}
                    onChange={() => handleScopeChange(false)}
                  />
                  <span className="account-radio-copy">
                    <span className="account-radio-title">
                      {t.account.choiceLocal}
                    </span>
                    <span className="hint">{t.account.choiceLocalNote}</span>
                  </span>
                </label>
                <label
                  className={`account-radio${wantServer ? " selected" : ""}`}
                >
                  <input
                    type="radio"
                    name="keel-account-delete-scope"
                    checked={wantServer}
                    onChange={() => handleScopeChange(true)}
                  />
                  <span className="account-radio-copy">
                    <span className="account-radio-title">
                      {t.account.choiceServer}
                    </span>
                    <span className="hint">{t.account.choiceServerNote}</span>
                  </span>
                </label>
              </fieldset>
              {!online && wantServer ? (
                <p
                  id="keel-account-delete-offline-server-note"
                  className="account-wizard-note"
                  role="status"
                >
                  <WizardIcon tone="info" />
                  <span>{t.account.offlineServerChoiceNote}</span>
                </p>
              ) : null}
              <div className="account-wizard-actions">
                <button
                  className="account-wizard-primary"
                  type="button"
                  disabled={scopeNextDisabled}
                  aria-describedby={
                    scopeNextDisabled
                      ? "keel-account-delete-offline-server-note"
                      : undefined
                  }
                  onClick={handleScopeNext}
                >
                  {t.account.next}
                </button>
                <button
                  className="account-wizard-secondary"
                  type="button"
                  onClick={onBack}
                >
                  {t.account.cancel}
                </button>
              </div>
            </>
          ) : null}

          {wizardStep === 2 ? (
            <>
              <div className="account-wizard-field">
                <div className="account-field-label">
                  <label htmlFor="keel-account-delete-password">
                    {t.account.passwordLabel}
                  </label>
                  <span className="account-required">{t.account.required}</span>
                </div>
                <PasswordInput
                  t={t}
                  id="keel-account-delete-password"
                  autoCorrect="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  value={password}
                  placeholder={t.account.passwordPlaceholder}
                  autoComplete="off"
                  aria-required="true"
                  aria-describedby={passwordRequirementId}
                  onChange={(event) => {
                    setPassword(event.target.value);
                    if (formError) {
                      setFormError("");
                    }
                  }}
                  onKeyDown={(event) => {
                    if (
                      event.key === "Enter" &&
                      password.trim() &&
                      phase === "form" &&
                      formStep === "password"
                    ) {
                      handlePasswordNext();
                    }
                  }}
                />
                {!hasPassword && !formError ? (
                  <p
                    id="keel-account-delete-password-hint"
                    className="account-wizard-requirement"
                    role="status"
                    aria-live="polite"
                    aria-atomic="true"
                  >
                    <WizardIcon tone="info" />
                    <span>{t.account.passwordHint}</span>
                  </p>
                ) : null}
                {formError ? (
                  <p
                    id="keel-account-delete-password-error"
                    className="account-wizard-error"
                    role="alert"
                  >
                    <WizardIcon tone="alert" />
                    <span>
                      {formError} {t.account.retryHint}
                    </span>
                  </p>
                ) : null}
              </div>
              <div className="account-wizard-actions">
                <button
                  className="account-wizard-primary"
                  type="button"
                  disabled={!password.trim() || retrying}
                  aria-describedby={
                    !password.trim() || retrying
                      ? passwordRequirementId
                      : undefined
                  }
                  onClick={handlePasswordNext}
                >
                  {t.account.next}
                </button>
                <button
                  className="account-wizard-secondary"
                  type="button"
                  onClick={() => setFormStep("scope")}
                >
                  {t.account.previous}
                </button>
              </div>
            </>
          ) : null}

          {wizardStep === 3 ? (
            <>
              <div className="account-wizard-scope">
                <span className="account-wizard-scope-label">
                  {t.account.choiceLegend}
                </span>
                <span className="account-wizard-scope-value">
                  {wantServer ? t.account.choiceServer : t.account.choiceLocal}
                </span>
              </div>
              <ul className="account-wizard-consequences">
                {wizardConsequences.map((line) => (
                  <li key={line}>{line}</li>
                ))}
                <li>{t.account.consequenceSubscription}</li>
              </ul>
              <label
                className={`account-understand${understood ? " checked" : ""}`}
              >
                <input
                  type="checkbox"
                  aria-required="true"
                  aria-describedby={reviewRequirementId}
                  checked={understood}
                  onChange={(event) => setUnderstood(event.target.checked)}
                />
                <span>
                  {wantServer
                    ? t.account.understandServer
                    : t.account.understandLocal}
                </span>
              </label>
              {!understood ? (
                <p
                  id="keel-account-delete-review-requirement"
                  className="account-wizard-requirement"
                  role="status"
                  aria-live="polite"
                  aria-atomic="true"
                >
                  <WizardIcon tone="info" />
                  <span>{t.account.needAgree}</span>
                </p>
              ) : null}
              <div className="account-wizard-actions">
                <button
                  ref={deleteButtonRef}
                  className="account-wizard-primary"
                  type="button"
                  disabled={reviewNextDisabled}
                  aria-describedby={
                    reviewNextDisabled ? reviewRequirementId : undefined
                  }
                  onClick={handleReviewNext}
                >
                  {t.account.next}
                </button>
                <button
                  className="account-wizard-secondary"
                  type="button"
                  onClick={() => setFormStep("password")}
                >
                  {t.account.previous}
                </button>
              </div>
            </>
          ) : null}

          {wizardStep === 4 ? (
            <>
              <div className="account-wizard-scope">
                <span className="account-wizard-scope-label">
                  {t.account.choiceLegend}
                </span>
                <span className="account-wizard-scope-value">
                  {submittedServer
                    ? t.account.choiceServer
                    : t.account.choiceLocal}
                </span>
              </div>
              <p className="account-wizard-confirm-body">
                {t.account.confirmBody(submittedServer)}
              </p>
              <div className="account-wizard-actions">
                <button
                  className="account-wizard-danger"
                  type="button"
                  disabled={retrying}
                  onClick={() => void submit()}
                >
                  {submittedServer
                    ? t.account.deleteEverywhere
                    : t.account.deleteLocal}
                </button>
                <button
                  className="account-wizard-secondary"
                  type="button"
                  onClick={closeConfirm}
                >
                  {t.account.previous}
                </button>
              </div>
            </>
          ) : null}
        </section>
      </div>

      {cancelPromptOpen ? (
        <div
          className="sheet-wrap show"
          role="dialog"
          aria-modal="true"
          aria-labelledby="keel-account-delete-cancel-sub-title"
          onClick={(event) => {
            if (event.target === event.currentTarget) {
              closeCancelPrompt();
            }
          }}
        >
          <div
            className="sheet account-sub-prompt"
            ref={promptDialogRef}
            onClick={(event) => event.stopPropagation()}
          >
            <div className="sheet-head">
              <h2 id="keel-account-delete-cancel-sub-title">
                {t.account.cancelSubPromptTitle}
              </h2>
            </div>
            <p>{t.account.cancelSubPromptBody}</p>
            {promptErrorText ? (
              <p className="lock-error" role="alert">
                {promptErrorText}
              </p>
            ) : null}
            <div className="settings-actions">
              <button
                className="primary"
                type="button"
                disabled={
                  cancelPromptOpening || !online || !platform.purchases
                }
                onClick={() => void openCancelPromptManagement()}
              >
                {cancelPromptOpening
                  ? t.account.cancelSubPromptOpening
                  : cancelPromptError === "openFailed"
                    ? t.account.cancelSubPromptRetry
                    : t.account.cancelSubPromptNow}
              </button>
              <button
                className="secondary"
                type="button"
                disabled={cancelPromptOpening}
                onClick={continueAfterCancelPrompt}
              >
                {t.account.cancelSubPromptLater}
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </>
  );
}

type GateView =
  | { kind: "checking" }
  | {
      kind: "active";
      status: AccountDeleteStatusResponse;
    }
  | {
      kind: "error";
      reason: AccountDeletionFailureReason;
      retrySubmit: boolean;
      hadStatus: boolean;
      status?: AccountDeleteStatusResponse;
    };

function gateViewFromInitial(gate: AccountDeleteGate): GateView | null {
  if (gate.kind === "idle") {
    return { kind: "checking" };
  }
  if (gate.kind === "active") {
    return { kind: "active", status: gate.status };
  }
  if (gate.kind === "recovery") {
    const retrySubmit =
      gate.reason === "failed" || gate.reason === "unconfirmed";
    const reason: AccountDeletionFailureReason =
      gate.reason === "offline"
        ? "offline"
        : gate.reason === "timeout"
          ? "timeout"
          : gate.reason === "internal"
            ? "internal"
            : "generic";
    return {
      kind: "error",
      reason,
      retrySubmit,
      hadStatus: gate.hadStatus,
      ...(gate.status ? { status: gate.status } : {}),
    };
  }
  return null;
}

async function accountDeleteWithUnlock(
  core: VaultCoreClient,
  password: string,
) {
  try {
    return await core.accountDelete({ password, deleteServer: true });
  } catch (failure) {
    if (errorCode(failure) !== "VAULT_LOCKED") {
      throw failure;
    }
    // Recovery can start with a locked vault. The user explicitly entered the
    // password here; accountDeleteUnlock accepts only the normal vault
    // password, so duress and wrong passwords fail with AUTH_FAILED without
    // erasing or touching the deletion marker.
    await core.accountDeleteUnlock(password);
    // Without a 4409 gate, unlocking closes/leaves the network gate closed;
    // open it so the retried deletion can take the Online path. Under 4409
    // the shell's no-op (enabled:false) is harmless for the Direct path.
    await core.networkEnable?.();
    return await core.accountDelete({ password, deleteServer: true });
  }
}

/**
 * Root deletion gate: cold-start/foreground/killed recovery and in-flight
 * progress. It renders above onboarding, 4409 session-ended, lock and terms,
 * stays full-screen with no back/close, and consumes only account_delete_status
 * (plus an explicit password resubmit for failed/unconfirmed markers).
 */
export function AccountDeletionGate({
  core,
  t,
  initialGate,
  onCompleted,
  onIdle,
}: {
  core: VaultCoreClient;
  t: Strings;
  initialGate: AccountDeleteGate;
  onCompleted: () => void;
  onIdle: () => void;
}) {
  useSystemBarsSurface("lock");
  const platform = usePlatform();
  const [view, setView] = useState<GateView | null>(() =>
    gateViewFromInitial(initialGate),
  );
  const viewRef = useRef(view);
  viewRef.current = view;
  useEffect(() => {
    const next = gateViewFromInitial(initialGate);
    setView(next);
  }, [initialGate]);
  const [recoveryPassword, setRecoveryPassword] = useState("");
  const [retrying, setRetrying] = useState(false);
  const [submitError, setSubmitError] = useState("");
  const receiptAlreadyAcceptedRef = useRef(false);

  function applyGateStatus(status: AccountDeleteStatusResponse) {
    const outcome = accountDeleteStatusOutcome(
      status,
      receiptAlreadyAcceptedRef.current,
    );
    if (outcome.kind === "active") {
      receiptAlreadyAcceptedRef.current = false;
      setSubmitError("");
      setView({ kind: "active", status: outcome.status });
      return;
    }
    if (
      outcome.kind === "completed" ||
      outcome.kind === "receipt-completed"
    ) {
      clearVoicePlayed();
      onCompleted();
      return;
    }
    if (outcome.kind === "failed") {
      receiptAlreadyAcceptedRef.current = false;
      setView({
        kind: "error",
        reason: "generic",
        retrySubmit: true,
        hadStatus: true,
        status: outcome.status,
      });
      return;
    }
    const current = viewRef.current;
    if (current?.kind === "error" && !current.hadStatus) {
      onIdle();
      return;
    }
    // Never treat a missing marker after a known deletion session as done.
    setView({
      kind: "error",
      reason: "generic",
      retrySubmit: false,
      hadStatus: true,
    });
  }

  function handleGateStatusFailure(
    classification: AccountDeleteStatusFailureClass,
  ) {
    setView({
      kind: "error",
      reason: classification.reason,
      retrySubmit: false,
      hadStatus: true,
    });
  }

  const refreshPoll = useAccountDeleteStatusPoll({
    core,
    active: view?.kind === "active",
    onStatus: applyGateStatus,
    onFailure: handleGateStatusFailure,
  });

  async function retryGateStatus() {
    if (retrying) {
      return;
    }
    setRetrying(true);
    setSubmitError("");
    try {
      const status = await core.accountDeleteStatus();
      setRetrying(false);
      if (!isValidAccountDeleteStatus(status)) {
        setView({
          kind: "error",
          reason: "internal",
          retrySubmit: false,
          hadStatus:
            viewRef.current?.kind === "error" && viewRef.current.hadStatus,
        });
        return;
      }
      applyGateStatus(status);
    } catch (failure) {
      setRetrying(false);
      const current = viewRef.current;
      const gate = accountDeleteGateFromFailure(failure);
      const reason: AccountDeletionFailureReason =
        gate.kind === "recovery" && gate.reason === "offline"
          ? "offline"
          : gate.kind === "recovery" && gate.reason === "timeout"
            ? "timeout"
            : gate.kind === "recovery" && gate.reason === "internal"
              ? "internal"
              : "generic";
      setView({
        kind: "error",
        reason,
        retrySubmit:
          current?.kind === "error" ? current.retrySubmit : false,
        hadStatus:
          current?.kind === "error" ? current.hadStatus : true,
      });
    }
  }

  async function retryGateSubmit() {
    if (retrying || !recoveryPassword.trim()) {
      return;
    }
    setRetrying(true);
    setSubmitError("");
    receiptAlreadyAcceptedRef.current = false;
    let status: AccountDeleteStatusResponse;
    try {
      const next = await core.accountDeleteStatus();
      if (!isValidAccountDeleteStatus(next)) {
        setRetrying(false);
        const current = viewRef.current;
        setView({
          kind: "error",
          reason: "internal",
          retrySubmit: current?.kind === "error" ? current.retrySubmit : true,
          hadStatus: current?.kind === "error" ? current.hadStatus : true,
        });
        return;
      }
      status = next;
    } catch (failure) {
      setRetrying(false);
      const current = viewRef.current;
      const gate = accountDeleteGateFromFailure(failure);
      const reason: AccountDeletionFailureReason =
        gate.kind === "recovery" && gate.reason === "offline"
          ? "offline"
          : gate.kind === "recovery" && gate.reason === "timeout"
            ? "timeout"
            : gate.kind === "recovery" && gate.reason === "internal"
              ? "internal"
              : "generic";
      setView({
        kind: "error",
        reason,
        retrySubmit: current?.kind === "error" ? current.retrySubmit : true,
        hadStatus: current?.kind === "error" ? current.hadStatus : true,
      });
      return;
    }
    const outcome = accountDeleteStatusOutcome(status, false);
    if (outcome.kind === "active") {
      receiptAlreadyAcceptedRef.current = false;
      setRetrying(false);
      setSubmitError("");
      setView({ kind: "active", status: outcome.status });
      return;
    }
    if (
      outcome.kind === "completed" ||
      outcome.kind === "receipt-completed"
    ) {
      setRetrying(false);
      clearVoicePlayed();
      onCompleted();
      return;
    }
    if (outcome.kind === "none") {
      setRetrying(false);
      applyGateStatus(status);
      return;
    }
    if (outcome.kind === "failed") {
      try {
        const receipt = await accountDeleteWithUnlock(core, recoveryPassword);
        receiptAlreadyAcceptedRef.current = receipt.alreadyAccepted === true;
        setRetrying(false);
        setRecoveryPassword("");
        setView({
          kind: "active",
          status: { phase: "pending" },
        });
      } catch (failure) {
        setRetrying(false);
        setView({
          kind: "error",
          reason: "generic",
          retrySubmit: true,
          hadStatus: true,
        });
        const code = errorCode(failure);
        if (
          code === "NETWORK" ||
          code === "RATE_LIMITED" ||
          code === "INTERNAL"
        ) {
          setSubmitError(t.account.deleteErrorBody);
        } else {
          setSubmitError(deletionErrorText(failure as CommandError, t));
        }
      }
    }
  }

  useAppForeground(platform, () => {
    if (retrying) {
      return;
    }
    if (viewRef.current?.kind === "active") {
      refreshPoll();
    } else if (viewRef.current?.kind === "error") {
      void retryGateStatus();
    }
  });

  if (!view) {
    return null;
  }

  if (view.kind === "checking") {
    return (
      <div className="account-gate">
        <div
          className="account-progress account-progress-screen"
          role="status"
          aria-live="polite"
        >
          <div className="progress-content">
            <div className="progress-head">
              <span className="account-spinner" aria-hidden="true" />
            </div>
          </div>
        </div>
      </div>
    );
  }

  const content =
    view.kind === "active" ? (
      <DeletionProgressView t={t} />
    ) : (
      <DeletionErrorView
        t={t}
        reason={view.reason}
        retrying={retrying}
        onRetry={() => {
          if (view.retrySubmit) {
            void retryGateSubmit();
          } else {
            void retryGateStatus();
          }
        }}
        retryDisabled={view.retrySubmit && !recoveryPassword.trim()}
      >
        {view.retrySubmit ? (
          <>
            <div className="field">
              <label htmlFor="keel-account-delete-recovery-password">
                {t.account.passwordLabel}
              </label>
              <PasswordInput
                t={t}
                id="keel-account-delete-recovery-password"
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                value={recoveryPassword}
                placeholder={t.account.passwordPlaceholder}
                autoComplete="off"
                onChange={(event) => setRecoveryPassword(event.target.value)}
              />
            </div>
            {submitError ? (
              <p className="lock-error" role="alert">
                {submitError}
              </p>
            ) : null}
          </>
        ) : null}
      </DeletionErrorView>
    );

  return <div className="account-gate">{content}</div>;
}
