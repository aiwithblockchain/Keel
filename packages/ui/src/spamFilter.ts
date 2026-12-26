import {
  SPAM_FILTER_TABLE as SHARED_SPAM_FILTER_TABLE,
  isPossibleSpamPreview,
  type SpamFilterTable,
} from "@keel/contracts";

import type { MessageRequest } from "@keel/contracts";

export type { SpamFilterTable };

/**
 * The production verdict now comes from the core (`MessageRequest.filtered`)
 * using the same shared contract table. This module keeps the pure matcher
 * and table exports for dev fixtures, tests and the shared-spec check; the
 * table is the contract-owned copy, not a UI-local duplicate.
 */
export const SPAM_FILTER_TABLE: SpamFilterTable = SHARED_SPAM_FILTER_TABLE;

export type SpamFilterable = Pick<MessageRequest, "preview">;

export function isPossibleSpam(
  request: SpamFilterable,
  table: SpamFilterTable = SPAM_FILTER_TABLE,
): boolean {
  return isPossibleSpamPreview(request.preview, table);
}
