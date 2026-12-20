import type { PlatformKind, PushState } from "@keel/contracts";

export const PUSH_PROMPT_STORAGE_KEY = "keel.pushPrompt.v1";
export const PUSH_PROMPT_COOLDOWN_MS = 7 * 24 * 60 * 60 * 1000;
export const PUSH_PROMPT_MAX_IGNORES = 2;

/**
 * Local, non-sensitive prompt frequency state. It never contains message or
 * account data; a corrupted record fails closed so the user is not prompted.
 */
export interface PushPromptState {
  strongShown: boolean;
  ignores: number;
  cooldownUntil: number;
  lastPromptAt?: number;
}

export interface PushPromptReadResult {
  state: PushPromptState;
  closed: boolean;
}

export interface PushPromptStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}

export type WeakPromptKind = "undetermined" | "denied";

export interface PushPromptEnv {
  unlocked: boolean;
  appActive: boolean;
  networkOpen: boolean;
  mainReady: boolean;
  storageClosed?: boolean;
  now?: number;
  sessionWeakShown?: boolean;
}

export interface PushPromptActionOutcome {
  ok: boolean;
  denied: boolean;
  code?: string;
  state?: PushState;
}

/**
 * Shared UI surface for the optional core push commands. All prompt entry
 * points read one persisted frequency state and one in-memory foreground
 * session allowance.
 */
export interface PushPromptController {
  supported: boolean;
  push: PushState | null;
  promptState: PushPromptState;
  storageClosed: boolean;
  refreshFailed: boolean;
  weakShownInSession: boolean;
  refresh(): Promise<PushState | null>;
  setEnabled(enabled: boolean): Promise<PushPromptActionOutcome>;
  claimWeakPrompt(): WeakPromptKind | null;
  dismissWeakPrompt(): void;
  acknowledgeWeakPrompt(): void;
}

export function defaultPushPromptState(): PushPromptState {
  return {
    strongShown: false,
    ignores: 0,
    cooldownUntil: 0,
  };
}

export function supportsPushControls(core: unknown): boolean {
  if (core === null || typeof core !== "object") {
    return false;
  }
  const candidate = core as Record<string, unknown>;
  return (
    typeof candidate.pushStatus === "function" &&
    typeof candidate.pushSetEnabled === "function"
  );
}

function defaultStorage(): PushPromptStorage | null {
  try {
    if (typeof localStorage === "undefined") {
      return null;
    }
    return localStorage;
  } catch {
    return null;
  }
}

function isFiniteNonNegative(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    value >= 0
  );
}

function parsePromptState(raw: string): PushPromptState | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  const record = parsed as Record<string, unknown>;
  if (
    typeof record.strongShown !== "boolean" ||
    !isFiniteNonNegative(record.ignores) ||
    !Number.isInteger(record.ignores) ||
    !isFiniteNonNegative(record.cooldownUntil) ||
    !(
      record.lastPromptAt === undefined ||
      isFiniteNonNegative(record.lastPromptAt)
    )
  ) {
    return null;
  }
  return {
    strongShown: record.strongShown,
    ignores: record.ignores,
    cooldownUntil: record.cooldownUntil,
    ...(record.lastPromptAt === undefined
      ? {}
      : { lastPromptAt: record.lastPromptAt }),
  };
}

/**
 * Read the local prompt state. Missing storage, an unreadable value or a
 * malformed record all fail closed (`closed: true`) with safe defaults.
 */
export function readPushPrompt(
  storage: PushPromptStorage | null = defaultStorage(),
): PushPromptReadResult {
  if (storage === null) {
    return { state: defaultPushPromptState(), closed: true };
  }
  let raw: string | null;
  try {
    raw = storage.getItem(PUSH_PROMPT_STORAGE_KEY);
  } catch {
    return { state: defaultPushPromptState(), closed: true };
  }
  if (raw === null || raw === "") {
    return { state: defaultPushPromptState(), closed: false };
  }
  const parsed = parsePromptState(raw);
  if (parsed === null) {
    return { state: defaultPushPromptState(), closed: true };
  }
  return { state: parsed, closed: false };
}

