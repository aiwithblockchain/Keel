import type { PlatformAdapter } from "@keel/contracts";

import {
  activePage,
  createBackRouter,
  type TabsState,
} from "./backRouter.ts";

/** Marker placed on the single history guard entry while edge swipe is armed. */
export const EDGE_SWIPE_GUARD_STATE = { keelEdgeSwipeBack: true } as const;

export type EdgeSwipeGuardState = "idle" | "armed" | "disarming" | "consuming";

export interface EdgeSwipeHistoryLike {
  pushState(data: unknown, unused: string): void;
  back(): void;
}

export interface EdgeSwipeEventTarget {
  addEventListener(type: "popstate", listener: () => void): void;
  removeEventListener(type: "popstate", listener: () => void): void;
}

export interface EdgeSwipeBackControllerOptions {
  history: EdgeSwipeHistoryLike;
  target: EdgeSwipeEventTarget;
  setEnabled: (enabled: boolean) => void | Promise<void>;
  /** Called on a consumed guard popstate; normally backRouter.tryDispatch(). */
  onBack: () => void;
  /** Lets the owner re-evaluate allowed after the UI state update commits. */
  onGuardConsumed?: () => void;
}

export interface EdgeSwipeBackController {
  sync(allowed: boolean): void;
  /** Consumes the armed guard from a native-recognized edge swipe. */
  trigger(): boolean;
  dispose(): void;
  readonly state: EdgeSwipeGuardState;
}

/**
 * Single-guard history controller for the iOS edge-swipe back gesture.
 *
 * Allowed pages keep exactly one guard entry on top of the current entry and
 * enable the native gesture only after that entry exists. A swipe consumes the
 * guard and dispatches the existing backRouter (LIFO); the owner re-syncs after
 * the UI commits and arms a fresh guard if the page is still covered. When the
 * page stops being allowed, native is disabled first and the guard is removed
 * with a suppressed history.back(). A native-recognized swipe calls trigger()
 * to consume the guard once; repeated or stray triggers return false without
 * issuing any extra history traversal. Unexpected popstates fail closed.
 */
export function createEdgeSwipeBackController({
  history,
  target,
  setEnabled,
  onBack,
  onGuardConsumed,
}: EdgeSwipeBackControllerOptions): EdgeSwipeBackController {
  let state: EdgeSwipeGuardState = "idle";
  let desired = false;
  let native: boolean | null = null;
  let disposed = false;

  function setNative(next: boolean): void {
    if (native === next) {
      return;
    }
    native = next;
    try {
      const result = setEnabled(next);
      if (result && typeof result.then === "function") {
        void Promise.resolve(result).catch(() => undefined);
      }
    } catch {
      // Fail closed: the shell starts disabled and swallows IPC failures.
    }
  }

  function arm(): void {
    try {
      history.pushState(EDGE_SWIPE_GUARD_STATE, "");
    } catch {
      state = "idle";
      setNative(false);
      return;
    }
    state = "armed";
    setNative(true);
  }

  function sync(allowed: boolean): void {
    desired = allowed;
    if (disposed) {
      return;
    }
    if (state === "idle") {
      if (desired) {
        arm();
      } else {
        setNative(false);
      }
      return;
    }
    if (state === "armed") {
      if (!desired) {
        setNative(false);
        state = "disarming";
        try {
          history.back();
        } catch {
          state = "idle";
        }
      }
      return;
    }
    if (state === "consuming") {
      // The trigger's history.back() is in flight; wait for popstate.
      return;
    }
    // Disarming: wait for the cleanup popstate, then apply the latest desire.
  }

  function trigger(): boolean {
    if (disposed || state !== "armed") {
      return false;
    }
    state = "consuming";
    try {
      history.back();
    } catch {
      if (!disposed && state === "consuming") {
        state = "armed";
      }
      return false;
    }
    return true;
  }

  function onPopState(): void {
    if (disposed) {
      return;
    }
    if (state === "disarming") {
      state = "idle";
      if (desired) {
        arm();
      } else {
        setNative(false);
      }
      return;
    }
    if (state === "armed" || state === "consuming") {
      // The guard was consumed by a trigger or the browser's own back gesture.
      state = "idle";
      setNative(false);
      try {
        onBack();
      } catch {
        // Keep the listener and state usable; navigation errors fail closed.
      } finally {
        onGuardConsumed?.();
      }
      return;
    }
    // No guard is armed: ignore stray popstates instead of leaving the app.
    setNative(false);
  }

  target.addEventListener("popstate", onPopState);

  return {
    sync,
    trigger,
    dispose(): void {
      if (disposed) {
        return;
      }
      disposed = true;
      target.removeEventListener("popstate", onPopState);
      const wasArmed = state === "armed";
      state = "idle";
      setNative(false);
      if (wasArmed) {
        try {
          history.back();
        } catch {
          // Best effort; the document is going away anyway.
        }
      }
    },
    get state(): EdgeSwipeGuardState {
      return state;
    },
  };
}

