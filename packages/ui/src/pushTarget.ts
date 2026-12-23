import type { MessagePeerGetResponse } from "@keel/contracts";

export const PUSH_TARGET_TTL_MS = 10 * 60 * 1000;
export const PUSH_TARGET_QUERY_TIMEOUT_MS = 5_000;
export const PUSH_TARGET_LOOKUP_WINDOW_MS = 8_000;
export const PUSH_TARGET_RETRY_BACKOFF_MS = [
  250, 500, 1_000, 1_500, 2_000, 2_000,
] as const;
export const PUSH_MESSAGE_ID_PATTERN = /^[A-Za-z0-9_-]{22}$/;

export type PendingPushTarget = {
  messageId: string;
  nonce: number;
  queuedAt: number;
};

export function isValidPushMessageId(value: unknown): value is string {
  return typeof value === "string" && PUSH_MESSAGE_ID_PATTERN.test(value);
}

export function extractPushMessageId(payload: unknown): string | null {
  if (typeof payload !== "object" || payload === null) {
    return null;
  }
  const messageId = (payload as { messageId?: unknown }).messageId;
  return isValidPushMessageId(messageId) ? messageId : null;
}

export function nextPendingPushTarget(input: {
  current: PendingPushTarget | null;
  payload: unknown;
  nonce: number;
  now: number;
  allow: boolean;
}): PendingPushTarget | null {
  if (!input.allow) {
    return null;
  }
  const messageId = extractPushMessageId(input.payload);
  if (messageId === null) {
    return input.current;
  }
  return {
    messageId,
    nonce: input.nonce,
    queuedAt: input.now,
  };
}

export type PushTargetAction =
  | { kind: "open"; address: string; relation: "accepted" | "blocked" }
  | { kind: "fallback" };

export function resolvePushTargetAction(
  response: MessagePeerGetResponse | null | undefined,
): PushTargetAction {
  if (typeof response !== "object" || response === null) {
    return { kind: "fallback" };
  }
  const address = response.address;
  const relation = response.relation;
  if (
    typeof address !== "string" ||
    address.length === 0 ||
    address !== address.trim() ||
    address !== address.toLowerCase() ||
    /\s/.test(address)
  ) {
    return { kind: "fallback" };
  }
  if (relation !== "accepted" && relation !== "blocked") {
    return { kind: "fallback" };
  }
  return { kind: "open", address, relation };
}

/**
 * Matches the Android pending-wake TTL rule: a non-positive queue time, a
 * clock rollback (age < 0) or age > TTL is invalid; exactly TTL is still valid.
 */
export function isPendingPushTargetExpired(
  target: PendingPushTarget,
  now: number,
): boolean {
  if (
    !Number.isFinite(target.queuedAt) ||
    !Number.isFinite(now) ||
    target.queuedAt <= 0
  ) {
    return true;
  }
  const age = now - target.queuedAt;
  return age < 0 || age > PUSH_TARGET_TTL_MS;
}

/** Delay until the target is strictly past TTL; 0 means already expired. */
export function pushTargetExpiryDelayMs(
  target: PendingPushTarget,
  now: number,
): number {
  if (isPendingPushTargetExpired(target, now)) {
    return 0;
  }
  return Math.max(1, target.queuedAt + PUSH_TARGET_TTL_MS + 1 - now);
}

export interface PushTargetEnvironment {
  locked: boolean;
  deleteGateBlocking: boolean;
  termsStale: boolean;
  sessionInvalidated: boolean;
  vaultUninitialized: boolean;
  sessionAddress: string | null;
}

export interface PushTargetState {
  target: PendingPushTarget | null;
  nonce: number;
  lockGrace: boolean;
  address: string | null;
  wasLocked: boolean;
}

export function initialPushTargetState(locked: boolean): PushTargetState {
  return {
    target: null,
    nonce: 0,
    lockGrace: false,
    address: null,
    wasLocked: locked,
  };
}

export function clearPushTargetState(state: PushTargetState): PushTargetState {
  if (state.target === null && !state.lockGrace && state.address === null) {
    return state;
  }
  return {
    ...state,
    target: null,
    nonce: state.nonce + 1,
    lockGrace: false,
    address: null,
  };
}

function pushTargetEnvironmentBlocks(env: PushTargetEnvironment): boolean {
  return (
    env.deleteGateBlocking ||
    env.termsStale ||
    env.sessionInvalidated ||
    env.vaultUninitialized
  );
}

