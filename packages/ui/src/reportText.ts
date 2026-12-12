import type { ReportCategory } from "@keel/contracts";

import { messageBodyKind } from "./chats.ts";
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
