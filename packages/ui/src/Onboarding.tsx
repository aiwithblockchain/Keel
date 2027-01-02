import { useEffect, useMemo, useReducer, useRef, useState } from "react";
import type { ReactNode, RefObject } from "react";

import type { CommandError, TermsStatus } from "@keel/contracts";
import { TERMS_VERSION } from "@keel/contracts";

import { displayAddress } from "./chats.ts";
import { validateNickname } from "./avatar.ts";
import { isAllowedWordCount, invalidWordPositions } from "./bip39.ts";
import type { Strings } from "./i18n.ts";
import { BackIcon } from "./NavIcons.tsx";
import { PasswordInput } from "./PasswordInput.tsx";
import {
  cancelsPreviewOnBack,
  cancelsPreviewOnUnmount,
  clearsOnBackground,
  defersPreviewResult,
} from "./onboardingLifecycle.ts";
import { applyPasswordFix } from "./onboardingFinalize.ts";
import { MIN_PASSWORD_CHARS, isPasswordLongEnough } from "./password.ts";
import { usePasteMenu } from "./pasteMenu.ts";
import { usePlatform } from "./PlatformProvider.tsx";
import {
  INITIAL_CONSENT,
  canEnterFlow,
  consentNext,
  gateOpenAfterConsent,
  termsAlreadyAccepted,
  type TermsAccept,
} from "./terms.ts";
import type { VaultCoreClient } from "./types.ts";

type Step = 1 | 2 | 3 | 4 | 5;
type Mode = "create" | "import";

type NoticeItemKey = "key" | "receipt" | "expiry" | "duress";

// The four pre-use notices, in the fixed order from the design (§5).
// Icons are inline line-art SVGs; they are decorative and aria-hidden.
const NOTICE_ITEMS: ReadonlyArray<{ key: NoticeItemKey; icon: ReactNode }> = [
  {
    key: "key",
    icon: (
      <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <path d="M2.586 17.414A2 2 0 0 0 2 18.828V21a1 1 0 0 0 1 1h3a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h1a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h.172a2 2 0 0 0 1.414-.586l.814-.814a6.5 6.5 0 1 0-4-4z" />
        <circle cx="16.5" cy="7.5" r=".7" fill="currentColor" />
      </svg>
    ),
  },
  {
    key: "receipt",
    icon: (
      <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <path d="M7.9 20A9 9 0 1 0 4 16.1L2 22Z" />
        <path d="M8 12h8" />
      </svg>
    ),
  },
  {
    key: "expiry",
    icon: (
      <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <path d="M5 22h14" />
        <path d="M5 2h14" />
        <path d="M17 22v-4.172a2 2 0 0 0-.586-1.414L12 12l-4.414 4.414A2 2 0 0 0 7 17.828V22" />
        <path d="M7 2v4.172a2 2 0 0 0 .586 1.414L12 12l4.414-4.414A2 2 0 0 0 17 6.172V2" />
      </svg>
    ),
  },
  {
    key: "duress",
    icon: (
      <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <path d="m7 21-4.3-4.3c-1-1-1-2.5 0-3.4l9.6-9.6c1-1 2.5-1 3.4 0l5.6 5.6c1 1 1 2.5 0 3.4L13 21" />
        <path d="M22 21H7" />
        <path d="m5 11 9 9" />
      </svg>
    ),
  },
];

type ConfirmItem = {
  pos: number;
  answer: string;
  options: string[];
};

type DocKey = "terms" | "privacy" | "community";

/**
 * Builds the three confirmation prompts the same way the prototype does:
 * three distinct positions, four shuffled options each, drawn from the
 * previewed words.
 */
function buildConfirm(words: string[]): ConfirmItem[] {
  const positions: number[] = [];
  while (positions.length < 3) {
    const pos = Math.floor(Math.random() * words.length);
    if (!positions.includes(pos)) {
      positions.push(pos);
    }
  }
  positions.sort((a, b) => a - b);
  return positions.map((pos) => {
    const answer = words[pos];
    const options = [answer];
    while (options.length < 4) {
      const word = words[Math.floor(Math.random() * words.length)];
      if (!options.includes(word)) {
        options.push(word);
      }
    }
    for (let i = options.length - 1; i > 0; i -= 1) {
      const j = Math.floor(Math.random() * (i + 1));
      const swap = options[i];
      options[i] = options[j];
      options[j] = swap;
    }
    return { pos, answer, options };
  });
}

function splitWords(text: string): string[] {
  return text.trim().split(/\s+/).filter(Boolean);
}

/**
 * Step 5: the pre-use notice. Four cards in one scroll area plus the fixed
 * footer with the single ack checkbox and the start button. Kept as a pure
 * presentational component so the rendered markup can be smoke-tested.
 */
