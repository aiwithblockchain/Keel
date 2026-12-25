import type {
  AddressValidateRequest,
  AddressValidateResponse,
  Relation,
} from "@keel/contracts";

import { normalizePeerAddress } from "./newChatFlow.ts";
import type { VaultCoreClient } from "./types.ts";

/** Bech32 alphabet; Keel addresses are `kl1` + 61 lowercase charset chars. */
const BECH32_CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
const ADDRESS_PREFIX = "kl1";
const ADDRESS_BODY_LENGTH = 61;
export const ADDRESS_CANDIDATE_LENGTH =
  ADDRESS_PREFIX.length + ADDRESS_BODY_LENGTH;

/**
 * Characters that continue a URL/identifier token. An address candidate may
 * neither follow nor precede these (except a single sentence-ending dot after
 * the candidate, handled separately).
 */
const ADDRESS_START_BOUNDARY = /[A-Za-z0-9_./:@?&=+~%\\-]/;
const ADDRESS_END_BOUNDARY = /[A-Za-z0-9_/:@?&=+~%\\-]/;

/**
 * A URL scheme must not be embedded in a longer URL/identifier. `(`, `'`,
 * full-width punctuation, quotes and whitespace are safe separators.
 */
const URL_START_BOUNDARY = /[A-Za-z0-9._~:/?#[\]@!$&*+,;=%\\-]/;

const CONTROL_OR_SPACE = /[\s\p{Z}\p{Cc}]/u;
const HTTPS_SCHEME = /^https?:\/\//i;

/**
 * Safe separators that terminate a URL candidate: angle brackets, backtick
 * and CJK/full-width punctuation. ASCII single/double quotes are NOT stops:
 * an internal quote belongs to the URL (`?q=don't`); only a trailing quote is
 * removed by trailing-punctuation trimming.
 */
const URL_STOP_CHARS = new Set([
  "<",
  ">",
  "`",
  "，",
  "。",
  "、",
  "；",
  "：",
  "！",
  "？",
  "…",
  "（",
  "）",
  "【",
  "】",
  "《",
  "》",
  "〈",
  "〉",
  "「",
  "」",
  "『",
  "』",
  "〔",
  "〕",
  "“",
  "”",
  "‘",
  "’",
]);

/** Trailing punctuation removed iteratively from a URL candidate. */
const TRAILING_PUNCTUATION = new Set([
  ".",
  ",",
  ";",
  ":",
  "!",
  "?",
  '"',
  "'",
  "。",
  "，",
  "、",
  "；",
  "：",
  "！",
  "？",
  "”",
  "’",
]);

/** Closing brackets kept only when they balance an opener in the URL. */
const BRACKET_PAIRS: Record<string, string> = {
  ")": "(",
  "]": "[",
  "}": "{",
  "）": "（",
  "】": "【",
  "》": "《",
  "」": "「",
  "』": "『",
};

export interface ParsedHttpUrl {
  raw: string;
  /** Normalized URL.href; the only value shown in the sheet/opened/copied. */
  href: string;
  /** URL.host: punycode host including a non-default port. */
  host: string;
}

export interface LinkTargetAddress {
  kind: "address";
  raw: string;
  canonical: string;
}

export interface LinkTargetUrl extends ParsedHttpUrl {
  kind: "url";
}

export type LinkTarget = LinkTargetAddress | LinkTargetUrl;

export type MessageTextSegment =
  | { kind: "text"; text: string }
  | { kind: "url"; text: string; raw: string; href: string; host: string }
  | { kind: "addressCandidate"; text: string };

function countOccurrences(value: string, needle: string): number {
  let count = 0;
  let from = 0;
  for (;;) {
    const at = value.indexOf(needle, from);
    if (at < 0) {
      return count;
    }
    count += 1;
    from = at + needle.length;
  }
}

/** True for one exact `kl1` + 61 bech32-char candidate (no boundaries). */
export function isAddressCandidate(value: string): boolean {
  if (value.length !== ADDRESS_CANDIDATE_LENGTH) {
    return false;
  }
  if (value.slice(0, ADDRESS_PREFIX.length).toLowerCase() !== ADDRESS_PREFIX) {
    return false;
  }
  for (let index = ADDRESS_PREFIX.length; index < value.length; index += 1) {
    if (!BECH32_CHARSET.includes(value[index].toLowerCase())) {
      return false;
    }
  }
  return true;
}

/**
 * A usable own address for fail-closed self detection. Empty, malformed or
 * non-candidate values mean "unknown own address": the UI hides Send message
 * and the own-address note rather than risking a request to oneself.
 */
export function isUsableOwnAddress(
  value: string | null | undefined,
): boolean {
  if (typeof value !== "string") {
    return false;
  }
  const normalized = normalizePeerAddress(value);
  return normalized.length > 0 && isAddressCandidate(normalized);
}

function addressCandidateAt(text: string, index: number): string | null {
  if (
    text
      .slice(index, index + ADDRESS_PREFIX.length)
      .toLowerCase() !== ADDRESS_PREFIX
  ) {
    return null;
  }
  if (index > 0 && ADDRESS_START_BOUNDARY.test(text[index - 1])) {
    return null;
  }
  const end = index + ADDRESS_CANDIDATE_LENGTH;
  if (end > text.length) {
    return null;
  }
  const raw = text.slice(index, end);
  if (!isAddressCandidate(raw)) {
    return null;
  }
  if (end < text.length) {
    if (text.startsWith("...", end) || text[end] === "…") {
      return null;
    }
    const next = text[end];
    if (ADDRESS_END_BOUNDARY.test(next)) {
      return null;
    }
    if (next === ".") {
      // A single sentence-ending dot is a separator only when what follows
      // cannot continue an identifier (`./path`, `._`, `..`, `.@` reject).
      const after = text[end + 1];
      if (after !== undefined && ADDRESS_START_BOUNDARY.test(after)) {
        return null;
      }
    }
  }
  return raw;
}

/** Address candidates in left-to-right order, without URL-embedded matches. */
export function findAddressCandidates(text: string): string[] {
  return tokenizeMessageText(text)
    .filter(
      (
        segment,
      ): segment is Extract<MessageTextSegment, { kind: "addressCandidate" }> =>
        segment.kind === "addressCandidate",
    )
    .map((segment) => segment.text);
}

function isUrlStopChar(char: string): boolean {
  return URL_STOP_CHARS.has(char) || CONTROL_OR_SPACE.test(char);
}

function urlSchemeEndAt(text: string, index: number): number | null {
  if (index > 0 && URL_START_BOUNDARY.test(text[index - 1])) {
    return null;
  }
  const prefix = text.slice(index, index + 8).toLowerCase();
  if (prefix.startsWith("https://")) {
    return index + 8;
  }
  if (prefix.startsWith("http://")) {
    return index + 7;
  }
  return null;
}

function scanUrlEnd(text: string, start: number): number {
  let end = start;
  while (end < text.length && !isUrlStopChar(text[end])) {
    end += 1;
  }
  return end;
}

/**
 * Removes trailing sentence punctuation from a URL token. A closing
 * bracket/paren is kept only when it balances an opener earlier in the token;
 * an unmatched closer is trimmed. A raw backslash is never trimmed: the whole
 * candidate later fails URL validation and stays plain text.
 */
export function trimTrailingUrlPunctuation(raw: string): string {
  let value = raw;
  while (value.length > 0) {
    const last = value[value.length - 1];
    const opener = BRACKET_PAIRS[last];
    if (opener !== undefined) {
      const inner = value.slice(0, -1);
      if (countOccurrences(inner, opener) > countOccurrences(inner, last)) {
        break;
      }
      value = inner;
      continue;
    }
    if (TRAILING_PUNCTUATION.has(last)) {
      value = value.slice(0, -1);
      continue;
    }
    break;
  }
  return value;
}

/**
 * Validates one explicit http(s) URL token. Fails closed on whitespace or
 * control chars anywhere, a raw backslash, non-http(s) protocols, userinfo
 * (including a raw `@` in the authority) and an absent host. The returned
 * `host` and `href` come from the platform URL parser (punycode host).
 */
export function parseHttpUrl(raw: string): ParsedHttpUrl | null {
  if (typeof raw !== "string" || raw.length === 0) {
    return null;
  }
  if (CONTROL_OR_SPACE.test(raw) || raw.includes("\\")) {
    return null;
  }
  if (!HTTPS_SCHEME.test(raw)) {
    return null;
  }
  const schemeEnd = raw.indexOf("://");
  if (schemeEnd < 0) {
    return null;
  }
  const authorityStart = schemeEnd + 3;
  let authorityEnd = raw.length;
  for (const delimiter of ["/", "?", "#"]) {
    const at = raw.indexOf(delimiter, authorityStart);
    if (at >= 0 && at < authorityEnd) {
      authorityEnd = at;
    }
  }
  const authority = raw.slice(authorityStart, authorityEnd);
  if (!authority || authority.includes("@")) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return null;
  }
  if (parsed.username !== "" || parsed.password !== "") {
    return null;
  }
  if (!parsed.hostname || !parsed.host) {
    return null;
  }
  if (!HTTPS_SCHEME.test(parsed.href)) {
    return null;
  }
  return { raw, href: parsed.href, host: parsed.host };
}

