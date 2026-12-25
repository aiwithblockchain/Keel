import {
  Fragment,
  useEffect,
  useMemo,
  useState,
} from "react";

import type { VaultCoreClient } from "./types.ts";
import {
  createAddressValidationCache,
  tokenizeMessageText,
  type AddressValidationCache,
  type LinkTarget,
} from "./messageLinks.ts";

/**
 * Renders message body/caption text with two inline link kinds:
 * - explicit http(s) URLs (already tokenized/validated synchronously)
 * - `kl1…` candidates, which only turn into links after the kernel's
 *   `addressValidate` confirms `{ valid: true, canonical }` asynchronously.
 * Missing/rejected/invalid validation stays plain text (fail closed).
 *
 * The links are inline `<button role="link">` elements, not anchors; a click
 * opens the confirmation sheet through `onOpenLink`. Pointer events are left
 * to bubble so the message's existing long-press Copy menu still works.
 */
export function MessageText({
  text,
  core,
  validation,
  suppressClick,
  onOpenLink,
}: {
  text: string;
  core: Pick<VaultCoreClient, "addressValidate">;
  /** Shared per-page cache; a local cache is used when omitted. */
  validation?: AddressValidationCache;
  /** True right after the message long-press menu opened. */
  suppressClick?: () => boolean;
  onOpenLink: (link: LinkTarget, trigger?: HTMLElement | null) => void;
}) {
  const fallbackCache = useMemo(
    () => createAddressValidationCache(core),
    [core],
  );
  const cache = validation ?? fallbackCache;
  const segments = useMemo(() => tokenizeMessageText(text), [text]);
  const [canonicals, setCanonicals] = useState<
    Record<string, string | null>
  >({});

  useEffect(() => {
    let alive = true;
    for (const segment of segments) {
      if (segment.kind !== "addressCandidate") {
        continue;
      }
      const raw = segment.text;
      const cached = cache.peek(raw);
      if (cached !== undefined) {
        // A validation that settled after render (or between render and
        // effect) must still promote locally; null keeps plain text.
        if (typeof cached === "string" && cached.length > 0) {
          setCanonicals((current) =>
            current[raw] === cached ? current : { ...current, [raw]: cached },
          );
        }
        continue;
      }
      void cache.validate(raw).then((canonical) => {
        if (!alive) {
          return;
        }
        setCanonicals((current) =>
          current[raw] === canonical
            ? current
            : { ...current, [raw]: canonical },
        );
      });
    }
    return () => {
      alive = false;
    };
  }, [segments, cache]);

  return (
    <>
      {segments.map((segment, index) => {
        if (segment.kind === "text") {
          return (
            <Fragment key={`text-${index}`}>{segment.text}</Fragment>
          );
        }
        if (segment.kind === "url") {
          return (
            <button
              key={`url-${index}`}
              className="message-link"
              type="button"
              role="link"
              onClick={(event) => {
                if (suppressClick?.()) {
                  return;
                }
                onOpenLink(
                  {
                    kind: "url",
                    raw: segment.raw,
                    href: segment.href,
                    host: segment.host,
                  },
                  event.currentTarget,
                );
              }}
            >
              {segment.text}
            </button>
          );
        }
        const cached = cache.peek(segment.text);
        const canonical =
          cached !== undefined ? cached : canonicals[segment.text];
        if (typeof canonical !== "string" || canonical.length === 0) {
          return (
            <Fragment key={`address-${index}`}>{segment.text}</Fragment>
          );
        }
        return (
          <button
            key={`address-${index}`}
            className="message-link"
            type="button"
            role="link"
            onClick={(event) => {
              if (suppressClick?.()) {
                return;
              }
              onOpenLink(
                {
                  kind: "address",
                  raw: segment.text,
                  canonical,
                },
                event.currentTarget,
              );
            }}
          >
            {segment.text}
          </button>
        );
      })}
    </>
  );
}
