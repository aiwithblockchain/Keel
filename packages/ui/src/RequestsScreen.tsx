import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";

import type { CommandError, MessageRequest, Relation } from "@keel/contracts";

import {
  formatConversationTime,
  peerDisplayName,
  requestCardBody,
  shortAddress,
} from "./chats.ts";
import type { Strings } from "./i18n.ts";
import { BackIcon } from "./NavIcons.tsx";
import { useDialogFocus } from "./dialogFocus.ts";
import {
  markNetworkReady,
  notifyNetworkFailure,
  retryNetworkPermission,
  subscribeNetworkReady,
  type NetworkRetryResult,
} from "./networkPermission.ts";
import { usePlatform } from "./PlatformProvider.tsx";
import { ReportSheet } from "./ReportSheet.tsx";
import {
  removeRequestByPeer,
  runRequestAction,
} from "./requestsFlow.ts";
import {
  bindAutoDecryptSetting,
  clearPeerOnBlock,
  MessageBodyGate,
  plaintextCache,
} from "./delayedDecrypt/index.ts";
import type { VaultCoreClient } from "./types.ts";
import {
  demoAccept,
  demoBlock,
  demoReject,
  demoReported,
  demoRequests,
  demoSubmitReport,
  isDemoAddress,
  subscribeDemo,
} from "./demo/demoStore.ts";

type Phase = "loading" | "ready" | "empty" | "error";
type Busy = { peer: string; action: "accept" | "reject" } | null;

// Host-injected demo-build flag; see AppTabs for the declaration rationale.
declare const __KEEL_DEMO__: boolean;

/**
 * CH-01 message requests. Accept opens the new conversation (CH-02); reject is
 * reject-and-block and always confirms first. Requests whose preview hits the
 * local filter table start folded behind Show / Block and still count toward
 * the CH-00 entry. Report (CH-04) opens the address-level report sheet.
 */