function pushText(segments: MessageTextSegment[], text: string): void {
  if (!text) {
    return;
  }
  const last = segments[segments.length - 1];
  if (last?.kind === "text") {
    last.text += text;
    return;
  }
  segments.push({ kind: "text", text });
}

/**
 * Losslessly splits message text into plain text, validated http(s) URLs and
 * pre-screened `kl1…` address candidates. URLs are scanned first and consume
 * any address text inside them; address candidates stay plain text until the
 * kernel validates them asynchronously. Flattening all segments reproduces
 * the input string exactly (whitespace, punctuation and case preserved).
 */
export function tokenizeMessageText(text: string): MessageTextSegment[] {
  const segments: MessageTextSegment[] = [];
  if (!text) {
    return segments;
  }
  let textStart = 0;
  let index = 0;
  while (index < text.length) {
    const schemeEnd = urlSchemeEndAt(text, index);
    if (schemeEnd !== null) {
      if (index > textStart) {
        pushText(segments, text.slice(textStart, index));
      }
      const rawEnd = scanUrlEnd(text, schemeEnd);
      const raw = text.slice(index, rawEnd);
      const trimmed = trimTrailingUrlPunctuation(raw);
      const parsed = parseHttpUrl(trimmed);
      if (parsed) {
        segments.push({
          kind: "url",
          text: parsed.raw,
          raw: parsed.raw,
          href: parsed.href,
          host: parsed.host,
        });
        // Advance only past the URL itself: trailing punctuation stays text.
        index += trimmed.length;
        textStart = index;
      } else {
        // Invalid candidate (including its punctuation) stays plain text and
        // is protected from a second address pass inside it.
        pushText(segments, raw);
        index = rawEnd;
        textStart = index;
      }
      continue;
    }
    const candidate = addressCandidateAt(text, index);
    if (candidate !== null) {
      if (index > textStart) {
        pushText(segments, text.slice(textStart, index));
      }
      segments.push({ kind: "addressCandidate", text: candidate });
      index += candidate.length;
      textStart = index;
      continue;
    }
    index += 1;
  }
  if (textStart < text.length) {
    pushText(segments, text.slice(textStart));
  }
  return segments;
}

