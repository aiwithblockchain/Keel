import { useEffect, useRef, useState } from "react";

import type { CommandError, Relation } from "@keel/contracts";

import { newClientId } from "./chats.ts";
import {
  MAX_FIRST_REQUEST_TEXT_BYTES,
  composerEnterAction,
  composerTextState,
  textByteLength,
} from "./chatText.ts";
import type { Strings } from "./i18n.ts";
import { usePlatform } from "./PlatformProvider.tsx";
import { scanEntryAvailable } from "./scan.ts";
import type { VaultCoreClient } from "./types.ts";

/**
 * CH-03 new chat, a full-screen subpage inside the Chats stack (§1.3). The
 * address is checked with an exact `directory_lookup` (no suggestions); the
 * first message then goes out as a message request with `message_send` and
 * the conversation opens in the `requested` state, where CH-02 locks further
 * sends until the peer accepts. Client ids are reused across retries of the
 * same address + text so a resend cannot duplicate the request.
 */
export function NewChatScreen({
  core,
  t,
  onBack,
  onShareAddress,
  onOpenConversation,
  onScanRequest,
  scannedAddress = null,
  onScannedConsumed,
  addressFocusRequest = 0,
}: {
  core: VaultCoreClient;
  t: Strings;
  /** Full-screen subpage back: returns to the Chats list and clears the draft. */
  onBack: () => boolean | void;
  /** Opens the existing account page Copy / Show QR entry, draft preserved. */
  onShareAddress?: () => void;
  onOpenConversation: (address: string, relation: Relation) => void;
  /** Asks the app root to open the scan overlay above the tab bar. */
  onScanRequest?: () => void;
  /** Address produced by a scan; written into the field once, then consumed. */
  scannedAddress?: string | null;
  onScannedConsumed?: () => void;
  /** Bumped when the manual-entry path should focus the address field. */
  addressFocusRequest?: number;
}) {
  const [address, setAddress] = useState("");
  const [text, setText] = useState("");
  const [busy, setBusy] = useState<"checking" | "sending" | null>(null);
  const [error, setError] = useState("");
  /** Scan QR renders only where the platform can actually scan. */
  const [scanEntry, setScanEntry] = useState(false);
  const addressRef = useRef<HTMLInputElement | null>(null);

  const platform = usePlatform();
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    let alive = true;
    void scanEntryAvailable(platform, core).then((available) => {
      if (alive && available) {
        setScanEntry(true);
      }
    });
    return () => {
      alive = false;
    };
  }, [platform, core]);

  // A scan fills the address field and clears the previous outcome; the caller
  // consumes the value so the overlay closing twice cannot write it twice.
  useEffect(() => {
    if (scannedAddress === null) {
      return;
    }
    setAddress(scannedAddress);
    setError("");
    setBusy(null);
    onScannedConsumed?.();
  }, [scannedAddress, onScannedConsumed]);

  // Edge-triggered: a page remounted after a lock starts with the current tick
  // already seen, so it must not focus (and raise the keyboard) on its own.
  const lastFocusRequest = useRef(addressFocusRequest);
  useEffect(() => {
    if (addressFocusRequest === lastFocusRequest.current) {
      return;
    }
    lastFocusRequest.current = addressFocusRequest;
    addressRef.current?.focus();
  }, [addressFocusRequest]);

  const onBackRef = useRef(onBack);
  useEffect(() => {
    onBackRef.current = onBack;
  }, [onBack]);
  useEffect(
    () =>
      platform.subscribeBackButton(() => {
        return onBackRef.current() !== false;
      }),
    [platform],
  );

  const ticket = useRef<{ address: string; text: string; id: string } | null>(
    null,
  );
  /** Active IME composition; WKWebView's isComposing flag alone is unreliable. */
  const composingRef = useRef(false);

  const canPaste = typeof platform.readClipboardText === "function";
  // The first message to a stranger is a request: the server caps its
  // ciphertext at 4 KiB, which is ~3.7 KiB of UTF-8 plaintext. That cap is
  // stricter than the 15 KiB conversation limit, so it governs here.
  const firstLimitKib =
    Math.round((MAX_FIRST_REQUEST_TEXT_BYTES / 1024) * 10) / 10;
  const textState = composerTextState(
    textByteLength(text),
    MAX_FIRST_REQUEST_TEXT_BYTES,
  );
  const overLimit = textState === "over";
  const ready =
    address.trim().length > 0 && text.trim().length > 0 && !overLimit;

  async function paste() {
    try {
      const clipboard = await platform.readClipboardText?.();
      const value = clipboard?.trim();
      if (value) {
        setAddress(value);
        setError("");
      } else {
        setError(t.newChat.pasteEmpty);
      }
    } catch {
      setError(t.newChat.pasteFailed);
    }
  }

  function describe(failure: unknown): string {
    switch ((failure as CommandError | null)?.code) {
      case "INVALID_INPUT":
        return t.newChat.invalidAddress;
      case "NETWORK":
        return t.newChat.networkError;
      default:
        return t.newChat.failed;
    }
  }

  async function start() {
    if (busy || !ready || overLimit) {
      return;
    }
    let to = address.trim();
    const body = text;
    setBusy("checking");
    setError("");
    try {
      const lookup = await core.directoryLookup({ address: to });
      if (!lookup.exists) {
        if (mounted.current) {
          setError(t.newChat.notFound);
          setBusy(null);
        }
        return;
      }
      // Everything after the lookup uses the directory's canonical form, so a
      // pasted display-case (uppercase) address never creates a second key.
      to = lookup.address;
    } catch (failure) {
      if (mounted.current) {
        setError(describe(failure));
        setBusy(null);
      }
      return;
    }

    // The user can leave while the lookup is in flight; a page that is gone
    // must not send the first message.
    if (!mounted.current) {
      return;
    }

    let clientId: string;
    const pending = ticket.current;
    if (pending && pending.address === to && pending.text === body) {
      clientId = pending.id;
    } else {
      const generated = newClientId();
      if (!generated) {
        if (mounted.current) {
          setError(t.newChat.failed);
          setBusy(null);
        }
        return;
      }
      clientId = generated;
      ticket.current = { address: to, text: body, id: clientId };
    }

    if (mounted.current) {
      setBusy("sending");
    }
    try {
      const response = await core.messageSend({
        to,
        clientId,
        kind: "text",
        text: body,
      });
      // A retried clientId returns the stored row; a terminal failure is not
      // a successful send. The catch below routes a persisted row to CH-02,
      // where it can be retried.
      if (response.status === "failed" || response.status === "expired") {
        throw { code: "SEND_FAILED" };
      }
      ticket.current = null;
      if (mounted.current) {
        onOpenConversation(to, "requested");
      }
    } catch {
      // A row that made it to disk is retried from CH-02; otherwise keep the
      // text and the same client id so the next tap is not a duplicate.
      const persisted = await core
        .messageList({ address: to, limit: 1 })
        .then((page) =>
          page.messages.some(
            (message) => message.direction === "out" && message.text === body,
          ),
        )
        .catch(() => false);
      if (persisted) {
        ticket.current = null;
        if (mounted.current) {
          onOpenConversation(to, "requested");
        }
        return;
      }
      if (mounted.current) {
        setError(t.newChat.failed);
        setBusy(null);
      }
    }
  }

  return (
    <div className="page">
      <div className="chats-head">
        <button
          className="icon-btn"
          type="button"
          aria-label={t.back}
          onClick={() => onBack()}
        >
          ←
        </button>
        <h1>{t.newChat.title}</h1>
      </div>
      <div className="content new-chat">
        <p className="ob-lede new-chat-lede">{t.newChat.lede}</p>

        <div className="field">
          <label htmlFor="keel-new-address">{t.newChat.addressLabel}</label>
          <input
            id="keel-new-address"
            ref={addressRef}
            value={address}
            placeholder={t.newChat.addressPlaceholder}
            spellCheck={false}
            autoCapitalize="none"
            autoCorrect="off"
            autoComplete="off"
            inputMode="text"
            onChange={(event) => setAddress(event.target.value)}
          />
        </div>

        {canPaste || scanEntry ? (
          <div className="new-chat-actions">
            {canPaste ? (
              <button
                className="secondary"
                type="button"
                onClick={() => void paste()}
              >
                {t.newChat.paste}
              </button>
            ) : null}
            {scanEntry ? (
              <button
                className="secondary"
                type="button"
                onClick={() => {
                  // A fixed overlay would sit under the keyboard; put it away
                  // before the camera layer takes the screen.
                  addressRef.current?.blur();
                  onScanRequest?.();
                }}
              >
                {t.newChat.scan}
              </button>
            ) : null}
          </div>
        ) : null}

        <div className="field">
          <label htmlFor="keel-first-message">{t.newChat.messageLabel}</label>
          <input
            id="keel-first-message"
            value={text}
            placeholder={t.newChat.messagePlaceholder}
            enterKeyHint="send"
            autoComplete="off"
            autoCapitalize="sentences"
            spellCheck={false}
            onChange={(event) => setText(event.target.value)}
            onCompositionStart={() => {
              composingRef.current = true;
            }}
            onCompositionEnd={() => {
              composingRef.current = false;
            }}
            onBlur={() => {
              // A compositionend lost to focus changes must not strand the flag.
              composingRef.current = false;
            }}
            onKeyDown={(event) => {
              const action = composerEnterAction(
                {
                  key: event.key,
                  shiftKey: event.shiftKey,
                  keyCode: event.keyCode,
                  isComposing: event.nativeEvent.isComposing,
                },
                composingRef.current,
              );
              if (action === "send") {
                void start();
              }
            }}
          />
        </div>

        <p className="hint new-chat-note">{t.newChat.requestNote}</p>

        {error ? (
          <p className="lock-error" role="alert">
            {error}
          </p>
        ) : null}

        {textState !== "normal" ? (
          <p
            className={`composer-limit${overLimit ? " over" : ""}`}
            role="status"
            aria-live="polite"
          >
            {overLimit
              ? t.chat.textTooLong(firstLimitKib)
              : t.chat.textNearLimit(firstLimitKib)}
          </p>
        ) : null}

        <button
          className={`primary${busy || !ready ? " disabled" : ""}`}
          type="button"
          disabled={busy !== null || !ready}
          onClick={() => void start()}
        >
          {busy === "checking"
            ? t.newChat.checking
            : busy === "sending"
              ? t.newChat.sending
              : t.newChat.sendRequest}
        </button>
        <p className="hint">{t.newChat.hint}</p>
        <button
          className="ghost new-chat-share"
          type="button"
          onClick={() => onShareAddress?.()}
        >
          {t.newChat.shareAddress}
        </button>
      </div>
    </div>
  );
}
