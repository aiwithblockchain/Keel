import type { Strings } from "../i18n.ts";
import type { RevealedBody, RevealOutcome, RevealPhase } from "./types.ts";
import type { PlaintextCache } from "./plaintextCache.ts";
import { createRevealClient, type RevealCore } from "./revealClient.ts";

export interface GateRevealState {
  phase: RevealPhase;
  announcement: string;
}

export interface GateRevealController {
  getState(): GateRevealState;
  subscribe(listener: (state: GateRevealState) => void): () => void;
  reveal(): Promise<RevealOutcome | undefined>;
  reset(): void;
}

export interface GateRevealControllerOptions {
  address: string;
  messageId: string;
  clientId?: string;
  core: RevealCore;
  cache: PlaintextCache;
  t: Strings;
  onRevealed?: () => void;
}

const INITIAL_STATE: GateRevealState = { phase: "idle", announcement: "" };

/**
 * Reveal state machine for one message row. It stores only the phase and a
 * fixed live announcement, never plaintext; a successful body is written to
 * the cache and re-read by the component through the cache subscription.
 */
export function createGateRevealController(
  options: GateRevealControllerOptions,
): GateRevealController {
  const revealClient = createRevealClient({
    core: options.core,
    getEpoch: () => options.cache.epoch,
  });
  let state: GateRevealState = INITIAL_STATE;
  const listeners = new Set<(state: GateRevealState) => void>();

  function publish(next: GateRevealState): void {
    if (next.phase === state.phase && next.announcement === state.announcement) {
      return;
    }
    state = next;
    for (const listener of [...listeners]) {
      try {
        listener(state);
      } catch {
        // Keep the reveal state machine resilient to a subscriber error.
      }
    }
  }

  return {
    getState() {
      return state;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    async reveal() {
      if (state.phase === "busy") {
        return undefined;
      }
      publish({ phase: "busy", announcement: "" });
      const outcome = await revealClient.reveal({
        address: options.address,
        messageId: options.messageId,
      });
      switch (outcome.status) {
        case "ok":
          options.cache.remember(options.address, options.messageId, outcome.body, {
            clientId: options.clientId,
          });
          publish({ phase: "idle", announcement: options.t.chat.envelope.shownLive });
          options.onRevealed?.();
          break;
        case "unavailable":
          publish({
            phase: "unavailable",
            announcement: options.t.chat.envelope.unavailable,
          });
          break;
        case "retryable":
          publish({
            phase: "error",
            announcement: options.t.chat.envelope.errorLive,
          });
          break;
        case "discard":
          publish({ phase: "idle", announcement: "" });
          break;
      }
      return outcome;
    },
    reset() {
      publish(INITIAL_STATE);
    },
  };
}

/** Exposed for tests that assert stored bodies are only read from cache. */
export function isRevealedBody(value: unknown): value is RevealedBody {
  return (
    typeof value === "object" &&
    value !== null &&
    "kind" in value &&
    (value.kind === "text" ||
      value.kind === "media" ||
      (typeof value.kind === "object" && value.kind !== null))
  );
}
