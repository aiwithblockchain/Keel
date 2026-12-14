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
import { formatReportTime, reportCategoryLabel } from "./reportText.ts";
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
  target,
  allowEvidence = false,
  demoSubmit,
  demoBlock,
  onClose,
}: {
  core: VaultCoreClient;
  t: Strings;
  locale: string;
  /** The reported peer, shown as the sheet's subject. */
  address: string;
  target: ReportTarget;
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
      aria-label={t.report.title}
    >
      <div className="sheet report-sheet">
        <div className="sheet-head">
          <h2>{receipt ? t.report.receiptTitle : t.report.title}</h2>
          <button
            className="icon-btn"
            type="button"
            aria-label={t.report.close}
            onClick={onClose}
          >
            ✕
          </button>
        </div>

        {receipt ? (
          <div className="report-receipt" role="status">
            <div className="req-addr mono">{t.report.receiptId(receipt.reportId)}</div>
            <p className="hint">
              {t.report.receiptTime(formatReportTime(receipt.receivedAt, locale))}
            </p>
            <p className="hint">{t.report.receiptNote}</p>
            {blockFailed ? (
              <p className="hint report-block-failed" role="status">
                {t.report.blockFailedNote}
              </p>
            ) : null}
            <button className="secondary" type="button" onClick={onClose}>
              {t.report.close}
            </button>
          </div>
        ) : (
          <>
            <p className="hint">{t.report.lede}</p>
            <div className="req-addr mono">{address.toUpperCase()}</div>

            {messageTarget ? (
              <label className="report-evidence">
                <input
                  type="checkbox"
                  checked={includePlaintext}
                  disabled={submitting}
                  onChange={(event) => setIncludePlaintext(event.target.checked)}
                />
                <span>{t.report.evidenceLabel}</span>
              </label>
            ) : null}

            <div className="report-categories" role="group" aria-label={t.report.title}>
              {REPORT_CATEGORIES.map((category) => (
                <button
                  key={category}
                  className="secondary report-category"
                  type="button"
                  disabled={submitting}
                  onClick={() => void submit(category)}
                >
                  {reportCategoryLabel(t, category)}
                </button>
              ))}
            </div>

            {demoBlock || typeof core.blockAdd === "function" ? (
              <label className="report-evidence">
                <input
                  type="checkbox"
                  checked={alsoBlock}
                  disabled={submitting}
                  onChange={(event) => setAlsoBlock(event.target.checked)}
                />
                <span>{t.report.alsoBlock}</span>
              </label>
            ) : null}

            {submitting ? (
              <p className="hint" role="status">
                {t.report.submitting}
              </p>
            ) : null}
            {error ? (
              <p className="lock-error" role="alert">
                {error} {t.report.retryHint}
              </p>
            ) : null}
          </>
        )}
      </div>
    </div>
  );
}
