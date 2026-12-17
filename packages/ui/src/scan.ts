import type { PlatformAdapter, PermissionState } from "@keel/contracts";

import type { VaultCoreClient } from "./types.ts";

/** Portrait frame edge; short and landscape viewports shrink it. */
export const SCAN_FRAME_MAX_PX = 240;
/** Floor so the frame stays usable when the viewport is very short. */
export const SCAN_FRAME_MIN_PX = 160;
/** Top bar, hint row and manual row plus breathing room. */
export const SCAN_VERTICAL_RESERVE_PX = 170;
/** Below this available height the hint would crowd the frame. */
export const SCAN_HINT_MIN_PX = 330;

export interface ScanViewport {
  width: number;
  height: number;
}

export interface ScanInsets {
  top: number;
  bottom: number;
}

export interface ScanLayout {
  frame: number;
  showHint: boolean;
  landscape: boolean;
}

/** `min(240, available - 170)` with a 160 floor; `available` already excludes
 *  the safe-area insets (the 170 reserve covers the top bar and controls). */
function frameFor(available: number): number {
  return Math.min(
    SCAN_FRAME_MAX_PX,
    Math.max(SCAN_FRAME_MIN_PX, available - SCAN_VERTICAL_RESERVE_PX),
  );
}

/**
 * Frame edge from the available height (viewport minus safe-area insets). The
 * reserve already contains the landscape top bar, so the insets are not
 * subtracted a second time.
 */
export function scanFrameSize(
  viewportHeight: number,
  insets: ScanInsets,
): number {
  return frameFor(viewportHeight - insets.top - insets.bottom);
}

export function scanLayout(
  viewport: ScanViewport,
  insets: ScanInsets,
): ScanLayout {
  const available = viewport.height - insets.top - insets.bottom;
  return {
    frame: frameFor(available),
    showHint: available >= SCAN_HINT_MIN_PX,
    landscape: viewport.width > viewport.height,
  };
}

/**
 * Whether the New chat page shows the Scan QR entry. A shell without the scan
 * members (desktop, Android before wiring, the dev adapter) answers false, and
 * a failed or non-true answer hides the entry rather than opening a scanner
 * that cannot work. `addressValidate` is part of the gate: without the kernel
 * check the UI has no way to verify what a code contains, and it deliberately
 * implements no address decoding of its own.
 */
export async function scanEntryAvailable(
  platform: PlatformAdapter,
  core: Pick<VaultCoreClient, "addressValidate">,
): Promise<boolean> {
  if (typeof platform.scanSupported !== "function") {
    return false;
  }
  if (typeof core.addressValidate !== "function") {
    return false;
  }
  try {
    return (await platform.scanSupported()) === true;
  } catch {
    return false;
  }
}

/** A code must leave the frame this long before it may prompt again. */
export const SCAN_REENTER_DELAY_MS = 1500;

/**
 * Last-resort bound on `scanStart`. The shell already budgets 5 s for the
 * session; this only catches a bridge that never settles, so the screen can
 * never spin forever.
 */
export const SCAN_START_TIMEOUT_MS = 8000;

/** Bounded wait for a suspended session's `scanStop` to settle. */
export const SCAN_STOP_TIMEOUT_MS = 4000;

export type ScanStopWaitResult = "settled" | "timeout" | "rejected";

/**
 * Waits for a stop promise with a bound and converts rejection into a result
 * instead of an unhandled rejection. A never-settling bridge times out so
 * suspend/resume can still park and restart.
 */
export async function waitForScanStop(
  stop: Promise<unknown>,
  timeoutMs: number = SCAN_STOP_TIMEOUT_MS,
): Promise<ScanStopWaitResult> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve(stop).then(
        () => "settled" as const,
        () => "rejected" as const,
      ),
      new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => resolve("timeout"), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

/**
 * Runs the start and reports whether the preview came up. A refusal (`false`),
 * a rejection, a missing member and a start that never settles all take the
 * same failure path, and every one of them ends with `stop` so no half-started
 * session is left behind. The contract says `scanStart` never rejects; this
 * still treats a rejection as a refusal rather than an exception path.
 */
