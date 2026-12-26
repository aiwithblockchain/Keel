import type { ReactNode } from "react";

import type { MessageStatus } from "@keel/contracts";

/**
 * Inline SVG status glyph shared by committed and optimistic bubbles. Only
 * decorative geometry lives here; the caller owns role/aria-label and copy.
 */
export function MessageStatusIcon({ status }: { status: MessageStatus }) {
  let glyph: ReactNode;
  switch (status) {
    case "sending":
      glyph = (
        <>
          <circle cx="8" cy="8" r="5.5" strokeOpacity="0.28" />
          <path d="M13.5 8A5.5 5.5 0 1 1 8 2.5" />
        </>
      );
      break;
    case "sent":
      glyph = <path d="M5.2 9.2l2.2 2.2L10.8 5.8" />;
      break;
    case "delivered":
      glyph = (
        <>
          <path d="M1.2 9.2l2.2 2.2L6.8 5.8" />
          <path d="M9 9.2l2.2 2.2L14.6 5.8" />
        </>
      );
      break;
    case "failed":
      glyph = (
        <>
          <circle cx="8" cy="8" r="6.5" fill="currentColor" stroke="none" />
          <path d="M8 4.6v4.2" stroke="#fff" />
          <path d="M8 11.2h.01" stroke="#fff" />
        </>
      );
      break;
    case "expired":
      glyph = (
        <>
          <circle cx="8" cy="8" r="5.3" />
          <path d="M8 5.2v2.9l1.9 1.1" />
          <path d="M2.7 2.7l10.6 10.6" />
        </>
      );
      break;
    default: {
      const exhaustive: never = status;
      throw new Error(`unhandled message status: ${String(exhaustive)}`);
    }
  }
  return (
    <svg
      className={`st${status === "sending" ? " st-sending" : ""}`}
      viewBox="0 0 16 16"
      width="14"
      height="14"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {glyph}
    </svg>
  );
}
