import type { Relation } from "@keel/contracts";

/**
 * Back-press fan-out shared by the Android and dev adapters.
 *
 * Handlers run newest-first (LIFO), like view controllers on a stack: the
 * page or sheet mounted last — a chat page over a tab root, a dialog over its
 * page — sees the press before whatever was mounted earlier. The first
 * handler that returns true consumes it. Registering one native listener per
 * subscriber let a second subscriber exit the app after an earlier one had
 * already consumed the same press.
 */
export function createBackRouter(fallback: (canGoBack: boolean) => void) {
  const handlers = new Set<() => boolean>();
  // Run only the subscribed handlers; true when one consumed the press. The
  // native side calls this directly (window.__keelBack) so back stays in the
  // app for whatever screen owns it.
  const tryDispatch = (): boolean => {
    for (const handler of [...handlers].reverse()) {
      if (handler()) {
        return true;
      }
    }
    return false;
  };
  return {
    subscribe(handler: () => boolean): () => void {
      handlers.add(handler);
      return () => {
        handlers.delete(handler);
      };
    },
    get size(): number {
      return handlers.size;
    },
    tryDispatch,
    dispatch(canGoBack: boolean): void {
      if (!tryDispatch()) {
        fallback(canGoBack);
      }
    },
  };
}

/** The two top-level destinations (§1.1); each keeps its own stack. */
export type TabId = "chats" | "settings";

export type TabPage =
  | { kind: "requests" }
  | { kind: "shareAddress" }
  | {
      kind: "new";
      prefillAddress?: string;
      /** One-shot token; NewChatScreen consumes it once, never replays. */
      prefillToken?: number;
    }
  | {
      kind: "chat";
      address: string;
      /** Known on the three in-app entries; deep links resolve it first. */
      relation?: Relation;
      /** Set when an external signal must scroll to one message. */
      focus?: { messageId: string; nonce: number };
    };

export interface TabsState {
  active: TabId;
  stacks: Record<TabId, TabPage[]>;
}

export const TAB_IDS: readonly TabId[] = ["chats", "settings"];

export function initialTabsState(active: TabId = "chats"): TabsState {
  return {
    active,
    stacks: { chats: [], settings: [] },
  };
}

/** Tapping the active tab returns it to its root; another tab keeps stacks. */
export function selectTab(state: TabsState, tab: TabId): TabsState {
  if (state.active === tab) {
    return { ...state, stacks: { ...state.stacks, [tab]: [] } };
  }
  return { ...state, active: tab };
}

/**
 * Chooses a tab without the re-tap root reset: opening a chat from another
 * tab must not silently drop the pages already on the Chats stack.
 */
export function activateTab(state: TabsState, tab: TabId): TabsState {
  return state.active === tab ? state : { ...state, active: tab };
}

export interface OpenChatOptions {
  relation?: Relation;
  focus?: { messageId: string; nonce: number };
}

/**
 * The one way a chat page enters the stack.
 *
 * - A chat with the same address already on top is a no-op unless it carries
 *   a new focus signal (a repeated notification reuses the same messageId).
 * - Anything else, including a requests page on top, pushes one page; a
 *   different address keeps the normal A → B → A back order.
 * - The Chats tab is always activated (never root-reset).
 */
export function openChatPage(
  state: TabsState,
  address: string,
  options: OpenChatOptions = {},
): TabsState {
  const activated = activateTab(state, "chats");
  const stack = activated.stacks.chats;
  const top = stack[stack.length - 1];
  if (top?.kind === "chat" && top.address === address) {
    if (!options.focus || top.focus?.nonce === options.focus.nonce) {
      return activated;
    }
    return {
      ...activated,
      stacks: {
        ...activated.stacks,
        chats: [
          ...stack.slice(0, -1),
          {
            ...top,
            ...(options.relation ? { relation: options.relation } : {}),
            focus: options.focus,
          },
        ],
      },
    };
  }
  const page: TabPage = {
    kind: "chat",
    address,
    ...(options.relation ? { relation: options.relation } : {}),
    ...(options.focus ? { focus: options.focus } : {}),
  };
  return pushPage(activated, "chats", page);
}

/** Monotonic one-shot token for New chat prefill consumption. */
let prefillTokenSeq = 0;
function nextPrefillToken(): number {
  prefillTokenSeq += 1;
  return prefillTokenSeq;
}

export interface NewChatPrefillOptions {
  prefillAddress?: string;
}

/**
 * Opens the New chat full-screen subpage inside the Chats stack (§1.1/1.3).
 * It is an action, not a top-level destination: anything older in the stack is
 * dropped so back always returns to the Chats list; a New page already on top
 * is kept (no duplicate layer) so its draft survives.
 *
 * With a prefill address (an address-link route), a new New chat page is
 * opened carrying `prefillAddress` plus a fresh one-shot `prefillToken`; an
 * existing New page draft is deliberately replaced. Both `openNewChatPage(
 * state, address)` and `openNewChatPage(state, { prefillAddress })` forms are
 * accepted.
 */