export async function runScanStart(
  start: (() => Promise<boolean>) | undefined,
  stop: () => Promise<void> | void,
  timeoutMs: number = SCAN_START_TIMEOUT_MS,
): Promise<"started" | "failed"> {
  if (typeof start !== "function") {
    await stop();
    return "failed";
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const answer = await Promise.race([
      Promise.resolve()
        .then(() => start())
        .then(
          (value) => value === true,
          () => false,
        ),
      new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => resolve("timeout"), timeoutMs);
      }),
    ]);
    if (answer === true) {
      return "started";
    }
    await stop();
    return "failed";
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

/**
 * Strips what a payload may wrap around the address: surrounding space, a
 * case-insensitive `keel://` scheme and one trailing slash. Address case is
 * left alone — the kernel decides what is valid and returns the canonical form.
 */
export function normalizeScanText(text: string): string {
  let value = text.trim();
  if (/^keel:\/\//i.test(value)) {
    value = value.slice("keel://".length);
    if (value.endsWith("/")) {
      value = value.slice(0, -1);
    }
    value = value.trim();
  }
  return value;
}

export interface ScannedText {
  /** Trimmed payload as decoded; the presence key (keel:// stays distinct). */
  payload: string;
  /** Kernel canonical form; null when `addressValidate` said invalid. */
  canonical: string | null;
}

export type FrameDecision =
  | { kind: "accepted"; canonical: string }
  | { kind: "own" }
  | { kind: "multiple" }
  | { kind: "rejected"; notice: "notKeel" | "badChecksum" }
  | { kind: "empty" };

/**
 * Judges a whole frame before anything is accepted: two or more distinct
 * canonical addresses never let the UI pick one. Canonicals can only come from
 * the kernel check, so dedupe happens after validation, never before it.
 */
export function decideFrame(
  texts: readonly ScannedText[],
  ownCanonical: string | null,
): FrameDecision {
  const canonicals = new Set<string>();
  for (const text of texts) {
    if (text.canonical) {
      canonicals.add(text.canonical);
    }
  }
  if (canonicals.size >= 2) {
    return { kind: "multiple" };
  }
  if (canonicals.size === 1) {
    const canonical = [...canonicals][0];
    if (ownCanonical !== null && canonical === ownCanonical.toLowerCase()) {
      return { kind: "own" };
    }
    return { kind: "accepted", canonical };
  }
  if (texts.length === 0) {
    return { kind: "empty" };
  }
  // Something shaped like a mainnet address that failed to verify is a
  // checksum problem; anything else was simply not a Keel code.
  const notice = texts.some((text) =>
    /^kl1/i.test(normalizeScanText(text.payload)),
  )
    ? "badChecksum"
    : "notKeel";
  return { kind: "rejected", notice };
}

export interface ScanPresence {
  announced: Set<string>;
  leftAt: Map<string, number>;
}

export function createScanPresence(): ScanPresence {
  return { announced: new Set(), leftAt: new Map() };
}

/** Success, exit and returning to the foreground all clear the table. */
export function resetScanPresence(presence: ScanPresence): void {
  presence.announced.clear();
  presence.leftAt.clear();
}

/**
 * Folds one native frame into the in-view table and returns the payloads that
 * just arrived. A code that reappears within the re-entry window keeps its
 * earlier announcement, so a flickering decode cannot re-announce.
 */
export function noteScanPresence(
  presence: ScanPresence,
  payloads: readonly string[],
  now: number,
): string[] {
  const current = new Set(payloads);
  for (const payload of [...presence.announced]) {
    if (!current.has(payload)) {
      presence.announced.delete(payload);
      presence.leftAt.set(payload, now);
    }
  }
  const arrivals: string[] = [];
  for (const payload of current) {
    if (presence.announced.has(payload)) {
      continue;
    }
    const left = presence.leftAt.get(payload);
    presence.leftAt.delete(payload);
    presence.announced.add(payload);
    if (left === undefined || now - left >= SCAN_REENTER_DELAY_MS) {
      arrivals.push(payload);
    }
  }
  return arrivals;
}

export type ScanPermissionRoute =
  | "start"
  | "request"
  | "blocked"
  | "unavailable"
  | "error";

/**
 * The single failure phase: a refused `scanStart` and a `start_failed` /
 * `no_frames` event must land on exactly this card, so both paths read it
 * from here instead of spelling their own state.
 */
export const SCAN_FAILED_PHASE = { kind: "failed" } as const;

/**
 * Ordinary background (including Control Center, notification center and
 * system alerts) parks the live camera on a neutral phase instead of the
 * failure card, so returning never flashes 「相机启动失败」.
 */
