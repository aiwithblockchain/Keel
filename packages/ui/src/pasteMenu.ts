import { useEffect, useRef } from "react";

import { usePlatform } from "./PlatformProvider.tsx";

/**
 * Caret box of a textarea in viewport CSS pixels. A hidden mirror lays out the
 * wrapped prefix exactly like the textarea; the marker's offset gives the
 * caret's line and column, so the paste menu anchors to the cursor rather than
 * the whole field.
 */
export function caretRectForField(element: HTMLTextAreaElement): {
  x: number;
  y: number;
  width: number;
  height: number;
} {
  const rect = element.getBoundingClientRect();
  const style = window.getComputedStyle(element);
  const length = (value: string): number => {
    const parsed = Number.parseFloat(value);
    return Number.isFinite(parsed) ? parsed : 0;
  };
  const borderLeft = length(style.borderLeftWidth);
  const borderRight = length(style.borderRightWidth);
  const borderTop = length(style.borderTopWidth);
  const paddingLeft = length(style.paddingLeft);
  const paddingRight = length(style.paddingRight);
  const paddingTop = length(style.paddingTop);
  const fontSize = length(style.fontSize) || 16;
  const lineHeight =
    length(style.lineHeight) || Math.max(1, fontSize * 1.45);
  const contentWidth = Math.max(
    1,
    rect.width - borderLeft - borderRight - paddingLeft - paddingRight,
  );
  const selection = element.selectionStart ?? element.value.length;
  let prefix = "";
  for (
    let index = 0;
    index < selection && index < element.value.length;
    index += 1
  ) {
    prefix += element.value.charAt(index);
  }
  const mirror = document.createElement("div");
  mirror.setAttribute("aria-hidden", "true");
  mirror.style.position = "fixed";
  mirror.style.left = "0";
  mirror.style.top = "0";
  mirror.style.visibility = "hidden";
  mirror.style.pointerEvents = "none";
  mirror.style.boxSizing = "border-box";
  mirror.style.width = `${contentWidth}px`;
  mirror.style.padding = "0";
  mirror.style.border = "0";
  mirror.style.margin = "0";
  mirror.style.fontStyle = style.fontStyle;
  mirror.style.fontWeight = style.fontWeight;
  mirror.style.fontSize = style.fontSize;
  mirror.style.fontFamily = style.fontFamily;
  mirror.style.lineHeight = style.lineHeight;
  mirror.style.letterSpacing = style.letterSpacing;
  mirror.style.wordSpacing = style.wordSpacing;
  mirror.style.textTransform = style.textTransform;
  mirror.style.whiteSpace = "pre-wrap";
  mirror.style.wordBreak = style.wordBreak || "break-all";
  mirror.style.overflowWrap = style.overflowWrap;
  mirror.textContent = prefix;
  const marker = document.createElement("span");
  marker.textContent = "\u200b";
  mirror.appendChild(marker);
  document.body.appendChild(mirror);
  try {
    const mirrorRect = mirror.getBoundingClientRect();
    const markerRect = marker.getBoundingClientRect();
    const relativeX = Math.min(
      Math.max(markerRect.left - mirrorRect.left, 0),
      contentWidth - 2,
    );
    const lineIndex = Math.max(
      0,
      Math.round((markerRect.top - mirrorRect.top) / lineHeight),
    );
    return {
      x:
        rect.left +
        borderLeft +
        paddingLeft +
        relativeX -
        element.scrollLeft,
      y:
        rect.top +
        borderTop +
        paddingTop +
        lineIndex * lineHeight -
        element.scrollTop,
      width: 2,
      height: lineHeight,
    };
  } finally {
    mirror.remove();
  }
}

/**
 * Native paste menu trigger for tapped editable fields (New chat address,
 * onboarding import phrase). The first tap focuses the field and raises the
 * keyboard; WKWebView does not reliably deliver click for that tap and the
 * pointer/focus order is not fixed, so both focus and click schedule the same
 * frame and the tap point is resolved there. A focus without any pointer tap
 * (programmatic focus) finds no tap point and stays silent. The frame does
 * not require the field to be active yet: iOS focuses a textarea later than
 * the first frame. The caret rect is read on that frame so the menu anchors to
 * the settled caret position.
 */
export function usePasteMenu() {
  const platform = usePlatform();
  const pasteMenuFrame = useRef<number | null>(null);
  const tapPoint = useRef<{ x: number; y: number } | null>(null);

  useEffect(
    () => () => {
      if (pasteMenuFrame.current !== null) {
        window.cancelAnimationFrame(pasteMenuFrame.current);
        pasteMenuFrame.current = null;
      }
      tapPoint.current = null;
    },
    [],
  );

  function noteTap(x: number, y: number): void {
    tapPoint.current = { x, y };
  }

  function present(
    element: HTMLTextAreaElement,
    point?: { x: number; y: number },
  ): void {
    if (typeof platform.presentPasteMenu !== "function") {
      tapPoint.current = null;
      return;
    }
    if (point !== undefined) {
      tapPoint.current = point;
    }
    if (pasteMenuFrame.current !== null) {
      window.cancelAnimationFrame(pasteMenuFrame.current);
    }
    pasteMenuFrame.current = window.requestAnimationFrame(() => {
      pasteMenuFrame.current = null;
      const tap = tapPoint.current;
      if (tap === null || !element.isConnected) {
        tapPoint.current = null;
        return;
      }
      const caret = caretRectForField(element);
      tapPoint.current = null;
      platform.presentPasteMenu?.({
        x: caret.x,
        y: caret.y,
        width: caret.width,
        height: caret.height,
        sourceX: tap.x,
        sourceY: tap.y,
      });
    });
  }

  return { noteTap, present };
}
