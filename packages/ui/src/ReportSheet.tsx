import { useRef, useState } from "react";

import type {
  CommandError,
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
  onClose: () => void;
}) {
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const [receipt, setReceipt] = useState<ReportSubmitResponse | null>(null);
  const [includePlaintext, setIncludePlaintext] = useState(false);
  const [alsoBlock, setAlsoBlock] = useState(false);
  const [blockFailed, setBlockFailed] = useState(false);
  const dialogRef = useRef<HTMLDivElement | null>(null);

  // The sheet owns the whole screen while it is up; Escape closes it and
  // focus starts inside the dialog.
  useDialogFocus(true, dialogRef, onClose);

  // A message target only offers plaintext when the message is text; media
  // messages are rejected by the kernel and never send includePlaintext.
  const messageTarget = "messageId" in target && allowEvidence;
  const messageIdTarget = "messageId" in target;
  const targetLabel = messageIdTarget
    ? reportMessageQuote(messageSummary, t.report.thisMessage)
    : reportPeerTargetLabel(peerNickname, address);

  async function submit(category: ReportCategory) {
    if (submitting) {
      return;
    }
    setSubmitting(true);
    setError("");
    try {
      const request: ReportSubmitRequest = {
        target,
        category,
        ...(messageTarget && includePlaintext
          ? { includePlaintext: true }
          : {}),
      };
      const response = demoSubmit
        ? await demoSubmit(request)
        : await core.reportSubmit(request);
      // The report already landed; a failed block never hides the receipt.
      if (alsoBlock) {
        if (demoBlock) {
          await demoBlock(address).catch(() => {
            setBlockFailed(true);
          });
        } else if (typeof core.blockAdd === "function") {
          await core.blockAdd({ address }).catch(() => {
            setBlockFailed(true);
          });
        }
      }
      setReceipt(response);
    } catch (failure) {
      const code = (failure as CommandError | null)?.code ?? "INTERNAL";
      setError(
        code === "NETWORK"
          ? t.report.errorNetwork
          : code === "INVALID_INPUT"
            ? t.report.errorInvalid
            : t.report.errorGeneric,
      );
    } finally {
      setSubmitting(false);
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
            aria-label={t.report.close}
            onClick={onClose}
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
              <button className="primary" type="button" onClick={onClose}>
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
                disabled={submitting}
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
                  disabled={submitting}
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
                disabled={submitting}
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
                {error} {t.report.retryHint}
              </p>
            ) : null}
          </>
        )}
      </div>
    </div>
  );
}
