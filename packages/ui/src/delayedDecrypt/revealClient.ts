import type {
  MessageRevealRequest,
  MessageRevealResponse,
} from "@keel/contracts";

import type { RevealedBody, RevealOutcome } from "./types.ts";

export interface RevealCore {
  messageReveal(request: MessageRevealRequest): Promise<MessageRevealResponse>;
}

export interface RevealClientOptions {
  core: RevealCore;
  /** Current cache generation; any change discards the in-flight result. */
  getEpoch: () => number;
  /** Network-style timeout fallback; defaults to 15 seconds. */
  timeoutMs?: number;
}

export interface RevealClient {
  reveal(request: { address: string; messageId: string }): Promise<RevealOutcome>;
  isPending(address: string, messageId: string): boolean;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const TIMEOUT = Symbol("message-reveal-timeout");

function pendingKey(address: string, messageId: string): string {
  return `${address.trim().toLowerCase()}\u0000${messageId}`;
}

function errorCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

function outcomeForError(error: unknown): RevealOutcome {
  if (error === TIMEOUT) {
    return { status: "retryable" };
  }
  const code = errorCode(error);
  if (code === "NOT_FOUND" || code === "INVALID_INPUT") {
    return { status: "unavailable" };
  }
  if (code === "VAULT_LOCKED") {
    return { status: "discard" };
  }
  return { status: "retryable" };
}

function bodyFromResponse(response: MessageRevealResponse): RevealedBody {
  return {
    kind: response.kind,
    ...(response.text !== undefined && response.text !== null
      ? { text: response.text }
      : {}),
    ...(response.attachments !== undefined
      ? { attachments: response.attachments }
      : {}),
    ...(response.replyTo !== undefined && response.replyTo !== null
      ? { replyTo: response.replyTo }
      : {}),
  };
}

/**
 * Single-message reveal transport. It never writes the cache, logs
 * plaintext or duplicates requests; the caller decides whether to store an
 * accepted response in the plaintext cache.
 */
export function createRevealClient(options: RevealClientOptions): RevealClient {
  const timeoutMs =
    options.timeoutMs !== undefined && options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_TIMEOUT_MS;
  const pending = new Map<string, Promise<RevealOutcome>>();

  async function execute(
    address: string,
    messageId: string,
    epoch: number,
  ): Promise<RevealOutcome> {
    if (options.getEpoch() !== epoch) {
      return { status: "discard" };
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const response = await Promise.race([
        Promise.resolve().then(() =>
          options.core.messageReveal({ address, messageId }),
        ),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(TIMEOUT), timeoutMs);
        }),
      ]);
      if (options.getEpoch() !== epoch) {
        return { status: "discard" };
      }
      return { status: "ok", body: bodyFromResponse(response) };
    } catch (error) {
      if (options.getEpoch() !== epoch) {
        return { status: "discard" };
      }
      return outcomeForError(error);
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  }

  return {
    reveal(request) {
      const key = pendingKey(request.address, request.messageId);
      const existing = pending.get(key);
      if (existing) {
        return existing;
      }
      const epoch = options.getEpoch();
      const executing = execute(request.address, request.messageId, epoch);
      const promise = executing.then((outcome) => {
        if (pending.get(key) === promise) {
          pending.delete(key);
        }
        return outcome;
      });
      pending.set(key, promise);
      return promise;
    },
    isPending(address, messageId) {
      return pending.has(pendingKey(address, messageId));
    },
  };
}