export function writePushPrompt(
  state: PushPromptState,
  storage: PushPromptStorage | null = defaultStorage(),
): boolean {
  if (storage === null) {
    return false;
  }
  try {
    storage.setItem(PUSH_PROMPT_STORAGE_KEY, JSON.stringify(state));
    return true;
  } catch {
    return false;
  }
}

// The foreground-session allowance is intentionally runtime-only: it resets
// on every background → active transition and is never persisted.
let weakPromptShownInSession = false;

export function beginForegroundSession(): void {
  weakPromptShownInSession = false;
}

export function markWeakPromptShown(): void {
  weakPromptShownInSession = true;
}

export function weakPromptShownThisSession(): boolean {
  return weakPromptShownInSession;
}

export function resetPushPromptRuntimeSession(): void {
  weakPromptShownInSession = false;
}

/** Wipe the install-level prompt record and runtime session (uninitialized vault). */
export function resetPushPromptState(
  storage: PushPromptStorage | null = defaultStorage(),
): void {
  weakPromptShownInSession = false;
  if (storage === null) {
    return;
  }
  try {
    if (typeof storage.removeItem === "function") {
      storage.removeItem(PUSH_PROMPT_STORAGE_KEY);
    } else {
      storage.setItem(PUSH_PROMPT_STORAGE_KEY, "");
    }
  } catch {
    // Fail closed: the caller treats storage errors as closed.
  }
}

export interface DeniedPushResolution {
  state: PushState;
  authoritative: boolean;
}

/**
 * Resolve the state after `push_set_enabled` returns NOTIFICATION_DENIED.
 * Prefer a read-only `push_status` re-read (it is authoritative and never
 * prompts). If that read is unavailable or fails, keep the current intent and
 * token flag intact and only mark permission denied; never infer intent from
 * the attempted `enabled` argument, so Disabled stays false and Unset/Enabled
 * stay true.
 */
export async function resolveDeniedPushState(options: {
  current: PushState | null;
  readStatus?: (() => Promise<PushState>) | null;
}): Promise<DeniedPushResolution> {
  const read = options.readStatus;
  if (typeof read === "function") {
    try {
      return { state: await read(), authoritative: true };
    } catch {
      // Fall through to the local fail-closed read of the last state.
    }
  }
  const current = options.current ?? {
    enabled: false,
    permission: "undetermined" as const,
    tokenAvailable: false,
  };
  return {
    state: { ...current, permission: "denied" },
    authoritative: false,
  };
}

/**
 * Strong recommendation: one quiet, app-drawn sheet in the first interactive
 * Chats surface. Every non-display condition postpones it without consuming
 * the install's single display.
 */
export function shouldShowStrongPrompt(
  push: PushState,
  state: PushPromptState,
  env: PushPromptEnv,
): boolean {
  if (env.storageClosed === true) {
    return false;
  }
  if (!env.unlocked || !env.appActive || !env.networkOpen || !env.mainReady) {
    return false;
  }
  return (
    push.enabled === true &&
    push.permission === "undetermined" &&
    !state.strongShown
  );
}

export function recordStrongPromptShown(
  state: PushPromptState,
  now: number = Date.now(),
): PushPromptState {
  return { ...state, strongShown: true, lastPromptAt: now };
}

/**
 * Secondary button, backdrop tap or back: close only; never call the core.
 * It consumes the install's one strong slot and counts as the first ignore.
 */
export function dismissStrongPrompt(
  state: PushPromptState,
  now: number = Date.now(),
): PushPromptState {
  return {
    ...state,
    strongShown: true,
    ignores: state.ignores + 1,
    cooldownUntil: Math.max(state.cooldownUntil, now + PUSH_PROMPT_COOLDOWN_MS),
    lastPromptAt: now,
  };
}

/**
 * System permission denial keeps the user's enabled intent and starts the
 * 7-day cooldown without counting an ignore (the user asked to enable).
 */
export function recordStrongPromptDenied(
  state: PushPromptState,
  now: number = Date.now(),
): PushPromptState {
  return {
    ...state,
    cooldownUntil: Math.max(state.cooldownUntil, now + PUSH_PROMPT_COOLDOWN_MS),
    lastPromptAt: now,
  };
}

