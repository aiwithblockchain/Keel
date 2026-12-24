import type {
  AppSettingsTarget,
  PermissionKind,
  PermissionState,
  PlatformKind,
  PushState,
} from "@keel/contracts";

import {
  fallbackNotificationPermission,
} from "./permissionCenter.ts";
import type {
  PermissionGuideMarker,
  PermissionGuideStore,
} from "./permissionGuideStore.ts";
import {
  dismissStrongPrompt,
  recordStrongPromptDenied,
  recordStrongPromptShown,
  type PushPromptActionOutcome,
  type PushPromptState,
} from "./pushPrompt.ts";

export const PROBE_DEADLINE_MS = 10000;
export const NOTIFY_REQUEST_DEADLINE_MS = 30000;
export const NETWORK_RECHECK_DEBOUNCE_MS = 300;

export type PermissionSetupStage =
  | "permissionSetupIdle"
  | "probe1"
  | "notify"
  | "probe2"
  | "networkGuide"
  | "done";

export type NotifyResolution =
  | "granted"
  | "denied"
  | "skipped"
  | "unavailable"
  | "timeout";

export type NotifySource = "probe1Ok" | "probe1Fail";

export type PermissionSetupError = "probe" | "settings" | null;

export interface PermissionSetupView {
  active: boolean;
  stage: PermissionSetupStage;
  busy: boolean;
  rechecking: boolean;
  settingsReturnPending: boolean;
  notifySource: NotifySource | null;
  error: PermissionSetupError;
}

export type PermissionSetupEvent =
  | { type: "setupStart" }
  | { type: "probe1Ok" }
  | { type: "probe1Fail" }
  | { type: "notifyResolved"; resolution: NotifyResolution }
  | { type: "probe2Ok" }
  | { type: "probe2Fail" }
  | { type: "networkRetry" }
  | { type: "networkOpenSettings" }
  | { type: "networkLater" }
  | { type: "appActiveRecheck" }
  | { type: "setupCancel" };

export interface PermissionSetupDeps {
  /** Reachability probe; reject/throw counts as unreachable. */
  probe(): Promise<boolean>;
  /** Address of the currently signed-in identity, or null. */
  getAddress(): string | null;
  guideStore: PermissionGuideStore;
  platformKind: PlatformKind;
  pushControlsSupported: boolean;
  /** Authoritative push read when push controls exist; null/unavailable falls back. */
  readPushStatus?(): Promise<PushState | null>;
  readPlatformPermission(kind: PermissionKind): Promise<PermissionState>;
  requestPlatformPermission(kind: PermissionKind): Promise<PermissionState>;
  /** Shared D31 set-enabled operation (handles fallback + push state sync). */
  setPushEnabled?(enabled: boolean): Promise<PushPromptActionOutcome>;
  openAppSettings(target: AppSettingsTarget): Promise<boolean>;
  /** Existing D31 frequency state; the automatic notify request updates it in place. */
  readPushPromptState?(): PushPromptState;
  writePushPromptState?(next: PushPromptState): void;
  now?(): number;
  setTimeout?(callback: () => void, ms: number): unknown;
  clearTimeout?(handle: unknown): void;
  probeDeadlineMs?: number;
  notifyDeadlineMs?: number;
  appActiveDebounceMs?: number;
}

export interface PermissionSetupController {
  subscribe(listener: () => void): () => void;
  getView(): PermissionSetupView;
  dispatch(event: PermissionSetupEvent): Promise<void>;
  setupStart(): Promise<void>;
  networkRetry(): Promise<void>;
  networkOpenSettings(): Promise<void>;
  networkLater(): Promise<void>;
  appActive(): Promise<void>;
  setupCancel(): void;
  /** System back semantics per stage; always true while an active stage owns it. */
  back(): boolean;
}

function initialView(): PermissionSetupView {
  return {
    active: false,
    stage: "permissionSetupIdle",
    busy: false,
    rechecking: false,
    settingsReturnPending: false,
    notifySource: null,
    error: null,
  };
}

function isNotificationGrantedStatus(status: PermissionState["status"]): boolean {
  return status === "granted" || status === "limited";
}

function notificationStateFromPush(push: PushState): PermissionState {
  const status: PermissionState["status"] =
    push.permission === "undetermined" ? "notDetermined" : push.permission;
  return {
    kind: "notifications",
    status,
    supported: true,
    canRequest: status === "notDetermined",
  };
}

