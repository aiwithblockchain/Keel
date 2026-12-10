import type { ConversationSummary } from "@keel/contracts";

/** Brand-facing display form of a chat address (`keel1…` → `KL1…`). */
export function displayAddress(address: string): string {
  return address.replace(/^keel/, "KL");
}

/**
 * Short form used when no nickname is available: profiles are not part of
 * CH-00 yet, so the row title falls back to this.
 */
export function shortAddress(address: string): string {
  const display = displayAddress(address);
  return display.length > 22
    ? `${display.slice(0, 12)}…${display.slice(-5)}`
    : display;
}

/** Row and tab badges cap at 99+ (2026-12-08 product decision). */
export function unreadLabel(count: number): string {
  return count > 99 ? "99+" : String(count);
}

/** Most recent activity first; rows without a timestamp sink to the bottom. */
export function sortConversations(
  conversations: readonly ConversationSummary[],
): ConversationSummary[] {
  return [...conversations].sort(
    (a, b) => (b.lastMessageAt ?? 0) - (a.lastMessageAt ?? 0),
  );
}

export function conversationPreview(
  conversation: ConversationSummary,
  emptyLabel: string,
): string {
  const preview = conversation.lastPreview?.trim();
  return preview ? preview : emptyLabel;
}

/**
 * Same-day rows show the clock time, older rows the month and day, and other
 * years the full date. An absent timestamp renders nothing.
 */
export function formatConversationTime(
  nowMs: number,
  atMs: number | undefined,
  locale: string,
): string {
  if (atMs === undefined || !Number.isFinite(atMs) || atMs <= 0) {
    return "";
  }
  const now = new Date(nowMs);
  const at = new Date(atMs);
  if (Number.isNaN(at.getTime())) {
    return "";
  }
  if (
    now.getFullYear() === at.getFullYear() &&
    now.getMonth() === at.getMonth() &&
    now.getDate() === at.getDate()
  ) {
    return new Intl.DateTimeFormat(locale, {
      hour: "2-digit",
      minute: "2-digit",
    }).format(at);
  }
  if (now.getFullYear() === at.getFullYear()) {
    return new Intl.DateTimeFormat(locale, {
      month: "short",
      day: "numeric",
    }).format(at);
  }
  return new Intl.DateTimeFormat(locale, {
    year: "numeric",
    month: "short",
    day: "numeric",
  }).format(at);
}
