import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";

import type { PlatformAdapter, Relation, VaultStatus } from "@keel/contracts";

import {
  TAB_IDS,
  activateTab,
  activePage,
  atTabRoot,
  initialTabsState,
  openChatPage,
  popPage,
  pushPage,
  resetStack,
  returnedToChatsRoot,
  selectTab,
  type TabId,
  type TabPage,
  type TabsState,
} from "./backRouter.ts";
import { ChatScreen } from "./ChatScreen.tsx";
import { ChatsScreen } from "./ChatsScreen.tsx";
import { displayAddress } from "./chats.ts";
import { DemoChatScreen } from "./demo/DemoChatScreen.tsx";
import { isDemoAddress } from "./demo/demoStore.ts";
import { NewChatScreen } from "./NewChatScreen.tsx";
import { PlatformProvider, usePlatform } from "./PlatformProvider.tsx";
import { RequestsScreen } from "./RequestsScreen.tsx";
import { SettingsScreen } from "./SettingsScreen.tsx";
import { useSessionView } from "./sessionState.ts";
import type { Strings } from "./i18n.ts";
import type { VaultCoreClient } from "./types.ts";
import { lockVault } from "./vaultLock.ts";

/** Second press within this window leaves the app (§1.1 root back rule). */
export const EXIT_PRESS_WINDOW_MS = 2000;
export const DESKTOP_TABS_QUERY = "(min-width: 900px)";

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
 * Navigation shell (§1.1/1.2/1.3): three tabs, each with its own stack.
 * Every tab root and every stacked page stays mounted so drafts, scroll
 * offsets and history survive tab switches; inactive panels are hidden and
 * inactive tabs get a platform adapter that ignores the system back key.
 */
