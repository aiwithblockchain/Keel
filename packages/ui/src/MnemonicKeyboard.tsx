import { useEffect, useMemo, useRef, useState } from "react";

import type { Strings } from "./i18n.ts";
import {
  clearKeyboardState,
  createClipboardPaste,
  initialKeyboardState,
  invalidWordPositions,
  isValidWord,
  keyboardText,
  matchCandidates,
  MAX_WORD_LENGTH,
} from "./bip39.ts";
import { usePlatform } from "./PlatformProvider.tsx";

const ALPHABET = "abcdefghijklmnopqrstuvwxyz".split("");

/**
 * On-device BIP-39 keyboard for the import screen.
 *
 * The iOS soft keyboard's first Chinese-input use pulls QuickType assets, and
 * iOS blames that cellular request on Keel — it interrupts the phrase entry
 * with a "Allow Wireless Data" prompt. A rendered input/textarea is enough to
 * summon the system keyboard, so this component never renders one and never
 * focuses anything. Words are typed with app-drawn keys, matched by prefix
 * against the shared wordlist, and only an explicit Paste button reads the
 * clipboard. Nothing here logs, persists or transmits the phrase.
 */
export function MnemonicKeyboard({
  t,
  label,
  initialText = "",
  onChange,
}: {
  t: Strings;
  label?: string;
  initialText?: string;
  onChange: (text: string) => void;
}) {
  const [words, setWords] = useState<string[]>(
    () => initialKeyboardState(initialText).words,
  );
  const [prefix, setPrefix] = useState("");
  const [notice, setNotice] = useState("");
  const [overflowing, setOverflowing] = useState(false);
  const wordsRef = useRef<HTMLDivElement>(null);
  const platform = usePlatform();
  // Binding the reader never reads the clipboard; only the Paste click does.
  const paste = useMemo(() => createClipboardPaste(platform), [platform]);
  // Shells without the optional clipboard-read bridge (iOS/dev today) hide
  // the button instead of offering a click that must fail.
  const canPaste = typeof platform.readClipboardText === "function";

  useEffect(() => {
    const el = wordsRef.current;
    if (!el) {
      return;
    }
    // Fixed-height box: keep the newest word / current prefix in view, then
    // show the scroll affordance only when the committed words overflow.
    el.scrollTop = el.scrollHeight;
    setOverflowing(el.scrollHeight > el.clientHeight + 1);
  }, [words, prefix]);

  useEffect(() => {
    onChange(keyboardText({ words, prefix }));
  }, [words, prefix, onChange]);

  const candidates = matchCandidates(prefix);
  const invalidPositions = invalidWordPositions(words);
  const counted = words.length + (prefix ? 1 : 0);
  const copy = t.onboarding.importStep;

  function typeLetter(letter: string) {
    setNotice("");
    setPrefix((current) =>
      current.length >= MAX_WORD_LENGTH ? current : current + letter,
    );
  }

  function commitWord() {
    if (!prefix) {
      return;
    }
    setWords((current) => [...current, prefix]);
    setPrefix("");
  }

  function pickCandidate(word: string) {
    setWords((current) => [...current, word]);
    setPrefix("");
    setNotice("");
  }

  function backspace() {
    setNotice("");
    if (prefix) {
      setPrefix((current) => current.slice(0, -1));
      return;
    }
    if (words.length === 0) {
      return;
    }
    // Bring the last word back into the edit line so a typo is one delete
    // away instead of unreachable. Updaters stay pure (StrictMode runs them
    // twice); `words` is the current render's value.
    setPrefix(words[words.length - 1]);
    setWords((current) => current.slice(0, -1));
  }

  async function pasteFromClipboard() {
    setNotice("");
    const pasted = await paste();
    if (!pasted.ok) {
      setNotice(pasted.tooMany ? copy.pasteTooMany : copy.pasteFailed);
      return;
    }
    setWords(pasted.words);
    setPrefix("");
  }

  // One tap back to the empty import state; the onChange effect above stays
  // the only sync point, so clearing needs no extra state source.
  function clearAll() {
    const empty = clearKeyboardState();
    setWords(empty.words);
    setPrefix(empty.prefix);
    setNotice("");
  }

  return (
    <div className="mn-input">
      {label ? <span className="mn-label">{label}</span> : null}
      <div className="mn-words-wrap">
        <div className="mn-words" ref={wordsRef} aria-live="polite">
          {words.map((word, index) => (
            <span
              className={isValidWord(word) ? "mn-word" : "mn-word invalid"}
              key={`${index}-${word}`}
            >
              {word}
            </span>
          ))}
          {prefix ? (
            <span className="mn-word current">
              {prefix}
              <span className="mn-caret">|</span>
            </span>
          ) : null}
          {counted === 0 ? (
            <span className="mn-empty">{copy.keyboardHint}</span>
          ) : null}
        </div>
        {overflowing ? (
          <span className="mn-scroll-hint" aria-hidden="true">
            ↕
          </span>
        ) : null}
      </div>
      <div className="mn-meta">
        <span className="mn-count">{copy.wordCount(counted)}</span>
        <div className="mn-meta-actions">
          {counted > 0 ? (
            <button className="ghost mn-clear" type="button" onClick={clearAll}>
              {copy.clear}
            </button>
          ) : null}
          {canPaste ? (
            <button
              className="ghost mn-paste"
              type="button"
              onClick={pasteFromClipboard}
            >
              {copy.paste}
            </button>
          ) : null}
        </div>
      </div>
      <p className="mn-error" role="status">
        {notice
          ? notice
          : invalidPositions.length > 0
            ? copy.invalidWord(invalidPositions[0])
            : " "}
      </p>
      <div className="mn-candidates">
        {candidates.map((word) => (
          <button
            className="mn-candidate"
            type="button"
            key={word}
            onClick={() => pickCandidate(word)}
          >
            {word}
          </button>
        ))}
      </div>
      <div className="mn-keyboard" role="group" aria-label={copy.keyboardLabel}>
        {ALPHABET.map((letter) => (
          <button
            className="mn-key"
            type="button"
            key={letter}
            onClick={() => typeLetter(letter)}
          >
            {letter}
          </button>
        ))}
      </div>
      <div className="mn-keybar">
        <button
          className="mn-key wide"
          type="button"
          disabled={!prefix}
          onClick={commitWord}
        >
          {copy.keySpace}
        </button>
        <button
          className="mn-key wide"
          type="button"
          onClick={backspace}
        >
          {copy.keyBackspace}
        </button>
      </div>
    </div>
  );
}