export interface AddressValidationClient {
  addressValidate?: (
    request: AddressValidateRequest,
  ) => Promise<AddressValidateResponse> | AddressValidateResponse;
}

export interface AddressValidationCache {
  /** Resolves the kernel canonical, or null when validation fails closed. */
  validate(raw: string): Promise<string | null>;
  /** Last settled result for `raw`, or undefined while unknown/in flight. */
  peek(raw: string): string | null | undefined;
  has(raw: string): boolean;
}

/**
 * Per-raw-candidate async validation cache. Only `{ valid: true }` with a
 * non-empty string `canonical` becomes a link; missing command is skipped
 * without caching a fake result, while throw/rejection/malformed/invalid
 * answers are cached as plain-text failures. In-flight calls are deduplicated.
 */
export function createAddressValidationCache(
  client: AddressValidationClient | Pick<VaultCoreClient, "addressValidate">,
): AddressValidationCache {
  const pending = new Map<string, Promise<string | null>>();
  const settled = new Map<string, string | null>();

  async function run(raw: string): Promise<string | null> {
    let validate: AddressValidationClient["addressValidate"];
    try {
      validate = (client as AddressValidationClient).addressValidate;
    } catch {
      return null;
    }
    if (typeof validate !== "function") {
      return null;
    }
    let response: unknown;
    try {
      response = await validate.call(client, { address: raw });
    } catch {
      return null;
    }
    if (typeof response !== "object" || response === null) {
      return null;
    }
    const answer = response as { valid?: unknown; canonical?: unknown };
    if (answer.valid !== true) {
      return null;
    }
    if (typeof answer.canonical !== "string") {
      return null;
    }
    const canonical = answer.canonical.trim();
    return canonical.length > 0 ? canonical : null;
  }

  return {
    validate(raw: string): Promise<string | null> {
      const cached = pending.get(raw);
      if (cached) {
        return cached;
      }
      let validate: unknown;
      try {
        validate = (client as AddressValidationClient).addressValidate;
      } catch {
        validate = undefined;
      }
      if (typeof validate !== "function") {
        // Fail closed without caching a fabricated result.
        return Promise.resolve(null);
      }
      const promise = run(raw)
        .catch(() => null)
        .then((result) => {
          settled.set(raw, result);
          return result;
        });
      pending.set(raw, promise);
      return promise;
    },
    peek(raw: string): string | null | undefined {
      return settled.get(raw);
    },
    has(raw: string): boolean {
      return pending.has(raw);
    },
  };
}