export function OnboardingNotice({
  t,
  header,
  ack,
  canScroll,
  finishing,
  scrollRef,
  onToggleAck,
  onFinish,
}: {
  t: Strings;
  header: ReactNode;
  ack: boolean;
  canScroll: boolean;
  finishing: boolean;
  scrollRef: RefObject<HTMLDivElement | null>;
  onToggleAck: () => void;
  onFinish: () => void;
}) {
  const copy = t.onboarding;
  return (
    <>
      <div className="notice-scroll-wrap">
        <div className={`content ob-content notice-scroll`} ref={scrollRef}>
          {header}
          <h1 className="ob-title">{copy.notice.title}</h1>
          <p className="ob-lede">{copy.notice.lede}</p>
          <ul className="notice-list" role="list">
            {NOTICE_ITEMS.map((item) => (
              <li className="notice-card" key={item.key}>
                <span className="notice-icon" aria-hidden="true">
                  {item.icon}
                </span>
                <div className="notice-copy">
                  <h2>{copy.notice.items[item.key].title}</h2>
                  <p>{copy.notice.items[item.key].body}</p>
                </div>
              </li>
            ))}
          </ul>
        </div>
        {canScroll ? (
          <>
            <div className="notice-fade" aria-hidden="true" />
            <div className="notice-cue" aria-hidden="true">
              {copy.notice.scrollCue}
            </div>
          </>
        ) : null}
      </div>
      <div className="ob-actions">
        <p className="notice-hint">{copy.notice.hint}</p>
        <button
          className={`consent notice-ack${ack ? " on" : ""}`}
          type="button"
          aria-pressed={ack}
          aria-label={copy.notice.ack}
          onClick={onToggleAck}
        >
          <span className="box" aria-hidden="true">
            {ack ? "✓" : ""}
          </span>
          <span>{copy.notice.ack}</span>
        </button>
        <button
          className={`primary${ack && !finishing ? "" : " disabled"}`}
          type="button"
          disabled={!ack || finishing}
          aria-disabled={!ack || finishing ? true : undefined}
          onClick={onFinish}
        >
          {copy.notice.cta}
        </button>
      </div>
    </>
  );
}