/**
 * Shared weak-prompt gate for Chat inline and Settings notifications. All
 * entry points spend the same ignore budget, cooldown and once-per-foreground-
 * session allowance.
 */
export function shouldShowWeakPrompt(
  push: PushState,
  state: PushPromptState,
  options: {
    storageClosed?: boolean;
    sessionWeakShown?: boolean;
    now?: number;
  } = {},
): WeakPromptKind | null {
  if (options.storageClosed === true) {
    return null;
  }
  if (state.ignores >= PUSH_PROMPT_MAX_IGNORES) {
    return null;
  }
  const now = options.now ?? Date.now();
  if (now < state.cooldownUntil) {
    return null;
  }
  const shown =
    options.sessionWeakShown === undefined
      ? weakPromptShownInSession
      : options.sessionWeakShown;
  if (shown) {
    return null;
  }
  if (!push.enabled || !state.strongShown) {
    return null;
  }
  if (push.permission === "undetermined") {
    return "undetermined";
  }
  if (push.permission === "denied") {
    return "denied";
  }
  return null;
}

/**
 * Showing a weak prompt itself starts the cooldown, so switching away or
 * backgrounding without tapping Ignore can never replay it indefinitely.
 * Only an explicit Ignore/Close adds an ignore.
 */
export function recordWeakPromptShown(
  state: PushPromptState,
  now: number = Date.now(),
): PushPromptState {
  return {
    ...state,
    cooldownUntil: Math.max(state.cooldownUntil, now + PUSH_PROMPT_COOLDOWN_MS),
    lastPromptAt: now,
  };
}

/**
 * Weak prompts share the app's quiet-surface environment gate: never while
 * locked, in the background/hidden, or while the network gate/dialog blocks.
 */
export function weakPromptEnvironmentOpen(env: {
  unlocked: boolean;
  networkOpen: boolean;
  appActive: boolean;
  pageVisible: boolean;
}): boolean {
  return (
    env.unlocked &&
    env.networkOpen &&
    env.appActive &&
    env.pageVisible
  );
}

/**
 * Closing/ignoring a weak prompt: one more ignore and a fresh 7-day cooldown.
 */
export function dismissWeakPrompt(
  state: PushPromptState,
  now: number = Date.now(),
): PushPromptState {
  return {
    ...state,
    ignores: state.ignores + 1,
    cooldownUntil: Math.max(state.cooldownUntil, now + PUSH_PROMPT_COOLDOWN_MS),
    lastPromptAt: now,
  };
}

/**
 * The user followed a weak prompt's Open Settings action. That is not an
 * ignore, but it must not resurface on the next foreground session: start the
 * 7-day cooldown without adding an ignore.
 */
export function acknowledgeWeakPrompt(
  state: PushPromptState,
  now: number = Date.now(),
): PushPromptState {
  return {
    ...state,
    cooldownUntil: Math.max(state.cooldownUntil, now + PUSH_PROMPT_COOLDOWN_MS),
    lastPromptAt: now,
  };
}

/**
 * Whether a denied weak prompt offers an in-place retry. iOS never requests
 * again automatically after denial; only Android may ask once after cooldown.
 */
export function weakPromptAllowsRetry(
  kind: WeakPromptKind | null,
  platformKind: PlatformKind | string | null | undefined,
): boolean {
  return kind === "denied" && platformKind === "android";
}

/** Whether a weak prompt's kind is still backed by the current PushState. */
export function weakPromptKindStillApplies(
  kind: WeakPromptKind,
  push: PushState,
): boolean {
  switch (kind) {
    case "undetermined":
      return push.enabled && push.permission === "undetermined";
    case "denied":
      return push.enabled && push.permission === "denied";
  }
}

/**
 * After a status re-read: a freshly claimed kind wins; an already visible
 * banner stays only while the new PushState still matches it.
 */
export function reconcileWeakPromptKind(
  current: WeakPromptKind | null,
  claimed: WeakPromptKind | null,
  push: PushState,
): WeakPromptKind | null {
  if (claimed !== null) {
    return claimed;
  }
  if (current !== null && weakPromptKindStillApplies(current, push)) {
    return current;
  }
  return null;
}