export const SCAN_SUSPENDED_PHASE = { kind: "suspended" } as const;

export type ScanPhaseKind =
  | "starting"
  | "requesting"
  | "previewing"
  | "blocked"
  | "unavailable"
  | "failed"
  | "error"
  | "suspended";

/**
 * Suspend keeps failed/blocked/error/unavailable/suspended as-is and only
 * records the background marker; a live session must stop the camera.
 */
export function scanSuspendPlan(kind: ScanPhaseKind): "stop" | "keep" {
  return kind === "starting" ||
    kind === "requesting" ||
    kind === "previewing"
    ? "stop"
    : "keep";
}

/**
 * A flow owns the live session only while mounted, not suspended, in the same
 * suspend/resume lifecycle epoch, and on its own generation. Late callbacks
 * from an older flow must not touch a restarted session.
 */
export function scanFlowActive({
  alive,
  suspended,
  flowEpoch,
  lifecycleEpoch,
  generation,
  flowGeneration,
}: {
  alive: boolean;
  suspended: boolean;
  flowEpoch: number;
  lifecycleEpoch: number;
  generation: number;
  flowGeneration: number;
}): boolean {
  return (
    alive &&
    !suspended &&
    lifecycleEpoch === flowEpoch &&
    generation === flowGeneration
  );
}

/**
 * One automatic restart per foreground cycle: a live session parked by
 * suspend (including the D30 window when the stop has not settled yet and the
 * phase is still previewing/starting) restarts on resume via `suspended`, as
 * do the three retryable cards. `unavailable` keeps its existing no-restart
 * behavior.
 */
export function scanResumeDecision({
  suspended,
  restartDone,
  phaseKind,
}: {
  suspended: boolean;
  restartDone: boolean;
  phaseKind: ScanPhaseKind;
}): "skip" | "restart" {
  if (restartDone) {
    return "skip";
  }
  if (phaseKind === "unavailable") {
    return "skip";
  }
  if (
    phaseKind === "failed" ||
    phaseKind === "blocked" ||
    phaseKind === "error"
  ) {
    return "restart";
  }
  return suspended ? "restart" : "skip";
}

/**
 * The multi-code notice follows the same re-entry rule as the other notices:
 * a code that just left and came back inside the window is a decode flicker,
 * not a new frame, so it must not re-announce even though the canonical set
 * (and therefore the frame key) changed back.
 */
export function shouldAnnounceMultiple(
  arrivals: readonly string[],
  key: string,
  lastKey: string,
): boolean {
  return arrivals.length > 0 && key !== lastKey;
}

/** Entry decision from one permission read; never prompts on its own. */
export function scanPermissionRoute(
  state: PermissionState | null,
): ScanPermissionRoute {
  if (state === null) {
    return "error";
  }
  if (!state.supported) {
    return "unavailable";
  }
  switch (state.status) {
    case "granted":
      return "start";
    case "notDetermined":
      return state.canRequest ? "request" : "blocked";
    case "denied":
    case "restricted":
    case "limited":
      return "blocked";
    default:
      return "error";
  }
}

/**
 * Outcome of the one system prompt. `notDetermined` coming back means the
 * prompt never produced an answer; that is a read problem, not a retryable
 * request, so it lands on the error card instead of prompting again in a loop.
 */
export function scanRequestOutcome(
  state: PermissionState | null,
): ScanPermissionRoute {
  if (state === null) {
    return "error";
  }
  switch (state.status) {
    case "granted":
      return "start";
    case "denied":
    case "restricted":
    case "limited":
      return "blocked";
    default:
      return "error";
  }
}

/**
 * Turns one frame's raw texts into payloads plus kernel canonicals. Validation
 * is the only source of a canonical: no local decoding exists.
 */
export async function readFrame(
  core: Pick<VaultCoreClient, "addressValidate">,
  texts: readonly string[],
): Promise<ScannedText[]> {
  const validate = core.addressValidate;
  if (typeof validate !== "function") {
    return texts.map((text) => ({ payload: text.trim(), canonical: null }));
  }
  return Promise.all(
    texts.map(async (text) => {
      const payload = text.trim();
      const address = normalizeScanText(text);
      if (!address) {
        return { payload, canonical: null };
      }
      try {
        const answer = await validate.call(core, { address });
        return {
          payload,
          canonical: answer.valid ? answer.canonical : null,
        };
      } catch {
        return { payload, canonical: null };
      }
    }),
  );
}
