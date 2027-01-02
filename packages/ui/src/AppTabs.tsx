import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";

import type {
  MessagePeerGetResponse,
  PlatformAdapter,
  Relation,
  VaultStatus,
} from "@keel/contracts";

import {
  TAB_IDS,
  activateTab,
  atTabRoot,
  consumeNewChatPrefill,
  initialTabsState,
  openChatPage,
  openNewChatPage,
  openShareAddressPage,
  pageHidesTabs,
  pushShareAddressPage,
  popPage,
  pushPage,
  resetStack,
  returnedToChatsRoot,
  selectTab,
  topPage,
  type TabId,
  type TabPage,
  type TabsState,
} from "./backRouter.ts";
import { ChatScreen } from "./ChatScreen.tsx";
import { ChatsScreen } from "./ChatsScreen.tsx";
import { NewChatIcon } from "./NewChatIcon.tsx";
import { displayAddress } from "./chats.ts";
import {
  edgeSwipeRouteCovered,
  type EdgeSwipeRouteStatus,
} from "./edgeSwipeBack.ts";
import { DemoChatScreen } from "./demo/DemoChatScreen.tsx";
import { isDemoAddress } from "./demo/demoStore.ts";
import { useDialogFocus } from "./dialogFocus.ts";
import { useMenuKeyboard } from "./menuKeyboard.ts";
import { NewChatScreen } from "./NewChatScreen.tsx";
import { PlatformProvider, usePlatform } from "./PlatformProvider.tsx";
import { RequestsScreen } from "./RequestsScreen.tsx";
import { SettingsScreen } from "./SettingsScreen.tsx";
import { ShareAddressScreen } from "./ShareAddressScreen.tsx";
import { useSessionView } from "./sessionState.ts";
import type { Strings } from "./i18n.ts";
import type { PushPromptController } from "./pushPrompt.ts";
import {
  disposePushLookup,
  expirePushTargetFallback,
  initialPushLookupState,
  isPushMessageReceivedForTarget,
  pushLookupTimeoutDelayMs,
  pushTargetExpiryDelayMs,
  requestPushRetryNow,
  resolvePushLookup,
  retryPushLookup,
  startPushLookup,
  syncPushLookupTarget,
  timeoutPushLookup,
  type PendingPushTarget,
  type PushLookupAction,
  type PushLookupState,
  type PushLookupTransition,
} from "./pushTarget.ts";
import type { VaultCoreClient } from "./types.ts";
import { lockVault } from "./vaultLock.ts";

/** Second press within this window leaves the app (§1.1 root back rule). */
export const EXIT_PRESS_WINDOW_MS = 2000;
export const DESKTOP_TABS_QUERY = "(min-width: 900px)";

/**
 * Home-screen badge value: the raw unread total once the local Chats list is
 * authoritative and the vault is interactive; 0 otherwise. Visibility is not
 * an input, so hidden keeps the last authoritative value.
 */
export function appBadgeValue(
  listReady: boolean,
  vaultInteractive: boolean,
  unread: number,
): number {
  if (!listReady || !vaultInteractive) {
    return 0;
  }
  return Number.isSafeInteger(unread) && unread > 0 ? unread : 0;
}

/** Foreground-only calibration gate: background late refreshes never write. */
export function shouldCalibrateAppBadge(
  listReady: boolean,
  vaultInteractive: boolean,
  generation: number | null | undefined,
  appActive: boolean,
): boolean {
  return Boolean(
    appActive &&
      listReady &&
      vaultInteractive &&
      generation !== null &&
      generation !== undefined,
  );
}

function platformIsForeground(platform: PlatformAdapter): boolean {
  try {
    return platform.getAppState() === "active";
  } catch {
    return false;
  }
}

interface AppBadgeAuthorityPlatform {
  getAppBadgeGeneration?: () => number | null;
  setAppBadgeForGeneration?: (count: number, generation: number) => void;
  subscribeAppBadgeAuthority?: (
    listener: (state: { generation: number; armed: boolean }) => void,
  ) => () => void;
}

// Host-injected demo-build flag. A module-local declaration keeps packages/ui
// typecheckable on its own; hosts that declare it globally still compile.
declare const __KEEL_DEMO__: boolean;

/** Inactive tabs must not see the system back key. */
function withoutBack(platform: PlatformAdapter): PlatformAdapter {
  return {
    ...platform,
    subscribeBackButton: () => () => undefined,
  };
}