export function enqueuePushTarget(
  state: PushTargetState,
  input: {
    payload: unknown;
    now: number;
    env: PushTargetEnvironment;
  },
): PushTargetState {
  const blocked = pushTargetEnvironmentBlocks(input.env);
  if (blocked) {
    return clearPushTargetState(state);
  }
  const next = nextPendingPushTarget({
    current: state.target,
    payload: input.payload,
    nonce: state.nonce + 1,
    now: input.now,
    allow: true,
  });
  if (next === null || next === state.target) {
    return state;
  }
  return {
    target: next,
    nonce: next.nonce,
    lockGrace: input.env.locked,
    address: input.env.sessionAddress,
    wasLocked: input.env.locked,
  };
}

export function lockPushTargetState(state: PushTargetState): PushTargetState {
  if (state.target === null) {
    return state.wasLocked ? state : { ...state, wasLocked: true };
  }
  if (state.lockGrace) {
    return state.wasLocked ? state : { ...state, wasLocked: true };
  }
  const next = clearPushTargetState(state);
  return next.wasLocked ? next : { ...next, wasLocked: true };
}

export function syncPushTargetEnvironment(
  state: PushTargetState,
  env: PushTargetEnvironment,
): PushTargetState {
  let next = state;
  if (pushTargetEnvironmentBlocks(env)) {
    next = clearPushTargetState(next);
  } else {
    if (next.target !== null && env.sessionAddress !== null) {
      if (next.address === null) {
        next = { ...next, address: env.sessionAddress };
      } else if (next.address !== env.sessionAddress) {
        next = clearPushTargetState(next);
      }
    }
    if (
      next.target !== null &&
      env.locked &&
      !state.wasLocked &&
      !next.lockGrace
    ) {
      next = clearPushTargetState(next);
    }
    if (!env.locked && next.lockGrace) {
      next = { ...next, lockGrace: false };
    }
  }
  if (next.wasLocked !== env.locked) {
    next = { ...next, wasLocked: env.locked };
  }
  return next;
}

export function handlePushTargetHandled(
  state: PushTargetState,
  nonce: number,
): PushTargetState {
  if (state.target?.nonce !== nonce) {
    return state;
  }
  return clearPushTargetState(state);
}

export interface PushLookupRetry {
  nonce: number;
  epoch: number;
  dueAt: number;
  messageId: string;
}

export interface PushLookupState {
  epoch: number;
  targetNonce: number | null;
  lookup: {
    nonce: number;
    epoch: number;
    startedAt: number;
    messageId: string;
  } | null;
  retry: PushLookupRetry | null;
  deadline: number | null;
  attempt: number;
  retryNow: boolean;
  handledNonce: number | null;
}

export function initialPushLookupState(): PushLookupState {
  return {
    epoch: 0,
    targetNonce: null,
    lookup: null,
    retry: null,
    deadline: null,
    attempt: 0,
    retryNow: false,
    handledNonce: null,
  };
}

function terminalPushLookupState(
  state: PushLookupState,
  nonce: number,
): PushLookupState {
  return {
    ...state,
    lookup: null,
    retry: null,
    deadline: null,
    attempt: 0,
    retryNow: false,
    handledNonce: nonce,
  };
}

export function syncPushLookupTarget(
  state: PushLookupState,
  nonce: number | null,
): PushLookupState {
  if (state.targetNonce === nonce) {
    return state;
  }
  return {
    epoch: state.epoch + 1,
    targetNonce: nonce,
    lookup: null,
    retry: null,
    deadline: null,
    attempt: 0,
    retryNow: false,
    handledNonce: null,
  };
}

export function disposePushLookup(state: PushLookupState): PushLookupState {
  return {
    ...state,
    epoch: state.epoch + 1,
    lookup: null,
    retry: null,
    deadline: null,
    attempt: 0,
    retryNow: false,
  };
}

export type PushLookupAction =
  | { kind: "none" }
  | { kind: "fallback"; nonce: number }
  | {
      kind: "retry";
      nonce: number;
      epoch: number;
      messageId: string;
      dueAt: number;
      delayMs: number;
    }
  | {
      kind: "lookup";
      nonce: number;
      epoch: number;
      messageId: string;
    }
  | {
      kind: "open";
      nonce: number;
      address: string;
      relation: "accepted" | "blocked";
      messageId: string;
    };

export interface PushLookupTransition {
  state: PushLookupState;
  action: PushLookupAction;
}

function startRetryLookup(
  state: PushLookupState,
  retry: PushLookupRetry,
  input: {
    now: number;
    lookupAvailable: boolean;
  },
): PushLookupTransition {
  if (state.deadline === null || input.now >= state.deadline) {
    return {
      state: terminalPushLookupState(state, retry.nonce),
      action: { kind: "fallback", nonce: retry.nonce },
    };
  }
  if (!input.lookupAvailable) {
    return {
      state: terminalPushLookupState(state, retry.nonce),
      action: { kind: "fallback", nonce: retry.nonce },
    };
  }
  return {
    state: {
      ...state,
      retry: null,
      retryNow: false,
      lookup: {
        nonce: retry.nonce,
        epoch: retry.epoch,
        startedAt: input.now,
        messageId: retry.messageId,
      },
    },
    action: {
      kind: "lookup",
      nonce: retry.nonce,
      epoch: retry.epoch,
      messageId: retry.messageId,
    },
  };
}