export function Onboarding({
  core,
  t,
  onComplete,
  onVaultCreated,
  acceptTerms,
  termsStatus,
}: {
  core: VaultCoreClient;
  t: Strings;
  onComplete: (address: string) => void;
  /**
   * Called once when the first commit/import succeeds and the flow enters the
   * Done step; the host uses it to keep a foreground status reconcile from
   * unmounting Onboarding before Start saves the nickname.
   */
  onVaultCreated?: () => void;
  /**
   * Records the acceptance before any create/import step. The seam is the
   * kernel command itself (`terms_accept`), injected by the app root. Absent
   * means consent cannot be recorded, so the flow stays closed rather than
   * pretending it was accepted.
   */
  acceptTerms?: TermsAccept;
  /** Installation-level record read by the app root; presets the checkbox. */
  termsStatus?: TermsStatus | null;
}) {
  const copy = t.onboarding;
  const platform = usePlatform();
  const importChoice = copy.importChoice;
  const [step, setStep] = useState<Step>(1);
  const [mode, setMode] = useState<Mode | null>(null);
  const [consent, dispatchConsent] = useReducer(consentNext, INITIAL_CONSENT);
  // O2: a current installation record presets the box as already accepted.
  // The box still reads checked only from this recorded consent state.
  const presetAccepted = termsAlreadyAccepted(termsStatus);
  useEffect(() => {
    if (presetAccepted) {
      dispatchConsent("ok");
    }
  }, [presetAccepted]);
  const [nudge, setNudge] = useState(false);
  const [gateOpen, setGateOpen] = useState(false);
  const [pendingMode, setPendingMode] = useState<Mode | null>(null);
  const [doc, setDoc] = useState<DocKey | null>(null);
  const [words, setWords] = useState<string[]>([]);
  const [items, setItems] = useState<ConfirmItem[]>([]);
  const [mnemonicSeen, setMnemonicSeen] = useState(false);
  const [picked, setPicked] = useState<Record<number, string>>({});
  const [importText, setImportText] = useState("");
  const importInputRef = useRef<HTMLTextAreaElement | null>(null);
  const pasteMenu = usePasteMenu();
  const [password, setPassword] = useState("");
  const [password2, setPassword2] = useState("");
  const [nickname, setNickname] = useState("");
  const [noticeAck, setNoticeAck] = useState(false);
  const [noticeCanScroll, setNoticeCanScroll] = useState(false);
  const noticeScrollRef = useRef<HTMLDivElement | null>(null);
  const committedPasswordRef = useRef("");
  const finishingRef = useRef(false);
  const [finishing, setFinishing] = useState(false);
  const [address, setAddress] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [validating, setValidating] = useState(false);
  const validatingRef = useRef(false);
  const validationToken = useRef(0);
  const [enterBusy, setEnterBusy] = useState(false);
  // A second tap joins the in-flight write instead of stalling behind it.
  const acceptanceRun = useRef<Promise<boolean> | null>(null);
  const [toast, setToast] = useState<{ text: string; failed: boolean } | null>(
    null,
  );
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clipboardTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Incremented whenever local secrets are dropped so in-flight commands can
  // discard their results instead of restoring cleared state.
  const generation = useRef(0);
  const cancelOnReturn = useRef(false);

  // iOS and Android keep the create/import flow when the app leaves the
  // foreground: each shell protects the window before the app-switcher
  // snapshot, so the same step and the same words come back. Desktop still
  // drops the words, password and confirmation state on a hidden page or a
  // real window blur; the core preview is cancelled once that page returns.
  useEffect(() => {
    const clearSecrets = () => {
      if (step >= 4) {
        return;
      }
      generation.current += 1;
      validationToken.current += 1;
      validatingRef.current = false;
      setWords([]);
      setItems([]);
      setPicked({});
      setPassword("");
      setPassword2("");
      setImportText("");
      setMnemonicSeen(false);
      setStep(1);
      setMode(null);
      setValidating(false);
      cancelOnReturn.current = true;
    };
    const clearIfUnguarded = () => {
      if (clearsOnBackground(platform.kind)) {
        clearSecrets();
      }
    };
    const releaseOnReturn = () => {
      if (cancelOnReturn.current && document.visibilityState !== "hidden") {
        cancelOnReturn.current = false;
        void core.vaultCancelPreview().catch(() => undefined);
      }
    };
    const onVisibility = () => {
      if (document.visibilityState === "hidden") {
        clearIfUnguarded();
      } else {
        releaseOnReturn();
      }
    };
    // Desktop can lose focus without a visibility change. Clear the local
    // secrets then too, but only for a real window blur: on Android the soft
    // keyboard can blur the input while the window keeps focus, and that must
    // not reset the flow.
    const onBlur = () => {
      if (clearsOnBackground(platform.kind) && !document.hasFocus()) {
        clearSecrets();
      }
    };
    const onPageHide = () => {
      clearIfUnguarded();
    };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", onPageHide);
    window.addEventListener("pageshow", releaseOnReturn);
    window.addEventListener("blur", onBlur);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", onPageHide);
      window.removeEventListener("pageshow", releaseOnReturn);
      window.removeEventListener("blur", onBlur);
    };
  }, [core, platform, step]);

  useEffect(
    () => () => {
      if (toastTimer.current !== null) clearTimeout(toastTimer.current);
      if (clipboardTimer.current !== null) {
        clearTimeout(clipboardTimer.current);
        if (document.visibilityState === "visible") {
          const clearing = platform.clearClipboard?.();
          if (clearing) void clearing.catch(() => undefined);
        }
      }
    },
    [platform],
  );

  // The import phrase field shows two lines at rest and grows with the text.
  useEffect(() => {
    const element = importInputRef.current;
    if (!element) {
      return;
    }
    element.style.height = "auto";
    element.style.height = `${element.scrollHeight}px`;
  }, [importText, step, mode]);

  // Step 5: show the scroll cue only while more of the notice list is below
  // the fold (English, narrow widths, large text). It hides at the bottom.
  useEffect(() => {
    if (step !== 5) {
      setNoticeCanScroll(false);
      return;
    }
    const element = noticeScrollRef.current;
    if (!element) {
      return;
    }
    const sync = () => {
      setNoticeCanScroll(
        element.scrollHeight - element.scrollTop - element.clientHeight > 2,
      );
    };
    sync();
    element.addEventListener("scroll", sync, { passive: true });
    window.addEventListener("resize", sync);
    const observer =
      typeof ResizeObserver === "function" ? new ResizeObserver(sync) : null;
    observer?.observe(element);
    // Content can grow after mount (language switch, reflow, large text);
    // watching the direct children as well re-syncs the cue for those too.
    for (const child of Array.from(element.children)) {
      observer?.observe(child);
    }
    return () => {
      element.removeEventListener("scroll", sync);
      window.removeEventListener("resize", sync);
      observer?.disconnect();
    };
  }, [step, t]);

  function showToast(text: string, failed: boolean) {
    setToast({ text, failed });
    if (toastTimer.current !== null) clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(null), 2400);
  }

  function clearClipboardLater() {
    if (clipboardTimer.current !== null) {
      clearTimeout(clipboardTimer.current);
    }
    clipboardTimer.current = setTimeout(() => {
      clipboardTimer.current = null;
      if (document.visibilityState !== "visible") {
        return;
      }
      const clearing = platform.clearClipboard?.();
      if (clearing) void clearing.catch(() => undefined);
    }, 60_000);
  }

  function legacyCopy(phrase: string): boolean {
    const area = document.createElement("textarea");
    area.value = phrase;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.opacity = "0";
    let copied = false;
    try {
      document.body.appendChild(area);
      area.select();
      copied = document.execCommand("copy");
    } catch {
      copied = false;
    } finally {
      if (area.parentNode) area.parentNode.removeChild(area);
    }
    return copied;
  }

  async function copyWords() {
    const phrase = words.join(" ");
    const clipboard = navigator.clipboard;
    if (clipboard && typeof clipboard.writeText === "function") {
      try {
        await clipboard.writeText(phrase);
        showToast(copy.mnemonic.copyHint, false);
        clearClipboardLater();
        return;
      } catch {
        // Fall through to the legacy path.
      }
    }
    if (legacyCopy(phrase)) {
      showToast(copy.mnemonic.copyHint, false);
      clearClipboardLater();
    } else {
      showToast(copy.mnemonic.copyFailed, true);
    }
  }

  // Leaving the flow on unmount (for example after a successful create)
  // cancels the preview, hidden or not: the flow is gone and an orphan preview
  // would linger in the core.
  const modeRef = useRef<Mode | null>(null);
  modeRef.current = mode;
  useEffect(
    () => () => {
      if (cancelsPreviewOnUnmount(modeRef.current)) {
        void core.vaultCancelPreview().catch(() => undefined);
      }
    },
    [core],
  );

  useEffect(() => {
    const stop = platform.subscribeBackButton(() => {
      // validatingRef covers the render lag before the disabled state lands.
      if (
        busy ||
        enterBusy ||
        validating ||
        validatingRef.current ||
        finishing ||
        finishingRef.current
      ) {
        return true;
      }
      if (gateOpen) {
        declineGate();
        return true;
      }
      if (doc) {
        setDoc(null);
        return true;
      }
      if (step === 2 || step === 3 || step === 4 || step === 5) {
        goBack();
        return true;
      }
      return false;
    });
    return stop;
  }, [platform, gateOpen, doc, step, busy, enterBusy, validating, finishing]);

  const pickedItems = useMemo(
    () =>
      items
        .filter((item) => picked[item.pos] === item.answer)
        .map((item) => ({ index: item.pos, word: item.answer })),
    [items, picked],
  );
  const confirmComplete = items.length === 3 && pickedItems.length === 3;
  const nicknameCheck = validateNickname(nickname);
  const nicknameTooLong = nicknameCheck.reason === "tooLong";
  const nicknameForbidden = nicknameCheck.reason === "forbidden";
  const nicknameBad = nicknameTooLong || nicknameForbidden;
  const importCount = splitWords(importText).length;
  const importCountOk = isAllowedWordCount(importCount);
  const importHelper =
    importCount === 0
      ? copy.importStep.wordsHelperEmpty
      : importCountOk
        ? copy.importStep.wordsHelperValid(importCount)
        : copy.importStep.wordsHelperInvalid(importCount);

  async function enterMode(next: Mode) {
    if (enterBusy) {
      return;
    }
    setError("");
    setNudge(false);
    setMode(next);
    setMnemonicSeen(false);
    setPicked({});
    setImportText("");
    if (next === "create") {
      const startGeneration = generation.current;
      setEnterBusy(true);
      try {
        const preview = await core.vaultPreviewMnemonic();
        const hidden = document.visibilityState === "hidden";
        if (
          startGeneration !== generation.current ||
          defersPreviewResult(platform.kind, hidden)
        ) {
          if (startGeneration !== generation.current) {
            // The flow was left (back or unmount) while the preview was in
            // flight; retire the core preview this result would have shown.
            if (hidden) {
              // Cancelling from the background would drop FLAG_SECURE while
              // the DOM may still render the words; the return handler does it.
              cancelOnReturn.current = true;
            } else {
              void core.vaultCancelPreview().catch(() => undefined);
            }
          } else {
            // An unguarded platform hid the page mid-command: drop the words
            // and retire the preview once the page returns.
            cancelOnReturn.current = true;
          }
          return;
        }
        setWords(preview.words);
        setItems(buildConfirm(preview.words));
        setStep(2);
      } catch {
        if (startGeneration === generation.current) {
          setMode(null);
          setError(copy.previewFailed);
        }
      } finally {
        setEnterBusy(false);
      }
    } else {
      setStep(2);
    }
  }

  /**
   * Records the acceptance and only then lets the checkbox read checked. A
   * failure keeps the page as it is: no create/import step may start from an
   * unrecorded consent. A call made while the write is in flight joins that
   * same attempt, so a quick create tap cannot stall with no error.
   */
  function recordAcceptance(): Promise<boolean> {
    if (acceptanceRun.current) {
      return acceptanceRun.current;
    }
    const run = (async (): Promise<boolean> => {
      dispatchConsent("start");
      try {
        if (typeof acceptTerms !== "function") {
          throw new Error("no terms recorder");
        }
        await acceptTerms({ version: TERMS_VERSION });
        dispatchConsent("ok");
        return true;
      } catch {
        dispatchConsent("failed");
        return false;
      }
    })();
    acceptanceRun.current = run;
    void run.finally(() => {
      if (acceptanceRun.current === run) {
        acceptanceRun.current = null;
      }
    });
    return run;
  }

  function toggleConsent() {
    setNudge(false);
    if (consent.accepted) {
      dispatchConsent("reset");
      return;
    }
    void recordAcceptance();
  }

  function choose(next: Mode) {
    if (!canEnterFlow(consent)) {
      setPendingMode(next);
      setGateOpen(true);
      return;
    }
    void enterMode(next);
  }

  // A successful acceptance lifts the consent modal even when the checkbox
  // underneath recorded it — the modal never stays over a page that is
  // already past consent, and "not now" is not needed to dismiss it.
  useEffect(() => {
    setGateOpen((open) => gateOpenAfterConsent(open, consent.accepted));
  }, [consent.accepted]);

  async function acceptGate() {
    const accepted = await recordAcceptance();
    if (!accepted) {
      // Stay on the gate (over the same page) so a failed write is retried,
      // never turned into a silent pass.
      return;
    }
    setGateOpen(false);
    const next = pendingMode;
    setPendingMode(null);
    if (next) {
      void enterMode(next);
    }
  }

  function declineGate() {
    setGateOpen(false);
    setPendingMode(null);
    setNudge(true);
  }

  function goBack() {
    setError("");
    // Invalidate any in-flight preview/validation/submit result.
    generation.current += 1;
    validationToken.current += 1;
    validatingRef.current = false;
    setValidating(false);
    if (cancelsPreviewOnBack(step, mode, mnemonicSeen)) {
      void core.vaultCancelPreview().catch(() => undefined);
    }
    if (step === 2) {
      if (mode === "create" && mnemonicSeen) {
        setMnemonicSeen(false);
        return;
      }
      setStep(1);
      setMode(null);
      setWords([]);
      setItems([]);
      setPicked({});
      setMnemonicSeen(false);
      setImportText("");
      return;
    }
    if (step === 3) {
      // Once the vault exists, Back from Done must never walk back into
      // create/import again: step 3 goes forward to Done instead.
      if (address) {
        setStep(4);
        return;
      }
      setStep(2);
      setPassword("");
      setPassword2("");
      return;
    }
    // Done → password: keep both fields so an input slip can be checked.
    if (step === 4) {
      setStep(3);
      return;
    }
    // Notice → nickname: re-entering the notice always requires a fresh ack.
    if (step === 5) {
      setStep(4);
      setNoticeAck(false);
    }
  }

  function pickWord(item: ConfirmItem, word: string) {
    if (word === item.answer) {
      setPicked((current) => ({ ...current, [item.pos]: word }));
      setError("");
      return;
    }
    setPicked((current) => {
      const next = { ...current };
      delete next[item.pos];
      return next;
    });
    setError(copy.confirm.wrong(item.pos + 1));
  }

  function continueFromConfirm() {
    if (!confirmComplete) {
      setError(copy.confirm.incomplete);
      return;
    }
    setError("");
    setStep(3);
  }

  function focusImportField(): void {
    importInputRef.current?.focus();
    requestAnimationFrame(() => importInputRef.current?.focus());
  }

  async function continueFromImport() {
    if (validating || validatingRef.current) {
      return;
    }
    const parsed = splitWords(importText);
    setError("");
    if (parsed.length === 0) {
      setError(copy.importStep.emptyError);
      focusImportField();
      return;
    }
    if (!isAllowedWordCount(parsed.length)) {
      setError(copy.importStep.countError(parsed.length));
      focusImportField();
      return;
    }
    validatingRef.current = true;
    setValidating(true);
    const token = ++validationToken.current;
    const validationGeneration = generation.current;
    try {
      const { reason } = await core.vaultValidateMnemonic({ words: parsed });
      if (
        token !== validationToken.current ||
        validationGeneration !== generation.current
      ) {
        return;
      }
      if (reason === "ok") {
        // Success hands off to the password step: drop the keyboard first.
        importInputRef.current?.blur();
        setStep(3);
      } else if (reason === "wordCount") {
        setError(copy.importStep.countError(parsed.length));
        focusImportField();
      } else if (reason === "wordList") {
        const positions = invalidWordPositions(splitWords(importText));
        setError(
          positions.length > 0
            ? copy.importStep.wordListPositions(positions)
            : copy.importStep.wordList,
        );
        focusImportField();
      } else {
        setError(copy.importStep.checksum);
        focusImportField();
      }
    } catch (failure) {
      if (
        token === validationToken.current &&
        validationGeneration === generation.current
      ) {
        setError(
          (failure as CommandError)?.code === "INVALID_INPUT"
            ? copy.importStep.invalidPhrase
            : copy.password.failed,
        );
        focusImportField();
      }
    } finally {
      if (token === validationToken.current) {
        validatingRef.current = false;
        setValidating(false);
      }
    }
  }

  async function submitPassword() {
    if (!isPasswordLongEnough(password)) {
      setError(copy.password.tooShort(MIN_PASSWORD_CHARS));
      return;
    }
    if (password !== password2) {
      setError(copy.password.mismatch);
      return;
    }
    if (busy) {
      return;
    }
    if (address) {
      // Done's Back lets a mistyped password be fixed: unchanged returns at
      // once; a new password is applied through the kernel (fail closed on
      // failure or a missing adapter), never re-committed.
      if (password === committedPasswordRef.current) {
        setError("");
        setStep(4);
        return;
      }
      const changeGeneration = generation.current;
      setError("");
      setBusy(true);
      try {
        const result = await applyPasswordFix(
          core,
          committedPasswordRef.current,
          password,
        );
        if (changeGeneration !== generation.current) {
          return;
        }
        if (result === "failed") {
          setError(copy.password.failed);
          return;
        }
        if (result === "changed") {
          committedPasswordRef.current = password;
        }
        setStep(4);
      } finally {
        setBusy(false);
      }
      return;
    }
    const submitGeneration = generation.current;
    setError("");
    setBusy(true);
    try {
      const response =
        mode === "import"
          ? await core.vaultImport({
              words: splitWords(importText),
              password,
            })
          : await core.vaultCommit({ password, confirm: pickedItems });
      if (submitGeneration !== generation.current) {
        // The flow was left mid-command (desktop blur or back). If the vault
        // was in fact created, leave onboarding.
        try {
          const status = await core.vaultStatus();
          if (status.state !== "uninitialized") {
            onComplete(response.address);
          }
        } catch {
          // Status is best effort here; the vault stays locked otherwise.
        }
        return;
      }
      setAddress(response.address);
      onVaultCreated?.();
      committedPasswordRef.current = password;
      setWords([]);
      setItems([]);
      setPicked({});
      setStep(4);
    } catch (failure) {
      if (submitGeneration === generation.current) {
        // The shared kernel classifies bad phrases as INVALID_INPUT; give the
        // import flow its own copy instead of the generic failure message.
        setError(
          mode === "import" &&
            (failure as CommandError)?.code === "INVALID_INPUT"
            ? copy.importStep.invalidPhrase
            : copy.password.failed,
        );
      }
    } finally {
      setBusy(false);
    }
  }

  function nicknameHelperText(): string {
    if (nicknameTooLong) {
      return copy.done.nameTooLong;
    }
    if (nicknameForbidden) {
      return t.profile.nicknameInvalid;
    }
    return copy.done.nameHint;
  }

  function continueToNotice() {
    if (!nicknameCheck.ok) {
      return;
    }
    setError("");
    setStep(5);
  }

  async function finishOnboarding() {
    if (!nicknameCheck.ok || !noticeAck || finishingRef.current) {
      return;
    }
    finishingRef.current = true;
    setFinishing(true);
    const trimmed = nickname.trim();
    try {
      await core.profileSet({ nickname: trimmed });
    } catch {
      // Best effort: a failure must never block entering the app; the
      // nickname can still be set later in Settings.
    }
    onComplete(address);
  }

  const contentClass = "content ob-content";
  const header = (
    <>
      <div className="ob-top">
        {step > 1 ? (
          <button
            className="icon-btn ob-back"
            type="button"
            aria-label={t.back}
            disabled={busy || validating || finishing}
            aria-disabled={finishing ? true : undefined}
            onClick={() => {
              if (!finishing && !finishingRef.current) {
                goBack();
              }
            }}
          >
            <BackIcon />
          </button>
        ) : null}
        <span className="ob-step">{t.stepOf(step, 5)}</span>
      </div>
      <div className="ob-bar">
        <div className="progress">
          <i style={{ width: `${Math.round((step / 5) * 100)}%` }} />
        </div>
      </div>
      <div className="ob-brand">
        <span className="brand-mark">K</span>
        <strong>{t.brand}</strong>
      </div>
    </>
  );
  return (
    <div className={step === 5 ? "page ob-notice" : "page"}>
      {step === 5 ? (
        <OnboardingNotice
          t={t}
          header={header}
          ack={noticeAck}
          canScroll={noticeCanScroll}
          finishing={finishing}
          scrollRef={noticeScrollRef}
          onToggleAck={() => setNoticeAck((value) => !value)}
          onFinish={() => void finishOnboarding()}
        />
      ) : (
      <div className={contentClass}>
        {header}

        {step === 1 ? (
          <>
            <h1 className="ob-title">{copy.title}</h1>
            <p className="ob-lede">{copy.lede}</p>
            <div className="choice-row">
              <button
                className={`choice${mode === "create" ? " selected" : ""}`}
                type="button"
                disabled={enterBusy}
                onClick={() => choose("create")}
              >
                <span>
                  <strong>{copy.create.title}</strong>
                  <span>{copy.create.body}</span>
                </span>
              </button>
              <button
                className={`choice${mode === "import" ? " selected" : ""}`}
                type="button"
                disabled={enterBusy}
                onClick={() => choose("import")}
              >
                <span>
                  <strong>{importChoice.title}</strong>
                  <span>{importChoice.body}</span>
                </span>
              </button>
            </div>
            {error ? <p className="gate-hint">{error}</p> : null}
            {consent.failed ? (
              <p className="gate-hint">{copy.consent.acceptFailed}</p>
            ) : null}
            {nudge && !consent.accepted ? (
              <p className="gate-hint">{copy.gateHint}</p>
            ) : null}
            <div className="ob-spacer" />
            <p className="data-note">{copy.dataNote}</p>
            <div
              className={`consent${consent.accepted ? " on" : ""}${
                nudge && !consent.accepted ? " nudge" : ""
              }`}
            >
              <button
                className="cbox"
                type="button"
                aria-pressed={consent.accepted}
                aria-busy={consent.busy}
                aria-label={copy.consent.acceptLabel}
                disabled={consent.busy}
                onClick={toggleConsent}
              >
                <span className="box">{consent.accepted ? "✓" : ""}</span>
              </button>
              <span onClick={toggleConsent}>
                {copy.consent.before}
                <button
                  className="link"
                  type="button"
                  onClick={(event) => {
                    event.stopPropagation();
                    setDoc("terms");
                  }}
                >
                  {copy.consent.terms}
                </button>
                {copy.consent.between1}
                <button
                  className="link"
                  type="button"
                  onClick={(event) => {
                    event.stopPropagation();
                    setDoc("privacy");
                  }}
                >
                  {copy.consent.privacy}
                </button>
                {copy.consent.between2}
                <button
                  className="link"
                  type="button"
                  onClick={(event) => {
                    event.stopPropagation();
                    setDoc("community");
                  }}
                >
                  {copy.consent.community}
                </button>
                {copy.consent.after}
              </span>
            </div>
            <p className="age">{copy.age}</p>
          </>
        ) : null}

        {step === 2 && mode === "import" ? (
          <>
            <h1 className="ob-title">{copy.importStep.title}</h1>
            <p className="ob-lede">{copy.importStep.lede}</p>
            <div className="field">
              <label htmlFor="keel-import-words">
                {copy.importStep.label}
              </label>
              <textarea
                id="keel-import-words"
                ref={importInputRef}
                value={importText}
                placeholder={copy.importStep.placeholder}
                rows={2}
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                autoComplete="off"
                inputMode="text"
                aria-invalid={error ? true : undefined}
                aria-describedby={
                  error
                    ? "keel-import-helper keel-import-error"
                    : "keel-import-helper"
                }
                onTouchStart={(event) => {
                  const touch = event.touches[0];
                  if (touch) {
                    pasteMenu.noteTap(touch.clientX, touch.clientY);
                  }
                }}
                onPointerDown={(event) => {
                  pasteMenu.noteTap(event.clientX, event.clientY);
                }}
                onFocus={(event) => {
                  pasteMenu.present(event.currentTarget);
                }}
                onClick={(event) => {
                  pasteMenu.present(event.currentTarget, {
                    x: event.clientX,
                    y: event.clientY,
                  });
                }}
                onChange={(event) => {
                  setImportText(event.target.value);
                  if (error) {
                    setError("");
                  }
                }}
              />
              <span
                className={`hint${importCountOk ? " ok" : ""}`}
                id="keel-import-helper"
              >
                {importHelper}
              </span>
            </div>
            <p className="hint">{copy.importStep.privacyNote}</p>
            {error ? (
              <p
                className="keel-error-hint"
                id="keel-import-error"
                role="alert"
              >
                {error}
              </p>
            ) : null}
          </>
        ) : null}

        {step === 2 && mode === "create" && !mnemonicSeen ? (
          <>
            <h1 className="ob-title">{copy.mnemonic.title}</h1>
            <p className="ob-lede">{copy.mnemonic.lede}</p>
            <div className="word-grid">
              {words.map((word, index) => (
                <div className="word" key={`${index}-${word}`}>
                  <b>{index + 1}</b>
                  {word}
                </div>
              ))}
            </div>
          </>
        ) : null}

        {step === 2 && mode === "create" && mnemonicSeen ? (
          <>
            <h1 className="ob-title">{copy.confirm.title}</h1>
            <p className="ob-lede">{copy.confirm.lede}</p>
            {items.map((item) => (
              <div className="confirm-block" key={item.pos}>
                <p className="tiny">{copy.confirm.word(item.pos + 1)}</p>
                <div className="confirm-row">
                  {item.options.map((option) => (
                    <button
                      className={`word${
                        picked[item.pos] === option ? " selected" : ""
                      }`}
                      type="button"
                      key={option}
                      onClick={() => pickWord(item, option)}
                    >
                      {option}
                    </button>
                  ))}
                </div>
              </div>
            ))}
            {error ? <p className="keel-error-hint">{error}</p> : null}
          </>
        ) : null}

        {step === 3 ? (
          <>
            <h1 className="ob-title">{copy.password.title}</h1>
            <p className="ob-lede">{copy.password.lede(MIN_PASSWORD_CHARS)}</p>
            <div className="field">
              <label htmlFor="keel-password">{copy.password.label}</label>
              <PasswordInput
                t={t}
                id="keel-password"
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                value={password}
                autoComplete="off"
                onChange={(event) => setPassword(event.target.value)}
              />
            </div>
            <div className="field">
              <label htmlFor="keel-password2">{copy.password.confirmLabel}</label>
              <PasswordInput
                t={t}
                id="keel-password2"
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                value={password2}
                autoComplete="off"
                onChange={(event) => setPassword2(event.target.value)}
              />
            </div>
            {error ? <p className="keel-error-hint">{error}</p> : null}
          </>
        ) : null}

        {step === 4 ? (
          <>
            <h1 className="ob-title">{copy.done.title}</h1>
            <div className="field">
              <label htmlFor="keel-nickname">{copy.done.nameLabel}</label>
              <input
                id="keel-nickname"
                value={nickname}
                placeholder={copy.done.namePlaceholder}
                autoComplete="nickname"
                autoCorrect="off"
                autoCapitalize="words"
                spellCheck={false}
                aria-required="true"
                aria-describedby={
                  nicknameCheck.reason === "empty"
                    ? "keel-nickname-helper keel-start-hint"
                    : "keel-nickname-helper"
                }
                aria-invalid={nicknameBad ? true : undefined}
                onChange={(event) => setNickname(event.target.value)}
              />
              <span
                className={`hint${nicknameBad ? " bad" : ""}`}
                id="keel-nickname-helper"
              >
                {nicknameHelperText()}
              </span>
            </div>
            <div className="identity-card">
              <div className="tiny">{copy.done.addressLabel}</div>
              <div className="identity-addr mono">
                {displayAddress(address)}
              </div>
            </div>
            <p className="hint">{copy.done.avatarNote}</p>
          </>
        ) : null}
      </div>
      )}

      {step === 2 && mode === "import" ? (
        <div className="ob-actions">
          <button
            className="primary"
            type="button"
            disabled={validating}
            onClick={continueFromImport}
          >
            {t.continue}
          </button>
        </div>
      ) : null}

      {step === 2 && mode === "create" && !mnemonicSeen ? (
        <div className="ob-actions">
          <button
            className="secondary"
            type="button"
            onClick={() => void copyWords()}
          >
            {copy.mnemonic.copy}
          </button>
          <button
            className="primary"
            type="button"
            onClick={() => {
              setMnemonicSeen(true);
              setError("");
            }}
          >
            {copy.mnemonic.written}
          </button>
        </div>
      ) : null}

      {step === 2 && mode === "create" && mnemonicSeen ? (
        <div className="ob-actions">
          <button
            className={`primary${confirmComplete ? "" : " disabled"}`}
            type="button"
            disabled={!confirmComplete}
            onClick={continueFromConfirm}
          >
            {t.continue}
          </button>
        </div>
      ) : null}

      {step === 3 ? (
        <div className="ob-actions">
          <button
            className={`primary${busy ? " disabled" : ""}`}
            type="button"
            disabled={busy}
            onClick={() => void submitPassword()}
          >
            {t.continue}
          </button>
        </div>
      ) : null}

      {step === 4 ? (
        <div className="ob-actions">
          {nicknameCheck.reason === "empty" ? (
            <p
              className="hint"
              id="keel-start-hint"
              style={{ fontSize: 12, textAlign: "center", margin: "0 0 2px" }}
            >
              {copy.done.nameEmptyHint}
            </p>
          ) : null}
          <button
            className={`primary${nicknameCheck.ok && !finishing ? "" : " disabled"}`}
            type="button"
            disabled={!nicknameCheck.ok || finishing}
            aria-disabled={!nicknameCheck.ok || finishing ? true : undefined}
            onClick={continueToNotice}
          >
            {copy.notice.next}
          </button>
        </div>
      ) : null}

      {toast ? (
        <div
          className={`ob-toast${toast.failed ? " failed" : ""}`}
          role="status"
          aria-live="polite"
        >
          {toast.text}
        </div>
      ) : null}

      {gateOpen ? (
        <div className="dialog-wrap show" role="dialog" aria-modal="true">
          <div className="dialog">
            <h2>{copy.termsGate.title}</h2>
            <p>{copy.termsGate.body}</p>
            <div className="dialog-actions">
              <button
                className="primary"
                type="button"
                disabled={consent.busy}
                onClick={() => void acceptGate()}
              >
                {copy.termsGate.confirm}
              </button>
              <button
                className="secondary"
                type="button"
                disabled={consent.busy}
                onClick={declineGate}
              >
                {copy.termsGate.cancel}
              </button>
            </div>
            {consent.failed ? (
              <p className="gate-hint">{copy.consent.acceptFailed}</p>
            ) : null}
          </div>
        </div>
      ) : null}

      {doc ? (
        <div className="sheet-wrap show" role="dialog" aria-modal="true">
          <div className="sheet doc">
            <div className="sheet-head">
              <h2>{copy.docs[doc].title}</h2>
              <button
                className="ghost"
                type="button"
                data-native-close
                onClick={() => setDoc(null)}
              >
                {t.close}
              </button>
            </div>
            <div className="doc-body">
              {copy.docs[doc].meta ? (
                <p className="doc-meta">{copy.docs[doc].meta}</p>
              ) : null}
              {copy.docs[doc].blocks.map((block, i) =>
                block.kind === "heading" ? (
                  <h3 key={i}>{block.text}</h3>
                ) : block.kind === "list" ? (
                  <ul key={i}>
                    {block.items.map((item, j) => (
                      <li key={j}>{item}</li>
                    ))}
                  </ul>
                ) : (
                  <p key={i}>{block.text}</p>
                ),
              )}
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
