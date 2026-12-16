import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type { ScanErrorPayload, ScanResultPayload } from "@keel/contracts";

/** Scanner hardware facts read once per process from the shell. */
export interface ScanCapabilities {
  supported: boolean;
  torch: boolean;
}

/**
 * Decodes the shell's flat `[supported, torch]` tuple. The command returns a
 * tuple because the shell crate has no serde; everything above this boundary
 * uses the named fields, so the order is decoded once, here.
 */
export function decodeScanCapabilities(
  raw: readonly [boolean, boolean] | null | undefined,
): ScanCapabilities {
  const [supported, torch] = raw ?? [false, false];
  return { supported: supported === true, torch: torch === true };
}

/** The two Tauri calls the scanner needs; injected so tests can fake IPC. */
export interface ScannerRuntime {
  invoke<T>(command: string, args?: Record<string, unknown>): Promise<T>;
  listen<T>(
    event: string,
    handler: (event: { payload: T }) => void,
  ): Promise<UnlistenFn>;
}

/**
 * One Tauri event as a synchronous unsubscribe. A listener that resolves after
 * the caller already cancelled is released immediately; a failed subscribe is
 * a no-op cancel, matching how the platform adapter degrades elsewhere.
 */
type Subscribe = <T>(
  event: "scan-result" | "scan-error",
  handler: (payload: T) => void,
) => () => void;

export function createScanner(runtime: ScannerRuntime) {
  let capabilities: Promise<ScanCapabilities> | null = null;

  function readCapabilities(): Promise<ScanCapabilities> {
    capabilities ??= runtime
      .invoke<[boolean, boolean]>("scan_capabilities")
      .then((raw) => decodeScanCapabilities(raw))
      .catch(() => {
        // Not cached as unsupported: the next call retries the read.
        capabilities = null;
        return { supported: false, torch: false };
      });
    return capabilities;
  }

  async function scanSupported(): Promise<boolean> {
    return (await readCapabilities()).supported;
  }

  async function scanTorchCapable(): Promise<boolean> {
    return (await readCapabilities()).torch;
  }

  /**
   * Forwards the shell's boolean: `true` means a session is up (a repeat call
   * while one runs answers `true` again); `false` means the start was refused
   * before it began (no camera, unsupported device, permission not granted).
   * The contract says this never rejects, so an IPC failure (including a shell
   * without the command yet) answers `false`; the only failure channel for a
   * session that began is `scanError`.
   */
  async function scanStart(): Promise<boolean> {
    try {
      return (await runtime.invoke<boolean>("scan_start")) === true;
    } catch {
      return false;
    }
  }

  /** Idempotent on the shell side; teardown is best effort from here. */
  async function scanStop(): Promise<void> {
    try {
      await runtime.invoke("scan_stop");
    } catch {
      // The shell stops emitting once it processed the stop; a failed call has
      // no recovery from here, and unmount paths must not reject.
    }
  }

  /** `false` means the device has no torch or the call failed. */
  async function scanSetTorch(on: boolean): Promise<boolean> {
    try {
      return (await runtime.invoke<boolean>("scan_torch", { on })) === true;
    } catch {
      return false;
    }
  }

  const subscribe: Subscribe = <P>(
    event: "scan-result" | "scan-error",
    handler: (payload: P) => void,
  ) => {
    let cancelled = false;
    let release: UnlistenFn | null = null;
    void runtime
      .listen<P>(event, (received) => {
        if (!cancelled) {
          handler(received.payload);
        }
      })
      .then((unlisten) => {
        if (cancelled) {
          unlisten();
        } else {
          release = unlisten;
        }
      })
      .catch(() => {
        // Nothing was attached; the returned cancel stays harmless.
      });
    return () => {
      cancelled = true;
      release?.();
      release = null;
    };
  };

  function subscribeScanResult(
    handler: (payload: ScanResultPayload) => void,
  ): () => void {
    return subscribe("scan-result", handler);
  }

  function subscribeScanError(
    handler: (payload: ScanErrorPayload) => void,
  ): () => void {
    return subscribe("scan-error", handler);
  }

  return {
    scanSupported,
    scanTorchCapable,
    scanStart,
    scanStop,
    scanSetTorch,
    subscribeScanResult,
    subscribeScanError,
  };
}

const defaultScanner = createScanner({ invoke, listen });

export const {
  scanSupported,
  scanTorchCapable,
  scanStart,
  scanStop,
  scanSetTorch,
  subscribeScanResult,
  subscribeScanError,
} = defaultScanner;
