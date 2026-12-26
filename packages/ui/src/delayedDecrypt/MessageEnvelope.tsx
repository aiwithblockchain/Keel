import { useEffect, useState } from "react";

import type { MessageDirection } from "@keel/contracts";

import type { Strings } from "../i18n.ts";
import type { RevealPhase } from "./types.ts";

export interface MessageEnvelopeProps {
  direction: MessageDirection;
  state?: RevealPhase;
  /** Compact form used by the message-request card preview. */
  compact?: boolean;
  t: Strings;
  onReveal?: () => void;
  /** Optional live text for standalone use; the Gate owns the live region. */
  liveMessage?: string | null;
  className?: string;
}

function EnvelopeIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      width="20"
      height="20"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <rect x="3" y="5" width="18" height="14" rx="2.5" />
      <path d="M4.2 7.2 12 12.8l7.8-5.6" />
      <circle cx="12" cy="14.1" r="1.55" />
      <path d="M12 15.6v1.5" />
    </svg>
  );
}

function WarningIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      width="20"
      height="20"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M12 4.2 20.2 18.8H3.8L12 4.2Z" />
      <path d="M12 9.4v4.4" />
      <circle cx="12" cy="16.4" r="0.6" fill="currentColor" stroke="none" />
    </svg>
  );
}

/**
 * Unified neutral sealed-message card. It is a single button with no nested
 * interactive content; idle/error reveal on tap/Enter/Space, busy blocks
 * re-entry, and unavailable is a static non-interactive card. No content,
 * media kind or caption is exposed to the accessibility tree.
 */
export function MessageEnvelope({
  direction,
  state = "idle",
  compact = false,
  t,
  onReveal,
  liveMessage,
  className,
}: MessageEnvelopeProps) {
  const [spinnerVisible, setSpinnerVisible] = useState(false);

  useEffect(() => {
    if (state !== "busy") {
      setSpinnerVisible(false);
      return;
    }
    const timer = setTimeout(() => setSpinnerVisible(true), 120);
    return () => clearTimeout(timer);
  }, [state]);

  const copy = t.chat.envelope;
  const classes = [
    "msg-envelope",
    compact ? "msg-envelope-compact" : "",
    `msg-envelope-${state}`,
    className ?? "",
  ]
    .filter(Boolean)
    .join(" ");

  const live = liveMessage ? (
    <span className="sr-only" role="status" aria-live="polite">
      {liveMessage}
    </span>
  ) : null;

  if (state === "unavailable") {
    return (
      <>
        <div className={classes}>
          <span className="msg-envelope-icon" aria-hidden="true">
            <EnvelopeIcon />
          </span>
          <span className="msg-envelope-copy">
            <span className="msg-envelope-title">{copy.title}</span>
            <span className="msg-envelope-hint">{copy.unavailable}</span>
          </span>
        </div>
        {live}
      </>
    );
  }

  const directionLabel = compact
    ? t.requests.envelope.aria
    : direction === "in"
      ? copy.ariaIncoming
      : copy.ariaOutgoing;
  const ariaLabel =
    state === "busy"
      ? copy.ariaBusy
      : state === "error"
        ? `${directionLabel} ${copy.errorLive}`
        : directionLabel;
  const title = state === "error" ? copy.errorTitle : copy.title;
  const hint =
    state === "busy"
      ? copy.decrypting
      : state === "error"
        ? copy.errorHint
        : copy.hint;

  return (
    <>
      <button
        type="button"
        className={classes}
        aria-label={ariaLabel}
        aria-busy={state === "busy" ? true : undefined}
        aria-disabled={state === "busy" ? true : undefined}
        onClick={() => {
          if (state === "busy") {
            return;
          }
          onReveal?.();
        }}
      >
        <span className="msg-envelope-icon" aria-hidden="true">
          {state === "busy" && spinnerVisible ? (
            <span className="msg-envelope-spin" />
          ) : state === "error" ? (
            <WarningIcon />
          ) : (
            <EnvelopeIcon />
          )}
        </span>
        <span className="msg-envelope-copy" aria-hidden="true">
          <span className="msg-envelope-title">{title}</span>
          <span className="msg-envelope-hint">{hint}</span>
        </span>
      </button>
      {live}
    </>
  );
}
