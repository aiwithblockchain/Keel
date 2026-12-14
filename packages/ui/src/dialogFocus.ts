import { useEffect, useRef, type RefObject } from "react";

import { nextFocusIndex } from "./storage.ts";

const FOCUSABLE =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * Escape, initial focus and a Tab trap for the chat sheets (design §7.3).
 * Focusables are recomputed per Tab press so a button that disables while
 * work runs drops out of the cycle. Callers restore focus to the trigger.
 *
 * `initialFocusSelector` optionally picks the starting element (e.g. the first
 * enabled menu item); without it the first focusable is used, as before.
 */
export function useDialogFocus(
  open: boolean,
  dialogRef: RefObject<HTMLElement | null>,
  onEscape: () => void,
  initialFocusSelector?: string,
) {
  const escapeRef = useRef(onEscape);
  useEffect(() => {
    escapeRef.current = onEscape;
  });
  useEffect(() => {
    if (!open || !dialogRef.current) {
      return;
    }
    const focusables = () =>
      Array.from(
        dialogRef.current?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? [],
      );
    const preferred = initialFocusSelector
      ? (dialogRef.current.querySelector<HTMLElement>(initialFocusSelector) ??
        focusables()[0])
      : focusables()[0];
    preferred?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        escapeRef.current();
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
      document.removeEventListener("keydown", onKey);
    };
  }, [open, dialogRef, initialFocusSelector]);
}