export function RequestsScreen({
  core,
  t,
  locale,
  onBack,
  onOpenConversation,
  onRejected,
  syncTick,
  toast = "",
}: {
  core: VaultCoreClient;
  t: Strings;
  locale: string;
  onBack: () => void;
  onOpenConversation: (address: string, relation: Relation) => void;
  /** Fired after a reject/block succeeds (shared list toast). */
  onRejected?: () => void;
  /** Advances when `sync_pull` found increments; refetch through the list. */
  syncTick?: number;
  /** Shared one-shot toast supplied by the tab shell while this page is top. */
  toast?: string;
}) {
  const [requests, setRequests] = useState<MessageRequest[]>([]);
  const [phase, setPhase] = useState<Phase>("loading");
  const [errorCode, setErrorCode] = useState("");
  const [busy, setBusy] = useState<Busy>(null);
  const [online, setOnline] = useState(true);
  const onlineEpoch = useRef(0);
  const [retrying, setRetrying] = useState(false);
  const retryingRef = useRef(false);
  const drain = useRef<Promise<void> | null>(null);
  const rerun = useRef(false);
  const initialPending = useRef(false);
  const [confirmPeer, setConfirmPeer] = useState<string | null>(null);
  const confirmDialogRef = useRef<HTMLDivElement | null>(null);
  const confirmReturnRef = useRef<HTMLElement | null>(null);
  const confirmOpenerRef = useRef<HTMLElement | null>(null);
  const inlineActionErrorRef = useRef<HTMLParagraphElement | null>(null);
  const cancelRef = useRef<HTMLButtonElement | null>(null);
  const confirmButtonRef = useRef<HTMLButtonElement | null>(null);
  const confirmErrorRef = useRef<HTMLParagraphElement | null>(null);
  const focusAfterConfirmRef = useRef<"success" | "failure" | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const backRef = useRef<HTMLButtonElement | null>(null);
  const [reportPeer, setReportPeer] = useState<string | null>(null);
  const [reportNickname, setReportNickname] = useState<string | undefined>(
    undefined,
  );
  const reportReturnRef = useRef<HTMLButtonElement | null>(null);
  const reportSubmittingRef = useRef(false);
  const rejectSubmittingRef = useRef(false);
  const requestsRef = useRef<MessageRequest[]>([]);
  requestsRef.current = requests;
  const autoDecryptSetting = useMemo(
    () => bindAutoDecryptSetting(core),
    [core],
  );
  const autoDecryptState = useSyncExternalStore(
    (listener) => autoDecryptSetting.subscribe(listener),
    () => autoDecryptSetting.getState(),
    () => autoDecryptSetting.getState(),
  );
  const autoDecryptOn =
    autoDecryptState.loaded &&
    autoDecryptState.enabled &&
    !autoDecryptState.readFailed;
  const autoDecryptLoadedRef = useRef(autoDecryptState.loaded);
  const autoDecryptEffectiveRef = useRef(autoDecryptOn);
  const refreshEpochRef = useRef(0);
  const [revealed, setRevealed] = useState<ReadonlySet<string>>(new Set());
  const quoteRefs = useRef(new Map<string, HTMLDivElement>());
  const [actionError, setActionError] = useState("");
  const platform = usePlatform();
  useDialogFocus(
    confirmPeer !== null,
    confirmDialogRef,
    closeConfirm,
    "[data-confirm-cancel]",
  );
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      retryingRef.current = false;
    };
  }, []);


  useEffect(() => {
    const epoch = onlineEpoch.current;
    void core
      .sessionStatus()
      .then((status) => {
        if (!mounted.current || onlineEpoch.current !== epoch) {
          return;
        }
        if (status.connection) {
          setOnline(status.connection.state === "connected");
        } else if (status.loggedIn && !status.connectionError) {
          setOnline(true);
        }
      })
      .catch(() => undefined);
    return core.subscribeUiEvent("ws-status", (payload) => {
      if (!mounted.current) {
        return;
      }
      onlineEpoch.current += 1;
      setOnline(payload.state === "connected");
    });
  }, [core]);

  const onBackRef = useRef(onBack);
  useEffect(() => {
    onBackRef.current = onBack;
  }, [onBack]);

  const refreshOnce = useCallback(
    async (initial: boolean): Promise<void> => {
      const refreshEpoch = refreshEpochRef.current;
      if (initial) {
        setPhase("loading");
      }
      try {
        const list = await core.requestList();
        if (!mounted.current || refreshEpoch !== refreshEpochRef.current) {
          return;
        }
        markNetworkReady();
        const rows = [
          ...list.requests,
          ...(__KEEL_DEMO__ === true
            ? demoRequests({
                carol: t.demo.requestPreview,
                dave: t.demo.spamPreview,
              })
            : []),
        ];
        requestsRef.current = rows;
        setRequests(rows);
        setErrorCode("");
        onlineEpoch.current += 1;
        setOnline(true);
        setPhase(rows.length > 0 ? "ready" : "empty");
      } catch (failure) {
        if (!mounted.current || refreshEpoch !== refreshEpochRef.current) {
          return;
        }
        const code = (failure as CommandError | null)?.code ?? "INTERNAL";
        if (code === "NETWORK") {
          notifyNetworkFailure();
        }
        // Demo samples keep working without the relay.
        if (__KEEL_DEMO__ === true) {
          const demo = demoRequests({
            carol: t.demo.requestPreview,
            dave: t.demo.spamPreview,
          });
          if (demo.length > 0) {
            requestsRef.current = demo;
            setRequests(demo);
            setPhase("ready");
            return;
          }
        }
        // An expired session has no retry that can succeed; CH-00 owns the
        // sign-in entry, so hand the user back there.
        if (code === "AUTH_FAILED") {
          onBackRef.current();
          return;
        }
        setErrorCode(code);
        setPhase("error");
      }
    },
    [core, t],
  );

  // One requestList refresh at a time; overlapping triggers coalesce into one
  // rerun so a probe-ready refresh and an event cannot overlap.
  const refresh = useCallback(
    (initial = false): Promise<void> => {
      if (initial) {
        initialPending.current = true;
      }
      if (drain.current) {
        rerun.current = true;
        return drain.current;
      }
      const cycle = (async () => {
        try {
          do {
            rerun.current = false;
            const showLoading = initialPending.current;
            initialPending.current = false;
            await refreshOnce(showLoading);
          } while (rerun.current);
        } finally {
          drain.current = null;
        }
      })();
      drain.current = cycle;
      return cycle;
    },
    [refreshOnce],
  );

  const discardRequestsForAutoDecryptChange = useCallback(() => {
    refreshEpochRef.current += 1;
    requestsRef.current = [];
    setRequests([]);
    setPhase("loading");
    setErrorCode("");
    setRevealed(new Set());
    plaintextCache.clearAll();
  }, []);

  useEffect(() => {
    const wasLoaded = autoDecryptLoadedRef.current;
    const previousEffective = autoDecryptEffectiveRef.current;
    autoDecryptLoadedRef.current = autoDecryptState.loaded;
    autoDecryptEffectiveRef.current = autoDecryptOn;
    if (!wasLoaded || previousEffective === autoDecryptOn) {
      return;
    }
    discardRequestsForAutoDecryptChange();
    void refresh(true);
  }, [
    autoDecryptOn,
    autoDecryptState.loaded,
    discardRequestsForAutoDecryptChange,
    refresh,
  ]);

  const retryConnection = useCallback(
    async (fallback: () => void) => {
      if (retryingRef.current) {
        return;
      }
      retryingRef.current = true;
      setRetrying(true);
      let result: NetworkRetryResult;
      try {
        result = await retryNetworkPermission();
      } catch {
        result = "unknown";
      }
      if (!mounted.current) {
        retryingRef.current = false;
        return;
      }
      retryingRef.current = false;
      setRetrying(false);
      if (result === "failed") {
        // The shared dialog owns the failed judgment; keep the error card.
        return;
      }
      if (result === "ready") {
        onlineEpoch.current += 1;
        setOnline(true);
        void refresh();
        return;
      }
      // No shared machine, no probe or no conclusion: retry locally once.
      fallback();
    },
    [refresh],
  );

  useEffect(() => {
    void refresh(true);
  }, [refresh]);

  useEffect(
    () =>
      subscribeNetworkReady(() => {
        if (
          mounted.current &&
          !document.hidden &&
          !retryingRef.current
        ) {
          onlineEpoch.current += 1;
          setOnline(true);
          void refresh();
        }
      }),
    [refresh],
  );

  const lastSync = useRef(syncTick);
  useEffect(() => {
    if (syncTick === undefined || syncTick === lastSync.current) {
      return;
    }
    lastSync.current = syncTick;
    void refresh();
  }, [syncTick, refresh]);

  useEffect(
    () =>
      core.subscribeUiEvent("request-updated", () => {
        void refresh();
      }),
    [core, refresh],
  );

  useEffect(
    () =>
      core.subscribeUiEvent("relation-updated", () => {
        void refresh();
      }),
    [core, refresh],
  );

  // A dropped session (logout, token expiry) must not leave this page on an
  // error card whose Retry can never pass.
  useEffect(
    () =>
      core.subscribeUiEvent("session-updated", (payload) => {
        if (!payload.loggedIn) {
          onBackRef.current();
          return;
        }
        void refresh();
      }),
    [core, refresh],
  );

  // Demo decisions (accept/reject) happen in the local store; keep the list
  // in step when another demo screen changes it.
  useEffect(() => {
    if (__KEEL_DEMO__ === true) {
      return subscribeDemo(() => {
        void refresh();
      });
    }
    return undefined;
  }, [refresh]);

  // A request page always consumes the system back press; with the reject
  // confirmation open, back closes the dialog instead of leaving the page.
  const confirmRef = useRef<string | null>(null);
  useEffect(() => {
    confirmRef.current = confirmPeer;
  }, [confirmPeer]);
  const reportRef = useRef<string | null>(null);
  useEffect(() => {
    reportRef.current = reportPeer;
  }, [reportPeer]);

  // Closing by close button, Escape or system back all return focus to the
  // Report button that opened the sheet.
  function closeReport() {
    if (reportSubmittingRef.current) {
      return;
    }
    setReportPeer(null);
    setReportNickname(undefined);
    reportSubmittingRef.current = false;
    const returnTo = reportReturnRef.current;
    reportReturnRef.current = null;
    if (
      returnTo instanceof HTMLElement &&
      returnTo.isConnected &&
      (returnTo as HTMLButtonElement).disabled !== true
    ) {
      returnTo.focus();
      return;
    }
    const first = listRef.current?.querySelector<HTMLElement>(
      ".req-actions button:not([disabled])",
    );
    (first ?? backRef.current)?.focus();
  }

  function removePeerRequest(peer: string) {
    clearPeerOnBlock(peer);
    const result = removeRequestByPeer(requestsRef.current, peer);
    requestsRef.current = result.requests;
    setRequests(result.requests);
    setPhase(result.phase);
  }

  function handleReportBlocked(peer: string) {
    removePeerRequest(peer);
    void refresh();
  }

  useEffect(
    () =>
      platform.subscribeBackButton(() => {
        if (reportRef.current !== null) {
          if (!reportSubmittingRef.current) {
            closeReport();
          }
          return true;
        }
        if (confirmRef.current !== null) {
          closeConfirm();
          return true;
        }
        onBackRef.current();
        return true;
      }),
    [platform],
  );

  async function accept(request: MessageRequest) {
    if (busy || !online) {
      return;
    }
    if (__KEEL_DEMO__ === true && isDemoAddress(request.peer)) {
      demoAccept(request.peer);
      onOpenConversation(request.peer, "accepted");
      return;
    }
    setActionError("");
    await runRequestAction({
      peer: request.peer,
      action: "accept",
      isMounted: () => mounted.current,
      setBusy,
      run: () => core.requestAccept({ peer: request.peer }),
      onSuccess: (summary) => {
        // The chat pushes above this page; requests stays mounted underneath.
        onOpenConversation(summary.address, summary.relation);
      },
      onFailure: () => {
        setActionError(t.requests.actionFailed);
        // The request may have changed server-side while we were offline.
        void refresh();
      },
    });
  }

  async function reject(peer: string) {
    if (busy || rejectSubmittingRef.current || !online) {
      return;
    }
    if (__KEEL_DEMO__ === true && isDemoAddress(peer)) {
      demoReject(peer);
      removePeerRequest(peer);
      focusAfterConfirmRef.current = "success";
      confirmReturnRef.current = null;
      confirmOpenerRef.current = null;
      setConfirmPeer(null);
      onRejected?.();
      return;
    }
    // Keep focus inside the dialog on Cancel while the confirm button is
    // disabled by the in-flight submit.
    rejectSubmittingRef.current = true;
    try {
      cancelRef.current?.focus();
      setActionError("");
      await runRequestAction({
        peer,
        action: "reject",
        isMounted: () => mounted.current,
        setBusy,
        run: () => core.requestReject({ peer }),
        onSuccess: () => {
          removePeerRequest(peer);
          focusAfterConfirmRef.current = "success";
          confirmReturnRef.current = null;
          confirmOpenerRef.current = null;
          setConfirmPeer(null);
          onRejected?.();
        },
        onFailure: () => {
          setActionError(t.requests.actionFailed);
          focusAfterConfirmRef.current = "failure";
          // A failed reject may be stale (expired or handled elsewhere).
          void refresh();
        },
      });
    } finally {
      rejectSubmittingRef.current = false;
    }
  }

  function reveal(id: string) {
    setRevealed((current) => new Set(current).add(id));
  }

  // A stale action error from a previous card must not sit behind the dialog.
  function openConfirm(peer: string, trigger: HTMLElement) {
    setActionError("");
    focusAfterConfirmRef.current = null;
    confirmReturnRef.current = trigger;
    confirmOpenerRef.current = trigger;
    setConfirmPeer(peer);
  }

  function closeConfirm() {
    if (rejectSubmittingRef.current) {
      return;
    }
    focusAfterConfirmRef.current = null;
    setConfirmPeer(null);
    setActionError("");
    const returnTo = confirmReturnRef.current;
    confirmReturnRef.current = null;
    if (returnTo instanceof HTMLElement && returnTo.isConnected) {
      returnTo.focus();
    }
  }

  useEffect(() => {
    if (busy !== null) {
      return;
    }
    const intent = focusAfterConfirmRef.current;
    if (intent === "failure") {
      focusAfterConfirmRef.current = null;
      if (confirmPeer !== null) {
        const target =
          confirmButtonRef.current && !confirmButtonRef.current.disabled
            ? confirmButtonRef.current
            : (confirmErrorRef.current ?? cancelRef.current);
        target?.focus();
        return;
      }
      const opener = confirmOpenerRef.current;
      confirmOpenerRef.current = null;
      if (
        opener instanceof HTMLElement &&
        opener.isConnected &&
        (opener as HTMLButtonElement).disabled !== true
      ) {
        opener.focus();
        return;
      }
      if (actionError && inlineActionErrorRef.current) {
        inlineActionErrorRef.current.focus();
        return;
      }
      const first = listRef.current?.querySelector<HTMLElement>(
        ".req-actions button:not([disabled])",
      );
      if (first) {
        first.focus();
        return;
      }
      backRef.current?.focus();
      return;
    }
    if (intent === "success" && confirmPeer === null) {
      focusAfterConfirmRef.current = null;
      if (actionError && inlineActionErrorRef.current) {
        inlineActionErrorRef.current.focus();
        return;
      }
      if (phase === "ready") {
        const first = listRef.current?.querySelector<HTMLElement>(
          ".req-actions button:not([disabled])",
        );
        if (first) {
          first.focus();
          return;
        }
      }
      backRef.current?.focus();
    }
  }, [actionError, busy, confirmPeer, phase, requests]);

  // A stale confirmation (expired or handled elsewhere) closes once the
  // refreshed list no longer contains its peer.
  useEffect(() => {
    if (
      confirmPeer === null ||
      phase === "loading" ||
      phase === "error" ||
      rejectSubmittingRef.current
    ) {
      return;
    }
    if (!requests.some((request) => request.peer === confirmPeer)) {
      if (focusAfterConfirmRef.current === null) {
        focusAfterConfirmRef.current = "success";
      }
      setConfirmPeer(null);
    }
  }, [busy, confirmPeer, phase, requests]);

  const sorted = [...requests].sort(
    (a, b) => activityOf(b) - activityOf(a),
  );

  return (
    <div className="page">
      <div className="chats-head">
        <button
          className="icon-btn"
          type="button"
          aria-label={t.back}
          data-native-action="back"
          ref={backRef}
          onClick={onBack}
        >
          <BackIcon />
        </button>
        <h1>{t.requests.title}</h1>
      </div>
      <div className="content requests">
        {phase === "loading" ? (
          <div className="chats-loading" aria-busy="true">
            {[0, 1].map((index) => (
              <div className="skeleton req-skeleton" key={index} />
            ))}
            <p className="hint" role="status">
              {t.requests.loading}
            </p>
          </div>
        ) : null}

        {phase === "error" ? (
          <div className="chats-error" role="alert">
            <strong>{t.requests.errorTitle}</strong>
            <p className="hint">
              {errorCode === "NETWORK"
                ? online
                  ? t.requests.errorNetwork
                  : t.requests.errorOffline
                : t.requests.errorGeneric}
            </p>
            <div className="chats-error-ref mono">
              {t.requests.errorRef(errorCode || "INTERNAL")}
            </div>
            <button
              className="secondary"
              type="button"
              disabled={retrying}
              aria-busy={retrying || undefined}
              onClick={() => {
                if (errorCode === "NETWORK") {
                  void retryConnection(() => void refresh(true));
                  return;
                }
                void refresh(true);
              }}
            >
              {retrying ? t.requests.retrying : t.retry}
            </button>
          </div>
        ) : null}

        {phase === "empty" ? (
          <div className="chats-empty">
            <strong>{t.requests.emptyTitle}</strong>
            <p className="hint">{t.requests.emptyBody}</p>
          </div>
        ) : null}

        {actionError && confirmPeer === null ? (
          <p
            className="lock-error"
            role="alert"
            tabIndex={-1}
            ref={inlineActionErrorRef}
          >
            {actionError}
          </p>
        ) : null}

        {phase === "ready" ? (
          <div className="req-list" ref={listRef}>
            {sorted.map((request) => {
              // §2.12: a valid nickname shows as the title with the short
              // address as the second line; without one only the short
              // address line renders. The full address is never shown.
              const nickname = peerDisplayName(
                request.peerNickname,
                request.peer,
              );
              const title = nickname ?? shortAddress(request.peer);
              const folded =
                !revealed.has(request.id) && request.filtered;
              const previewMessageId = request.previewMessageId;
              const delayedPreviewId =
                typeof previewMessageId === "string" &&
                previewMessageId.length > 0
                  ? previewMessageId
                  : "";
              const showDelayedPreview =
                !folded && !autoDecryptOn && delayedPreviewId !== "";
              const fallbackPreview = autoDecryptOn
                ? request.preview
                : undefined;
              const time = formatConversationTime(
                Date.now(),
                request.receivedAt,
                locale,
              );
              const accepting =
                busy?.peer === request.peer && busy.action === "accept";
              const disabled = busy !== null;
              return (
                <div
                  className={`req-card${folded ? " filtered" : ""}`}
                  key={request.id}
                >
                  <div className="req-top">
                    <span className="avatar" aria-hidden="true">
                      {title.slice(0, 1).toUpperCase()}
                    </span>
                    <div className="req-main">
                      <div className="req-name">{title}</div>
                      {nickname ? (
                        <div className="req-addr mono">
                          {shortAddress(request.peer)}
                        </div>
                      ) : null}
                    </div>
                    {__KEEL_DEMO__ === true &&
                    isDemoAddress(request.peer) ? (
                      <span className="demo-tag">
                        {demoReported(request.peer)
                          ? t.demo.reportedTag
                          : t.demo.badge}
                      </span>
                    ) : null}
                    {folded ? (
                      <span className="badge">{t.requests.filtered}</span>
                    ) : (
                      <span className="tiny">{time}</span>
                    )}
                  </div>

                  {showDelayedPreview ? (
                    <div className="req-quote envelope-slot">
                      <MessageBodyGate
                        address={request.peer}
                        message={{
                          id: delayedPreviewId,
                          direction: "in",
                          status: "delivered",
                          sentAt: request.receivedAt,
                          sealed: true,
                          kind: "text",
                        }}
                        core={core}
                        t={t}
                        setting={autoDecryptSetting}
                        compact
                        onRevealed={() => {
                          requestAnimationFrame(() => {
                            quoteRefs.current.get(request.id)?.focus();
                          });
                        }}
                      >
                        {(body) => (
                          <div
                            className="req-quote"
                            tabIndex={-1}
                            ref={(node) => {
                              if (node) {
                                quoteRefs.current.set(request.id, node);
                              } else {
                                quoteRefs.current.delete(request.id);
                              }
                            }}
                          >
                            {requestCardBody(
                              body?.text,
                              {
                                newRequest: t.requests.newRequest,
                                filtered: t.requests.filteredNotice,
                              },
                              false,
                            )}
                          </div>
                        )}
                      </MessageBodyGate>
                    </div>
                  ) : (
                    <div className={`req-quote${folded ? " filtered" : ""}`}>
                      {requestCardBody(
                        fallbackPreview,
                        {
                          newRequest: t.requests.newRequest,
                          filtered: t.requests.filteredNotice,
                        },
                        folded,
                      )}
                    </div>
                  )}

                  <div className="req-actions">
                    {folded ? (
                      <>
                        <button
                          className="secondary"
                          type="button"
                          onClick={() => reveal(request.id)}
                        >
                          {t.requests.show}
                        </button>
                        <button
                          className="secondary"
                          type="button"
                          disabled={disabled || !online}
                          aria-haspopup="dialog"
                          onClick={(event) => {
                            reportReturnRef.current = event.currentTarget;
                            setReportPeer(request.peer);
                            setReportNickname(request.peerNickname);
                          }}
                        >
                          {t.report.report}
                        </button>
                        <button
                          className="primary"
                          type="button"
                          disabled={disabled || !online}
                          onClick={(event) => openConfirm(request.peer, event.currentTarget)}
                        >
                          {t.requests.block}
                        </button>
                      </>
                    ) : (
                      <>
                        <button
                          className="primary"
                          type="button"
                          disabled={disabled || !online}
                          onClick={() => void accept(request)}
                        >
                          {accepting ? t.requests.acceptBusy : t.requests.accept}
                        </button>
                        <button
                          className="secondary"
                          type="button"
                          disabled={disabled || !online}
                          aria-haspopup="dialog"
                          onClick={(event) => {
                            reportReturnRef.current = event.currentTarget;
                            setReportPeer(request.peer);
                            setReportNickname(request.peerNickname);
                          }}
                        >
                          {t.report.report}
                        </button>
                        <button
                          className="secondary"
                          type="button"
                          disabled={disabled || !online}
                          onClick={(event) => openConfirm(request.peer, event.currentTarget)}
                        >
                          {t.requests.reject}
                        </button>
                      </>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        ) : null}
      </div>

      {confirmPeer !== null ? (
        <div
          className="dialog-wrap show"
          role="dialog"
          aria-modal="true"
          aria-label={t.requests.rejectTitle}
        >
          <div
            className="dialog"
            ref={confirmDialogRef}
            aria-busy={busy?.action === "reject" || undefined}
          >
            <h2>{t.requests.rejectTitle}</h2>
            <p>{t.requests.rejectBody}</p>
            {actionError ? (
              <p className="lock-error" role="alert" tabIndex={-1} ref={confirmErrorRef}>
                {actionError}
              </p>
            ) : null}
            <div className="dialog-actions">
              <button
                className="primary"
                type="button"
                ref={confirmButtonRef}
                disabled={busy?.action === "reject" || !online}
                onClick={() => void reject(confirmPeer)}
              >
                {t.requests.rejectConfirm}
              </button>
              <button
                className="ghost"
                type="button"
                ref={cancelRef}
                data-confirm-cancel
                onClick={closeConfirm}
              >
                {t.requests.cancel}
              </button>
            </div>
          </div>
        </div>
      ) : null}
      {reportPeer !== null ? (
        <ReportSheet
          core={core}
          t={t}
          locale={locale}
          address={reportPeer}
          peerNickname={reportNickname}
          demoSubmit={
            __KEEL_DEMO__ === true && isDemoAddress(reportPeer)
              ? async () => demoSubmitReport(reportPeer)
              : undefined
          }
          demoBlock={
            __KEEL_DEMO__ === true && isDemoAddress(reportPeer)
              ? async () => {
                  demoBlock(reportPeer);
                }
              : undefined
          }
          onBlocked={handleReportBlocked}
          onSubmittingChange={(submitting) => {
            reportSubmittingRef.current = submitting;
          }}
          onClose={closeReport}
        />
      ) : null}
      {toast ? (
        <div className="ob-toast" role="status" aria-live="polite">
          {toast}
        </div>
      ) : null}
    </div>
  );
}

function activityOf(request: MessageRequest): number {
  return Number.isFinite(request.receivedAt) ? request.receivedAt : 0;
}
