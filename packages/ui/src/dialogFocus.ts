import { useEffect, useRef, type RefObject } from "react";

import { nextFocusIndex } from "./storage.ts";

const FOCUSABLE =
  'button:not([disabled]):not([tabindex="-1"]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

export interface DialogFocusOptions {
  /**
   * Opt-in for overlays whose focus can disturb a shell viewport heuristic
   * (the message menu): the initial focus is applied on the next animation
   * frame instead of synchronously. Defaults to synchronous focusing.
   */
  deferInitialFocus?: boolean;
  /** Options passed to `focus()` (e.g. `{ preventScroll: true }`). */
  focusOptions?: FocusOptions;
}

/**
 * Escape, initial focus and a Tab trap for the chat sheets (design §7.3).
 * Focusables are recomputed per Tab press so a button that disables while
 * work runs drops out of the cycle. Callers restore focus to the trigger.
 *
 * `initialFocusSelector` optionally picks the starting element (e.g. the first
 * enabled menu item); without it the first focusable is used, as before.
 * `options` is read through a ref so inline objects never re-run the effect.
 */
export function useDialogFocus(
  open: boolean,
  dialogRef: RefObject<HTMLElement | null>,
  onEscape: () => void,
  initialFocusSelector?: string,
  options?: DialogFocusOptions,
) {
  const escapeRef = useRef(onEscape);
  useEffect(() => {
    escapeRef.current = onEscape;
  });
  const optionsRef = useRef(options);
  useEffect(() => {
    optionsRef.current = options;
  });
  useEffect(() => {
    if (!open || !dialogRef.current) {
      return;
    }
    return installDialogFocus(
      dialogRef.current,
      () => escapeRef.current(),
      initialFocusSelector,
      optionsRef.current,
    );
  }, [open, dialogRef, initialFocusSelector]);
}

/**
 * Imperative core of `useDialogFocus` (exported so the deferred-focus
 * scheduling can be exercised directly in tests).
 */
export function installDialogFocus(
  root: HTMLElement,
  onEscape: () => void,
  initialFocusSelector?: string,
  options?: DialogFocusOptions,
): () => void {
  const focusables = () => {
    // Invisible (display:none / unlaid-out) elements cannot take focus, so
    // they must not become Tab stops; the active element stays an exception
    // to keep the boundary stable.
    const candidates = Array.from(
      root.querySelectorAll<HTMLElement>(FOCUSABLE) ?? [],
    ).filter(
      (el) =>
        el === document.activeElement || el.getClientRects().length > 0,
    );
    // A native radio group is a single Tab stop: the checked item. Only when
    // the group has no checked member does its first enabled item stand in.
    const groups = new Map<string, HTMLInputElement[]>();
    for (const el of candidates) {
      if (el.matches('input[type="radio"]')) {
        const radio = el as HTMLInputElement;
        groups.set(radio.name, [...(groups.get(radio.name) ?? []), radio]);
      }
    }
    const fallback = new Map<string, HTMLElement>();
    for (const [name, group] of groups) {
      if (group.some((radio) => radio.checked)) {
        continue;
      }
      const first = group.find((radio) => !radio.disabled);
      if (first) {
        fallback.set(name, first);
      }
    }
    return candidates.filter((el) => {
      if (!el.matches('input[type="radio"]:not(:checked)')) {
        return true;
      }
      return fallback.get((el as HTMLInputElement).name) === el;
    });
  };
  const preferred = initialFocusSelector
    ? (root.querySelector<HTMLElement>(initialFocusSelector) ??
      focusables()[0])
    : focusables()[0];
  const isDeferredUsable = (el: HTMLElement) =>
    el.getAttribute("aria-disabled") !== "true" &&
    el.hidden !== true &&
    (el as HTMLButtonElement).disabled !== true &&
    el.getClientRects().length > 0;
  const resolveDeferredPreferred = (): HTMLElement | null => {
    if (initialFocusSelector) {
      const matches = Array.from(
        root.querySelectorAll<HTMLElement>(initialFocusSelector) ?? [],
      );
      const usable = matches.find(isDeferredUsable);
      if (usable) {
        return usable;
      }
      // Prefer the first usable focusable; never land on a disabled/aria-
      // disabled or hidden candidate when an enabled control exists.
      return focusables().find(isDeferredUsable) ?? null;
    }
    return focusables().find(isDeferredUsable) ?? null;
  };
  const { deferInitialFocus = false, focusOptions } = options ?? {};
  const focusTarget = (target: HTMLElement | null | undefined) => {
    if (!target) {
      return;
    }
    if (focusOptions) {
      target.focus(focusOptions);
    } else {
      target.focus();
    }
  };
  let frame: number | null = null;
  let disposed = false;
  if (deferInitialFocus) {
    frame = requestAnimationFrame(() => {
      frame = null;
      if (disposed || !root.isConnected) {
        return;
      }
      const active = document.activeElement;
      if (active && root.contains(active)) {
        return;
      }
      focusTarget(resolveDeferredPreferred());
    });
  } else if (focusOptions) {
    preferred?.focus(focusOptions);
  } else {
    preferred?.focus();
  }
  const onKey = (event: KeyboardEvent) => {
    if (event.defaultPrevented) {
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      onEscape();
      return;
    }
    if (event.key !== "Tab") {
      return;
    }
    const current = focusables();
    if (current.length === 0) {
      return;
    }
    const active = document.activeElement as HTMLElement | null;
    const index = active ? current.indexOf(active) : -1;
    event.preventDefault();
    current[nextFocusIndex(index, event.shiftKey, current.length)]?.focus();
  };
  document.addEventListener("keydown", onKey);
  return () => {
    disposed = true;
    if (frame !== null) {
      cancelAnimationFrame(frame);
      frame = null;
    }
    document.removeEventListener("keydown", onKey);
  };
}
