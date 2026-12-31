import {
  useEffect,
  useRef,
  useState,
  type RefObject,
} from "react";

import type { Relation } from "@keel/contracts";

import { displayAddress } from "./chats.ts";
import type { Strings } from "./i18n.ts";
import {
  normalizePeerAddress,
} from "./newChatFlow.ts";
import {
  isUsableOwnAddress,
  resolveAddressMessageRoute,
  type LinkTarget,
} from "./messageLinks.ts";
import { copyAddressText } from "./settingsAddress.ts";
import type { VaultCoreClient } from "./types.ts";

/**
 * Confirmation sheet for one recognised message link. Addresses offer
 * Send message / Copy address / Cancel (own or unknown own address keeps only
 * Copy / Cancel); URLs offer Open / Copy link / Cancel. The complete host
 * (URL.host) and URL (URL.href) are shown without truncation, and opening
 * goes only through `core.openExternal(href)`.
 */
export function MessageLinkSheet({
  core,
  t,
  link,
  ownAddress = "",
  currentPeerAddress = "",
  onClose,
  onOpenExistingConversation,
  onNewChatWithAddress,
  onToast,
  dialogRef,
}: {
  core: VaultCoreClient;
  t: Strings;
  link: LinkTarget;
  /** Empty/unknown own address fails closed: no Send message, no own note. */
  ownAddress?: string;
  currentPeerAddress?: string;
  onClose: () => void;
  onOpenExistingConversation?: (
    address: string,
    relation?: Relation,
  ) => void;
  onNewChatWithAddress?: (address: string) => void;
  /** Existing Toast channel (role="status"); fires only on copy success. */
  onToast?: (message: string) => void;
  dialogRef?: RefObject<HTMLDivElement | null>;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const mountedRef = useRef(true);
  const closedRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    closedRef.current = false;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    setBusy(false);
    setError("");
    mountedRef.current = true;
    closedRef.current = false;
  }, [link]);

  function isCurrent() {
    return (
      mountedRef.current &&
      !closedRef.current
    );
  }

  function close(): void {
    closedRef.current = true;
    onClose();
  }

  const hasOwnAddress = isUsableOwnAddress(ownAddress);
  const isOwnAddress =
    link.kind === "address" &&
    hasOwnAddress &&
    normalizePeerAddress(link.canonical) === normalizePeerAddress(ownAddress);
  const showSendMessage =
    link.kind === "address" && hasOwnAddress && !isOwnAddress;

  async function handleMessage(): Promise<void> {
    if (link.kind !== "address" || busy || !showSendMessage) {
      return;
    }
    const target = link.canonical;
    if (
      currentPeerAddress.trim().length > 0 &&
      normalizePeerAddress(target) === normalizePeerAddress(currentPeerAddress)
    ) {
      // Already in this conversation: just close the sheet.
      close();
      return;
    }
    setBusy(true);
    setError("");
    try {
      const route = await resolveAddressMessageRoute({
        core,
        target,
        ownAddress,
        currentPeerAddress,
      });
      if (!isCurrent()) {
        return;
      }
      switch (route.kind) {
        case "self":
        case "current":
          close();
          return;
        case "open":
          close();
          onOpenExistingConversation?.(route.address, route.relation);
          return;
        case "new":
          close();
          onNewChatWithAddress?.(route.address);
          return;
      }
    } catch {
      // Fail safe: unknown routing opens New chat with the canonical address
      // prefilled; the user still presses Continue themselves.
      if (!isCurrent()) {
        return;
      }
      close();
      onNewChatWithAddress?.(target);
    }
  }

  async function handleOpenUrl(): Promise<void> {
    if (link.kind !== "url" || busy) {
      return;
    }
    setBusy(true);
    setError("");
    try {
      const open = core.openExternal;
      if (typeof open !== "function") {
        throw new Error("openExternal unavailable");
      }
      await open.call(core, link.href);
      if (!isCurrent()) {
        return;
      }
      // Success closes without an in-app Toast; the system takes over.
      close();
    } catch {
      if (!isCurrent()) {
        return;
      }
      setBusy(false);
      setError(t.messageLink.openFailed);
    }
  }

  async function handleCopyAddress(): Promise<void> {
    if (link.kind !== "address" || busy) {
      return;
    }
    setError("");
    let copied = false;
    try {
      copied = (await copyAddressText(link.canonical)) === "copied";
    } catch {
      copied = false;
    }
    if (!isCurrent()) {
      return;
    }
    if (copied) {
      close();
      onToast?.(t.profile.addressCopied);
      return;
    }
    setError(t.profile.copyFailed);
  }

  async function handleCopyLink(): Promise<void> {
    if (link.kind !== "url" || busy) {
      return;
    }
    setError("");
    let copied = false;
    try {
      copied = (await copyAddressText(link.href)) === "copied";
    } catch {
      copied = false;
    }
    if (!isCurrent()) {
      return;
    }
    if (copied) {
      close();
      onToast?.(t.messageLink.linkCopied);
      return;
    }
    setError(t.messageLink.copyLinkFailed);
  }

  const title =
    link.kind === "address"
      ? t.messageLink.addressTitle
      : t.messageLink.linkTitle;

  return (
    <div
      ref={dialogRef}
      className="sheet-wrap show"
      role="dialog"
      aria-modal="true"
      aria-labelledby="message-link-title"
    >
      <div className="sheet sheet-dock message-link-sheet">
        <div className="sheet-handle" aria-hidden="true" />
        <div className="sheet-head">
          <h2 id="message-link-title">{title}</h2>
          <button
            className="ghost"
            type="button"
            data-native-close
            aria-label={t.close}
            onClick={close}
          >
            {t.close}
          </button>
        </div>
        {link.kind === "address" ? (
          <>
            <div className="dock-group-card message-link-card">
              <p className="message-link-value mono">
                {displayAddress(link.canonical)}
              </p>
            </div>
            {isOwnAddress ? (
              <p className="hint message-link-own">
                {t.messageLink.ownAddressNote}
              </p>
            ) : null}
          </>
        ) : (
          <dl className="dock-group-card message-link-details">
            <div className="message-link-detail">
              <dt>{t.messageLink.hostLabel}</dt>
              <dd className="message-link-value mono">{link.host}</dd>
            </div>
            <div className="message-link-detail">
              <dt>{t.messageLink.urlLabel}</dt>
              <dd className="message-link-value mono">{link.href}</dd>
            </div>
          </dl>
        )}
        {error ? (
          <p className="message-link-error" role="alert">
            {error}
          </p>
        ) : null}
        <div className="settings-actions message-link-actions">
          {link.kind === "address" ? (
            showSendMessage ? (
              <>
                <button
                  className="primary"
                  type="button"
                  disabled={busy}
                  aria-busy={busy ? true : undefined}
                  onClick={() => void handleMessage()}
                >
                  {t.messageLink.sendMessage}
                </button>
                <button
                  className="secondary"
                  type="button"
                  disabled={busy}
                  onClick={() => void handleCopyAddress()}
                >
                  {t.profile.copyAddress}
                </button>
              </>
            ) : (
              <button
                className="primary"
                type="button"
                disabled={busy}
                onClick={() => void handleCopyAddress()}
              >
                {t.profile.copyAddress}
              </button>
            )
          ) : (
            <>
              <button
                className="primary"
                type="button"
                disabled={busy}
                aria-busy={busy ? true : undefined}
                onClick={() => void handleOpenUrl()}
              >
                {t.messageLink.open}
              </button>
              <button
                className="secondary"
                type="button"
                disabled={busy}
                onClick={() => void handleCopyLink()}
              >
                {t.messageLink.copyLink}
              </button>
            </>
          )}
          <button
            className="ghost message-link-cancel"
            type="button"
            onClick={close}
          >
            {t.report.cancel}
          </button>
        </div>
      </div>
    </div>
  );
}
