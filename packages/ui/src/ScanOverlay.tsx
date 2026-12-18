import { useCallback, useEffect, useRef, useState } from "react";

import type { PermissionState } from "@keel/contracts";

import type { Strings } from "./i18n.ts";
import { usePlatform } from "./PlatformProvider.tsx";
import { useSystemBarsSurface } from "./SystemBarsProvider.tsx";
import {
  SCAN_FAILED_PHASE,
  SCAN_SUSPENDED_PHASE,
  createScanPresence,
  decideFrame,
  noteScanPresence,
  readFrame,
  resetScanPresence,
  runScanStart,
  scanFlowActive,
  scanLayout,
  scanPermissionRoute,
  scanRequestOutcome,
  scanResumeDecision,
  scanSuspendPlan,
  shouldAnnounceMultiple,
  waitForScanStop,
} from "./scan.ts";
import type { VaultCoreClient } from "./types.ts";

type Phase =
  | { kind: "starting" }
  | { kind: "requesting" }
  | { kind: "previewing" }
  | { kind: "blocked"; copy: "denied" | "restricted" }
  | { kind: "unavailable" }
  | { kind: "failed" }
  | { kind: "error" }
  | { kind: "suspended" };

interface Notice {
  text: string;
  role: "status" | "alert";
}

const NOTICE_VISIBLE_MS = 3000;

/**
 * E3 scan overlay. The native camera preview sits under this WebView, so the
 * layer never paints a background — only the dimmed rim, frame, notices and
 * controls. It owns the permission state machine and the whole-frame
 * judgement: validation goes through the kernel (`addressValidate`), never a
 * local decoder, and the UI never accepts the first code of a multi-code frame.
 */