export function startPushLookup(
  state: PushLookupState,
  input: {
    target: PendingPushTarget | null;
    ready: boolean;
    vaultInteractive: boolean;
    lookupAvailable: boolean;
    now: number;
  },
): PushLookupTransition {
  const target = input.target;
  if (!target || !input.ready || !input.vaultInteractive) {
    return { state, action: { kind: "none" } };
  }
  let current =
    state.targetNonce === target.nonce
      ? state
      : syncPushLookupTarget(state, target.nonce);
  if (current.handledNonce === target.nonce) {
    return { state: current, action: { kind: "none" } };
  }
  // Same-nonce starts are idempotent and must not reset the wait window.
  if (
    current.deadline !== null ||
    (current.lookup !== null && current.lookup.nonce === target.nonce) ||
    (current.retry !== null && current.retry.nonce === target.nonce)
  ) {
    return { state: current, action: { kind: "none" } };
  }
  if (current.lookup !== null || current.retry !== null) {
    current = {
      ...current,
      epoch: current.epoch + 1,
      lookup: null,
      retry: null,
      deadline: null,
      attempt: 0,
      retryNow: false,
      handledNonce: null,
    };
  }
  if (
    isPendingPushTargetExpired(target, input.now) ||
    !input.lookupAvailable
  ) {
    return {
      state: terminalPushLookupState(current, target.nonce),
      action: { kind: "fallback", nonce: target.nonce },
    };
  }
  const epoch = current.epoch;
  return {
    state: {
      ...current,
      deadline: input.now + PUSH_TARGET_LOOKUP_WINDOW_MS,
      attempt: 0,
      retryNow: false,
      lookup: {
        nonce: target.nonce,
        epoch,
        startedAt: input.now,
        messageId: target.messageId,
      },
    },
    action: {
      kind: "lookup",
      nonce: target.nonce,
      epoch,
      messageId: target.messageId,
    },
  };
}

function isExactEmptyLookupMiss(response: unknown): boolean {
  if (
    typeof response !== "object" ||
    response === null ||
    Array.isArray(response)
  ) {
    return false;
  }
  try {
    const prototype = Object.getPrototypeOf(response);
    if (prototype !== Object.prototype && prototype !== null) {
      return false;
    }
    return Reflect.ownKeys(response).length === 0;
  } catch {
    return false;
  }
}

export function resolvePushLookup(
  state: PushLookupState,
  input: {
    nonce: number;
    epoch: number;
    response?: MessagePeerGetResponse | null;
    failed: boolean;
    activeTargetNonce: number | null;
    vaultInteractive: boolean;
    now: number;
  },
): PushLookupTransition {
  const lookup = state.lookup;
  if (
    lookup === null ||
    lookup.nonce !== input.nonce ||
    lookup.epoch !== input.epoch ||
    state.epoch !== input.epoch ||
    state.targetNonce !== input.nonce ||
    state.handledNonce === input.nonce ||
    input.activeTargetNonce !== input.nonce ||
    !input.vaultInteractive
  ) {
    return { state, action: { kind: "none" } };
  }
  if (input.failed) {
    return {
      state: terminalPushLookupState(state, input.nonce),
      action: { kind: "fallback", nonce: input.nonce },
    };
  }
  const deadline = state.deadline;
  if (deadline === null || input.now >= deadline) {
    return {
      state: terminalPushLookupState(state, input.nonce),
      action: { kind: "fallback", nonce: input.nonce },
    };
  }
  if (isExactEmptyLookupMiss(input.response)) {
    const retryIndex = Math.min(
      state.attempt,
      PUSH_TARGET_RETRY_BACKOFF_MS.length - 1,
    );
    const requestedDelay = state.retryNow
      ? 0
      : PUSH_TARGET_RETRY_BACKOFF_MS[retryIndex];
    const dueAt = Math.min(input.now + requestedDelay, deadline);
    const delayMs = Math.max(0, dueAt - input.now);
    const retry: PushLookupRetry = {
      nonce: input.nonce,
      epoch: lookup.epoch,
      dueAt,
      messageId: lookup.messageId,
    };
    return {
      state: {
        ...state,
        lookup: null,
        retry,
        attempt: state.attempt + 1,
        retryNow: false,
      },
      action: {
        kind: "retry",
        nonce: input.nonce,
        epoch: lookup.epoch,
        messageId: lookup.messageId,
        dueAt,
        delayMs,
      },
    };
  }
  const resolved = resolvePushTargetAction(input.response);
  if (resolved.kind === "open") {
    return {
      state: terminalPushLookupState(state, input.nonce),
      action: {
        kind: "open",
        nonce: input.nonce,
        address: resolved.address,
        relation: resolved.relation,
        messageId: lookup.messageId,
      },
    };
  }
  return {
    state: terminalPushLookupState(state, input.nonce),
    action: { kind: "fallback", nonce: input.nonce },
  };
}