/** Inline 24px tab glyphs; no icon dependency (§1.2 polish). */
function TabIcon({ tab }: { tab: TabId }) {
  return (
    <svg viewBox="0 0 24 24" focusable="false">
      {tab === "chats" ? (
        <path d="M21 11.5a8.4 8.4 0 0 1-8.5 8.4 8.9 8.9 0 0 1-3.8-.8L4 20l1-4.1a8.3 8.3 0 0 1-.9-3.8A8.4 8.4 0 0 1 12.5 3 8.4 8.4 0 0 1 21 11.5z" />
      ) : tab === "new" ? (
        <>
          <path d="M12 5v14" />
          <path d="M5 12h14" />
        </>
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
  onLocked,
  appVersion,
  appBuild,
  onScanRequest,
  scannedAddress,
  onScannedConsumed,
  addressFocusRequest,
}: {
  core: VaultCoreClient;
  t: Strings;
  locale: string;
  status: VaultStatus | null;
  onStatus: (status: VaultStatus) => void;
  syncTick?: number;
  onAccountDeleted: () => void;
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
}) {
  const platform = usePlatform();
  const desktop = useDesktopTabs();
  const [tabs, setTabs] = useState<TabsState>(() => initialTabsState());
  const [chatsUnread, setChatsUnread] = useState(0);
  // Bumped when an open chat cleared its unread count, so the (hidden) Chats
  // list and the tab badge reread the authoritative counts.
  const [readTick, setReadTick] = useState(0);
  // The list shows a block outcome after the chat that caused it closed.
  const [listToast, setListToast] = useState("");
  // One-shot: the list drops the row a chat just blocked, before its refresh.
  const [blockedPeer, setBlockedPeer] = useState<{
    address: string;
    nonce: number;
  } | null>(null);
  const { address } = useSessionView();
  const [exitHint, setExitHint] = useState(false);
  // Remount keys reset roots the design says reset (New after a send,
  // Settings on re-tap); the stacks themselves live in `tabs`.
  const [newKey, setNewKey] = useState(0);
  const [settingsKey, setSettingsKey] = useState(0);
  const [lockBusy, setLockBusy] = useState(false);
  const [lockFailed, setLockFailed] = useState(false);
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

  // §1.1: a conversation page fills the screen; the mobile tab bar returns
  // with the list. Requests and every other page keep it.
  const chatOpen = activePage(tabs)?.kind === "chat";

  const tabsRef = useRef(tabs);
  useEffect(() => {
    tabsRef.current = tabs;
  }, [tabs]);

  // Back on the Chats list after a chat or the requests page: the list stayed
  // mounted underneath, so bump the read tick to reread counts now. This also
  // covers a mark-read notification that never reached the list.
  const previousTabs = useRef(tabs);
  useEffect(() => {
    if (returnedToChatsRoot(previousTabs.current, tabs)) {
      setReadTick((tick) => tick + 1);
    }
    previousTabs.current = tabs;
  }, [tabs]);

  useEffect(() => {
    if (!listToast) {
      return;
    }
    const timer = setTimeout(() => setListToast(""), 4500);
    return () => clearTimeout(timer);
  }, [listToast]);

  // Each inactive tab gets its own adapter that drops back subscriptions, so
  // hidden pages never consume a press meant for the active tab.
  const inactivePlatforms = useMemo(
    () => ({
      chats: withoutBack(platform),
      new: withoutBack(platform),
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

  /** New's root declines while its own chat page is on top. */
  function newRootBack(): boolean {
    if (tabsRef.current.stacks.new.length > 0) {
      return false;
    }
    return promptExitFor("new");
  }

  useEffect(() => {
    return platform.subscribeBackButton(() => {
      // A failed lock blocks every exit path, including system back.
      if (lockFailedRef.current) {
        return true;
      }
      const current = tabsRef.current;
      if (!atTabRoot(current)) {
        // The page on top consumes it through its own onBack.
        return false;
      }
      if (current.active !== "chats") {
        // New and Settings roots own the press (see promptExitFor).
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
    setTabs((current) => {
      const next = popPage(current, tab);
      // Returning from a chat sent from New leaves a fresh form.
      if (tab === "new" && next.stacks.new.length === 0) {
        setNewKey((key) => key + 1);
      }
      return next;
    });
  }

  function openTab(tab: TabId) {
    setTabs((current) => {
      const next = selectTab(current, tab);
      if (current.active === tab) {
        // Re-tapping the active tab returns it to its root.
        if (tab === "new") {
          setNewKey((key) => key + 1);
        } else if (tab === "settings") {
          setSettingsKey((key) => key + 1);
        }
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
      case "new":
        return t.tabs.new;
      case "settings":
        return t.tabs.settings;
    }
  };

  function pageFor(tab: TabId, page: TabPage) {
    if (page.kind === "requests") {
      return (
        <RequestsScreen
          core={core}
          t={t}
          locale={locale}
          syncTick={syncTick}
          onBack={() => pop("chats")}
          onOpenConversation={(address, relation) => {
            openChat(address, { relation });
          }}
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
              onNewChat={() => openTab("new")}
              onCountsChange={setChatsUnread}
              readTick={readTick}
              toast={listToast}
              blockedAddress={blockedPeer}
            />
          ) : null}
          {tab === "new" ? (
            <NewChatScreen
              key={`new-${newKey}`}
              core={core}
              t={t}
              onBack={newRootBack}
              onScanRequest={onScanRequest}
              scannedAddress={scannedAddress}
              onScannedConsumed={onScannedConsumed}
              addressFocusRequest={addressFocusRequest}
              onOpenConversation={(address, relation) => {
                // §1.3: sending from New lands in Chats with the new chat
                // open, as the only page above the Chats list; any older chat
                // is dropped so back returns to the list. New resets too.
                setNewKey((key) => key + 1);
                openChat(address, { relation, resetChatsStack: true });
              }}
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
            />
          ) : null}
        </div>
        {stack.map((page, index) => (
          <div
            className="tab-overlay"
            key={`${page.kind}-${index}`}
            inert={index < top}
          >
            {pageFor(tab, page)}
          </div>
        ))}
      </>
    );
  }

  const tabbar = (
    <nav
      className="tabbar"
      role="tablist"
      aria-label={t.tabs.label}
      inert={lockFailed}
    >
      <div className="tabbar-brand" aria-hidden="true">
        {t.brand}
        {__KEEL_DEMO__ === true ? (
          <span className="demo-badge">{t.demo.badge}</span>
        ) : null}
      </div>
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
      {address ? (
        <div className="tabbar-address mono">{displayAddress(address)}</div>
      ) : null}
    </nav>
  );

  return (
    <div className="app-tabs">
      {desktop ? tabbar : null}
      <div className="tab-panels" inert={lockFailed}>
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
      {!desktop && !chatOpen ? tabbar : null}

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