export function ScanOverlay({
  t,
  core,
  ownAddress,
  onClose,
  onManual,
  onScanned,
}: {
  t: Strings;
  core: VaultCoreClient;
  /** This device's canonical (lowercase) address, when signed in. */
  ownAddress: string | null;
  onClose: () => void;
  onManual: () => void;
  /** Called with the canonical form of an accepted address. */
  onScanned: (address: string) => void;
}) {
  const platform = usePlatform();
  useSystemBarsSurface("scan");
  const [phase, setPhaseState] = useState<Phase>({ kind: "starting" });
  const phaseRef = useRef<Phase>(phase);
  const setPhase = useCallback((next: Phase) => {
    phaseRef.current = next;
    setPhaseState(next);
  }, []);

  const [viewport, setViewport] = useState(() => ({
    width: window.innerWidth,
    height: window.innerHeight,
  }));
  const [notice, setNotice] = useState<Notice | null>(null);
  const [torchCapable, setTorchCapable] = useState(false);
  const [torchOn, setTorchOn] = useState(false);

  const aliveRef = useRef(false);
  const generationRef = useRef(0);
  const unsubscribeRef = useRef<{ result?: () => void; error?: () => void }>({});
  const presenceRef = useRef(createScanPresence());
  const noticeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const multipleKeyRef = useRef("");
  /** One automatic restart per foreground cycle; never a retry loop. */
  const restartDoneRef = useRef(true);
  /** True from suspend until the next resume consumes it (D30 guard). */
  const suspendedRef = useRef(false);
  /** Invalidates in-flight permission/start work across suspend/resume. */
  const lifecycleEpochRef = useRef(0);
  /** In-flight suspend stop; resume waits for it before starting again. */
  const pendingStopRef = useRef<Promise<void> | null>(null);
  const onScannedRef = useRef(onScanned);
  onScannedRef.current = onScanned;
  const tRef = useRef(t);
  tRef.current = t;
  /** Kept in a ref so a late address cannot restart the boot effect. */
  const ownRef = useRef(ownAddress);
  ownRef.current = ownAddress;

  const showNotice = useCallback((text: string, role: Notice["role"]) => {
    // The same text twice in a row is still one visible notice; refreshing
    // the timer keeps it on screen while the code stays in view.
    setNotice({ text, role });
    if (noticeTimer.current !== null) {
      clearTimeout(noticeTimer.current);
    }
    noticeTimer.current = setTimeout(() => {
      noticeTimer.current = null;
      setNotice(null);
    }, NOTICE_VISIBLE_MS);
  }, []);

  const stopSession = useCallback(async (): Promise<void> => {
    // Bumping the generation first means any event still in flight fails the
    // liveness check the moment it lands.
    generationRef.current += 1;
    const stoppingGeneration = generationRef.current;
    const subscriptions = unsubscribeRef.current;
    unsubscribeRef.current = {};
    try {
      subscriptions.result?.();
    } catch {
      // A broken subscriber must not block the rest of the teardown.
    }
    try {
      subscriptions.error?.();
    } catch {
      // Same as above.
    }
    try {
      await platform.scanStop?.();
    } catch {
      // Fail closed: the shell owns the preview teardown.
    }
    // A suspended stop that times out may settle after resume started a new
    // flow; only the still-current session may clear the torch state.
    if (aliveRef.current && generationRef.current === stoppingGeneration) {
      setTorchOn(false);
    }
  }, [platform]);

  const handleFrame = useCallback(
    async (texts: readonly string[], generation: number) => {
      const live = () =>
        aliveRef.current && generationRef.current === generation;
      const scanned = await readFrame(core, texts);
      if (!live()) {
        return;
      }
      const decision = decideFrame(scanned, ownRef.current);
      const arrivals = noteScanPresence(
        presenceRef.current,
        scanned.map((text) => text.payload),
        Date.now(),
      );
      if (decision.kind !== "multiple") {
        multipleKeyRef.current = "";
      }
      switch (decision.kind) {
        case "accepted":
          // Stop before handing back so the New page never sits over live
          // frames, and no later result can race the handoff.
          await stopSession();
          if (aliveRef.current) {
            onScannedRef.current(decision.canonical);
          }
          return;
        case "own":
          if (arrivals.length > 0) {
            showNotice(tRef.current.scan.ownAddress, "status");
          }
          return;
        case "multiple": {
          // Triggered by the canonical set changing, not by every frame: the
          // same two codes sitting in view must not re-announce.
          const key = scanned
            .filter((text) => text.canonical)
            .map((text) => text.canonical)
            .sort()
            .join("\n");
          if (shouldAnnounceMultiple(arrivals, key, multipleKeyRef.current)) {
            multipleKeyRef.current = key;
            showNotice(tRef.current.scan.multiple, "status");
          }
          return;
        }
        case "rejected":
          if (arrivals.length > 0) {
            showNotice(
              decision.notice === "badChecksum"
                ? tRef.current.scan.badChecksum
                : tRef.current.scan.notKeel,
              "alert",
            );
          }
          return;
        case "empty":
          return;
      }
    },
    [core, showNotice, stopSession],
  );

  const startPreview = useCallback(async () => {
    if (!aliveRef.current || suspendedRef.current) {
      return;
    }
    const flowEpoch = lifecycleEpochRef.current;
    const generation = generationRef.current + 1;
    generationRef.current = generation;
    const live = () =>
      scanFlowActive({
        alive: aliveRef.current,
        suspended: suspendedRef.current,
        flowEpoch,
        lifecycleEpoch: lifecycleEpochRef.current,
        generation: generationRef.current,
        flowGeneration: generation,
      });
    const stopFlow = async (): Promise<void> => {
      if (!live()) {
        return;
      }
      await stopSession();
    };
    setPhase({ kind: "starting" });
    // Subscribe before the start, and drop anything from an older session.
    unsubscribeRef.current.result?.();
    unsubscribeRef.current.error?.();
    unsubscribeRef.current = {
      result: platform.subscribeScanResult?.((payload) => {
        if (!live()) {
          return;
        }
        void handleFrame(payload.texts, generation);
      }),
      error: platform.subscribeScanError?.(() => {
        if (!live()) {
          return;
        }
        // The contract has two kinds today and any future unknown kind must
        // fail closed too, so this takes no branch: every scanError stops the
        // session and parks on the retryable failure card. The no-branch shape
        // is what guarantees the closed failure.
        void stopSession();
        setPhase(SCAN_FAILED_PHASE);
      }),
    };
    const outcome = await runScanStart(
      platform.scanStart?.bind(platform),
      stopFlow,
    );
    if (outcome === "failed") {
      // Refused, threw, missing or timed out: the helper already stopped, and
      // every path lands on the same retryable card. A stale attempt parked
      // by suspend/resume must not flash that card while backgrounded.
      if (
        aliveRef.current &&
        !suspendedRef.current &&
        lifecycleEpochRef.current === flowEpoch
      ) {
        setPhase(SCAN_FAILED_PHASE);
      }
      return;
    }
    if (!live()) {
      return;
    }
    resetScanPresence(presenceRef.current);
    multipleKeyRef.current = "";
    setPhase({ kind: "previewing" });
    let capable = false;
    try {
      capable = (await platform.scanTorchCapable?.()) === true;
    } catch {
      capable = false;
    }
    if (live()) {
      setTorchCapable(capable);
      setTorchOn(false);
    }
  }, [platform, handleFrame, setPhase, stopSession]);

  const requestCamera = useCallback(async () => {
    const flowEpoch = lifecycleEpochRef.current;
    setPhase({ kind: "requesting" });
    let state: PermissionState | null = null;
    try {
      state = await platform.requestPermission("camera");
    } catch {
      state = null;
    }
    if (
      !aliveRef.current ||
      suspendedRef.current ||
      lifecycleEpochRef.current !== flowEpoch ||
      phaseRef.current.kind === "failed"
    ) {
      return;
    }
    const route = scanRequestOutcome(state);
    if (route === "start") {
      await startPreview();
      return;
    }
    if (route === "blocked") {
      const restricted =
        state?.status === "restricted" || state?.status === "limited";
      setPhase({ kind: "blocked", copy: restricted ? "restricted" : "denied" });
      return;
    }
    setPhase({ kind: "error" });
  }, [platform, setPhase, startPreview]);

  const readPermission = useCallback(async () => {
    const flowEpoch = lifecycleEpochRef.current;
    setPhase({ kind: "starting" });
    let state: PermissionState | null = null;
    try {
      state = await platform.getPermission("camera");
    } catch {
      state = null;
    }
    if (
      !aliveRef.current ||
      suspendedRef.current ||
      lifecycleEpochRef.current !== flowEpoch ||
      phaseRef.current.kind === "failed"
    ) {
      return;
    }
    switch (scanPermissionRoute(state)) {
      case "start":
        await startPreview();
        return;
      case "request":
        await requestCamera();
        return;
      case "blocked": {
        // Not-determined without a prompt is the restricted case too: only
        // system settings can change it.
        const restricted =
          state?.status === "restricted" ||
          state?.status === "limited" ||
          (state?.status === "notDetermined" && state.canRequest === false);
        setPhase({
          kind: "blocked",
          copy: restricted ? "restricted" : "denied",
        });
        return;
      }
      case "unavailable":
        setPhase({ kind: "unavailable" });
        return;
      default:
        setPhase({ kind: "error" });
    }
  }, [platform, requestCamera, setPhase, startPreview]);

  // Boot once: everything the flow needs is reached through refs, so a parent
  // re-render never restarts the camera.
  useEffect(() => {
    aliveRef.current = true;
    restartDoneRef.current = true;
    void readPermission();
    return () => {
      aliveRef.current = false;
      if (noticeTimer.current !== null) {
        clearTimeout(noticeTimer.current);
        noticeTimer.current = null;
      }
      void stopSession();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const measure = () => {
      setViewport({ width: window.innerWidth, height: window.innerHeight });
    };
    window.addEventListener("resize", measure);
    const unsubscribe = platform.subscribeSafeAreaInsets(measure);
    return () => {
      window.removeEventListener("resize", measure);
      unsubscribe();
    };
  }, [platform]);

  // Backgrounding keeps the overlay but parks the camera on a neutral
  // suspended phase (never the failure card). Resume re-reads permission and
  // restarts the preview once, waiting for any in-flight suspend stop so a
  // late scanStop cannot tear down the new session. Locking unmounts above.
  useEffect(() => {
    const suspend = () => {
      if (suspendedRef.current) {
        return;
      }
      suspendedRef.current = true;
      restartDoneRef.current = false;
      const epoch = lifecycleEpochRef.current + 1;
      lifecycleEpochRef.current = epoch;
      if (scanSuspendPlan(phaseRef.current.kind) !== "stop") {
        return;
      }
      // Park the UI immediately; the native stop may settle later.
      setPhase(SCAN_SUSPENDED_PHASE);
      const stopping = pendingStopRef.current ?? stopSession();
      pendingStopRef.current = stopping;
      void waitForScanStop(stopping).then(() => {
        if (pendingStopRef.current === stopping) {
          pendingStopRef.current = null;
        }
        if (
          aliveRef.current &&
          suspendedRef.current &&
          lifecycleEpochRef.current === epoch
        ) {
          setPhase(SCAN_SUSPENDED_PHASE);
        }
      });
    };
    const resume = () => {
      const wasSuspended = suspendedRef.current;
      suspendedRef.current = false;
      const decision = scanResumeDecision({
        suspended: wasSuspended,
        restartDone: restartDoneRef.current,
        phaseKind: phaseRef.current.kind,
      });
      if (decision !== "restart") {
        return;
      }
      restartDoneRef.current = true;
      const epoch = lifecycleEpochRef.current + 1;
      lifecycleEpochRef.current = epoch;
      // Re-read first: permission may have changed in system settings, and a
      // locked vault never reaches here (the overlay is unmounted).
      const pending = pendingStopRef.current;
      if (pending === null) {
        void readPermission();
        return;
      }
      void waitForScanStop(pending).then(() => {
        if (pendingStopRef.current === pending) {
          pendingStopRef.current = null;
        }
        if (
          !aliveRef.current ||
          suspendedRef.current ||
          lifecycleEpochRef.current !== epoch
        ) {
          return;
        }
        void readPermission();
      });
    };
    const stopState = platform.subscribeAppState((state) => {
      if (state === "active") {
        resume();
      } else {
        suspend();
      }
    });
    const onVisibility = () => {
      if (typeof document === "undefined") {
        return;
      }
      if (document.visibilityState === "visible") {
        resume();
      } else {
        suspend();
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      stopState();
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [platform, readPermission, setPhase, stopSession]);

  /** Every termination stops first (stop also resets the torch), then leaves. */
  const terminate = useCallback(
    (done: () => void) => {
      void stopSession().then(() => {
        if (aliveRef.current) {
          done();
        }
      });
    },
    [stopSession],
  );

  async function toggleTorch() {
    const next = !torchOn;
    let changed = false;
    try {
      changed = (await platform.scanSetTorch?.(next)) === true;
    } catch {
      changed = false;
    }
    // A failed switch keeps the old state quietly; there is nothing useful to
    // tell the user about a torch that did not move.
    if (changed && aliveRef.current) {
      setTorchOn(next);
    }
  }

  const layout = scanLayout(viewport, platform.getSafeAreaInsets());
  const live =
    phase.kind === "starting" ||
    phase.kind === "requesting" ||
    phase.kind === "previewing";

  return (
    <div
      className="scan-screen"
      role="dialog"
      aria-modal="true"
      aria-label={t.scan.title}
    >
      <header className="scan-top">
        <button
          className="icon-btn scan-close"
          type="button"
          aria-label={t.close}
          onClick={() => terminate(onClose)}
        >
          ✕
        </button>
        <h1>{t.scan.title}</h1>
      </header>

      {notice !== null && live ? (
        <p className={`scan-notice ${notice.role}`} role={notice.role}>
          {notice.text}
        </p>
      ) : null}

      {live ? (
        <>
          <div className="scan-stage">
            <div
              className="scan-frame"
              aria-hidden="true"
              style={{ width: layout.frame, height: layout.frame }}
            >
              <span className="scan-corner scan-corner-tl" />
              <span className="scan-corner scan-corner-tr" />
              <span className="scan-corner scan-corner-bl" />
              <span className="scan-corner scan-corner-br" />
            </div>

            {layout.showHint && phase.kind === "previewing" ? (
              <p className="scan-hint">{t.scan.hint}</p>
            ) : null}

            {torchCapable && phase.kind === "previewing" ? (
              <button
                className="scan-torch"
                type="button"
                aria-label={torchOn ? t.scan.torchOff : t.scan.torchOn}
                title={torchOn ? t.scan.torchOff : t.scan.torchOn}
                aria-pressed={torchOn}
                onClick={() => void toggleTorch()}
              >
                <svg
                  aria-hidden="true"
                  width="24"
                  height="24"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.8"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <path d="M9 3h6v3l-1.5 2v2h-3V8L9 6V3z" />
                  <rect x="9.5" y="12" width="5" height="9" rx="1" />
                </svg>
              </button>
            ) : null}
          </div>

          <button
            className="scan-manual"
            type="button"
            onClick={() => terminate(onManual)}
          >
            {t.scan.manual}
          </button>
        </>
      ) : phase.kind === "suspended" ? null : (
        <div className="scan-card-wrap">
          <div className="scan-card" role="alert">
            <strong>{cardTitle(phase, t)}</strong>
            <p className="hint">{cardBody(phase, t)}</p>
            <div className="dialog-actions">
              {phase.kind === "blocked" ? (
                <button
                  className="primary"
                  type="button"
                  onClick={() => {
                    void platform.openAppSettings("app");
                  }}
                >
                  {t.scan.openSettings}
                </button>
              ) : null}
              {phase.kind === "error" ? (
                <button
                  className="primary"
                  type="button"
                  onClick={() => void readPermission()}
                >
                  {t.scan.retry}
                </button>
              ) : null}
              {phase.kind === "failed" ? (
                <button
                  className="primary"
                  type="button"
                  onClick={() => void startPreview()}
                >
                  {t.scan.retry}
                </button>
              ) : null}
              <button
                className="ghost"
                type="button"
                onClick={() => terminate(onManual)}
              >
                {t.scan.manual}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function cardTitle(phase: Phase, t: Strings): string {
  switch (phase.kind) {
    case "blocked":
      return phase.copy === "restricted"
        ? t.scan.restrictedTitle
        : t.scan.deniedTitle;
    case "unavailable":
      return t.scan.unavailableTitle;
    case "failed":
      return t.scan.startFailedTitle;
    case "error":
      return t.scan.readFailedTitle;
    default:
      return t.scan.title;
  }
}

function cardBody(phase: Phase, t: Strings): string {
  switch (phase.kind) {
    case "blocked":
      return phase.copy === "restricted"
        ? t.scan.restrictedBody
        : t.scan.deniedBody;
    case "unavailable":
      return t.scan.unavailableBody;
    case "failed":
      return t.scan.startFailedBody;
    case "error":
      return t.scan.readFailedBody;
    default:
      return "";
  }
}