function errorCode(failure: unknown): string | undefined {
  if (failure !== null && typeof failure === "object") {
    const code = (failure as { code?: unknown }).code;
    if (typeof code === "string") {
      return code;
    }
  }
  return undefined;
}

function mapPushOutcome(outcome: PushPromptActionOutcome): NotifyResolution {
  if (outcome.denied || outcome.code === "NOTIFICATION_DENIED") {
    return "denied";
  }
  if (outcome.code === "PUSH_UNAVAILABLE") {
    return "unavailable";
  }
  if (outcome.code === "NOTIFICATION_PROMPT_DISMISSED") {
    return "skipped";
  }
  if (outcome.ok) {
    const permission = outcome.state?.permission;
    if (permission === "granted") {
      return "granted";
    }
    if (permission === "denied") {
      return "denied";
    }
    return "skipped";
  }
  const code = outcome.code?.toUpperCase() ?? "";
  if (code.includes("TIMEOUT")) {
    return "timeout";
  }
  return "unavailable";
}

function mapPermissionStateResolution(state: PermissionState): NotifyResolution {
  if (isNotificationGrantedStatus(state.status)) {
    return "granted";
  }
  if (state.status === "denied" || state.status === "restricted") {
    return "denied";
  }
  if (state.status === "notDetermined") {
    return "skipped";
  }
  return "timeout";
}

function pushPromptStateAfterNotify(
  state: PushPromptState,
  resolution: NotifyResolution,
  now: number,
): PushPromptState {
  switch (resolution) {
    case "granted":
      return recordStrongPromptShown(state, now);
    case "denied":
      return recordStrongPromptDenied(state, now);
    case "skipped":
    case "unavailable":
    case "timeout":
      return dismissStrongPrompt(state, now);
  }
}