function useDesktopTabs(): boolean {
  const [desktop, setDesktop] = useState(
    () =>
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia(DESKTOP_TABS_QUERY).matches,
  );
  useEffect(() => {
    if (
      typeof window === "undefined" ||
      typeof window.matchMedia !== "function"
    ) {
      return;
    }
    const query = window.matchMedia(DESKTOP_TABS_QUERY);
    const update = () => setDesktop(query.matches);
    update();
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);
  return desktop;
}

/**
 * Navigation shell (§1.1/1.2/1.3/13.1): two tabs (Chats / Settings), each
 * with its own stack. New chat is a full-screen subpage inside the Chats
 * stack; every root and stacked page stays mounted so drafts, scroll offsets
 * and history survive tab switches; inactive panels are hidden and inactive
 * tabs get a platform adapter that ignores the system back key.
 */
/** Inline 24px tab glyphs; no icon dependency (§1.1.1). */
function TabIcon({ tab }: { tab: TabId }) {
  return (
    <svg viewBox="0 0 24 24" focusable="false">
      {tab === "chats" ? (
        <path d="M21 11.5a8.4 8.4 0 0 1-8.5 8.4 8.9 8.9 0 0 1-3.8-.8L4 20l1-4.1a8.3 8.3 0 0 1-.9-3.8A8.4 8.4 0 0 1 12.5 3 8.4 8.4 0 0 1 21 11.5z" />
      ) : (
        <>
          <circle cx="12" cy="12" r="3.2" />
          <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
        </>
      )}
    </svg>
  );
}

export function AppTabs({
  core,
  t,
  locale,
  status,
  onStatus,
  syncTick,
  onAccountDeleted,
  onVaultTerminalState,
  onLocked,
  appVersion,
  appBuild,
  onScanRequest,
  scannedAddress,
  onScannedConsumed,
  addressFocusRequest,
  vaultInteractive = false,
  pushPrompt = null,
  pendingPushTarget = null,
  onPendingPushTargetHandled,
  onAuthFailed,
  modalOpen: rootModalOpen = false,
  onMainSurfaceChange,
  onChatsRootActiveChange,
  onEdgeSwipeRouteChange,
}: {
  core: VaultCoreClient;
  t: Strings;
  locale: string;
  status: VaultStatus | null;
  onStatus: (status: VaultStatus) => void;
  syncTick?: number;
  onAccountDeleted: () => void;
  onVaultTerminalState?: (state: "uninitialized" | "locked") => void;
  onLocked: () => void;
  /** Host-supplied version shown in Settings › About. */
  appVersion?: string;
  /** Optional build number rendered as `version (build)`. */
  appBuild?: string;
  /** New page asks the app root to open the scan overlay. */
  onScanRequest?: () => void;
  /** Address produced by a scan; the New page writes it into the field once. */
  scannedAddress?: string | null;
  onScannedConsumed?: () => void;
  /** Bumped when the manual-entry path should focus the address field. */
  addressFocusRequest?: number;
  /** vaultUi is unlocked and interactive; false (default) is fail-closed. */
  vaultInteractive?: boolean;
  /** Shared D31 push controls; null keeps the legacy notifications page. */
  pushPrompt?: PushPromptController | null;
  /** Latest notification-target message hint held by KeelApp. */
  pendingPushTarget?: PendingPushTarget | null;
  onPendingPushTargetHandled?: (nonce: number) => void;
  onAuthFailed?: () => void;
  /** A root-level modal or the + menu owns the screen; tab panels are inert. */
  modalOpen?: boolean;
  /** Chats tab root is visible with no blocking page; strong prompt gate. */
  onMainSurfaceChange?: (ready: boolean) => void;
  /** Chats list root is the active page (chat detail, requests and other tabs are not). */
  onChatsRootActiveChange?: (active: boolean) => void;
  /** Reports route coverage and modal blockers to KeelApp's edge-swipe owner. */
  onEdgeSwipeRouteChange?: (status: EdgeSwipeRouteStatus) => void;
}) {
  const platform = usePlatform();
  const desktop = useDesktopTabs();
  const [tabs, setTabs] = useState<TabsState>(() => initialTabsState());
  const [chatsUnread, setChatsUnread] = useState(0);
  // Independent calibration nonce: every authoritative count report (even
  // the same value), foreground event, authority change, sync/read refresh,
  // vault readiness transition, and list-ready transition advances it.
  const [badgeCalibrationEpoch, setBadgeCalibrationEpoch] = useState(0);
  // Fail closed until the platform reports an authoritative foreground state.
  const [appActive, setAppActive] = useState(() => platformIsForeground(platform));
  // Stable identity: ChatsScreen's counts effect depends on this callback;
  // a fresh function each render would loop the setState below.
  const handleChatsUnreadChange = useCallback((unread: number) => {
    setChatsUnread(unread);
    setBadgeCalibrationEpoch((epoch) => epoch + 1);
  }, []);
  // Bumped when an open chat cleared its unread count, so the (hidden) Chats
  // list and the tab badge reread the authoritative counts.
  const [readTick, setReadTick] = useState(0);
  // The list shows a block outcome after the chat that caused it closed.
  const [listToast, setListToastState] = useState("");
  const listToastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  function setListToast(message: string) {
    if (listToastTimer.current !== null) {
      clearTimeout(listToastTimer.current);
      listToastTimer.current = null;
    }
    setListToastState(message);
    if (message) {
      listToastTimer.current = setTimeout(() => {
        listToastTimer.current = null;
        setListToastState("");
      }, 4500);
    }
  }
  useEffect(
    () => () => {
      if (listToastTimer.current !== null) {
        clearTimeout(listToastTimer.current);
        listToastTimer.current = null;
      }
    },
    [],
  );
  // One-shot: the list drops the row a chat just blocked, before its refresh.
  const [blockedPeer, setBlockedPeer] = useState<{
    address: string;
    nonce: number;
  } | null>(null);
  const { address } = useSessionView();
  const [exitHint, setExitHint] = useState(false);
  // Remount keys reset a tab root on re-tap (Settings); the stacks themselves
  // live in `tabs`.
  const [settingsKey, setSettingsKey] = useState(0);
  const [newChatMenuOpen, setNewChatMenuOpen] = useState(false);
  const newChatMenuOpenRef = useRef(false);
  useEffect(() => {
    newChatMenuOpenRef.current = newChatMenuOpen;
  }, [newChatMenuOpen]);
  const newChatMenuRef = useRef<HTMLDivElement | null>(null);
  const newChatMenuListRef = useRef<HTMLDivElement | null>(null);
  const newChatMenuTriggerRef = useRef<HTMLElement | null>(null);
  const restoreMenuFocusRef = useRef(false);
  // Paywall "View membership plans/status" opens the membership subpage in
  // Settings with a fresh token; manual tab changes clear it.
  const [membershipEntry, setMembershipEntry] = useState<{
    token: number;
  } | null>(null);
  const membershipToken = useRef(0);
  const [lockBusy, setLockBusy] = useState(false);
  const [lockFailed, setLockFailed] = useState(false);
  const [settingsSubpage, setSettingsSubpage] = useState(false);
  const [accountDeleteFlowActive, setAccountDeleteFlowActive] =
    useState(false);
  const [chatEdgeSwipeBlock, setChatEdgeSwipeBlock] = useState<{
    sourceKey: string;
    blocked: boolean;
  } | null>(null);
  const activeChatSourceRef = useRef<string | null>(null);
  const lockFailedRef = useRef(false);
  const lockRetryRef = useRef<HTMLButtonElement | null>(null);
  const lockFocusReturn = useRef<HTMLElement | null>(null);
  useEffect(() => {
    lockFailedRef.current = lockFailed;
  }, [lockFailed]);
  // The overlay is modal for keyboard and screen readers too: focus moves to
  // its only button and returns to the invoking control once it closes.
  useEffect(() => {
    if (lockFailed) {
      const active = document.activeElement;
      lockFocusReturn.current = active instanceof HTMLElement ? active : null;
      lockRetryRef.current?.focus();
      return;
    }
    const previous = lockFocusReturn.current;
    lockFocusReturn.current = null;
    if (previous?.isConnected) {
      previous.focus();
    }
  }, [lockFailed]);

  // One tap from the Chats header. The helper retries once; failing twice is
  // fail-closed: the blocking overlay stays until a retry locks the vault.
  async function lockNow() {
    if (lockBusy) {
      return;
    }
    setLockBusy(true);
    try {
      await lockVault(core);
      setLockFailed(false);
      onLocked();
    } catch {
      setLockFailed(true);
    } finally {
      setLockBusy(false);
    }
  }

  // §1.1: a conversation, New chat or Settings subpage fills the screen; the
  // mobile tab bar returns with the root. Desktop keeps its sidebar.
  const fullScreen = pageHidesTabs(tabs) || (tabs.active === "settings" && settingsSubpage);
  const activeChatTop = tabs.active === "chats" ? topPage(tabs, "chats") : null;
  const activeChatTopIndex =
    tabs.active === "chats" ? tabs.stacks.chats.length - 1 : -1;
  const activeChatIsDemo =
    activeChatTop?.kind === "chat" &&
    __KEEL_DEMO__ === true &&
    isDemoAddress(activeChatTop.address);
  const activeChatSourceKey =
    activeChatTop?.kind === "chat" && !activeChatIsDemo
      ? `chats:${activeChatTopIndex}:${activeChatTop.address}`
      : null;
  activeChatSourceRef.current = activeChatSourceKey;
  // Unknown blocker state for a newly active chat fails closed until its
  // ChatScreen reports through the effect below.
  const activeChatBlocked =
    activeChatSourceKey !== null &&
    (chatEdgeSwipeBlock?.sourceKey !== activeChatSourceKey ||
      chatEdgeSwipeBlock.blocked);
  const edgeSwipeCovered =
    edgeSwipeRouteCovered(tabs, settingsSubpage) &&
    !(tabs.active === "chats" && activeChatIsDemo);
  const edgeSwipeBlocked = lockFailed || activeChatBlocked || newChatMenuOpen;
  const onEdgeSwipeRouteChangeRef = useRef(onEdgeSwipeRouteChange);
  onEdgeSwipeRouteChangeRef.current = onEdgeSwipeRouteChange;
  useEffect(() => {
    onEdgeSwipeRouteChangeRef.current?.({
      covered: edgeSwipeCovered,
      blocked: edgeSwipeBlocked,
    });
  }, [edgeSwipeBlocked, edgeSwipeCovered]);
  useEffect(
    () => () => {
      onEdgeSwipeRouteChangeRef.current?.({ covered: false, blocked: false });
    },
    [],
  );
  function handleChatEdgeSwipeBlock(sourceKey: string, blocked: boolean) {
    if (activeChatSourceRef.current !== sourceKey) {
      return;
    }
    setChatEdgeSwipeBlock({ sourceKey, blocked });
  }
  // Leaving the Chats tab or its stack drops the cached blocker state so a
  // return to the same chat starts from unknown/fail-closed until it reports.
  useEffect(() => {
    if (tabs.active !== "chats" || activeChatSourceKey === null) {
      setChatEdgeSwipeBlock(null);
    }
  }, [activeChatSourceKey, tabs.active]);
  const [chatsSurfaceReady, setChatsSurfaceReady] = useState(false);
  const [chatsListReady, setChatsListReady] = useState(false);
  const appBadge = appBadgeValue(chatsListReady, vaultInteractive, chatsUnread);
  useEffect(() => {
    const subscribeAuthority = (platform as AppBadgeAuthorityPlatform)
      .subscribeAppBadgeAuthority;
    if (typeof subscribeAuthority !== "function") {
      return;
    }
    // A new generation or an arm transition arrives through this native
    // event; recalibrate the same value once armed.
    return subscribeAuthority(() => {
      setBadgeCalibrationEpoch((epoch) => epoch + 1);
    });
  }, [platform]);
  useEffect(() => {
    setAppActive(platformIsForeground(platform));
    if (typeof platform.subscribeAppState !== "function") {
      return;
    }
    return platform.subscribeAppState((state) => {
      const active = state === "active";
      setAppActive(active);
      if (active) {
        // Returning to foreground drives a same-value recalibration.
        setBadgeCalibrationEpoch((epoch) => epoch + 1);
      }
    });
  }, [platform]);
  useEffect(() => {
    // A late refresh/effect while backgrounded must never write the ledger
    // active back to true; native calibration enforces the same gate.
    if (!appActive || !platformIsForeground(platform)) {
      return;
    }
    const badgePlatform = platform as AppBadgeAuthorityPlatform;
    if (typeof badgePlatform.setAppBadgeForGeneration === "function") {
      const generation = badgePlatform.getAppBadgeGeneration?.();
      if (
        !shouldCalibrateAppBadge(
          chatsListReady,
          vaultInteractive,
          generation,
          appActive,
        ) ||
        generation === null ||
        generation === undefined
      ) {
        // Never write 0 for lock/background/cold-start; wait for the
        // authoritative ready state, generation, and arm event.
        return;
      }
      badgePlatform.setAppBadgeForGeneration(appBadge, generation);
      return;
    }
    platform.setAppBadge?.(appBadge);
  }, [
    appActive,
    appBadge,
    badgeCalibrationEpoch,
    chatsListReady,
    platform,
    readTick,
    syncTick,
    vaultInteractive,
  ]);
  const chatsRootActive =
    tabs.active === "chats" &&
    atTabRoot(tabs) &&
    !lockFailed;
  const mainSurfaceReady = chatsRootActive && chatsSurfaceReady;
  const onMainSurfaceChangeRef = useRef(onMainSurfaceChange);
  onMainSurfaceChangeRef.current = onMainSurfaceChange;
  useEffect(() => {
    onMainSurfaceChangeRef.current?.(mainSurfaceReady);
  }, [mainSurfaceReady]);
  const onChatsRootActiveChangeRef = useRef(onChatsRootActiveChange);
  onChatsRootActiveChangeRef.current = onChatsRootActiveChange;
  useEffect(() => {
    onChatsRootActiveChangeRef.current?.(chatsRootActive);
  }, [chatsRootActive]);
  useEffect(
    () => () => {
      onMainSurfaceChangeRef.current?.(false);
      onChatsRootActiveChangeRef.current?.(false);
    },
    [],
  );

  const [pushFallbackRefreshTick, setPushFallbackRefreshTick] = useState(0);
  const pushLookupStateRef = useRef<PushLookupState>(initialPushLookupState());
  const pushLookupTimerRef = useRef<{
    nonce: number;
    epoch: number;
    kind: "timeout" | "retry";
    dueAt: number | null;
    timer: ReturnType<typeof setTimeout> | null;
  } | null>(null);
  const pendingPushTargetRef = useRef(pendingPushTarget);
  pendingPushTargetRef.current = pendingPushTarget;
  const onPendingPushTargetHandledRef = useRef(onPendingPushTargetHandled);
  onPendingPushTargetHandledRef.current = onPendingPushTargetHandled;
  const vaultInteractiveRef = useRef(vaultInteractive);
  vaultInteractiveRef.current = vaultInteractive;

  function getMessagePeerGet() {
    return core.messagePeerGet;
  }

  function clearPushLookupTimer(): void {
    const entry = pushLookupTimerRef.current;
    if (entry === null) {
      return;
    }
    if (entry.timer !== null) {
      clearTimeout(entry.timer);
    }
    pushLookupTimerRef.current = null;
  }

  function applyPushLookupState(next: PushLookupState): void {
    const current = pushLookupStateRef.current;
    if (next === current) {
      return;
    }
    pushLookupStateRef.current = next;
    const entry = pushLookupTimerRef.current;
    if (entry === null) {
      return;
    }
    if (entry.kind === "timeout") {
      if (
        next.lookup === null ||
        next.lookup.nonce !== entry.nonce ||
        next.lookup.epoch !== entry.epoch
      ) {
        clearPushLookupTimer();
      }
      return;
    }
    if (
      next.retry === null ||
      next.retry.nonce !== entry.nonce ||
      next.retry.epoch !== entry.epoch ||
      next.retry.dueAt !== entry.dueAt
    ) {
      clearPushLookupTimer();
    }
  }

  function performPushFallback(nonce: number): void {
    setMembershipEntry(null);
    setTabs((current) => resetStack(activateTab(current, "chats"), "chats"));
    setPushFallbackRefreshTick((tick) => tick + 1);
    onPendingPushTargetHandledRef.current?.(nonce);
  }

  function applyPushLookupTransition(transition: PushLookupTransition): void {
    applyPushLookupState(transition.state);
    const action = transition.action;
    if (action.kind === "open") {
      setMembershipEntry(null);
      openChat(action.address, {
        relation: action.relation,
        messageId: action.messageId,
        resetChatsStack: true,
      });
      onPendingPushTargetHandledRef.current?.(action.nonce);
    } else if (action.kind === "fallback") {
      performPushFallback(action.nonce);
    } else if (action.kind === "lookup") {
      issuePushLookup(action);
    } else if (action.kind === "retry") {
      schedulePushLookupRetry(action);
    }
  }

  function schedulePushLookupRetry(
    action: Extract<PushLookupAction, { kind: "retry" }>,
  ): void {
    const entry: {
      nonce: number;
      epoch: number;
      kind: "retry";
      dueAt: number;
      timer: ReturnType<typeof setTimeout> | null;
    } = {
      nonce: action.nonce,
      epoch: action.epoch,
      kind: "retry",
      dueAt: action.dueAt,
      timer: null,
    };
    entry.timer = setTimeout(() => {
      if (pushLookupTimerRef.current !== entry) {
        return;
      }
      pushLookupTimerRef.current = null;
      const retried = retryPushLookup(pushLookupStateRef.current, {
        nonce: entry.nonce,
        epoch: entry.epoch,
        activeTargetNonce: pendingPushTargetRef.current?.nonce ?? null,
        vaultInteractive: vaultInteractiveRef.current,
        lookupAvailable: typeof getMessagePeerGet() === "function",
        now: Date.now(),
      });
      applyPushLookupTransition(retried);
    }, action.delayMs);
    pushLookupTimerRef.current = entry;
  }

  function issuePushLookup(
    action: Extract<PushLookupAction, { kind: "lookup" }>,
  ): void {
    const lookup = getMessagePeerGet();
    if (typeof lookup !== "function") {
      const failed = resolvePushLookup(pushLookupStateRef.current, {
        nonce: action.nonce,
        epoch: action.epoch,
        failed: true,
        activeTargetNonce: pendingPushTargetRef.current?.nonce ?? null,
        vaultInteractive: vaultInteractiveRef.current,
        now: Date.now(),
      });
      applyPushLookupTransition(failed);
      return;
    }
    const entry: {
      nonce: number;
      epoch: number;
      kind: "timeout";
      dueAt: null;
      timer: ReturnType<typeof setTimeout> | null;
    } = {
      nonce: action.nonce,
      epoch: action.epoch,
      kind: "timeout",
      dueAt: null,
      timer: null,
    };
    entry.timer = setTimeout(() => {
      if (pushLookupTimerRef.current !== entry) {
        return;
      }
      pushLookupTimerRef.current = null;
      const timedOut = timeoutPushLookup(pushLookupStateRef.current, {
        nonce: entry.nonce,
        epoch: entry.epoch,
        activeTargetNonce: pendingPushTargetRef.current?.nonce ?? null,
        vaultInteractive: vaultInteractiveRef.current,
      });
      applyPushLookupTransition(timedOut);
    }, pushLookupTimeoutDelayMs(pushLookupStateRef.current, Date.now()));
    pushLookupTimerRef.current = entry;
    let promise: Promise<MessagePeerGetResponse>;
    try {
      promise = lookup.call(core, { messageId: action.messageId });
    } catch {
      if (pushLookupTimerRef.current === entry) {
        clearPushLookupTimer();
      }
      const failed = resolvePushLookup(pushLookupStateRef.current, {
        nonce: entry.nonce,
        epoch: entry.epoch,
        failed: true,
        activeTargetNonce: pendingPushTargetRef.current?.nonce ?? null,
        vaultInteractive: vaultInteractiveRef.current,
        now: Date.now(),
      });
      applyPushLookupTransition(failed);
      return;
    }
    void Promise.resolve(promise).then(
      (response) => {
        if (pushLookupTimerRef.current !== entry) {
          return;
        }
        clearPushLookupTimer();
        const resolved = resolvePushLookup(pushLookupStateRef.current, {
          nonce: entry.nonce,
          epoch: entry.epoch,
          response,
          failed: false,
          activeTargetNonce: pendingPushTargetRef.current?.nonce ?? null,
          vaultInteractive: vaultInteractiveRef.current,
          now: Date.now(),
        });
        applyPushLookupTransition(resolved);
      },
      () => {
        if (pushLookupTimerRef.current !== entry) {
          return;
        }
        clearPushLookupTimer();
        const failed = resolvePushLookup(pushLookupStateRef.current, {
          nonce: entry.nonce,
          epoch: entry.epoch,
          failed: true,
          activeTargetNonce: pendingPushTargetRef.current?.nonce ?? null,
          vaultInteractive: vaultInteractiveRef.current,
          now: Date.now(),
        });
        applyPushLookupTransition(failed);
      },
    );
  }

  function beginPushLookup(target: PendingPushTarget): void {
    const transition = startPushLookup(pushLookupStateRef.current, {
      target,
      ready: true,
      vaultInteractive: vaultInteractiveRef.current,
      lookupAvailable: typeof getMessagePeerGet() === "function",
      now: Date.now(),
    });
    applyPushLookupTransition(transition);
  }

  // Target changes/clears invalidate in-flight lookup results by epoch/nonce.
  useEffect(() => {
    const nonce = pendingPushTarget?.nonce ?? null;
    applyPushLookupState(
      syncPushLookupTarget(pushLookupStateRef.current, nonce),
    );
  }, [pendingPushTarget?.nonce]);

  // Expire an unconsumed target through the fallback path so Chats refreshes
  // even when the query never ran or the list was not ready.
  useEffect(() => {
    const target = pendingPushTarget;
    if (!target) {
      return undefined;
    }
    let timer: ReturnType<typeof setTimeout> | null = null;
    const arm = () => {
      const current = pendingPushTargetRef.current;
      if (!current || current.nonce !== target.nonce) {
        return;
      }
      const now = Date.now();
      const transition = expirePushTargetFallback(pushLookupStateRef.current, {
        target: current,
        now,
      });
      if (transition.action.kind === "fallback") {
        applyPushLookupTransition(transition);
        return;
      }
      timer = setTimeout(
        arm,
        Math.max(1, pushTargetExpiryDelayMs(current, now)),
      );
    };
    arm();
    return () => {
      if (timer !== null) {
        clearTimeout(timer);
      }
    };
  }, [pendingPushTarget]);

  // Consume once the Chats list is ready, even while another tab or chat is
  // active; the resulting open/fallback routes through Chats itself.
  useEffect(() => {
    if (!pendingPushTarget || !chatsListReady) {
      return;
    }
    beginPushLookup(pendingPushTarget);
  }, [chatsListReady, core, pendingPushTarget]);

  // A matching persisted-message event retries the local lookup immediately
  // without resetting the wait window; mismatches and terminal targets ignore.
  useEffect(() => {
    return core.subscribeUiEvent("message-received", (payload) => {
      const target = pendingPushTargetRef.current;
      if (
        target === null ||
        !isPushMessageReceivedForTarget(target, payload)
      ) {
        return;
      }
      const transition = requestPushRetryNow(pushLookupStateRef.current, {
        nonce: target.nonce,
        activeTargetNonce: target.nonce,
        vaultInteractive: vaultInteractiveRef.current,
        lookupAvailable: typeof getMessagePeerGet() === "function",
        now: Date.now(),
      });
      applyPushLookupTransition(transition);
    });
  }, [core]);

  useEffect(
    () => () => {
      pushLookupStateRef.current = disposePushLookup(pushLookupStateRef.current);
      clearPushLookupTimer();
    },
    [],
  );

  const tabsRef = useRef(tabs);
  useEffect(() => {
    tabsRef.current = tabs;
  }, [tabs]);

  // + menu: reuse the shared dialog focus and menu keyboard contracts.
  useDialogFocus(
    newChatMenuOpen,
    newChatMenuRef,
    () => closeNewChatMenu(),
    '[role="menuitem"]:not([disabled])',
  );
  useMenuKeyboard(newChatMenuOpen, newChatMenuListRef, () => closeNewChatMenu());
  useEffect(() => {
    if (newChatMenuOpen || !restoreMenuFocusRef.current) {
      return;
    }
    restoreMenuFocusRef.current = false;
    const trigger = newChatMenuTriggerRef.current;
    newChatMenuTriggerRef.current = null;
    if (trigger?.isConnected) {
      trigger.focus();
    }
  }, [newChatMenuOpen]);

  // Back on the Chats list after a chat or the requests page: the list stayed
  // mounted underneath, so bump the read tick to reread counts now. This also
  // covers a mark-read notification that never reached the list.
  const previousTabs = useRef(tabs);
  useEffect(() => {
    if (returnedToChatsRoot(previousTabs.current, tabs)) {
      setReadTick((tick) => tick + 1);
      if (topPage(previousTabs.current, "chats")?.kind === "requests") {
        setListToast("");
      }
    }
    previousTabs.current = tabs;
  }, [tabs]);

  // Each inactive tab gets its own adapter that drops back subscriptions, so
  // hidden pages never consume a press meant for the active tab.
  const inactivePlatforms = useMemo(
    () => ({
      chats: withoutBack(platform),
      settings: withoutBack(platform),
    }),
    [platform],
  );

  const exitAt = useRef(0);
  const hintTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (hintTimer.current !== null) {
        clearTimeout(hintTimer.current);
      }
    },
    [],
  );

  /** First press shows the hint; a second press within the window exits. */
  function promptExit(): boolean {
    const now = Date.now();
    if (now - exitAt.current <= EXIT_PRESS_WINDOW_MS) {
      exitAt.current = 0;
      setExitHint(false);
      return false;
    }
    exitAt.current = now;
    setExitHint(true);
    if (hintTimer.current !== null) {
      clearTimeout(hintTimer.current);
    }
    hintTimer.current = setTimeout(() => {
      hintTimer.current = null;
      setExitHint(false);
    }, EXIT_PRESS_WINDOW_MS);
    return true;
  }

  /** Roots own their own back handler; only the active one may prompt. */
  function promptExitFor(tab: TabId): boolean {
    return tabsRef.current.active === tab ? promptExit() : false;
  }

  useEffect(() => {
    return platform.subscribeBackButton(() => {
      // A failed lock blocks every exit path, including system back.
      if (lockFailedRef.current) {
        return true;
      }
      if (newChatMenuOpenRef.current) {
        closeNewChatMenu();
        return true;
      }
      const current = tabsRef.current;
      if (!atTabRoot(current)) {
        // The page on top consumes it through its own onBack.
        return false;
      }
      if (current.active !== "chats") {
        // Settings root owns the press (see promptExitFor).
        return false;
      }
      return promptExit();
    });
  }, [platform]);

  function push(tab: TabId, page: TabPage) {
    setTabs((current) => pushPage(current, tab, page));
  }

  // Monotonic per open signal: the ChatScreen effect keys on this, not the
  // message id, so repeating the same notification still relocates.
  const focusNonce = useRef(0);

  /**
   * The one path into a chat page. Every list row, accepted request, send and
   * future notification/deep link goes through here; a duplicate open of the
   * page already on top adds no layer.
   */
  function openChat(
    address: string,
    options: {
      relation?: Relation;
      messageId?: string;
      resetChatsStack?: boolean;
    } = {},
  ) {
    const focus = options.messageId
      ? { messageId: options.messageId, nonce: (focusNonce.current += 1) }
      : undefined;
    setTabs((current) => {
      const base = options.resetChatsStack
        ? resetStack(activateTab(current, "chats"), "chats")
        : current;
      return openChatPage(base, address, {
        ...(options.relation ? { relation: options.relation } : {}),
        ...(focus ? { focus } : {}),
      });
    });
  }

  function pop(tab: TabId) {
    setTabs((current) => popPage(current, tab));
  }

  function openNewChat() {
    setTabs((current) => openNewChatPage(current));
  }

  function openNewChatMenu(trigger?: HTMLElement | null) {
    const active = document.activeElement;
    newChatMenuTriggerRef.current =
      trigger ?? (active instanceof HTMLElement ? active : null);
    restoreMenuFocusRef.current = false;
    setNewChatMenuOpen(true);
  }

  function closeNewChatMenu(restoreFocus = true) {
    restoreMenuFocusRef.current = restoreFocus;
    setNewChatMenuOpen(false);
  }

  function chooseNewChatMenu(target: "myinfo" | "add") {
    restoreMenuFocusRef.current = false;
    newChatMenuTriggerRef.current = null;
    setNewChatMenuOpen(false);
    if (target === "myinfo") {
      openShareAddress();
    } else {
      openNewChat();
    }
  }

  function openNewChatWithAddress(prefillAddress: string) {
    setTabs((current) =>
      openNewChatPage(current, { prefillAddress }),
    );
  }

  function consumePrefillToken() {
    setTabs((current) => consumeNewChatPrefill(current));
  }

  function openConversationByAddress(address: string, relation?: Relation) {
    openChat(address, relation ? { relation } : {});
  }

  function openShareAddress() {
    setTabs((current) => openShareAddressPage(current));
  }

  function pushShareAddress() {
    setTabs((current) => pushShareAddressPage(current));
  }

  function openMembershipFromChat() {
    membershipToken.current += 1;
    setMembershipEntry({ token: membershipToken.current });
    setTabs((current) => activateTab(current, "settings"));
  }

  function openTab(tab: TabId) {
    // A manual tab press always drops any pending in-app destination token,
    // including a re-tap of Settings that remounts SettingsScreen.
    setMembershipEntry(null);
    setTabs((current) => {
      const next = selectTab(current, tab);
      if (
        current.active === tab &&
        tab === "settings" &&
        !accountDeleteFlowActive
      ) {
        // Re-tapping the active tab returns it to its root.
        setSettingsKey((key) => key + 1);
      }
      return next;
    });
  }

  function onTabKeyDown(event: ReactKeyboardEvent<HTMLButtonElement>) {
    const index = TAB_IDS.indexOf(tabs.active);
    let next: number | null = null;
    if (event.key === "ArrowRight" || event.key === "ArrowDown") {
      next = (index + 1) % TAB_IDS.length;
    } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
      next = (index - 1 + TAB_IDS.length) % TAB_IDS.length;
    } else if (event.key === "Home") {
      next = 0;
    } else if (event.key === "End") {
      next = TAB_IDS.length - 1;
    }
    if (next === null) {
      return;
    }
    event.preventDefault();
    const target = TAB_IDS[next];
    openTab(target);
    document.getElementById(`tab-${target}`)?.focus();
  }

  const label = (tab: TabId): string => {
    switch (tab) {
      case "chats":
        return t.tabs.chats;
      case "settings":
        return t.tabs.settings;
    }
  };

  function pageFor(
    tab: TabId,
    page: TabPage,
    surfaceActive: boolean,
    pageIndex: number,
  ) {
    const edgeSwipeSourceKey = `${tab}:${pageIndex}:${
      page.kind === "chat" ? page.address : page.kind
    }`;
    if (page.kind === "shareAddress") {
      return (
        <ShareAddressScreen
          t={t}
          core={core}
          ownAddress={address}
          onBack={() => pop(tab)}
        />
      );
    }
    if (page.kind === "new") {
      return (
        <NewChatScreen
          core={core}
          t={t}
          onBack={() => pop("chats")}
          ownAddress={address}
          onScanRequest={onScanRequest}
          onViewMyInfo={() => pushShareAddress()}
          scannedAddress={scannedAddress}
          onScannedConsumed={onScannedConsumed}
          addressFocusRequest={addressFocusRequest}
          prefillAddress={page.prefillAddress}
          prefillToken={page.prefillToken}
          onPrefillConsumed={consumePrefillToken}
          onOpenConversation={(address, relation) => {
            // §1.3: sending from New lands in Chats with the new chat open,
            // as the only page above the Chats list; any older page is dropped
            // so back returns to the list and New unmounts (draft cleared).
            openChat(address, { relation, resetChatsStack: true });
          }}
        />
      );
    }
    if (page.kind === "requests") {
      return (
        <RequestsScreen
          core={core}
          t={t}
          locale={locale}
          syncTick={syncTick}
          toast={surfaceActive ? listToast : ""}
          onBack={() => pop("chats")}
          onOpenConversation={(address, relation) => {
            openChat(address, { relation });
          }}
          onRejected={() => setListToast(t.requests.rejectedToast)}
        />
      );
    }
    // Demo chats are read-only replays; they never reach the kernel.
    if (__KEEL_DEMO__ === true && isDemoAddress(page.address)) {
      return (
        <DemoChatScreen
          t={t}
          address={page.address}
          onBack={() => pop(tab)}
        />
      );
    }
    return (
      <ChatScreen
        core={core}
        t={t}
        locale={locale}
        address={page.address}
        initialRelation={page.relation}
        focus={page.focus}
        syncTick={syncTick}
        vaultInteractive={vaultInteractive}
        pushPrompt={pushPrompt}
        surfaceActive={surfaceActive}
        edgeSwipeSourceKey={edgeSwipeSourceKey}
        onEdgeSwipeBlockChange={handleChatEdgeSwipeBlock}
        ownAddress={address}
        onOpenConversationByAddress={openConversationByAddress}
        onNewChatWithAddress={openNewChatWithAddress}
        onOpenMembership={openMembershipFromChat}
        onRead={() => setReadTick((tick) => tick + 1)}
        onPeerBlocked={(peer) => {
          setBlockedPeer((current) => ({
            address: peer,
            nonce: (current?.nonce ?? 0) + 1,
          }));
          setReadTick((tick) => tick + 1);
          setListToast(t.blocked.blockedToast);
        }}
        onBack={() => pop(tab)}
      />
    );
  }

  function renderStack(tab: TabId) {
    const stack = tabs.stacks[tab];
    const top = stack.length - 1;
    return (
      <>
        <div className="tab-root" inert={stack.length > 0}>
          {tab === "chats" ? (
            <ChatsScreen
              core={core}
              t={t}
              locale={locale}
              syncTick={syncTick}
              lockBusy={lockBusy}
              onLockNow={() => void lockNow()}
              onOpenConversation={(address, relation) => {
                openChat(address, { relation });
              }}
              onOpenRequests={() => push("chats", { kind: "requests" })}
              onNewChat={() => openNewChat()}
              onMyInfo={() => openShareAddress()}
              newChatMenuOpen={newChatMenuOpen}
              onOpenNewChatMenu={(trigger) => openNewChatMenu(trigger)}
              onCountsChange={handleChatsUnreadChange}
              readTick={readTick}
              refreshTick={pushFallbackRefreshTick}
              toast={
                tabs.active === "chats" && atTabRoot(tabs) ? listToast : ""
              }
              blockedAddress={blockedPeer}
              surfaceActive={chatsRootActive}
              accountDeleteFlowActive={accountDeleteFlowActive}
              onVaultTerminalState={onVaultTerminalState}
              onSurfaceReady={setChatsSurfaceReady}
              onListReady={setChatsListReady}
              onAuthFailed={onAuthFailed}
            />
          ) : null}
          {tab === "settings" ? (
            <SettingsScreen
              key={`settings-${settingsKey}`}
              core={core}
              t={t}
              status={status}
              onStatus={onStatus}
              onBack={() => openTab("chats")}
              onBackAtRoot={() => promptExitFor("settings")}
              onAccountDeleted={onAccountDeleted}
              onLocked={onLocked}
              appVersion={appVersion}
              appBuild={appBuild}
              membershipEntry={membershipEntry}
              pushPrompt={pushPrompt}
              active={tabs.active === tab}
              onEdgeSwipeSubpageChange={setSettingsSubpage}
              onAccountDeletingChange={setAccountDeleteFlowActive}
            />
          ) : null}
        </div>
        {stack.map((page, index) => (
          <div
            className="tab-overlay"
            key={`${page.kind}-${index}`}
            inert={index < top}
          >
            {pageFor(tab, page, tabs.active === tab && index === top, index)}
          </div>
        ))}
      </>
    );
  }

  const modalOpen = rootModalOpen || newChatMenuOpen;

  const tabbar = (
    <div className="tabbar" inert={lockFailed || modalOpen}>
      <div className="tabbar-brand" aria-hidden="true">
        {t.brand}
        {__KEEL_DEMO__ === true ? (
          <span className="demo-badge">{t.demo.badge}</span>
        ) : null}
      </div>
      {desktop ? (
        <button
          className="tabbar-new"
          type="button"
          aria-label={t.chats.newChat}
          aria-haspopup="dialog"
          aria-controls="chats-new-menu"
          aria-expanded={newChatMenuOpen}
          onClick={(event) => openNewChatMenu(event.currentTarget)}
        >
          <NewChatIcon />
          <span>{t.chats.newChat}</span>
        </button>
      ) : null}
      <div className="tablist" role="tablist" aria-label={t.tabs.label}>
        {TAB_IDS.map((tab) => (
          <button
            key={tab}
            id={`tab-${tab}`}
            className="tab"
            role="tab"
            type="button"
            aria-selected={tabs.active === tab}
            aria-controls={`panel-${tab}`}
            aria-label={
              tab === "chats" && chatsUnread > 0
                ? t.tabs.chatsUnread(chatsUnread)
                : label(tab)
            }
            tabIndex={tabs.active === tab ? 0 : -1}
            onClick={() => openTab(tab)}
            onKeyDown={onTabKeyDown}
          >
            <span className="tab-icon" aria-hidden="true">
              <TabIcon tab={tab} />
              {tab === "chats" && chatsUnread > 0 ? (
                <span className="badge signal tab-badge" aria-hidden="true">
                  {chatsUnread > 99 ? "99+" : String(chatsUnread)}
                </span>
              ) : null}
            </span>
            <span className="tab-label">{label(tab)}</span>
          </button>
        ))}
      </div>
      {address ? (
        <div className="tabbar-address mono">{displayAddress(address)}</div>
      ) : null}
    </div>
  );

  return (
    <div className="app-tabs">
      {desktop ? tabbar : null}
      <div className="tab-panels" inert={lockFailed || modalOpen}>
        {TAB_IDS.map((tab) => (
          <div
            className="tab-panel"
            role="tabpanel"
            id={`panel-${tab}`}
            aria-labelledby={`tab-${tab}`}
            key={tab}
            hidden={tabs.active !== tab}
          >
            <PlatformProvider
              adapter={
                tabs.active === tab ? platform : inactivePlatforms[tab]
              }
            >
              {renderStack(tab)}
            </PlatformProvider>
          </div>
        ))}
      </div>
      {!desktop && !fullScreen ? tabbar : null}

      {newChatMenuOpen ? (
        <div
          ref={newChatMenuRef}
          className="sheet-wrap"
          role="dialog"
          aria-modal="true"
          aria-labelledby="chats-new-menu-title"
          id="chats-new-menu"
          onClick={(event) => {
            if (event.target === event.currentTarget) {
              closeNewChatMenu();
            }
          }}
        >
          <div className="sheet sheet-dock new-chat-menu">
            <div className="sheet-handle" aria-hidden="true" />
            <div className="sheet-head">
              <h2 id="chats-new-menu-title">{t.chats.newChat}</h2>
              <button
                className="ghost"
                type="button"
                data-native-close
                aria-label={t.close}
                onClick={() => closeNewChatMenu()}
              >
                {t.close}
              </button>
            </div>
            <div
              ref={newChatMenuListRef}
              className="dock-group new-chat-menu-list"
              role="menu"
              aria-labelledby="chats-new-menu-title"
            >
              <button
                className="dock-option new-chat-menu-option"
                type="button"
                role="menuitem"
                onClick={() => chooseNewChatMenu("myinfo")}
              >
                <span className="dock-icon" aria-hidden="true">
                  <QrMenuIcon />
                </span>
                <span className="grow">
                  <strong>{t.chats.myInfo}</strong>
                  <span className="sub">{t.chats.myInfoDesc}</span>
                </span>
                <span className="chev" aria-hidden="true">
                  ›
                </span>
              </button>
              <button
                className="dock-option new-chat-menu-option"
                type="button"
                role="menuitem"
                onClick={() => chooseNewChatMenu("add")}
              >
                <span className="dock-icon" aria-hidden="true">
                  <PersonPlusIcon />
                </span>
                <span className="grow">
                  <strong>{t.chats.addSomeone}</strong>
                  <span className="sub">{t.chats.addSomeoneDesc}</span>
                </span>
                <span className="chev" aria-hidden="true">
                  ›
                </span>
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {lockFailed ? (
        <div
          className="lock-block"
          role="alertdialog"
          aria-modal="true"
          aria-labelledby="keel-lock-block-title"
          aria-describedby="keel-lock-block-body"
          onKeyDown={(event) => {
            if (event.key !== "Tab") {
              return;
            }
            // The retry button is the only control; keep Tab in the overlay.
            event.preventDefault();
            lockRetryRef.current?.focus();
          }}
        >
          <div className="lock-block-card">
            <h2 id="keel-lock-block-title">
              {t.settings.account.lockStuckTitle}
            </h2>
            <p id="keel-lock-block-body">
              {t.settings.account.lockStuckBody}
            </p>
            <button
              ref={lockRetryRef}
              className="primary"
              type="button"
              disabled={lockBusy}
              onClick={() => void lockNow()}
            >
              {t.settings.account.lockStuckRetry}
            </button>
          </div>
        </div>
      ) : null}

      {exitHint ? (
        <div className="tab-exit-hint" role="status" aria-live="assertive">
          {t.tabs.exitHint}
        </div>
      ) : null}
    </div>
  );
}

function QrMenuIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      aria-hidden="true"
      focusable="false"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <rect x="4" y="4" width="6" height="6" rx="1" />
      <rect x="14" y="4" width="6" height="6" rx="1" />
      <rect x="4" y="14" width="6" height="6" rx="1" />
      <path d="M14 14h2v2h-2z" />
      <path d="M18 14h2v2h-2z" />
      <path d="M14 18h2v2h-2z" />
      <path d="M18 18h2v2h-2z" />
    </svg>
  );
}

function PersonPlusIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      aria-hidden="true"
      focusable="false"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <circle cx="10" cy="8" r="3.2" />
      <path d="M4 20a6 6 0 0 1 12 0" />
      <path d="M18 8v6" />
      <path d="M15 11h6" />
    </svg>
  );
}
