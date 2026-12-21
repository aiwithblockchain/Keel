import { invoke } from "@tauri-apps/api/core";

/** The single Tauri call this toggle needs; injected so tests can fake IPC. */
export interface EdgeSwipeBackRuntime {
  invoke<T>(command: string, args?: Record<string, unknown>): Promise<T>;
}

const defaultRuntime: EdgeSwipeBackRuntime = { invoke };

/**
 * Best-effort toggle for the WKWebView left-edge back gesture (D36).
 *
 * The shared UI owns the navigation policy (history sync, excluded
 * horizontal-gesture surfaces); the shell only mirrors the flag. Failures —
 * an older shell without the command, a missing window — are swallowed so
 * the toggle can never break navigation. Idempotent.
 */
export async function setEdgeSwipeBackEnabled(
  enabled: boolean,
  runtime: EdgeSwipeBackRuntime = defaultRuntime,
): Promise<void> {
  try {
    await runtime.invoke("edge_swipe_back_set", { enabled });
  } catch {
    // Best effort: the gesture simply stays in its previous state.
  }
}