/** Window callback the iOS shell invokes after its edge-pan recognizer fires. */
export const EDGE_SWIPE_TRIGGER_KEY = "__keelEdgeSwipeBack" as const;

export function exposeEdgeSwipeTrigger(
  target: object,
  controller: EdgeSwipeBackController,
): () => void {
  const record = target as Record<string, unknown>;
  const handler = () => controller.trigger();
  record[EDGE_SWIPE_TRIGGER_KEY] = handler;
  return () => {
    if (record[EDGE_SWIPE_TRIGGER_KEY] === handler) {
      delete record[EDGE_SWIPE_TRIGGER_KEY];
    }
  };
}

export interface EdgeSwipeRouteStatus {
  /** Active route is one of the permitted D36 pages. */
  covered: boolean;
  /** The active route has a modal/horizontal-gesture surface open. */
  blocked: boolean;
}

export interface EdgeSwipeAllowedInput {
  supported: boolean;
  ready: boolean;
  unlocked: boolean;
  foreground: boolean;
  globalBlocked: boolean;
  routeCovered: boolean;
  surfaceBlocked: boolean;
}

/** Single owner derivation of the edge-swipe allowed flag (D36). */
export function deriveEdgeSwipeAllowed(input: EdgeSwipeAllowedInput): boolean {
  return (
    input.supported &&
    input.ready &&
    input.unlocked &&
    input.foreground &&
    !input.globalBlocked &&
    input.routeCovered &&
    !input.surfaceBlocked
  );
}

/**
 * D36 minimum route scope: chat detail, New chat and Share your address on
 * the Chats stack, plus Settings subpages. Root tabs, Requests, DemoChat and
 * all app-level screens are excluded.
 */
export function edgeSwipeRouteCovered(
  tabs: TabsState,
  settingsSubpage: boolean,
): boolean {
  if (tabs.active === "settings") {
    return settingsSubpage;
  }
  const page = activePage(tabs);
  return (
    page?.kind === "chat" ||
    page?.kind === "new" ||
    page?.kind === "shareAddress"
  );
}

export type EdgeSwipeBackRouter = ReturnType<typeof createBackRouter>;

export interface EdgeSwipeRuntime {
  supported: boolean;
  platform: PlatformAdapter;
  router: EdgeSwipeBackRouter | null;
  setEdgeSwipeBackEnabled: ((enabled: boolean) => Promise<void>) | null;
}

export function edgeSwipeSupported(platform: PlatformAdapter): boolean {
  return (
    platform.kind === "ios" &&
    typeof platform.setEdgeSwipeBackEnabled === "function"
  );
}

/**
 * iOS-only runtime wiring. Android and dev/macOS keep the exact same adapter
 * object (no history listener, no router wrapper), so their native back path
 * and Android's history.back() fallback stay untouched.
 */
export function createEdgeSwipeRuntime(
  host: PlatformAdapter,
): EdgeSwipeRuntime {
  if (!edgeSwipeSupported(host)) {
    return {
      supported: false,
      platform: host,
      router: null,
      setEdgeSwipeBackEnabled: null,
    };
  }
  const setEdgeSwipeBackEnabled = host.setEdgeSwipeBackEnabled!.bind(host);
  const router = createBackRouter(() => undefined);
  const platform: PlatformAdapter = {
    ...host,
    subscribeBackButton(handler) {
      return router.subscribe(handler);
    },
    setEdgeSwipeBackEnabled,
  };
  return {
    supported: true,
    platform,
    router,
    setEdgeSwipeBackEnabled,
  };
}
