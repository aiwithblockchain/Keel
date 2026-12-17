import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type {
  ExternalAudioRoute,
  VoiceRoute,
  VoiceRouteCapabilities,
  VoiceRouteChoice,
  VoiceRouteEvent,
  VoiceRouteFailureReason,
} from "@keel/contracts";

export const VOICE_ROUTE_EVENT = "voice-route";

export interface VoiceRouteRuntime {
  invoke<T>(command: string, args?: Record<string, unknown>): Promise<T>;
  listen<T>(
    event: string,
    handler: (event: { payload: T }) => void,
  ): Promise<UnlistenFn>;
}

const defaultRuntime: VoiceRouteRuntime = {
  invoke: <T>(command: string, args?: Record<string, unknown>) =>
    invoke<T>(command, args),
  listen: <T>(event: string, handler: (event: { payload: T }) => void) =>
    listen<T>(event, (received) => handler({ payload: received.payload })),
};

/** Speaker-only fallback used when capabilities cannot be read or are invalid. */
export function unsupportedVoiceRouteCapabilities(): VoiceRouteCapabilities {
  return {
    supported: false,
    formFactor: "tablet",
    hasEarpiece: false,
    hasProximity: false,
    external: "none",
    audible: true,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function parseExternal(value: unknown): ExternalAudioRoute | null {
  return value === "none" ||
    value === "wired" ||
    value === "bluetooth" ||
    value === "car"
    ? value
    : null;
}

function parseRoute(value: unknown): VoiceRoute | null {
  return value === "earpiece" || value === "speaker" || value === "external"
    ? value
    : null;
}

function parseChoice(value: unknown): VoiceRouteChoice | null {
  return value === "earpiece" || value === "speaker" ? value : null;
}

function parseReason(value: unknown): VoiceRouteFailureReason | null {
  return value === "unavailable" ||
    value === "session" ||
    value === "route" ||
    value === "other"
    ? value
    : null;
}

function parseFormFactor(
  value: unknown,
): VoiceRouteCapabilities["formFactor"] | null {
  return value === "handset" || value === "tablet" || value === "desktop-web"
    ? value
    : null;
}

export function decodeVoiceRouteCapabilities(
  raw: unknown,
): VoiceRouteCapabilities {
  if (!isRecord(raw)) {
    return unsupportedVoiceRouteCapabilities();
  }
  const formFactor = parseFormFactor(raw.formFactor);
  const external = parseExternal(raw.external);
  if (
    formFactor === null ||
    external === null ||
    typeof raw.supported !== "boolean" ||
    typeof raw.hasEarpiece !== "boolean" ||
    typeof raw.hasProximity !== "boolean" ||
    typeof raw.audible !== "boolean"
  ) {
    return unsupportedVoiceRouteCapabilities();
  }
  return {
    supported: raw.supported,
    formFactor,
    hasEarpiece: raw.hasEarpiece,
    hasProximity: raw.hasProximity,
    external,
    audible: raw.audible,
  };
}

export function decodeVoiceRouteEvent(raw: unknown): VoiceRouteEvent | null {
  if (!isRecord(raw)) {
    return null;
  }
  switch (raw.type) {
    case "proximity":
      return typeof raw.near === "boolean"
        ? { type: "proximity", near: raw.near }
        : null;
    case "externalRoute": {
      const external = parseExternal(raw.external);
      return external === null ? null : { type: "externalRoute", external };
    }
    case "interruption":
      return raw.phase === "began" || raw.phase === "ended"
        ? { type: "interruption", phase: raw.phase }
        : null;
    case "audibility":
      return typeof raw.audible === "boolean"
        ? { type: "audibility", audible: raw.audible }
        : null;
    case "suspended":
      return { type: "suspended" };
    case "routeApplied": {
      const route = parseRoute(raw.route);
      const external = parseExternal(raw.external);
      return route === null || external === null
        ? null
        : { type: "routeApplied", route, external };
    }
    case "routeFailed": {
      const requested = parseChoice(raw.requested);
      const reason = parseReason(raw.reason);
      return requested === null || reason === null
        ? null
        : { type: "routeFailed", requested, reason };
    }
    default:
      return null;
  }
}

export function createVoiceRouteBridge(runtime: VoiceRouteRuntime = defaultRuntime) {
  return {
    async getCapabilities(): Promise<VoiceRouteCapabilities> {
      try {
        return decodeVoiceRouteCapabilities(
          await runtime.invoke<unknown>("voice_route_capabilities"),
        );
      } catch {
        return unsupportedVoiceRouteCapabilities();
      }
    },
    async setRoute(route: VoiceRouteChoice): Promise<boolean> {
      try {
        return (await runtime.invoke<boolean>("voice_route_set", { route })) === true;
      } catch {
        return false;
      }
    },
    async setProximity(active: boolean): Promise<void> {
      try {
        await runtime.invoke("voice_route_proximity", { active });
      } catch {
        // Fail-safe: the shell simply does not enable sensing.
      }
    },
    async release(): Promise<void> {
      try {
        await runtime.invoke("voice_route_release");
      } catch {
        // Release is best effort and idempotent on the shell.
      }
    },
    subscribe(handler: (event: VoiceRouteEvent) => void): () => void {
      let cancelled = false;
      let unlisten: UnlistenFn | null = null;
      void runtime
        .listen<unknown>(VOICE_ROUTE_EVENT, (received) => {
          if (cancelled) {
            return;
          }
          const event = decodeVoiceRouteEvent(received.payload);
          if (event !== null) {
            handler(event);
          }
        })
        .then((release) => {
          if (cancelled) {
            release();
          } else {
            unlisten = release;
          }
        })
        .catch(() => {
          // Nothing attached; the returned unsubscribe stays harmless.
        });
      return () => {
        cancelled = true;
        unlisten?.();
        unlisten = null;
      };
    },
  };
}

const defaultBridge = createVoiceRouteBridge();

export function getVoiceRouteCapabilities(): Promise<VoiceRouteCapabilities> {
  return defaultBridge.getCapabilities();
}

export function setVoiceRoute(input: {
  route: VoiceRouteChoice;
}): Promise<boolean> {
  return defaultBridge.setRoute(input.route);
}

export function proximityEnable(active: boolean): Promise<void> {
  return defaultBridge.setProximity(active);
}

export function releaseAudio(): Promise<void> {
  return defaultBridge.release();
}

export function subscribeVoiceRoute(
  handler: (event: VoiceRouteEvent) => void,
): () => void {
  return defaultBridge.subscribe(handler);
}
