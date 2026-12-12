/** Address-level reporting (Apple 1.2).
 *
 * A report targets exactly one message or one peer address. `includePlaintext`
 * only carries the user's opt-in: the plaintext itself never travels in this
 * DTO; the kernel assembles evidence from its own store.
 */

export const REPORT_CATEGORIES = [
  "spam",
  "harassment",
  "csam",
  "other",
] as const;

export type ReportCategory = (typeof REPORT_CATEGORIES)[number];

/** Exactly one of a stored message or a peer address. */
export type ReportTarget = { messageId: string } | { peer: string };

export interface ReportSubmitRequest {
  target: ReportTarget;
  category: ReportCategory;
  /** Only valid with a message target; defaults to false. */
  includePlaintext?: boolean;
}

export interface ReportSubmitResponse {
  reportId: string;
  /** Server receipt time, Unix milliseconds. */
  receivedAt: number;
}