export type AddressMessageRoute =
  | { kind: "current" }
  | { kind: "self" }
  | { kind: "open"; address: string; relation: Relation }
  | { kind: "new"; address: string };

/**
 * Resolves the address sheet's Send message action against local read-only
 * state only: the current peer short-circuits to close, an existing visible
 * conversation (conversationList) opens directly, a locally blocked peer
 * (blockList({ localOnly: true })) opens ChatScreen with relation "blocked" so
 * its existing blocked notice handles presentation, and anything unknown
 * (including read failures/missing commands) falls back to New chat with the
 * canonical address prefilled. This never calls `directoryLookup`,
 * `requestList` (network) or any network command.
 *
 * Legacy gap: inbound pending requests are only available via the networked
 * requestList and hidden_at conversations have no local read-only list
 * interface, so both are treated as unknown and route to prefilled New chat.
 */
export async function resolveAddressMessageRoute(input: {
  core: Pick<VaultCoreClient, "conversationList" | "blockList">;
  target: string;
  ownAddress?: string;
  currentPeerAddress?: string;
}): Promise<AddressMessageRoute> {
  const target = input.target.trim();
  const normalizedTarget = normalizePeerAddress(target);
  if (!normalizedTarget) {
    return { kind: "new", address: target };
  }
  if (
    input.currentPeerAddress &&
    normalizePeerAddress(input.currentPeerAddress) === normalizedTarget
  ) {
    return { kind: "current" };
  }
  if (
    isUsableOwnAddress(input.ownAddress) &&
    normalizePeerAddress(input.ownAddress ?? "") === normalizedTarget
  ) {
    return { kind: "self" };
  }
  let conversations: Awaited<
    ReturnType<VaultCoreClient["conversationList"]>
  >["conversations"] | null = null;
  try {
    if (typeof input.core.conversationList === "function") {
      const list = await input.core.conversationList();
      if (list && Array.isArray(list.conversations)) {
        conversations = list.conversations;
      }
    }
  } catch {
    conversations = null;
  }
  if (conversations) {
    const match = conversations.find(
      (conversation) =>
        normalizePeerAddress(conversation.address) === normalizedTarget,
    );
    if (match) {
      return {
        kind: "open",
        address: match.address,
        relation: match.relation,
      };
    }
  }
  // Locally blocked peers are hidden from conversationList; the offline local
  // block list is the authoritative local read-only source for those.
  if (typeof input.core.blockList === "function") {
    try {
      const list = await input.core.blockList({ localOnly: true });
      const blocked = Array.isArray(list?.blocks)
        ? list.blocks.some(
            (row) => normalizePeerAddress(row.address) === normalizedTarget,
          )
        : false;
      if (blocked) {
        return { kind: "open", address: target, relation: "blocked" };
      }
    } catch {
      // Local block list unavailable: fail through to prefilled New chat.
    }
  }
  return { kind: "new", address: target };
}
