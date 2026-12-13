/**
 * Background-tap keyboard dismissal shared by every platform.
 *
 * The iOS shell disables WebKit's input accessory view; tapping outside the
 * editor should still put the keyboard away. A click (not pointerdown) is used
 * so a scroll gesture never dismisses the keyboard: click is not dispatched
 * after a scroll, and its target is fixed before any blur-triggered layout
 * shift can move another control under the pointer.
 */

/** Targets that own the tap: they keep focus (and the keyboard) as they are. */
export const INTERACTIVE_SELECTOR =
  'input, textarea, select, button, a, label, [role="button"], [contenteditable="true"], [data-keep-keyboard]';

export interface ElementFacts {
  tagName: string;
  contentEditable: boolean;
}

/** Pure: whether an element is a text editor that owns the keyboard. */
export function isEditableFacts(facts: ElementFacts | null): boolean {
  if (!facts) {
    return false;
  }
  const tag = facts.tagName.toUpperCase();
  return tag === "INPUT" || tag === "TEXTAREA" || facts.contentEditable;
}

/** Pure: a background tap blurs only when an editor is focused. */
export function shouldDismissKeyboard(input: {
  activeEditable: boolean;
  targetInteractive: boolean;
}): boolean {
  return input.activeEditable && !input.targetInteractive;
}

function elementFacts(element: Element | null): ElementFacts | null {
  if (!element) {
    return null;
  }
  return {
    tagName: element.tagName,
    contentEditable:
      element instanceof HTMLElement && element.isContentEditable === true,
  };
}

export function isEditableElement(element: Element | null): boolean {
  return isEditableFacts(elementFacts(element));
}

export function isInteractiveTarget(target: EventTarget | null): boolean {
  return (
    target instanceof Element && target.closest(INTERACTIVE_SELECTOR) !== null
  );
}

/**
 * Blurs the focused editor when a click lands outside every interactive
 * target. Returns the listener teardown; the caller owns the lifetime.
 */
export function dismissKeyboardOnBackgroundTap(
  doc: Document = document,
): () => void {
  const onClick = (event: Event) => {
    const active = doc.activeElement;
    if (
      !shouldDismissKeyboard({
        activeEditable: isEditableElement(active),
        targetInteractive: isInteractiveTarget(event.target),
      })
    ) {
      return;
    }
    if (active instanceof HTMLElement) {
      active.blur();
    }
  };
  doc.addEventListener("click", onClick, true);
  return () => doc.removeEventListener("click", onClick, true);
}
