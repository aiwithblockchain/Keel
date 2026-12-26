export interface SpamFilterTable {
  keywords: readonly string[];
  domains: readonly string[];
}

export interface SpamFilterVector {
  preview: string | null;
  filtered: boolean;
}

/** Shared v1 minimal zh/en table; the kernel and UI must match it exactly. */
export const SPAM_FILTER_TABLE: SpamFilterTable = {
  keywords: ["gift card", "casino", "crypto giveaway", "礼品卡", "刷单", "博彩"],
  domains: ["bit.ly"],
};

/** Shared cases verified by check-contracts against both matchers. */
export const SPAM_FILTER_VECTORS: readonly SpamFilterVector[] = [
  { preview: null, filtered: false },
  { preview: "", filtered: false },
  { preview: "   ", filtered: false },
  { preview: "hello there", filtered: false },
  { preview: "GIFT CARD please", filtered: true },
  { preview: "casino night", filtered: true },
  { preview: "crypto giveaway", filtered: true },
  { preview: "礼品卡 送", filtered: true },
  { preview: "刷单返现", filtered: true },
  { preview: "博彩网站", filtered: true },
  { preview: "visit https://bit.ly/abc", filtered: true },
  { preview: "evil.bit.ly/x", filtered: true },
  { preview: "BIT.LY/x", filtered: true },
  { preview: "hello bit.ly", filtered: true },
  { preview: "bit.ly.evil.com", filtered: false },
  { preview: "notbit.ly", filtered: false },
  { preview: "a.b.com1", filtered: false },
  { preview: "gift  card", filtered: false },
  { preview: "bit.ly.", filtered: true },
  { preview: "a-b.bit.ly", filtered: true },
  { preview: "foo_bar.bit.ly", filtered: true },
  { preview: "bit.ly123", filtered: true },
  { preview: "not-bit.ly", filtered: false },
  { preview: "x.bit.ly and safe.example.com", filtered: true },
  { preview: "safe.example.com and other.org", filtered: false },
];

const HOSTNAME = /(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}/g;

/**
 * Shared spam-preview matcher. Mirrors the Rust kernel implementation:
 * case-insensitive keyword substrings, then suspicious domains matched against
 * URL hostnames (exact or subdomain). Empty previews never match.
 */
export function isPossibleSpamPreview(
  preview: string | null | undefined,
  table: SpamFilterTable = SPAM_FILTER_TABLE,
): boolean {
  const text = preview?.trim().toLowerCase();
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
  return (text.match(HOSTNAME) ?? []).some((host) =>
    domains.some((domain) => host === domain || host.endsWith(`.${domain}`)),
  );
}
