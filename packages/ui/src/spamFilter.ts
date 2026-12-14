import type { MessageRequest } from "@keel/contracts";

/**
 * Shape of the local request filter table. One data table ships with the app
 * ([`SPAM_FILTER_TABLE`]) and the matcher below never changes with it:
 * replacing the table is the whole update path.
 */
export interface SpamFilterTable {
  /**
   * Case-insensitive substring tokens. Substring is the chosen strategy over
   * word boundaries: it behaves identically for languages without word breaks
   * (zh-Hans), and a false fold is one tap to undo with Show. The list itself
   * stays narrow so misses are preferred over misfires.
   */
  keywords: readonly string[];
  /** Suspicious domains, matched against URL hostnames in the preview. */
  domains: readonly string[];
}

/**
 * v1 中英最小集；扩充=换表，不改代码。
 * v1 minimal zh/en list: extending it means replacing the table, never the
 * matcher.
 */
export const SPAM_FILTER_TABLE: SpamFilterTable = {
  keywords: ["gift card", "casino", "crypto giveaway", "礼品卡", "刷单", "博彩"],
  domains: ["bit.ly"],
};

export type SpamFilterable = Pick<MessageRequest, "preview">;

/**
 * True when a request preview hits the local table. Matching rules, all
 * case-insensitive:
 * - keywords: substring (the documented strategy above);
 * - domains: exact hostname or subdomain (`evil.bit.ly` hits,
 *   `bit.ly.evil.com` and `notbit.ly` do not);
 * - only `preview` is scanned — never the peer address, other conversations
 *   or any server-side list;
 * - absent or blank previews and plain chat addresses (no domain token) are
 *   never filtered, and Show reverses a wrong fold.
 */
export function isPossibleSpam(
  request: SpamFilterable,
  table: SpamFilterTable = SPAM_FILTER_TABLE,
): boolean {
  const text = request.preview?.trim().toLowerCase();
  if (!text) {
    return false;
  }
  const keywords = table.keywords
    .map((keyword) => keyword.trim().toLowerCase())
    .filter(Boolean);
  if (keywords.some((keyword) => text.includes(keyword))) {
    return true;
  }
  const domains = table.domains
    .map((domain) => domain.trim().toLowerCase())
    .filter(Boolean);
  if (domains.length === 0) {
    return false;
  }
  return hostnamesOf(text).some((host) =>
    domains.some((domain) => host === domain || host.endsWith(`.${domain}`)),
  );
}

const HOSTNAME = /(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}/g;

function hostnamesOf(text: string): string[] {
  return text.match(HOSTNAME) ?? [];
}