export function createPermissionSetup(
  deps: PermissionSetupDeps,
): PermissionSetupController {
  const now = deps.now ?? (() => Date.now());
  const schedule =
    deps.setTimeout ??
    ((callback: () => void, ms: number) => setTimeout(callback, ms));
  const unschedule =
    deps.clearTimeout ??
    ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  const probeDeadlineMs = deps.probeDeadlineMs ?? PROBE_DEADLINE_MS;
  const notifyDeadlineMs = deps.notifyDeadlineMs ?? NOTIFY_REQUEST_DEADLINE_MS;
  const debounceMs = deps.appActiveDebounceMs ?? NETWORK_RECHECK_DEBOUNCE_MS;

  const listeners = new Set<() => void>();
  let view: PermissionSetupView = initialView();
  let generation = 0;
  let operationToken = 0;
  let notifyDeadlineTimer: unknown = null;
  let recheckTimerPending = false;

  function publish(patch: Partial<PermissionSetupView>): void {
    view = { ...view, ...patch };
    for (const listener of [...listeners]) {
      listener();
    }
  }

  function clearNotifyDeadline(): void {
    if (notifyDeadlineTimer !== null) {
      unschedule(notifyDeadlineTimer);
      notifyDeadlineTimer = null;
    }
  }

  function applyPushPromptResolution(resolution: NotifyResolution): void {
    const read = deps.readPushPromptState;
    const write = deps.writePushPromptState;
    if (!read || !write) {
      return;
    }
    let current: PushPromptState;
    try {
      current = read();
    } catch {
      return;
    }
    try {
      write(pushPromptStateAfterNotify(current, resolution, now()));
    } catch {
      // Frequency persistence failures must not block the setup flow.
    }
  }

  function fallbackNotificationState(kind: PermissionKind): PermissionState {
    const supported =
      deps.pushControlsSupported ||
      deps.platformKind === "ios" ||
      deps.platformKind === "android";
    return {
      kind,
      status: "unknown",
      supported,
      canRequest: false,
    };
  }

  async function readPlatformState(kind: PermissionKind): Promise<PermissionState> {
    try {
      return await deps.readPlatformPermission(kind);
    } catch {
      return fallbackNotificationState(kind);
    }
  }

  async function readNotificationState(): Promise<PermissionState> {
    if (deps.pushControlsSupported && deps.readPushStatus) {
      try {
        const push = await deps.readPushStatus();
        if (push !== null) {
          return notificationStateFromPush(push);
        }
      } catch {
        // Fall through to the platform read.
      }
    }
    const state = await readPlatformState("notifications");
    return { ...state, kind: "notifications" };
  }

  async function runProbeOnce(): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (reachable: boolean) => {
        if (settled) {
          return;
        }
        settled = true;
        unschedule(timer);
        resolve(reachable);
      };
      const timer = schedule(() => finish(false), probeDeadlineMs);
      let pending: Promise<boolean>;
      try {
        pending = Promise.resolve(deps.probe());
      } catch {
        finish(false);
        return;
      }
      pending.then(
        (reachable) => finish(reachable === true),
        () => finish(false),
      );
    });
  }

  async function afterNotifyResolution(
    gen: number,
    source: NotifySource | null,
  ): Promise<void> {
    if (gen !== generation) {
      return;
    }
    if (source === "probe1Ok") {
      await finishDone(gen);
      return;
    }
    if (source !== "probe1Fail") {
      return;
    }
    publish({
      active: true,
      stage: "probe2",
      busy: true,
      rechecking: false,
      settingsReturnPending: false,
      notifySource: null,
      error: null,
    });
    await runProbeStage(gen, "probe2");
  }

  async function finishNotificationPhase(
    gen: number,
    token: number,
    readback: boolean,
    result?:
      | { kind: "resolution"; resolution: NotifyResolution }
      | { kind: "state"; state: PermissionState }
      | { kind: "error"; code?: string },
  ): Promise<void> {
    if (
      gen !== generation ||
      token !== operationToken ||
      view.stage !== "notify"
    ) {
      return;
    }
    const source = view.notifySource;
    let resolution: NotifyResolution | null = null;
    if (!readback && result) {
      if (result.kind === "resolution") {
        if (
          result.resolution !== "unavailable" &&
          result.resolution !== "timeout"
        ) {
          resolution = result.resolution;
        }
      } else if (result.kind === "state") {
        const mapped = mapPermissionStateResolution(result.state);
        if (mapped !== "timeout") {
          resolution = mapped;
        }
      }
    }
    if (resolution === null) {
      const fresh = await readNotificationState();
      if (
        gen !== generation ||
        token !== operationToken ||
        view.stage !== "notify"
      ) {
        return;
      }
      if (isNotificationGrantedStatus(fresh.status)) {
        resolution = "granted";
      } else if (fresh.status === "denied" || fresh.status === "restricted") {
        resolution = "denied";
      } else {
        resolution = "timeout";
      }
    }
    await resolveNotifyStage(gen, source, resolution);
  }

  async function resolveNotifyStage(
    gen: number,
    source: NotifySource | null,
    resolution: NotifyResolution,
  ): Promise<void> {
    if (gen !== generation || view.stage !== "notify" || source === null) {
      return;
    }
    operationToken += 1;
    clearNotifyDeadline();
    applyPushPromptResolution(resolution);
    await afterNotifyResolution(gen, source);
  }

  async function requestNotificationPhase(gen: number): Promise<void> {
    const token = ++operationToken;
    let settled = false;
    const settle = (
      readback: boolean,
      result?:
        | { kind: "resolution"; resolution: NotifyResolution }
        | { kind: "state"; state: PermissionState }
        | { kind: "error"; code?: string },
    ) => {
      if (settled) {
        return;
      }
      settled = true;
      clearNotifyDeadline();
      void finishNotificationPhase(gen, token, readback, result);
    };
    performNotifyRequest().then(
      (result) => settle(false, result),
      () => settle(true),
    );
    notifyDeadlineTimer = schedule(() => {
      if (settled) {
        return;
      }
      settled = true;
      notifyDeadlineTimer = null;
      if (
        gen !== generation ||
        token !== operationToken ||
        view.stage !== "notify"
      ) {
        return;
      }
      // Invalidate the late request continuation, then re-read once.
      const timeoutToken = ++operationToken;
      void finishNotificationPhase(gen, timeoutToken, true);
    }, notifyDeadlineMs);
  }

  async function enterNotifyStage(
    gen: number,
    source: NotifySource,
  ): Promise<void> {
    if (gen !== generation) {
      return;
    }
    const token = ++operationToken;
    publish({
      active: true,
      stage: "notify",
      busy: true,
      rechecking: false,
      settingsReturnPending: false,
      notifySource: source,
      error: null,
    });
    const state = await readNotificationState();
    if (
      gen !== generation ||
      token !== operationToken ||
      view.stage !== "notify"
    ) {
      return;
    }
    if (state.status === "notDetermined" && state.canRequest) {
      await requestNotificationPhase(gen);
      return;
    }
    if (isNotificationGrantedStatus(state.status)) {
      applyPushPromptResolution("granted");
    } else if (state.status === "denied" || state.status === "restricted") {
      applyPushPromptResolution("denied");
    } else {
      applyPushPromptResolution("unavailable");
    }
    await afterNotifyResolution(gen, source);
  }

  async function runProbeStage(
    gen: number,
    stage: "probe1" | "probe2",
  ): Promise<void> {
    const token = ++operationToken;
    const reachable = await runProbeOnce();
    if (gen !== generation || token !== operationToken || view.stage !== stage) {
      return;
    }
    if (stage === "probe1") {
      await enterNotifyStage(gen, reachable ? "probe1Ok" : "probe1Fail");
      return;
    }
    if (reachable) {
      await finishDone(gen);
      return;
    }
    publish({
      active: true,
      stage: "networkGuide",
      busy: false,
      rechecking: false,
      settingsReturnPending: false,
      notifySource: null,
      error: null,
    });
  }

  async function performNotifyRequest(): Promise<
    | { kind: "resolution"; resolution: NotifyResolution }
    | { kind: "state"; state: PermissionState }
    | { kind: "error"; code?: string }
  > {
    if (deps.pushControlsSupported && deps.setPushEnabled) {
      try {
        const outcome = await deps.setPushEnabled(true);
        if (
          outcome.code === "PUSH_UNAVAILABLE" &&
          !outcome.ok &&
          !outcome.denied
        ) {
          // The shared wrapper normally performs this fallback; keep the
          // controller's injected seam self-contained for direct callers.
          try {
            const requested = await deps.requestPlatformPermission("notifications");
            const refreshed = deps.readPushStatus
              ? await deps.readPushStatus().catch(() => null)
              : null;
            const permission = fallbackNotificationPermission(
              requested,
              refreshed,
            );
            return {
              kind: "resolution",
              resolution:
                permission === "granted"
                  ? "granted"
                  : permission === "denied"
                    ? "denied"
                    : "skipped",
            };
          } catch (failure) {
            return { kind: "error", code: errorCode(failure) };
          }
        }
        return { kind: "resolution", resolution: mapPushOutcome(outcome) };
      } catch (failure) {
        return { kind: "error", code: errorCode(failure) };
      }
    }
    try {
      const state = await deps.requestPlatformPermission("notifications");
      return { kind: "state", state };
    } catch (failure) {
      return { kind: "error", code: errorCode(failure) };
    }
  }

  async function setupStart(): Promise<void> {
    if (view.stage !== "permissionSetupIdle") {
      return;
    }
    const marker: PermissionGuideMarker | null = deps.guideStore.read();
    const address = deps.getAddress();
    if (
      marker === null ||
      marker.state !== "pending" ||
      !address ||
      marker.address !== address
    ) {
      return;
    }
    clearNotifyDeadline();
    recheckTimerPending = false;
    const gen = ++generation;
    publish({
      active: true,
      stage: "probe1",
      busy: true,
      rechecking: false,
      settingsReturnPending: false,
      notifySource: null,
      error: null,
    });
    await runProbeStage(gen, "probe1");
  }

  async function networkRetry(): Promise<void> {
    if (view.stage !== "networkGuide" || view.busy || view.rechecking) {
      return;
    }
    const gen = generation;
    publish({
      active: true,
      stage: "probe2",
      busy: true,
      rechecking: false,
      settingsReturnPending: false,
      notifySource: null,
      error: null,
    });
    await runProbeStage(gen, "probe2");
  }

  async function networkOpenSettings(): Promise<void> {
    if (view.stage !== "networkGuide" || view.busy || view.rechecking) {
      return;
    }
    const gen = generation;
    const token = ++operationToken;
    publish({ busy: true, error: null, settingsReturnPending: false });
    let opened = false;
    try {
      opened = (await deps.openAppSettings("network")) === true;
    } catch {
      opened = false;
    }
    if (
      gen !== generation ||
      token !== operationToken ||
      view.stage !== "networkGuide"
    ) {
      return;
    }
    if (opened) {
      publish({ busy: false, settingsReturnPending: true, error: null });
    } else {
      publish({ busy: false, settingsReturnPending: false, error: "settings" });
    }
  }

  async function networkLater(): Promise<void> {
    if (view.stage !== "networkGuide" || view.busy || view.rechecking) {
      return;
    }
    await finishDone(generation);
  }

  async function appActive(): Promise<void> {
    if (
      view.stage !== "networkGuide" ||
      !view.settingsReturnPending ||
      view.busy ||
      view.rechecking ||
      recheckTimerPending
    ) {
      return;
    }
    const gen = generation;
    recheckTimerPending = true;
    publish({ busy: true, rechecking: true, error: null });
    await new Promise<void>((resolve) => {
      schedule(() => resolve(), debounceMs);
    });
    recheckTimerPending = false;
    if (gen !== generation || view.stage !== "networkGuide") {
      return;
    }
    if (!view.settingsReturnPending) {
      publish({ busy: false, rechecking: false });
      return;
    }
    const token = ++operationToken;
    publish({ settingsReturnPending: false, busy: true, rechecking: true });
    const reachable = await runProbeOnce();
    if (gen !== generation || token !== operationToken || view.stage !== "networkGuide") {
      return;
    }
    if (reachable) {
      await finishDone(gen);
      return;
    }
    publish({
      stage: "networkGuide",
      busy: false,
      rechecking: false,
      settingsReturnPending: false,
      error: "probe",
    });
  }

  function markerCanComplete(address: string | null): address is string {
    if (!address) {
      return false;
    }
    const marker = deps.guideStore.read();
    return (
      marker !== null &&
      marker.state === "pending" &&
      marker.address === address
    );
  }

  async function finishDone(gen: number): Promise<void> {
    if (gen !== generation) {
      return;
    }
    const address = deps.getAddress();
    if (markerCanComplete(address)) {
      deps.guideStore.writeCompleted(address);
    }
    generation += 1;
    operationToken += 1;
    clearNotifyDeadline();
    recheckTimerPending = false;
    publish({
      ...initialView(),
      stage: "done",
      active: false,
    });
  }

  function setupCancel(): void {
    if (view.stage === "permissionSetupIdle") {
      return;
    }
    generation += 1;
    operationToken += 1;
    clearNotifyDeadline();
    recheckTimerPending = false;
    publish(initialView());
  }

  function back(): boolean {
    switch (view.stage) {
      case "probe1":
      case "notify":
      case "probe2":
        return true;
      case "networkGuide":
        if (!view.busy && !view.rechecking) {
          void networkLater();
        }
        return true;
      default:
        return false;
    }
  }

  async function dispatch(event: PermissionSetupEvent): Promise<void> {
    switch (event.type) {
      case "setupStart":
        await setupStart();
        return;
      case "probe1Ok":
        if (view.stage === "probe1") {
          operationToken += 1;
          await enterNotifyStage(generation, "probe1Ok");
        }
        return;
      case "probe1Fail":
        if (view.stage === "probe1") {
          operationToken += 1;
          await enterNotifyStage(generation, "probe1Fail");
        }
        return;
      case "notifyResolved":
        if (view.stage === "notify") {
          await resolveNotifyStage(
            generation,
            view.notifySource,
            event.resolution,
          );
        }
        return;
      case "probe2Ok":
        if (view.stage === "probe2") {
          operationToken += 1;
          await finishDone(generation);
        }
        return;
      case "probe2Fail":
        if (view.stage === "probe2") {
          operationToken += 1;
          publish({
            active: true,
            stage: "networkGuide",
            busy: false,
            rechecking: false,
            settingsReturnPending: false,
            notifySource: null,
            error: null,
          });
        }
        return;
      case "networkRetry":
        await networkRetry();
        return;
      case "networkOpenSettings":
        await networkOpenSettings();
        return;
      case "networkLater":
        await networkLater();
        return;
      case "appActiveRecheck":
        await appActive();
        return;
      case "setupCancel":
        setupCancel();
        return;
    }
  }

  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getView() {
      return view;
    },
    dispatch,
    setupStart,
    networkRetry,
    networkOpenSettings,
    networkLater,
    appActive,
    setupCancel,
    back,
  };
}
