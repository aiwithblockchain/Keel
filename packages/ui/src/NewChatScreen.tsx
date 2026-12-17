import { useEffect, useRef, useState } from "react";

import type { CommandError, Relation } from "@keel/contracts";

import { newClientId, shortAddress } from "./chats.ts";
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
 * CH-03 new chat, a two-step wizard inside the Chats stack (§1.3): find the
 * address, then write and send the request. Step 1 checks the address with an
 * exact `directory_lookup` (no suggestions) and canonicalizes it; Step 2 sends
 * the first message as a message request with `message_send` and opens the
 * conversation in the `requested` state, where CH-02 locks further sends until
 * the peer accepts. Client ids are reused across retries of the same canonical
 * address + text so a resend cannot duplicate the request.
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
  const [step, setStep] = useState<1 | 2>(1);
  const [address, setAddress] = useState("");
  const [text, setText] = useState("");
  const [resolvedAddress, setResolvedAddress] = useState("");
  const [busy, setBusy] = useState<"checking" | "sending" | null>(null);
  const [error, setError] = useState("");
  /** Scan QR renders only where the platform can actually scan. */
  const [scanEntry, setScanEntry] = useState(false);
  const addressRef = useRef<HTMLInputElement | null>(null);
  const messageRef = useRef<HTMLInputElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);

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

  // A scan fills the address field and clears the previous outcome, staying on
  // Step 1; the caller consumes the value so the overlay closing twice cannot
  // write it twice.
  useEffect(() => {
    if (scannedAddress === null) {
      return;
    }
    setAddress(scannedAddress);
    setStep(1);
    setResolvedAddress("");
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

  // Each step starts at the top; moving to Step 2 focuses the message field.
  // Returning to Step 1 never forces the keyboard open.
  useEffect(() => {
    const content = contentRef.current;
    if (content) {
      content.scrollTop = 0;
    }
    if (step === 2) {
      messageRef.current?.focus();
    }
  }, [step]);

  function handleBack(): boolean | void {
    if (busy === "sending") {
      return onBack();
    }
    if (step === 2) {
      setStep(1);
      setResolvedAddress("");
      setError("");
      return;
    }
    return onBack();
  }

  const onBackRef = useRef<() => boolean | void>(handleBack);
  useEffect(() => {
    onBackRef.current = handleBack;
  });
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
  const ready = text.trim().length > 0 && !overLimit;
  const addressReady = address.trim().length > 0;

  function changeAddress() {
    if (busy) {
      return;
    }
    setStep(1);
    setResolvedAddress("");
    setError("");
  }

  function shareAddress() {
    if (busy) {
      return;
    }
    onShareAddress?.();
  }

  async function paste() {
    if (busy) {
      return;
    }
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

  function describeLookup(failure: unknown): string {
    switch ((failure as CommandError | null)?.code) {
      case "INVALID_INPUT":
        return t.newChat.invalidAddress;
      case "NETWORK":
        return t.newChat.networkError;
      default:
        return t.newChat.checkFailed;
    }
  }

  async function goNext() {
    const addr = address.trim();
    if (!addr || busy) {
      return;
    }
    setBusy("checking");
    setError("");
    try {
      const lookup = await core.directoryLookup({ address: addr });
      if (!mounted.current) {
        return;
      }
      if (!lookup.exists) {
        setError(t.newChat.notFound);
        setBusy(null);
        return;
      }
      // Everything after the directory check uses its canonical form, so a
      // pasted display-case (uppercase) address never creates a second key.
      setResolvedAddress(lookup.address);
      setStep(2);
      setBusy(null);
      setError("");
    } catch (failure) {
      if (mounted.current) {
        setError(describeLookup(failure));
        setBusy(null);
      }
    }
  }

  async function start() {
    if (
      busy ||
      step !== 2 ||
      !resolvedAddress ||
      !ready ||
      overLimit
    ) {
      return;
    }
    const to = resolvedAddress;
    const body = text;
    setBusy("sending");
    setError("");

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

  const steps = (
    <ol className="new-chat-steps" aria-label={t.newChat.stepNavLabel}>
      {step === 1 ? (
        <li className="new-chat-step active" aria-current="step">
          <span className="num" aria-hidden="true">
            1
          </span>
          <span>{t.newChat.stepFindAddress}</span>
        </li>
      ) : (
        <li className="new-chat-step done">
          <span className="num" aria-hidden="true">
            ✓
          </span>
          <span>{t.newChat.stepFindAddress}</span>
          <span className="sr"> ({t.newChat.stepCompleted})</span>
        </li>
      )}
      <li className="line" role="presentation" aria-hidden="true" />
      {step === 2 ? (
        <li className="new-chat-step active" aria-current="step">
          <span className="num" aria-hidden="true">
            2
          </span>
          <span>{t.newChat.stepSendMessage}</span>
        </li>
      ) : (
        <li className="new-chat-step">
          <span className="num" aria-hidden="true">
            2
          </span>
          <span>{t.newChat.stepSendMessage}</span>
        </li>
      )}
    </ol>
  );

  return (
    <div className="page">
      <div className="chats-head">
        <button
          className="icon-btn"
          type="button"
          aria-label={t.back}
          onClick={() => handleBack()}
        >
          ←
        </button>
        <h1>{t.newChat.title}</h1>
      </div>
      <div className="content new-chat" ref={contentRef}>
        {steps}

        {step === 1 ? (
          <>
            <p className="ob-lede new-chat-lede">{t.newChat.lede}</p>

            <div className="new-chat-group">
              <div className="field">
                <div className="new-chat-label">
                  <label htmlFor="keel-new-address">
                    {t.newChat.addressLabel}
                  </label>
                  <span className="new-chat-req">{t.newChat.required}</span>
                </div>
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
                  enterKeyHint="next"
                  disabled={busy !== null}
                  aria-required="true"
                  aria-invalid={error ? true : undefined}
                  aria-describedby={
                    error
                      ? "keel-new-address-error"
                      : "keel-new-address-hint"
                  }
                  onChange={(event) => {
                    setAddress(event.target.value);
                    setResolvedAddress("");
                    setError("");
                  }}
                  onKeyDown={(event) => {
                    if (
                      event.key === "Enter" &&
                      event.keyCode !== 229 &&
                      !event.nativeEvent.isComposing
                    ) {
                      event.preventDefault();
                      void goNext();
                    }
                  }}
                />
              </div>

              {canPaste || scanEntry ? (
                <div className="new-chat-actions">
                  {canPaste ? (
                    <button
                      className="secondary"
                      type="button"
                      disabled={busy !== null}
                      onClick={() => void paste()}
                    >
                      {t.newChat.paste}
                    </button>
                  ) : null}
                  {scanEntry ? (
                    <button
                      className="secondary"
                      type="button"
                      disabled={busy !== null}
                      onClick={() => {
                        // A fixed overlay would sit under the keyboard; put it
                        // away before the camera layer takes the screen.
                        addressRef.current?.blur();
                        onScanRequest?.();
                      }}
                    >
                      {t.newChat.scan}
                    </button>
                  ) : null}
                </div>
              ) : null}

              {error ? (
                <p
                  className="hint bad"
                  role="alert"
                  id="keel-new-address-error"
                >
                  {error}
                </p>
              ) : (
                <p className="hint new-chat-address-hint" id="keel-new-address-hint">
                  {t.newChat.hint}
                </p>
              )}
            </div>

            <div className="new-chat-cta-group">
              <button
                className={`primary${busy !== null || !addressReady ? " disabled" : ""}`}
                type="button"
                disabled={busy !== null || !addressReady}
                aria-describedby="keel-new-continue-hint"
                onClick={() => void goNext()}
              >
                {busy === "checking" ? t.newChat.checking : t.continue}
              </button>
              <p
                className="new-chat-cta-hint"
                id="keel-new-continue-hint"
                hidden={addressReady}
              >
                {t.newChat.continueHint}
              </p>
            </div>

            <div className="new-chat-share-block">
              <div className="divider" aria-hidden="true" />
              <p className="new-chat-share-prompt">{t.newChat.sharePrompt}</p>
              <p className="hint new-chat-share-hint">
                {t.newChat.shareHint}
              </p>
              <button
                className="ghost new-chat-share"
                type="button"
                disabled={busy !== null}
                onClick={shareAddress}
              >
                <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
                  <path d="M12 15V4" />
                  <path d="M8 8l4-4 4 4" />
                  <path d="M5 14v5a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-5" />
                </svg>
                <span>{t.newChat.shareAddress}</span>
              </button>
            </div>
          </>
        ) : (
          <>
            <div className="new-chat-recipient">
              <div className="new-chat-recipient-text">
                <span className="k">{t.newChat.toLabel}</span>
                <span className="addr mono">
                  {shortAddress(resolvedAddress)}
                </span>
              </div>
              <button
                className="new-chat-edit"
                type="button"
                aria-label={t.newChat.changeAddressAria}
                disabled={busy !== null}
                onClick={changeAddress}
              >
                {t.newChat.changeAddress}
              </button>
            </div>

            <div className="new-chat-group">
              <div className="field">
                <div className="new-chat-label">
                  <label htmlFor="keel-first-message">
                    {t.newChat.messageLabel}
                  </label>
                  <span className="new-chat-req">{t.newChat.required}</span>
                </div>
                <input
                  id="keel-first-message"
                  ref={messageRef}
                  value={text}
                  placeholder={t.newChat.messagePlaceholder}
                  enterKeyHint="send"
                  autoComplete="off"
                  autoCapitalize="sentences"
                  spellCheck={false}
                  aria-required="true"
                  aria-invalid={error || overLimit ? true : undefined}
                  aria-describedby={`keel-first-message-note${
                    textState !== "normal"
                      ? " keel-first-message-limit"
                      : ""
                  }${error ? " keel-first-message-error" : ""}`}
                  onChange={(event) => {
                    setText(event.target.value);
                    setError("");
                  }}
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

              <p className="hint new-chat-note" id="keel-first-message-note">
                {t.newChat.requestNote}
              </p>

              {textState !== "normal" ? (
                <p
                  className={`composer-limit${overLimit ? " over" : ""}`}
                  id="keel-first-message-limit"
                  role="status"
                  aria-live="polite"
                >
                  {overLimit
                    ? t.chat.textTooLong(firstLimitKib)
                    : t.chat.textNearLimit(firstLimitKib)}
                </p>
              ) : null}
            </div>

            <div className="new-chat-cta-group">
              {error ? (
                <p
                  className="hint bad"
                  role="alert"
                  id="keel-first-message-error"
                >
                  {error}
                </p>
              ) : null}
              <button
                className={`primary new-chat-send${busy !== null || !ready ? " disabled" : ""}`}
                type="button"
                disabled={busy !== null || !ready}
                aria-describedby="keel-new-send-hint"
                onClick={() => void start()}
              >
                {busy === "sending"
                  ? t.newChat.sending
                  : t.newChat.sendRequest}
              </button>
              <p
                className="new-chat-cta-hint"
                id="keel-new-send-hint"
                hidden={text.trim().length > 0 || overLimit}
              >
                {t.newChat.sendHint}
              </p>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
