import { useEffect, useRef, useState } from "react";

import type {
  ReportCategory,
  ReportSubmitRequest,
  ReportSubmitResponse,
  ReportTarget,
} from "@keel/contracts";
import { REPORT_CATEGORIES } from "@keel/contracts";

import { useDialogFocus } from "./dialogFocus.ts";
import type { Strings } from "./i18n.ts";
import {
  formatReportTime,
  reportCategoryLabel,
  reportMessageQuote,
  reportPeerTargetLabel,
} from "./reportText.ts";
import {
  rateLimitClock,
  rateLimitRemaining,
  rateLimitUntil,
} from "./sessionAutoLogin.ts";
import {
  submitReportFlow,
  type ReportErrorKind,
} from "./requestsFlow.ts";
import type { VaultCoreClient } from "./types.ts";

/**
 * Address-level report panel (Apple 1.2). Choosing a category submits; there
 * is no extra submit step, so the message path stays within three taps. The
 * plaintext opt-in only exists for a text message target, and defaults to off.
 */
export function ReportSheet({
  core,
  t,
  locale,
  address,
  peerNickname,
  target,
  messageSummary,
  allowEvidence = false,
  demoSubmit,
  demoBlock,
  onBlocked,
  onSubmittingChange,
  onClose,
}: {
  core: VaultCoreClient;
  t: Strings;
  locale: string;
  /** The reported peer, shown through the short-address display rule. */
  address: string;
  /** Peer nickname when known: the target row is `nickname · short address`. */
  peerNickname?: string;
  target: ReportTarget;
  /** Truncated-quote source for a message target (text or media summary). */
  messageSummary?: string;
  /** Media messages cannot carry plaintext, so the opt-in is hidden. */
  allowEvidence?: boolean;
  /** Demo builds submit locally; the real core path is untouched. */
  demoSubmit?: (request: ReportSubmitRequest) => Promise<ReportSubmitResponse>;
  /** Demo builds block locally too, so the same sheet offers the opt-in. */
  demoBlock?: (address: string) => Promise<void>;
  /** Called once the optional block succeeds, before the receipt is shown. */
  onBlocked?: (address: string) => void;
  /** Lets the parent suppress system back while a submission is in flight. */
  onSubmittingChange?: (submitting: boolean) => void;
  onClose: () => void;
}) {
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<{
    kind: ReportErrorKind;
    message: string;
  } | null>(null);
  const [receipt, setReceipt] = useState<ReportSubmitResponse | null>(null);
  const [includePlaintext, setIncludePlaintext] = useState(false);
  const [alsoBlock, setAlsoBlock] = useState(false);
  const [blockFailed, setBlockFailed] = useState(false);
  const [rateLimitUntilAt, setRateLimitUntilAt] = useState<number | null>(
    null,
  );
  const [rateLimitNow, setRateLimitNow] = useState(() => Date.now());
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const receiptDoneRef = useRef<HTMLButtonElement | null>(null);
  const onSubmittingChangeRef = useRef(onSubmittingChange);
  onSubmittingChangeRef.current = onSubmittingChange;

  const rateLimitLeftMs = rateLimitRemaining(rateLimitUntilAt, rateLimitNow);
  const rateLimitWaiting = rateLimitLeftMs > 0;
  const rateLimitLeft = rateLimitClock(rateLimitLeftMs);

  function requestClose() {
    if (submitting) {
      return;
    }
    onClose();
  }

  // The sheet owns the whole screen while it is up; Escape closes it and
  // focus starts inside the dialog. Close/Escape are locked while submitting
  // so the receipt cannot be lost and Also block cannot finish after cancel.
  useDialogFocus(true, dialogRef, requestClose);

  useEffect(() => {
    onSubmittingChangeRef.current?.(submitting);
  }, [submitting]);

  useEffect(
    () => () => {
      onSubmittingChangeRef.current?.(false);
    },
    [],
  );

  useEffect(() => {
    if (receipt) {
      receiptDoneRef.current?.focus();
    }
  }, [receipt]);

  useEffect(() => {
    if (rateLimitUntilAt === null) {
      return undefined;
    }
    let timer: ReturnType<typeof setInterval> | null = null;
    const tick = (): boolean => {
      const now = Date.now();
      setRateLimitNow(now);
      if (rateLimitRemaining(rateLimitUntilAt, now) > 0) {
        return false;
      }
      setRateLimitUntilAt(null);
      setError((current) =>
        current?.kind === "rateLimited" ? null : current,
      );
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
      return true;
    };
    if (!tick()) {
      timer = setInterval(tick, 1000);
    }
    return () => {
      if (timer !== null) {
        clearInterval(timer);
      }
    };
  }, [rateLimitUntilAt]);

  // A message target only offers plaintext when the message is text; media
  // messages are rejected by the kernel and never send includePlaintext.
  const messageTarget = "messageId" in target && allowEvidence;
  const messageIdTarget = "messageId" in target;
  const targetLabel = messageIdTarget
    ? reportMessageQuote(messageSummary, t.report.thisMessage)
    : reportPeerTargetLabel(peerNickname, address);

  async function submit(category: ReportCategory) {
    if (submitting || rateLimitWaiting) {
      return;
    }
    onSubmittingChangeRef.current?.(true);
    setSubmitting(true);
    setError(null);
    setRateLimitUntilAt(null);
    setRateLimitNow(Date.now());
    const blockAdd = core.blockAdd;
    try {
      const outcome = await submitReportFlow({
        address,
        target,
        category,
        includePlaintext,
        alsoBlock,
        submit: (request) =>
          demoSubmit ? demoSubmit(request) : core.reportSubmit(request),
        block: demoBlock
          ? async (peer) => {
              await demoBlock(peer);
            }
          : typeof blockAdd === "function"
            ? async (peer) => {
                await blockAdd({ address: peer });
              }
            : undefined,
        onBlocked,
      });
      if (outcome.kind === "receipt") {
        setReceipt(outcome.receipt);
        setBlockFailed(outcome.blockFailed);
        return;
      }
      const info = outcome.error;
      const message =
        info.kind === "network"
          ? t.report.errorNetwork
          : info.kind === "invalid"
            ? t.report.errorInvalid
            : info.kind === "rateLimited"
              ? t.report.errorRateLimited
              : t.report.errorGeneric;
      setError({ kind: info.kind, message });
      if (info.kind === "rateLimited") {
        const now = Date.now();
        setRateLimitNow(now);
        setRateLimitUntilAt(rateLimitUntil(info.retryAfterMs, now));
      }
    } catch {
      setError({ kind: "generic", message: t.report.errorGeneric });
    } finally {
      setSubmitting(false);
      onSubmittingChangeRef.current?.(false);
    }
  }

  return (
    <div
      ref={dialogRef}
      className="sheet-wrap show"
      role="dialog"
      aria-modal="true"
      aria-labelledby="report-sheet-title"
    >
      <div className="sheet sheet-dock report-sheet">
        <div className="sheet-handle" aria-hidden="true" />
        <div className="sheet-head">
          <h2 id="report-sheet-title">
            {receipt ? t.report.receiptTitle : t.report.title}
          </h2>
          <button
            className="ghost"
            type="button"
            disabled={submitting}
            aria-label={t.report.close}
            onClick={requestClose}
          >
            {t.close}
          </button>
        </div>

        {receipt ? (
          <div className="report-receipt" role="status">
            <div className="dock-group-card">
              <div className="dock-row">
                <span className="grow">
                  <span className="label">{t.report.receiptIdLabel}</span>
                </span>
                <span className="value mono">{receipt.reportId}</span>
              </div>
              <div className="dock-row">
                <span className="grow">
                  <span className="label">{t.report.receiptTimeLabel}</span>
                </span>
                <span className="value">
                  {formatReportTime(receipt.receivedAt, locale)}
                </span>
              </div>
            </div>
            <p className="dock-note">{t.report.receiptNote}</p>
            {blockFailed ? (
              <p className="report-error report-block-failed" role="status">
                {t.report.blockFailedNote}
              </p>
            ) : null}
            <div className="report-actions">
              <button
                ref={receiptDoneRef}
                className="primary"
                type="button"
                onClick={onClose}
              >
                {t.report.receiptDone}
              </button>
            </div>
          </div>
        ) : (
          <>
            <p className="hint report-target">
              {t.report.targetLine(targetLabel)}
            </p>
            <p className="hint report-lede">{t.report.lede}</p>

            {messageTarget ? (
              <button
                className={`report-check${includePlaintext ? " on" : ""}`}
                type="button"
                aria-pressed={includePlaintext}
                disabled={submitting || rateLimitWaiting}
                onClick={() => setIncludePlaintext(!includePlaintext)}
              >
                <span className="box" aria-hidden="true">
                  {includePlaintext ? "✓" : ""}
                </span>
                <span>{t.report.evidenceLabel}</span>
              </button>
            ) : null}

            <div className="report-categories" role="group" aria-label={t.report.title}>
              {REPORT_CATEGORIES.map((category) => (
                <button
                  key={category}
                  className="report-category"
                  type="button"
                  disabled={submitting || rateLimitWaiting}
                  onClick={() => void submit(category)}
                >
                  {reportCategoryLabel(t, category)}
                </button>
              ))}
            </div>

            {demoBlock || typeof core.blockAdd === "function" ? (
              <button
                className={`report-check${alsoBlock ? " on" : ""}`}
                type="button"
                aria-pressed={alsoBlock}
                disabled={submitting || rateLimitWaiting}
                onClick={() => setAlsoBlock(!alsoBlock)}
              >
                <span className="box" aria-hidden="true">
                  {alsoBlock ? "✓" : ""}
                </span>
                <span>{t.report.alsoBlock}</span>
              </button>
            ) : null}

            <p className="hint report-hint">{t.report.categoryHint}</p>

            {submitting ? (
              <p className="hint report-submitting" role="status">
                {t.report.submitting}
              </p>
            ) : null}
            {error ? (
              <p className="report-error" role="alert">
                {error.message}
                {error.kind === "rateLimited" ? null : ` ${t.report.retryHint}`}
              </p>
            ) : null}
            {rateLimitWaiting ? (
              <p className="hint report-rate-limit" role="status">
                {t.report.rateLimitWait(rateLimitLeft)}
              </p>
            ) : null}
          </>
        )}
      </div>
    </div>
  );
}