export function openNewChatPage(state: TabsState): TabsState;
export function openNewChatPage(state: TabsState, input: string): TabsState;
export function openNewChatPage(
  state: TabsState,
  input: NewChatPrefillOptions,
): TabsState;
export function openNewChatPage(
  state: TabsState,
  input?: string | NewChatPrefillOptions,
): TabsState {
  const activated = activateTab(state, "chats");
  const stack = activated.stacks.chats;
  const rawPrefill =
    typeof input === "string" ? input : input?.prefillAddress;
  const prefill = rawPrefill?.trim();
  const top = stack[stack.length - 1];
  if (top?.kind === "new" && !prefill) {
    return activated;
  }
  const page: TabPage = prefill
    ? {
        kind: "new",
        prefillAddress: prefill,
        prefillToken: nextPrefillToken(),
      }
    : { kind: "new" };
  if (top?.kind === "new") {
    return {
      ...activated,
      stacks: {
        ...activated.stacks,
        chats: [...stack.slice(0, -1), page],
      },
    };
  }
  return pushPage(resetStack(activated, "chats"), "chats", page);
}

/** Consumes a New page prefill token once; the address value is retained. */
export function consumeNewChatPrefill(state: TabsState): TabsState {
  const stack = state.stacks.chats;
  const top = stack[stack.length - 1];
  if (top?.kind !== "new" || top.prefillToken === undefined) {
    return state;
  }
  return {
    ...state,
    stacks: {
      ...state.stacks,
      chats: [
        ...stack.slice(0, -1),
        { kind: "new", ...(top.prefillAddress ? { prefillAddress: top.prefillAddress } : {}) },
      ],
    },
  };
}

/**
 * Opens the Share your address full-screen subpage inside the Chats stack.
 * Older Chats pages are dropped so back always returns to the list; a page
 * already on top is kept instead of stacking twice.
 */
export function openShareAddressPage(state: TabsState): TabsState {
  const activated = activateTab(state, "chats");
  const stack = activated.stacks.chats;
  const top = stack[stack.length - 1];
  if (top?.kind === "shareAddress") {
    return activated;
  }
  return pushPage(resetStack(activated, "chats"), "chats", {
    kind: "shareAddress",
  });
}

/**
 * Pushes the My info page on top of the current Chats stack without dropping
 * older pages, so entering it from Add someone returns to that draft. A page
 * already on top is kept instead of stacking twice.
 */
export function pushShareAddressPage(state: TabsState): TabsState {
  const activated = activateTab(state, "chats");
  const stack = activated.stacks.chats;
  const top = stack[stack.length - 1];
  if (top?.kind === "shareAddress") {
    return activated;
  }
  return pushPage(activated, "chats", { kind: "shareAddress" });
}

/** Chat, New chat and Share your address fill the screen and hide the mobile tab bar (§1.1). */
export function pageHidesTabs(state: TabsState): boolean {
  const kind = activePage(state)?.kind;
  return kind === "chat" || kind === "new" || kind === "shareAddress";
}

export function pushPage(
  state: TabsState,
  tab: TabId,
  page: TabPage,
): TabsState {
  return {
    ...state,
    stacks: { ...state.stacks, [tab]: [...state.stacks[tab], page] },
  };
}

export function popPage(state: TabsState, tab: TabId): TabsState {
  const stack = state.stacks[tab];
  if (stack.length === 0) {
    return state;
  }
  return {
    ...state,
    stacks: { ...state.stacks, [tab]: stack.slice(0, -1) },
  };
}

/** Drops every stacked page, leaving just the tab's root. */
export function resetStack(state: TabsState, tab: TabId): TabsState {
  return {
    ...state,
    stacks: { ...state.stacks, [tab]: [] },
  };
}

export function topPage(state: TabsState, tab: TabId): TabPage | null {
  const stack = state.stacks[tab];
  return stack.length > 0 ? stack[stack.length - 1] : null;
}

/** The active tab's top page; null at a tab root. */
export function activePage(state: TabsState): TabPage | null {
  return topPage(state, state.active);
}

/** Tab roots are the only place the system back key may leave the app. */
export function atTabRoot(state: TabsState): boolean {
  return state.stacks[state.active].length === 0;
}

/**
 * True when an update leaves the Chats tab at its root after a page was open.
 * The list stays mounted under the chat page, so returning to the root must
 * make it reread even when the mark-read notification never ran.
 */
export function returnedToChatsRoot(
  previous: TabsState,
  next: TabsState,
): boolean {
  return previous.stacks.chats.length > 0 && next.stacks.chats.length === 0;
}
