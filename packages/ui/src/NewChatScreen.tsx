import {
  useEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react";

import type { CommandError, Relation } from "@keel/contracts";

import { displayAddress, newClientId, shortAddress } from "./chats.ts";
import {
  PENDING_SEND_COMMIT_TIMEOUT_MS,
  sendButtonAction,
  shouldActivateOnClick,
  shouldActivateOnPointerUp,
  startPressGesture,
  type PressGesture,
} from "./clickGuard.ts";
import {
  MAX_FIRST_REQUEST_TEXT_BYTES,
  composerEnterAction,
  composerTextState,
  textByteLength,
} from "./chatText.ts";
import type { Strings } from "./i18n.ts";
import { isAddressCandidate } from "./messageLinks.ts";
import {
  classifySendFailure,
  classifySendResponse,
  readOwnBlockedLocal,
  resolveBlockedCopy,
} from "./newChatFlow.ts";
import { BackIcon } from "./NavIcons.tsx";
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
  prefillAddress,
  prefillToken,
  onPrefillConsumed,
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
  /**
   * Canonical lowercase address supplied by an address-link route. It seeds
   * the editable Step 1 field once via `prefillToken`: no focus, no lookup and
   * no automatic Continue. Invalid/uppercase values are ignored as a plain
   * New chat.
   */
  prefillAddress?: string;
  /** One-shot token; consuming it clears the token so it can never replay. */
  prefillToken?: number;
  onPrefillConsumed?: () => void;
}) {
  const [step, setStep] = useState<1 | 2>(1);
  const [address, setAddress] = useState(() => {
    if (prefillToken === undefined) {
      return "";
    }
    const value = prefillAddress?.trim() ?? "";
    if (
      !value ||
      value !== value.toLowerCase() ||
      !isAddressCandidate(value)
    ) {
      return "";
    }
    return displayAddress(value);
  });
  const [text, setText] = useState("");
  const [resolvedAddress, setResolvedAddress] = useState("");
  const [busy, setBusy] = useState<"checking" | "sending" | null>(null);
  const [error, setError] = useState("");
  /** Scan QR renders only where the platform can actually scan. */
  const [scanEntry, setScanEntry] = useState(false);
  const addressRef = useRef<HTMLInputElement | null>(null);
  const messageRef = useRef<HTMLInputElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const sendGesture = useRef<PressGesture | null>(null);
  const lastSendPointerUp = useRef<number | null>(null);
  const pendingSend = useRef(false);
  const pendingSendTimer = useRef<number | null>(null);
  const pendingCompositionValue = useRef("");
  const committedTextRef = useRef<string | null>(null);
  const restoreComposerFocusRef = useRef(false);

  const platform = usePlatform();
  const mounted = useRef(true);
  const stepRef = useRef(step);
  stepRef.current = step;
  useEffect(() => {
    mounted.current = true;
    const cancelFocusRestore = (event: Event) => {
      if (
        event.type === "pointerdown" &&
        event.target instanceof Element &&
        event.target.closest(".new-chat-send")
      ) {
        return;
      }
      restoreComposerFocusRef.current = false;
    };
    document.addEventListener("pointerdown", cancelFocusRestore, true);
    document.addEventListener("touchmove", cancelFocusRestore, {
      capture: true,
      passive: true,
    });
    document.addEventListener("wheel", cancelFocusRestore, {
      capture: true,
      passive: true,
    });
    document.addEventListener("focusin", cancelFocusRestore, true);
    return () => {
      mounted.current = false;
      clearPendingSend();
      document.removeEventListener("pointerdown", cancelFocusRestore, true);
      document.removeEventListener("touchmove", cancelFocusRestore, true);
      document.removeEventListener("wheel", cancelFocusRestore, true);
      document.removeEventListener("focusin", cancelFocusRestore, true);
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

  // An address-link route carries a fresh one-shot prefillToken. Consume it
  // once: write the uppercase display form into the editable address field,
  // stay on Step 1 and clear prior state. No focus, lookup or Continue runs
  // automatically, and the token is cleared so it can never replay.
  const lastPrefillTokenRef = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (
      prefillToken === undefined ||
      prefillToken === lastPrefillTokenRef.current
    ) {
      return;
    }
    lastPrefillTokenRef.current = prefillToken;
    const value = prefillAddress?.trim() ?? "";
    if (value && value === value.toLowerCase() && isAddressCandidate(value)) {
      setAddress(displayAddress(value));
    } else {
      setAddress("");
    }
    setText("");
    committedTextRef.current = null;
    setStep(1);
    setResolvedAddress("");
    setError("");
    setBusy(null);
    onPrefillConsumed?.();
  }, [prefillAddress, prefillToken, onPrefillConsumed]);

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
    } else {
      restoreComposerFocusRef.current = false;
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

  async function showBlockedError(to: string): Promise<void> {
    // Offline local fact: unknown/read failure falls back to the generic
    // blocked sentence without treating the peer as unblocked.
    const ownBlocked = await readOwnBlockedLocal({
      core,
      canonicalPeer: to,
    });
    if (mounted.current) {
      setError(resolveBlockedCopy({ ownBlocked, copy: t.newChat }));
      setBusy(null);
    }
    restoreComposerFocusIfRequested();
  }

  async function start() {
    const committed = committedTextRef.current;
    committedTextRef.current = null;
    const body = committed ?? text;
    const bodyOverLimit =
      composerTextState(
        textByteLength(body),
        MAX_FIRST_REQUEST_TEXT_BYTES,
      ) === "over";
    if (
      busy ||
      step !== 2 ||
      !resolvedAddress ||
      body.trim().length === 0 ||
      bodyOverLimit
    ) {
      restoreComposerFocusIfRequested();
      return;
    }
    const to = resolvedAddress;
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
        restoreComposerFocusIfRequested();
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
      // A blocked failure takes the dedicated path before any persisted-row
      // probe; only non-blocked failed/expired responses route to CH-02.
      const outcome = classifySendResponse(response);
      if (outcome === "blocked") {
        await showBlockedError(to);
        return;
      }
      if (outcome === "persisted") {
        throw { code: "SEND_FAILED" };
      }
      ticket.current = null;
      restoreComposerFocusRef.current = false;
      if (mounted.current) {
        onOpenConversation(to, "requested");
      }
    } catch (failure) {
      if (classifySendFailure(failure) === "blocked") {
        await showBlockedError(to);
        return;
      }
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
        restoreComposerFocusRef.current = false;
        if (mounted.current) {
          onOpenConversation(to, "requested");
        }
        return;
      }
      if (mounted.current) {
        setError(t.newChat.failed);
        setBusy(null);
      }
      restoreComposerFocusIfRequested();
    }
  }

  const canSendRequest = busy === null && ready;

  function clearPendingSend() {
    pendingSend.current = false;
    pendingCompositionValue.current = "";
    restoreComposerFocusRef.current = false;
    if (pendingSendTimer.current !== null) {
      window.clearTimeout(pendingSendTimer.current);
      pendingSendTimer.current = null;
    }
  }

  function restoreComposerFocusIfRequested() {
    if (!restoreComposerFocusRef.current) {
      return;
    }
    if (!mounted.current || stepRef.current !== 2) {
      restoreComposerFocusRef.current = false;
      return;
    }
    if (document.visibilityState === "hidden") {
      restoreComposerFocusRef.current = false;
      return;
    }
    const element = messageRef.current;
    if (!element || !element.isConnected || element.disabled) {
      restoreComposerFocusRef.current = false;
      return;
    }
    restoreComposerFocusRef.current = false;
    const active = document.activeElement;
    if (active && active !== document.body && active !== element) {
      return;
    }
    element.focus({ preventScroll: true });
  }

  function armPendingSend(initialValue: string) {
    clearPendingSend();
    pendingSend.current = true;
    pendingCompositionValue.current = initialValue;
    pendingSendTimer.current = window.setTimeout(() => {
      pendingSendTimer.current = null;
      const initial = pendingCompositionValue.current;
      const restoreFocus = restoreComposerFocusRef.current;
      if (!takePendingSend()) {
        return;
      }
      if (restoreFocus) {
        restoreComposerFocusRef.current = true;
      }
      // Fail closed: only send when blur replaced the marked value with
      // committed text (compositionend was merely lost). An unchanged DOM
      // value means composition is still uncommitted: never send raw pinyin.
      const current = messageRef.current?.value ?? "";
      if (!current.trim() || current === initial) {
        restoreComposerFocusIfRequested();
        return;
      }
      setText(current);
      setError("");
      committedTextRef.current = current;
      void start();
      restoreComposerFocusIfRequested();
    }, PENDING_SEND_COMMIT_TIMEOUT_MS);
  }

  function takePendingSend(): boolean {
    const pending = pendingSend.current;
    clearPendingSend();
    return pending;
  }

  function activateSend() {
    const action = sendButtonAction(composingRef.current, pendingSend.current);
    if (action === "ignore") {
      return;
    }
    if (action === "commit") {
      const element = messageRef.current;
      if (!element) {
        return;
      }
      armPendingSend(element.value);
      restoreComposerFocusRef.current = true;
      element.blur();
      return;
    }
    void start();
  }

  // Same first-tap guard as ChatScreen's send button and LockScreen's unlock:
  // keep the field focused so the IME does not close and shift the layout;
  // activate on a valid pointerup, keep click for keyboard/assistive use.
  function onSendPointerDown(event: ReactPointerEvent<HTMLButtonElement>) {
    if (!canSendRequest) {
      return;
    }
    event.preventDefault();
    sendGesture.current = startPressGesture(
      event.pointerId,
      event.currentTarget.getBoundingClientRect(),
    );
  }

  function onSendPointerUp(event: ReactPointerEvent<HTMLButtonElement>) {
    if (!canSendRequest) {
      sendGesture.current = null;
      return;
    }
    const gesture = sendGesture.current;
    sendGesture.current = null;
    if (
      !gesture ||
      !shouldActivateOnPointerUp(
        gesture,
        event.pointerId,
        event.clientX,
        event.clientY,
      )
    ) {
      return;
    }
    lastSendPointerUp.current = performance.now();
    activateSend();
  }

  function clearSendGesture() {
    sendGesture.current = null;
  }

  function onSendClick() {
    if (!canSendRequest) {
      return;
    }
    if (!shouldActivateOnClick(lastSendPointerUp.current, performance.now())) {
      return;
    }
    activateSend();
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
          data-native-action="back"
          onClick={() => handleBack()}
        >
          <BackIcon />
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
                    clearPendingSend();
                    composingRef.current = true;
                  }}
                  onCompositionEnd={(event) => {
                    composingRef.current = false;
                    const restoreFocus = restoreComposerFocusRef.current;
                    if (!takePendingSend()) {
                      return;
                    }
                    if (restoreFocus) {
                      restoreComposerFocusRef.current = true;
                    }
                    const committed = event.currentTarget.value;
                    setText(committed);
                    setError("");
                    committedTextRef.current = committed;
                    void start();
                    restoreComposerFocusIfRequested();
                  }}
                  onBlur={() => {
                    // A compositionend lost to focus changes must not strand the flag.
                    // Do not clear pendingSend here: compositionend can follow blur.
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
                onPointerDown={onSendPointerDown}
                onPointerUp={onSendPointerUp}
                onPointerCancel={clearSendGesture}
                onClick={onSendClick}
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
