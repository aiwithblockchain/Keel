/** Address-level reporting (Apple 1.2).
 *
 * A report targets exactly one peer address and carries only the selected
 * category; no message id, envelope, or plaintext travels in this DTO.
 */

export const REPORT_CATEGORIES = [
  "spam",
  "harassment",
  "csam",
  "other",
] as const;

export type ReportCategory = (typeof REPORT_CATEGORIES)[number];

export interface ReportSubmitRequest {
  peer: string;
  category: ReportCategory;
}

export interface ReportSubmitResponse {
  reportId: string;
  /** Server receipt time, Unix milliseconds. */
  receivedAt: number;
}
