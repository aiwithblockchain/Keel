import {
  UI_EVENTS,
  type CoreClient,
  type UiEventName,
} from "@keel/contracts";

type AnyHandler = (payload: unknown) => void;

const DEV_EVENT = "keel:dev-event";
const UI_EVENT_NAMES = new Set<string>(Object.values(UI_EVENTS));

function isUiEventName(value: unknown): value is UiEventName {
  return typeof value === "string" && UI_EVENT_NAMES.has(value);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isUiEventPayload(name: UiEventName, payload: unknown): boolean {
  if (!isPlainObject(payload)) {
    return false;
  }
  switch (name) {
    case "app-locked":
      return typeof payload.reason === "string";
    case "bio-invalidated":
      return typeof payload.code === "string";
    case "push-wake":
    case "soft-locked":
      return true;
    default:
      return false;
  }
}

export interface DevCoreClient extends CoreClient {
  /** Removes the dev event bridge and drops all subscribers. */
  dispose(): void;
}

/**
 * Dev-only stand-in for the Rust core.
 *
 * It never invokes commands. Subscribe works, and the browser harness can emit
 * a UI event with
 * `window.dispatchEvent(new CustomEvent("keel:dev-event", { detail: { name, payload } }))`.
 * Platform shells supply the real CoreClient; this module is not part of the
 * library entry.
 */
export function createDevCoreClient(): DevCoreClient {
  const handlers = new Map<UiEventName, Set<AnyHandler>>();

  const onDevEvent = (event: Event) => {
    const detail = (
      event as CustomEvent<{ name?: unknown; payload?: unknown }>
    ).detail;
    if (!isPlainObject(detail)) {
      return;
    }
    const name = detail.name;
    if (!isUiEventName(name)) {
      return;
    }
    const payload = detail.payload;
    if (!isUiEventPayload(name, payload)) {
      return;
    }
    for (const handler of handlers.get(name) ?? []) {
      handler(payload);
    }
  };

  if (typeof window !== "undefined") {
    window.addEventListener(DEV_EVENT, onDevEvent);
  }

  return {
    subscribeUiEvent(name, handler) {
      const set = handlers.get(name) ?? new Set<AnyHandler>();
      handlers.set(name, set);
      const stored = handler as AnyHandler;
      set.add(stored);
      return () => {
        set.delete(stored);
      };
    },
    dispose() {
      if (typeof window !== "undefined") {
        window.removeEventListener(DEV_EVENT, onDevEvent);
      }
      handlers.clear();
    },
  };
}
