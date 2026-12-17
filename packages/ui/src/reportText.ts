import type { ReportCategory } from "@keel/contracts";

import { messageBodyKind, peerDisplayName, shortAddress } from "./chats.ts";
import type { Strings } from "./i18n.ts";

/** Only text messages can be attached as evidence; media is rejected. */
export function reportEvidenceAvailable(
  message: Parameters<typeof messageBodyKind>[0],
): boolean {
  return messageBodyKind(message) === "text";
}

/** Absolute receipt time in the user's locale (the spec rules out relative). */
export function formatReportTime(receivedAt: number, locale: string): string {
  if (!Number.isFinite(receivedAt)) {
    return "";
  }
  return new Intl.DateTimeFormat(locale, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(receivedAt);
}

export function reportCategoryLabel(
  strings: Strings,
  category: ReportCategory,
): string {
  return strings.report.categories[category];
}

/**
 * Strict address rule (P1-2): nickname followed by the short address, or only
 * the short address when no nickname is known. The full address never renders.
 */
export function reportPeerTargetLabel(
  nickname: string | undefined,
  address: string,
): string {
  const name = peerDisplayName(nickname, address);
  return name ? `${name} · ${shortAddress(address)}` : shortAddress(address);
}

/** Message target row: a quoted, code-point-safe 42-character excerpt. */
export function reportMessageQuote(
  summary: string | undefined,
  fallback: string,
): string {
  const text = summary?.trim() ?? "";
  if (!text) {
    return fallback;
  }
  const chars = Array.from(text);
  const clipped =
    chars.length > 42 ? `${chars.slice(0, 42).join("")}…` : text;
  return `“${clipped}”`;
}