export function retryPushLookup(
  state: PushLookupState,
  input: {
    nonce: number;
    epoch: number;
    activeTargetNonce: number | null;
    vaultInteractive: boolean;
    now: number;
    lookupAvailable: boolean;
  },
): PushLookupTransition {
  const retry = state.retry;
  if (
    retry === null ||
    retry.nonce !== input.nonce ||
    retry.epoch !== input.epoch ||
    state.epoch !== input.epoch ||
    state.targetNonce !== input.nonce ||
    state.handledNonce === input.nonce ||
    state.lookup !== null ||
    input.activeTargetNonce !== input.nonce ||
    !input.vaultInteractive
  ) {
    return { state, action: { kind: "none" } };
  }
  return startRetryLookup(state, retry, input);
}

export function requestPushRetryNow(
  state: PushLookupState,
  input: {
    nonce: number;
    activeTargetNonce: number | null;
    vaultInteractive: boolean;
    lookupAvailable: boolean;
    now: number;
  },
): PushLookupTransition {
  if (
    state.targetNonce !== input.nonce ||
    state.handledNonce === input.nonce ||
    input.activeTargetNonce !== input.nonce ||
    !input.vaultInteractive
  ) {
    return { state, action: { kind: "none" } };
  }
  if (state.lookup !== null && state.lookup.nonce === input.nonce) {
    if (state.lookup.epoch !== state.epoch || state.retryNow) {
      return { state, action: { kind: "none" } };
    }
    return {
      state: { ...state, retryNow: true },
      action: { kind: "none" },
    };
  }
  const retry = state.retry;
  if (
    retry !== null &&
    retry.nonce === input.nonce &&
    retry.epoch === state.epoch
  ) {
    return startRetryLookup(state, retry, input);
  }
  return { state, action: { kind: "none" } };
}

export function isPushMessageReceivedForTarget(
  target: PendingPushTarget | null,
  payload: unknown,
): boolean {
  if (
    target === null ||
    typeof payload !== "object" ||
    payload === null
  ) {
    return false;
  }
  const messageId = (payload as { messageId?: unknown }).messageId;
  return typeof messageId === "string" && messageId === target.messageId;
}

export function timeoutPushLookup(
  state: PushLookupState,
  input: {
    nonce: number;
    epoch: number;
    activeTargetNonce: number | null;
    vaultInteractive: boolean;
  },
): PushLookupTransition {
  const lookup = state.lookup;
  if (
    lookup === null ||
    lookup.nonce !== input.nonce ||
    lookup.epoch !== input.epoch ||
    state.epoch !== input.epoch ||
    state.targetNonce !== input.nonce ||
    state.handledNonce === input.nonce ||
    input.activeTargetNonce !== input.nonce ||
    !input.vaultInteractive
  ) {
    return { state, action: { kind: "none" } };
  }
  return {
    state: terminalPushLookupState(state, input.nonce),
    action: { kind: "fallback", nonce: input.nonce },
  };
}

export function pushLookupTimeoutDelayMs(
  state: PushLookupState,
  now: number,
): number {
  if (state.deadline === null) {
    return PUSH_TARGET_QUERY_TIMEOUT_MS;
  }
  return Math.max(
    1,
    Math.min(PUSH_TARGET_QUERY_TIMEOUT_MS, state.deadline - now),
  );
}

export function expirePushTargetFallback(
  state: PushLookupState,
  input: {
    target: PendingPushTarget | null;
    now: number;
  },
): PushLookupTransition {
  const target = input.target;
  if (target === null || !isPendingPushTargetExpired(target, input.now)) {
    return { state, action: { kind: "none" } };
  }
  const current =
    state.targetNonce === target.nonce
      ? state
      : syncPushLookupTarget(state, target.nonce);
  if (current.handledNonce === target.nonce) {
    return { state: current, action: { kind: "none" } };
  }
  return {
    state: terminalPushLookupState(current, target.nonce),
    action: { kind: "fallback", nonce: target.nonce },
  };
}
