import { useCallback, useEffect, useRef, useState } from "react";

import type { CommandError, MessageRequest, Relation } from "@keel/contracts";

import {
  formatConversationTime,
  peerDisplayName,
  requestCardBody,
  shortAddress,
} from "./chats.ts";
import type { Strings } from "./i18n.ts";
import { usePlatform } from "./PlatformProvider.tsx";
import { ReportSheet } from "./ReportSheet.tsx";
import { isPossibleSpam } from "./spamFilter.ts";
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
 * the CH-00 entry. Report (CH-04) waits for the report contract.
 */
export function RequestsScreen({
  core,
  t,
  locale,
  onBack,
  onOpenConversation,
  syncTick,
}: {
  core: VaultCoreClient;
  t: Strings;
  locale: string;
  onBack: () => void;
  onOpenConversation: (address: string, relation: Relation) => void;
  /** Advances when `sync_pull` found increments; refetch through the list. */
  syncTick?: number;
}) {
  const [requests, setRequests] = useState<MessageRequest[]>([]);
  const [phase, setPhase] = useState<Phase>("loading");
  const [errorCode, setErrorCode] = useState("");
  const [busy, setBusy] = useState<Busy>(null);
  const [confirmPeer, setConfirmPeer] = useState<string | null>(null);
  const [reportPeer, setReportPeer] = useState<string | null>(null);
  const [reportNickname, setReportNickname] = useState<string | undefined>(
    undefined,
  );
  const reportReturnRef = useRef<HTMLButtonElement | null>(null);
  const [revealed, setRevealed] = useState<ReadonlySet<string>>(new Set());
  const [actionError, setActionError] = useState("");
  const platform = usePlatform();
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const onBackRef = useRef(onBack);
  useEffect(() => {
    onBackRef.current = onBack;
  }, [onBack]);

  const refresh = useCallback(
    async (initial = false): Promise<void> => {
      if (initial) {
        setPhase("loading");
      }
      try {
        const list = await core.requestList();
        if (!mounted.current) {
          return;
        }
        const rows = [
          ...list.requests,
          ...(__KEEL_DEMO__ === true
            ? demoRequests({
                carol: t.demo.requestPreview,
                dave: t.demo.spamPreview,
              })
            : []),
        ];
        setRequests(rows);
        setErrorCode("");
        setPhase(rows.length > 0 ? "ready" : "empty");
      } catch (failure) {
        if (!mounted.current) {
          return;
        }
        const code = (failure as CommandError | null)?.code ?? "INTERNAL";
        // Demo samples keep working without the relay.
        if (__KEEL_DEMO__ === true) {
          const demo = demoRequests({
            carol: t.demo.requestPreview,
            dave: t.demo.spamPreview,
          });
          if (demo.length > 0) {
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

  useEffect(() => {
    void refresh(true);
  }, [refresh]);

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
    setReportPeer(null);
    setReportNickname(undefined);
    reportReturnRef.current?.focus();
  }

  useEffect(
    () =>
      platform.subscribeBackButton(() => {
        if (reportRef.current !== null) {
          closeReport();
          return true;
        }
        if (confirmRef.current !== null) {
          setConfirmPeer(null);
          setActionError("");
          return true;
        }
        onBackRef.current();
        return true;
      }),
    [platform],
  );

  async function accept(request: MessageRequest) {
    if (busy) {
      return;
    }
    if (__KEEL_DEMO__ === true && isDemoAddress(request.peer)) {
      demoAccept(request.peer);
      onOpenConversation(request.peer, "accepted");
      return;
    }
    setBusy({ peer: request.peer, action: "accept" });
    setActionError("");
    try {
      const summary = await core.requestAccept({ peer: request.peer });
      if (!mounted.current) {
        return;
      }
      // Accepting lands in the new conversation; this screen unmounts.
      onOpenConversation(summary.address, summary.relation);
    } catch {
      if (mounted.current) {
        setActionError(t.requests.actionFailed);
        setBusy(null);
        // The request may have changed server-side while we were offline.
        void refresh();
      }
    }
  }

  async function reject(peer: string) {
    if (busy) {
      return;
    }
    if (__KEEL_DEMO__ === true && isDemoAddress(peer)) {
      demoReject(peer);
      const next = requests.filter((request) => request.peer !== peer);
      setRequests(next);
      setPhase(next.length > 0 ? "ready" : "empty");
      setConfirmPeer(null);
      return;
    }
    setBusy({ peer, action: "reject" });
    setActionError("");
    try {
      await core.requestReject({ peer });
      if (!mounted.current) {
        return;
      }
      const next = requests.filter((request) => request.peer !== peer);
      setRequests(next);
      setPhase(next.length > 0 ? "ready" : "empty");
      setConfirmPeer(null);
    } catch {
      if (mounted.current) {
        setActionError(t.requests.actionFailed);
      }
    } finally {
      if (mounted.current) {
        setBusy(null);
      }
    }
  }

  function reveal(id: string) {
    setRevealed((current) => new Set(current).add(id));
  }

  // A stale action error from a previous card must not sit behind the dialog.
  function openConfirm(peer: string) {
    setActionError("");
    setConfirmPeer(peer);
  }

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
          onClick={onBack}
        >
          ←
        </button>
        <h1>{t.requests.title}</h1>
      </div>
      <div className="content requests">
        {phase === "loading" ? (
          <div className="chats-loading" aria-busy="true">
            {[0, 1].map((index) => (
              <div className="skeleton" key={index} />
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
                ? t.requests.errorNetwork
                : t.requests.errorGeneric}
            </p>
            <div className="chats-error-ref mono">
              {t.requests.errorRef(errorCode || "INTERNAL")}
            </div>
            <button
              className="secondary"
              type="button"
              onClick={() => void refresh(true)}
            >
              {t.retry}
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
          <p className="lock-error" role="alert">
            {actionError}
          </p>
        ) : null}

        {phase === "ready" ? (
          <div className="req-list">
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
                !revealed.has(request.id) && isPossibleSpam(request);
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

                  <div className={`req-quote${folded ? " filtered" : ""}`}>
                    {requestCardBody(
                      request.preview,
                      {
                        newRequest: t.requests.newRequest,
                        filtered: t.requests.filteredNotice,
                      },
                      folded,
                    )}
                  </div>

                  <div className="req-actions">
                    {folded ? (
                      <>
                        <button
                          className="secondary"
                          type="button"
                          disabled={disabled}
                          onClick={() => reveal(request.id)}
                        >
                          {t.requests.show}
                        </button>
                        <button
                          className="secondary"
                          type="button"
                          disabled={disabled}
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
                          disabled={disabled}
                          onClick={() => openConfirm(request.peer)}
                        >
                          {t.requests.block}
                        </button>
                      </>
                    ) : (
                      <>
                        <button
                          className="primary"
                          type="button"
                          disabled={disabled}
                          onClick={() => void accept(request)}
                        >
                          {accepting ? t.requests.acceptBusy : t.requests.accept}
                        </button>
                        <button
                          className="secondary"
                          type="button"
                          disabled={disabled}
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
                          disabled={disabled}
                          onClick={() => openConfirm(request.peer)}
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
          <div className="dialog">
            <h2>{t.requests.rejectTitle}</h2>
            <p>{t.requests.rejectBody}</p>
            {actionError ? (
              <p className="lock-error" role="alert">
                {actionError}
              </p>
            ) : null}
            <div className="dialog-actions">
              <button
                className="primary"
                type="button"
                disabled={busy?.action === "reject"}
                onClick={() => void reject(confirmPeer)}
              >
                {t.requests.rejectConfirm}
              </button>
              <button
                className="ghost"
                type="button"
                disabled={busy?.action === "reject"}
                onClick={() => {
                  setConfirmPeer(null);
                  setActionError("");
                }}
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
          target={{ peer: reportPeer }}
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
          onClose={closeReport}
        />
      ) : null}
    </div>
  );
}

function activityOf(request: MessageRequest): number {
  return Number.isFinite(request.receivedAt) ? request.receivedAt : 0;
}
