/**
 * Background-tap keyboard dismissal shared by every platform.
 *
 * The iOS shell disables WebKit's input accessory view; tapping outside the
 * editor should still put the keyboard away. This listener reacts to click,
 * not pointerdown: click is not dispatched after a scroll, and its target is
 * fixed before any blur-triggered layout shift can move another control under
 * the pointer. (An intentional scroll dismisses the keyboard through a
 * separate path in ChatScreen; that is not this listener's doing.)
 *
 * That last fix is also why the pointerdown origin is recorded: focusing an
 * input can move it (keyboard, caret) so the click resolves to a container
 * such as the lock screen's `.lock-main`. When the press started on a control
 * or inside the focused editor, the click still belongs to that editor.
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

export interface DismissKeyboardInput {
  activeEditable: boolean;
  targetInteractive: boolean;
  /** The pointerdown that started this click landed on a control or editor. */
  pointerDownInteractive?: boolean;
  /** The click point is inside the focused editor's current box. */
  clickInsideActiveEditor?: boolean;
}

/** Pure: a background tap blurs only when an editor is focused. */
export function shouldDismissKeyboard(input: DismissKeyboardInput): boolean {
  return (
    input.activeEditable &&
    !input.targetInteractive &&
    !input.pointerDownInteractive &&
    !input.clickInsideActiveEditor
  );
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

/** Pure: whether a viewport point sits inside the element's current box. */
export function pointInsideElement(
  element: Element | null,
  x: number,
  y: number,
): boolean {
  if (!element) {
    return false;
  }
  const rect = element.getBoundingClientRect();
  return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
}

function asElement(target: EventTarget | null): Element | null {
  return target instanceof Element ? target : null;
}

/**
 * Blurs the focused editor when a click lands outside every interactive
 * target. Returns the listener teardown; the caller owns the lifetime.
 */
export function dismissKeyboardOnBackgroundTap(
  doc: Document = document,
): () => void {
  let pointerDown: { target: EventTarget | null; x: number; y: number } | null =
    null;
  const onPointerDown = (event: PointerEvent) => {
    pointerDown = {
      target: event.target,
      x: event.clientX,
      y: event.clientY,
    };
  };
  const onClick = (event: MouseEvent) => {
    const start = pointerDown;
    pointerDown = null;
    const active = doc.activeElement;
    if (
      !shouldDismissKeyboard({
        activeEditable: isEditableElement(active),
        targetInteractive: isInteractiveTarget(event.target),
        pointerDownInteractive:
          start !== null &&
          (isInteractiveTarget(start.target) ||
            isEditableElement(asElement(start.target))),
        clickInsideActiveEditor: pointInsideElement(
          asElement(active),
          event.clientX,
          event.clientY,
        ),
      })
    ) {
      return;
    }
    if (active instanceof HTMLElement) {
      active.blur();
    }
  };
  const onPointerCancel = () => {
    pointerDown = null;
  };
  doc.addEventListener("pointerdown", onPointerDown, true);
  doc.addEventListener("click", onClick, true);
  doc.addEventListener("pointercancel", onPointerCancel, true);
  return () => {
    doc.removeEventListener("pointerdown", onPointerDown, true);
    doc.removeEventListener("click", onClick, true);
    doc.removeEventListener("pointercancel", onPointerCancel, true);
  };
}
