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
  const surfaceRef = useRef<HTMLButtonElement | null>(null);
  const openRef = useRef(open);
  openRef.current = open;
  const addressRef = useRef(conversation.address);
  addressRef.current = conversation.address;
  const onOpenChangeRef = useRef(onOpenChange);
  onOpenChangeRef.current = onOpenChange;
  const onOpenActionsRef = useRef(onOpenActions);
  onOpenActionsRef.current = onOpenActions;
  const touchHandlersRef = useRef<{
    start: (event: TouchEvent) => void;
    move: (event: TouchEvent) => void;
    finish: (event: TouchEvent, cancelled: boolean) => void;
  }>({
    start: () => {},
    move: () => {},
    finish: () => {},
  });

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

  function beginGesture(
    pointerId: number,
    clientX: number,
    clientY: number,
    surface: HTMLButtonElement | null,
  ) {
    if (gestureRef.current) {
      return;
    }
    clearLongPress();
    longPressTriggered.current = false;
    suppressClick.current = false;
    if (suppressTimer.current !== null) {
      clearTimeout(suppressTimer.current);
      suppressTimer.current = null;
    }
    const viewportWidth =
      typeof window === "undefined" ? 390 : window.innerWidth;
    const travel = conversationTrayTravel(viewportWidth);
    gestureRef.current = {
      pointerId,
      startX: clientX,
      startY: clientY,
      lastX: clientX,
      lastTime: performance.now(),
      mode: "pending",
      initialOffset: openRef.current ? -travel : 0,
      travel,
      moved: false,
    };
    if (pointerId >= 0) {
      try {
        surface?.setPointerCapture(pointerId);
      } catch {
        // Pointer capture is an enhancement; the gesture still works.
      }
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
      if (pointerId >= 0) {
        try {
          surface?.releasePointerCapture(pointerId);
        } catch {
          // Already released.
        }
      }
      onOpenActionsRef.current(addressRef.current);
    }, CONVERSATION_LONG_PRESS_MS);
  }

  function updateGesture(
    pointerId: number,
    clientX: number,
    clientY: number,
  ): boolean {
    const gesture = gestureRef.current;
    if (!gesture || gesture.pointerId !== pointerId) {
      return false;
    }
    const dx = clientX - gesture.startX;
    const dy = clientY - gesture.startY;
    if (gesture.mode === "pending") {
      if (Math.max(Math.abs(dx), Math.abs(dy)) < SWIPE_LOCK_PX) {
        return false;
      }
      clearLongPress();
      gesture.moved = true;
      const viewportWidth =
        typeof window === "undefined" ? 390 : window.innerWidth;
      if (!canStartSwipe(gesture.startX, viewportWidth)) {
        armClickSuppression();
        gesture.mode = "cancel";
        return false;
      }
      const locked = resolveSwipeLock(dx, dy);
      if (locked !== "horizontal") {
        armClickSuppression();
        gesture.mode = "cancel";
        return false;
      }
      gesture.mode = "horizontal";
    }
    if (gesture.mode !== "horizontal") {
      return false;
    }
    gesture.moved = true;
    armClickSuppression();
    const offset = clampSwipeOffset(
      gesture.initialOffset + dx,
      gesture.travel,
    );
    gesture.lastX = clientX;
    gesture.lastTime = performance.now();
    dragOffsetRef.current = offset;
    setDragOffset(offset);
    return true;
  }

  function finishGesture(
    pointerId: number,
    clientX: number,
    cancelled: boolean,
    surface: HTMLButtonElement | null,
  ) {
    const gesture = gestureRef.current;
    if (!gesture || gesture.pointerId !== pointerId) {
      return;
    }
    clearLongPress();
    if (pointerId >= 0) {
      try {
        surface?.releasePointerCapture(pointerId);
      } catch {
        // Already released.
      }
    }
    gestureRef.current = null;
    if (gesture.mode === "horizontal") {
      const offset =
        dragOffsetRef.current ??
        clampSwipeOffset(
          gesture.initialOffset + (clientX - gesture.startX),
          gesture.travel,
        );
      const elapsed = Math.max(1, performance.now() - gesture.lastTime);
      const velocity = (clientX - gesture.lastX) / elapsed;
      dragOffsetRef.current = null;
      setDragOffset(null);
      armClickSuppression();
      if (cancelled) {
        onOpenChangeRef.current(addressRef.current, false);
      } else {
        onOpenChangeRef.current(
          addressRef.current,
          settleSwipeOpen(offset, velocity, gesture.travel),
        );
      }
      return;
    }
    if (longPressTriggered.current || suppressClick.current || gesture.moved) {
      armClickSuppression();
    }
    if (cancelled && openRef.current) {
      onOpenChangeRef.current(addressRef.current, false);
    }
  }

  const cancelActiveGesture = () => {
    const gesture = gestureRef.current;
    if (!gesture) {
      return;
    }
    if (gesture.moved) {
      armClickSuppression();
    }
    clearLongPress();
    gestureRef.current = null;
    dragOffsetRef.current = null;
    setDragOffset(null);
    onOpenChangeRef.current(addressRef.current, false);
  };

  useEffect(() => {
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
    const cancelForExtraTouch = (event: TouchEvent) => {
      const gesture = gestureRef.current;
      if (
        !gesture ||
        gesture.pointerId >= 0 ||
        event.touches.length <= 1
      ) {
        return;
      }
      armClickSuppression();
      cancelActiveGesture();
    };
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("blur", onBlur);
    window.addEventListener("pointerdown", cancelForExtraPointer, true);
    window.addEventListener("touchstart", cancelForExtraTouch, {
      capture: true,
      passive: true,
    });
    return () => {
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("pointerdown", cancelForExtraPointer, true);
      window.removeEventListener("touchstart", cancelForExtraTouch, true);
      clearLongPress();
      if (suppressTimer.current !== null) {
        clearTimeout(suppressTimer.current);
        suppressTimer.current = null;
      }
    };
  }, []);

  touchHandlersRef.current = {
    start(event) {
      if (gestureRef.current || event.touches.length !== 1) {
        return;
      }
      const touch = event.touches[0];
      beginGesture(
        -touch.identifier - 1,
        touch.clientX,
        touch.clientY,
        surfaceRef.current,
      );
    },
    move(event) {
      const gesture = gestureRef.current;
      if (!gesture || gesture.pointerId >= 0) {
        return;
      }
      const identifier = -gesture.pointerId - 1;
      const touch = Array.from(event.touches).find(
        (candidate) => candidate.identifier === identifier,
      );
      if (!touch) {
        return;
      }
      if (
        updateGesture(gesture.pointerId, touch.clientX, touch.clientY) &&
        event.cancelable
      ) {
        event.preventDefault();
      }
    },
    finish(event, cancelled) {
      const gesture = gestureRef.current;
      if (!gesture || gesture.pointerId >= 0) {
        return;
      }
      const identifier = -gesture.pointerId - 1;
      const touch = Array.from(event.changedTouches).find(
        (candidate) => candidate.identifier === identifier,
      );
      finishGesture(
        gesture.pointerId,
        touch?.clientX ?? gesture.lastX,
        cancelled,
        surfaceRef.current,
      );
    },
  };

  useEffect(() => {
    if (!interactive) {
      return undefined;
    }
    const surface = surfaceRef.current;
    if (!surface) {
      return undefined;
    }
    const onTouchStart = (event: TouchEvent) =>
      touchHandlersRef.current.start(event);
    const onTouchMove = (event: TouchEvent) =>
      touchHandlersRef.current.move(event);
    const onTouchEnd = (event: TouchEvent) =>
      touchHandlersRef.current.finish(event, false);
    const onTouchCancel = (event: TouchEvent) =>
      touchHandlersRef.current.finish(event, true);
    surface.addEventListener("touchstart", onTouchStart, { passive: true });
    surface.addEventListener("touchmove", onTouchMove, { passive: false });
    surface.addEventListener("touchend", onTouchEnd, { passive: true });
    surface.addEventListener("touchcancel", onTouchCancel, { passive: true });
    return () => {
      surface.removeEventListener("touchstart", onTouchStart);
      surface.removeEventListener("touchmove", onTouchMove);
      surface.removeEventListener("touchend", onTouchEnd);
      surface.removeEventListener("touchcancel", onTouchCancel);
    };
  }, [interactive]);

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
    beginGesture(
      event.pointerId,
      event.clientX,
      event.clientY,
      event.currentTarget,
    );
  }

  function onPointerMove(event: ReactPointerEvent<HTMLButtonElement>) {
    if (
      updateGesture(event.pointerId, event.clientX, event.clientY) &&
      event.cancelable
    ) {
      event.preventDefault();
    }
  }

  function finishPointer(
    event: ReactPointerEvent<HTMLButtonElement>,
    cancelled: boolean,
  ) {
    finishGesture(
      event.pointerId,
      event.clientX,
      cancelled,
      event.currentTarget,
    );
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
        ref={(element) => {
          surfaceRef.current = element;
          rowRef?.(element);
        }}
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
