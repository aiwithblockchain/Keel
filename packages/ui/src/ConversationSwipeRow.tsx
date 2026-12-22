import {
  useEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";

import type { ConversationSummary } from "@keel/contracts";

import {
  conversationGroup,
  conversationRowState,
  isMessageMenuKey,
} from "./chats.ts";
import {
  DeleteIcon,
  FoldIcon,
  PinIcon,
  UnreadIcon,
} from "./ConversationActionIcons.tsx";
import {
  CONVERSATION_LONG_PRESS_MS,
  SWIPE_LOCK_PX,
  canStartSwipe,
  clampSwipeOffset,
  conversationTrayTravel,
  resolveSwipeLock,
  settleSwipeOpen,
  type ConversationListAction,
  type SwipeLock,
} from "./conversationSwipe.ts";
import type { Strings } from "./i18n.ts";

interface Gesture {
  pointerId: number;
  startX: number;
  startY: number;
  lastX: number;
  lastTime: number;
  mode: SwipeLock;
  initialOffset: number;
  travel: number;
  moved: boolean;
}

/**
 * One Chats row plus its hidden action tray. Only accepted conversations get
 * pointer/context-menu actions; pending and expired rows stay plain buttons.
 */
export function ConversationSwipeRow({
  conversation,
  t,
  open,
  ariaLabel,
  title,
  rowRef,
  onOpenChange,
  onAction,
  onOpenActions,
  onActivate,
  children,
}: {
  conversation: ConversationSummary;
  t: Strings;
  open: boolean;
  ariaLabel: string;
  title: string;
  rowRef?: (element: HTMLButtonElement | null) => void;
  onOpenChange: (address: string, open: boolean) => void;
  onAction: (
    action: ConversationListAction,
    conversation: ConversationSummary,
  ) => void;
  onOpenActions: (address: string) => void;
  onActivate: (conversation: ConversationSummary) => void;
  children: ReactNode;
}) {
  const interactive = conversation.relation === "accepted";
  const rowState = conversationRowState(conversation);
  const group = conversationGroup(conversation);
  const unread = rowState !== "read";
  const surfaceClass = `convo${unread ? " unread" : ""}${
    rowState === "markedUnread" ? " marked" : ""
  }${group === "folded" ? " folded" : ""}${group === "pinned" ? " pinned" : ""}`;

  const pinLabel = conversation.pinned === true ? t.chats.unpin : t.chats.pin;
  const readActionLabel =
    rowState === "read" ? t.chats.swipeUnreadShort : t.chats.swipeReadShort;
  const readActionAria =
    rowState === "read" ? t.chats.markUnread : t.chats.markRead;
  const foldLabel = conversation.folded === true ? t.chats.unfold : t.chats.fold;

  const [dragOffset, setDragOffset] = useState<number | null>(null);
  const dragOffsetRef = useRef<number | null>(null);
  const gestureRef = useRef<Gesture | null>(null);
  const longPressTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const suppressTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const longPressTriggered = useRef(false);
  const suppressClick = useRef(false);

  function clearLongPress() {
    if (longPressTimer.current !== null) {
      clearTimeout(longPressTimer.current);
      longPressTimer.current = null;
    }
  }

  function armClickSuppression() {
    suppressClick.current = true;
    if (suppressTimer.current !== null) {
      clearTimeout(suppressTimer.current);
    }
    suppressTimer.current = setTimeout(() => {
      suppressClick.current = false;
      longPressTriggered.current = false;
      suppressTimer.current = null;
    }, 400);
  }

  useEffect(() => {
    const cancelActiveGesture = () => {
      const gesture = gestureRef.current;
      if (!gesture) {
        return;
      }
      clearLongPress();
      gestureRef.current = null;
      dragOffsetRef.current = null;
      setDragOffset(null);
      onOpenChange(conversation.address, false);
    };
    const onScroll = () => {
      clearLongPress();
      cancelActiveGesture();
    };
    const onBlur = () => {
      clearLongPress();
      cancelActiveGesture();
    };
    const cancelForExtraPointer = (event: PointerEvent) => {
      if (event.isPrimary || !gestureRef.current) {
        return;
      }
      armClickSuppression();
      cancelActiveGesture();
    };
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("blur", onBlur);
    window.addEventListener("pointerdown", cancelForExtraPointer, true);
    return () => {
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("pointerdown", cancelForExtraPointer, true);
      clearLongPress();
      if (suppressTimer.current !== null) {
        clearTimeout(suppressTimer.current);
        suppressTimer.current = null;
      }
    };
  }, []);

  function onPointerDown(event: ReactPointerEvent<HTMLButtonElement>) {
    if (!interactive) {
      return;
    }
    if (!event.isPrimary) {
      return;
    }
    if (event.pointerType === "mouse" && event.button !== 0) {
      return;
    }
    clearLongPress();
    longPressTriggered.current = false;
    suppressClick.current = false;
    if (suppressTimer.current !== null) {
      clearTimeout(suppressTimer.current);
      suppressTimer.current = null;
    }
    const surface = event.currentTarget;
    const pointerId = event.pointerId;
    const viewportWidth =
      typeof window === "undefined" ? 390 : window.innerWidth;
    const travel = conversationTrayTravel(viewportWidth);
    gestureRef.current = {
      pointerId,
      startX: event.clientX,
      startY: event.clientY,
      lastX: event.clientX,
      lastTime: performance.now(),
      mode: "pending",
      initialOffset: open ? -travel : 0,
      travel,
      moved: false,
    };
    try {
      surface.setPointerCapture(pointerId);
    } catch {
      // Pointer capture is an enhancement; the gesture still works.
    }
    longPressTimer.current = setTimeout(() => {
      longPressTimer.current = null;
      const gesture = gestureRef.current;
      if (
        !gesture ||
        gesture.pointerId !== pointerId ||
        gesture.mode !== "pending"
      ) {
        return;
      }
      gesture.mode = "cancel";
      gestureRef.current = null;
      longPressTriggered.current = true;
      armClickSuppression();
      dragOffsetRef.current = null;
      setDragOffset(null);
      try {
        surface.releasePointerCapture(pointerId);
      } catch {
        // Already released.
      }
      onOpenActions(conversation.address);
    }, CONVERSATION_LONG_PRESS_MS);
  }

  function onPointerMove(event: ReactPointerEvent<HTMLButtonElement>) {
    const gesture = gestureRef.current;
    if (!gesture || gesture.pointerId !== event.pointerId) {
      return;
    }
    const dx = event.clientX - gesture.startX;
    const dy = event.clientY - gesture.startY;
    if (gesture.mode === "pending") {
      if (Math.max(Math.abs(dx), Math.abs(dy)) < SWIPE_LOCK_PX) {
        return;
      }
      clearLongPress();
      const viewportWidth =
        typeof window === "undefined" ? 390 : window.innerWidth;
      if (!canStartSwipe(gesture.startX, viewportWidth)) {
        gesture.mode = "cancel";
        return;
      }
      const locked = resolveSwipeLock(dx, dy);
      if (locked !== "horizontal") {
        gesture.mode = "cancel";
        return;
      }
      gesture.mode = "horizontal";
      gesture.moved = true;
    }
    if (gesture.mode !== "horizontal") {
      return;
    }
    gesture.moved = true;
    armClickSuppression();
    const offset = clampSwipeOffset(
      gesture.initialOffset + dx,
      gesture.travel,
    );
    gesture.lastX = event.clientX;
    gesture.lastTime = performance.now();
    dragOffsetRef.current = offset;
    setDragOffset(offset);
    if (event.cancelable) {
      event.preventDefault();
    }
  }

  function finishPointer(
    event: ReactPointerEvent<HTMLButtonElement>,
    cancelled: boolean,
  ) {
    const gesture = gestureRef.current;
    if (!gesture || gesture.pointerId !== event.pointerId) {
      return;
    }
    clearLongPress();
    try {
      event.currentTarget.releasePointerCapture(event.pointerId);
    } catch {
      // Already released.
    }
    gestureRef.current = null;
    if (gesture.mode === "horizontal") {
      const offset =
        dragOffsetRef.current ??
        clampSwipeOffset(
          gesture.initialOffset + (event.clientX - gesture.startX),
          gesture.travel,
        );
      const elapsed = Math.max(1, performance.now() - gesture.lastTime);
      const velocity = (event.clientX - gesture.lastX) / elapsed;
      dragOffsetRef.current = null;
      setDragOffset(null);
      armClickSuppression();
      if (cancelled) {
        onOpenChange(conversation.address, false);
      } else {
        onOpenChange(
          conversation.address,
          settleSwipeOpen(offset, velocity, gesture.travel),
        );
      }
      return;
    }
    if (longPressTriggered.current || suppressClick.current) {
      armClickSuppression();
    }
    if (cancelled && open) {
      onOpenChange(conversation.address, false);
    }
  }

  function onKeyDown(event: React.KeyboardEvent<HTMLButtonElement>) {
    if (!interactive || !isMessageMenuKey(event)) {
      return;
    }
    event.preventDefault();
    clearLongPress();
    onOpenActions(conversation.address);
  }

  function onContextMenu(event: React.MouseEvent<HTMLButtonElement>) {
    if (!interactive) {
      return;
    }
    event.preventDefault();
    clearLongPress();
    onOpenActions(conversation.address);
  }

  function activate() {
    if (suppressClick.current || longPressTriggered.current) {
      suppressClick.current = false;
      longPressTriggered.current = false;
      return;
    }
    onActivate(conversation);
  }

  return (
    <div className={`swipe-row${open ? " open" : ""}${dragOffset !== null ? " dragging" : ""}`}>
      <button
        ref={rowRef}
        className={surfaceClass}
        type="button"
        aria-label={ariaLabel}
        title={title}
        draggable={false}
        style={
          dragOffset !== null
            ? { transform: `translateX(${dragOffset}px)` }
            : undefined
        }
        onDragStart={(event) => event.preventDefault()}
        onClick={activate}
        onPointerDown={interactive ? onPointerDown : undefined}
        onPointerMove={interactive ? onPointerMove : undefined}
        onPointerUp={
          interactive ? (event) => finishPointer(event, false) : undefined
        }
        onPointerCancel={
          interactive ? (event) => finishPointer(event, true) : undefined
        }
        onKeyDown={interactive ? onKeyDown : undefined}
        onContextMenu={interactive ? onContextMenu : undefined}
      >
        {children}
      </button>
      {interactive ? (
        <div
          className="swipe-actions"
          role="group"
          aria-label={t.chats.actionsTitle}
          aria-hidden={open ? undefined : true}
          inert={open ? undefined : true}
        >
          <button
            className="swipe-action"
            type="button"
            tabIndex={open ? 0 : -1}
            aria-label={pinLabel}
            onClick={(event) => {
              event.stopPropagation();
              onAction("pin", conversation);
            }}
          >
            <PinIcon />
            <span>{pinLabel}</span>
          </button>
          <button
            className="swipe-action unread"
            type="button"
            tabIndex={open ? 0 : -1}
            aria-label={readActionAria}
            onClick={(event) => {
              event.stopPropagation();
              onAction("unread", conversation);
            }}
          >
            <UnreadIcon />
            <span>{readActionLabel}</span>
          </button>
          <button
            className="swipe-action"
            type="button"
            tabIndex={open ? 0 : -1}
            aria-label={foldLabel}
            onClick={(event) => {
              event.stopPropagation();
              onAction("fold", conversation);
            }}
          >
            <FoldIcon />
            <span>{foldLabel}</span>
          </button>
          <button
            className="swipe-action danger"
            type="button"
            tabIndex={open ? 0 : -1}
            aria-label={t.chats.delete}
            onClick={(event) => {
              event.stopPropagation();
              onAction("delete", conversation);
            }}
          >
            <DeleteIcon />
            <span>{t.chats.delete}</span>
          </button>
        </div>
      ) : null}
    </div>
  );
}
